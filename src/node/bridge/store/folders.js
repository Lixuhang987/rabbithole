import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isFolderId } from "../../../core/store.js";
import { errorCode } from "../../shared/errno.js";
import { BridgeError } from "../errors.js";

const INSTRUCTIONS_FILE = "AGENTS.md";
const CLAUDE_FILE = "CLAUDE.md";
const METADATA_FILE = "folder.json";
const MAX_FILE_BYTES = 4 * 1024 * 1024;

async function ifPresent(operation) {
  try { return await operation(); }
  catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

async function readText(directory, name) {
  const file = await ifPresent(() => fs.open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      throw new BridgeError(`${name} must be a regular file of at most 4 MiB.`, "input_invalid", 400);
    }
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new BridgeError(`${name} changed during the read. Try again.`, "turn_failed", 409);
    return bytes.subarray(0, bytesRead).toString("utf8");
  } finally {
    await file.close();
  }
}

async function replaceText(directory, name, value) {
  const temporary = path.join(directory, `.${name}-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, value, { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, path.join(directory, name));
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

/** @param {unknown} value */
function folderInput(value) {
  const { name, instructions } = /** @type {Partial<import("../../../core/contracts/store.js").FolderInput>} */ (value ?? {});
  if (typeof name !== "string" || !name.trim() || Buffer.byteLength(name) > MAX_FILE_BYTES
    || (instructions !== undefined && (typeof instructions !== "string" || Buffer.byteLength(instructions) > MAX_FILE_BYTES))) {
    throw new BridgeError("Provide a folder name and up to 4 MiB of Markdown instructions.", "input_invalid", 400);
  }
  return { name: name.trim(), instructions };
}

async function synchronizeInstructions(directory, instructions) {
  // The derived file can be replaced even when its old contents are unreadable.
  if (await readText(directory, CLAUDE_FILE).catch(() => null) !== instructions) {
    await replaceText(directory, CLAUDE_FILE, instructions);
  }
}

/** A folder's disk identity is independent of its editable metadata. */
export class FolderStore {
  constructor(dataDirectory) {
    this.root = path.resolve(dataDirectory, "folders");
    this.operations = new Map();
  }

  async rootDirectory() {
    const stat = await ifPresent(() => fs.lstat(this.root));
    if (!stat) return null;
    if (!stat.isDirectory()) throw new BridgeError("The folders directory must be a real directory.", "turn_failed", 500);
    return fs.realpath(this.root);
  }

  async metadata(root, folderId) {
    const directory = path.join(root, folderId);
    if (!(await ifPresent(() => fs.lstat(directory)))?.isDirectory()) return null;
    const raw = await readText(directory, METADATA_FILE);
    if (raw === null) return null;
    const { name } = JSON.parse(raw);
    if (typeof name !== "string" || !name.trim()) throw new BridgeError("Invalid folder metadata.", "turn_failed", 500);
    return { folderId, name, directory };
  }

  async list() {
    const root = await this.rootDirectory();
    if (!root) return [];
    const entries = await fs.readdir(root, { withFileTypes: true });
    const records = await Promise.all(entries.filter((entry) => entry.isDirectory() && isFolderId(entry.name))
      .map((entry) => this.metadata(root, entry.name)));
    return records.filter(Boolean).map(({ folderId, name }) => ({ folderId, name }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.folderId.localeCompare(b.folderId));
  }

  async require(folderId) {
    if (!isFolderId(folderId)) throw new BridgeError("Invalid folder id.", "input_invalid", 400);
    const root = await this.rootDirectory();
    const folder = root && await this.metadata(root, folderId);
    if (!folder) throw new BridgeError("That folder no longer exists.", "folder_missing", 404);
    return folder;
  }

  async create(value) {
    const { name, instructions = "" } = folderInput(value);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await this.rootDirectory();
    const folderId = randomUUID();
    const directory = path.join(root, folderId);
    const temporary = await fs.mkdtemp(path.join(root, ".folder-"));
    try {
      await fs.writeFile(path.join(temporary, METADATA_FILE), JSON.stringify({ name }), { mode: 0o600 });
      await fs.writeFile(path.join(temporary, INSTRUCTIONS_FILE), instructions, { mode: 0o600 });
      await fs.writeFile(path.join(temporary, CLAUDE_FILE), instructions, { mode: 0o600 });
      await fs.rename(temporary, directory);
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
    return { folderId, name, directory, instructions };
  }

  async load(folderId) {
    return this.serial(folderId, async () => {
      const folder = await this.require(folderId);
      const instructions = await readText(folder.directory, INSTRUCTIONS_FILE) ?? "";
      await synchronizeInstructions(folder.directory, instructions);
      return { ...folder, instructions };
    });
  }

  async save(folderId, value) {
    const { name, instructions: editedInstructions } = folderInput(value);
    return this.serial(folderId, async () => {
      const folder = await this.require(folderId);
      const { directory } = folder;
      const instructions = editedInstructions ?? await readText(directory, INSTRUCTIONS_FILE) ?? "";
      await synchronizeInstructions(directory, instructions);
      if (editedInstructions !== undefined) await replaceText(directory, INSTRUCTIONS_FILE, instructions);
      if (name !== folder.name) await replaceText(directory, METADATA_FILE, JSON.stringify({ name }));
      return { folderId, name, directory, instructions };
    });
  }

  async serial(folderId, operation) {
    const result = (this.operations.get(folderId) || Promise.resolve()).then(operation);
    const tail = result.catch(() => {});
    this.operations.set(folderId, tail);
    try { return await result; }
    finally {
      if (this.operations.get(folderId) === tail) this.operations.delete(folderId);
    }
  }
}
