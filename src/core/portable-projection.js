import { validateAssetName } from "./assets.js";
import { withoutLocalConversations } from "./conversation.js";
import { NEWER_SCHEMA_MESSAGE, ROOT_HOLE_SCHEMA_VERSION, validatePersistedHole } from "./schema.js";

/** @typedef {import("./contracts/artifact.js").PersistedHole} PersistedHole */
/** @typedef {import("./contracts/artifact.js").PortableArtifact} PortableArtifact */

const RABBITHOLE_FILE_FORMAT = "rabbithole";
const RABBITHOLE_FILE_FORMAT_VERSION = 1;

/**
 * @param {any} hole
 * @param {any} assets
 * @returns {PortableArtifact}
 */
export function createPortableProjection(hole, assets) {
  validatePersistedHole(hole);
  validatePortableAssets(assets);
  return {
    format: RABBITHOLE_FILE_FORMAT,
    format_version: RABBITHOLE_FILE_FORMAT_VERSION,
    hole: { ...portableHole(hole), schema_version: ROOT_HOLE_SCHEMA_VERSION },
    assets,
  };
}

/** @param {unknown} raw @returns {PortableArtifact} */
export function validatePortableProjection(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Import failed: .rabbithole must be a JSON object.");
  }
  const parsed = /** @type {Record<string, unknown>} */ (raw);
  if (parsed.format !== RABBITHOLE_FILE_FORMAT || parsed.format_version !== RABBITHOLE_FILE_FORMAT_VERSION) {
    throw new Error("Import failed: unsupported Rabbithole file format.");
  }
  if (!parsed.hole || typeof parsed.hole !== "object" || Array.isArray(parsed.hole)) {
    throw new Error("Import failed: file is missing a hole object.");
  }
  if (!parsed.assets || typeof parsed.assets !== "object" || Array.isArray(parsed.assets)) {
    throw new Error("Import failed: file assets must be an object.");
  }
  validatePortableAssets(parsed.assets);
  const projection = /** @type {PortableArtifact} */ (/** @type {unknown} */ (parsed));
  if (Number(projection.hole.schema_version) > ROOT_HOLE_SCHEMA_VERSION) throw new Error(NEWER_SCHEMA_MESSAGE);
  const hole = portableHole(projection.hole);
  return hole === projection.hole ? projection : { ...projection, hole };
}

/** @param {PersistedHole} hole */
function portableHole(hole) {
  const cleaned = withoutGenerationDiagnostics(withoutLocalConversations(hole));
  if (!Object.hasOwn(cleaned, "folderId") && !Object.hasOwn(cleaned, "folderName")) return cleaned;
  const { folderId, folderName, ...portable } = /** @type {PersistedHole & {folderName?: string}} */ (cleaned);
  return portable;
}

/** @param {unknown} assets */
function validatePortableAssets(assets) {
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    throw new Error("Import failed: file assets must be an object.");
  }
  for (const [name, encoded] of Object.entries(assets)) {
    const safeName = validateAssetName(name);
    if (typeof encoded !== "string") throw new Error(`Import failed: asset ${safeName} must be base64.`);
    validateBase64(encoded);
  }
}

/** @param {string} value */
function validateBase64(value) {
  const base64 = value.replace(/\s+/g, "");
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new Error("Import failed: asset data is not valid base64.");
  }
  return base64;
}

/**
 * @param {Uint8Array | { arrayBuffer: () => Promise<ArrayBuffer> }} binary
 * @returns {Promise<string>}
 */
export async function binaryToBase64(binary) {
  const bytes = binary instanceof Uint8Array
    ? binary
    : new Uint8Array(await binary.arrayBuffer());
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

/** @param {string} value @returns {Uint8Array} */
export function base64ToBytes(value) {
  const bin = atob(validateBase64(String(value || "")));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Generation diagnostics are machine-local, like conversation references.
 * @param {PersistedHole} hole
 */
export function withoutGenerationDiagnostics(hole) {
  if (!Array.isArray(hole.nodes)) return hole;
  const nodes = hole.nodes.map((node) => {
    if (!node?.extensions || !Object.hasOwn(node.extensions, "generation")) return node;
    const extensions = { ...node.extensions };
    delete extensions.generation;
    return { ...node, extensions };
  });
  return nodes.some((node, index) => node !== hole.nodes[index]) ? { ...hole, nodes } : hole;
}
