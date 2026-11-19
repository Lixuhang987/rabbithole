import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_ASSET_BYTES } from "../../core/assets.js";
import { DOCUMENT_IMAGE_PREFIX, hasLocalImageSignature, isDocumentImagePath, localImageMimeType } from "../../core/document-image-path.js";
import { bridgeDirectory } from "../bridge/token.js";

export function documentImageDirectory(env = process.env) {
  return path.resolve(env.RABBITHOLE_IMAGE_DIR || path.join(bridgeDirectory(env), "images"));
}

function imageSegments(source) {
  if (!isDocumentImagePath(source)) throw new Error(`Image paths must start with ${DOCUMENT_IMAGE_PREFIX}.`);
  if (source.length > 4096 || /[?#]/.test(source)) throw new Error("Invalid local image path.");
  let segments;
  try { segments = source.slice(DOCUMENT_IMAGE_PREFIX.length).split("/").map(decodeURIComponent); }
  catch { throw new Error("Invalid local image path encoding."); }
  if (segments.some((segment) => !segment || segment.startsWith(".") || /[\\/\x00-\x1f\x7f:]/.test(segment))) {
    throw new Error("Image path is outside the fixed directory or uses an invalid name.");
  }
  return segments;
}

export function containsLocalPath(root, target) {
  const relative = path.relative(root, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export async function readDocumentImage(directory, source) {
  const segments = imageSegments(source);
  const mimeType = localImageMimeType(segments.at(-1));
  if (!mimeType) throw new Error("Unsupported image format. Use PNG, JPEG, or WebP.");
  let file;
  try {
    const root = await fs.realpath(directory);
    const target = await fs.realpath(path.join(root, ...segments));
    if (!containsLocalPath(root, target)) {
      throw new Error("Image resolves outside the fixed directory.");
    }
    file = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    const verified = await fs.realpath(target);
    if (!containsLocalPath(root, verified)) throw new Error("Image path changed or resolves outside the fixed directory.");
    const current = await fs.stat(verified);
    if (stat.ino !== current.ino || stat.dev !== current.dev) throw new Error("Image path changed during the read. Try again.");
    if (!stat.isFile()) throw new Error("Image is not a regular file.");
    if (stat.size > MAX_ASSET_BYTES) throw new Error("Image exceeds the 20 MiB size limit.");
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const updated = await file.stat();
    if (bytesRead !== bytes.length || updated.size !== stat.size || updated.mtimeMs !== stat.mtimeMs) {
      throw new Error("Image changed during the read. Try again.");
    }
    if (!hasLocalImageSignature(bytes, mimeType)) throw new Error("Invalid image data for the file extension.");
    return { bytes, mimeType };
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw new Error("Image not found in the fixed directory.");
    if (error.code) throw new Error("Image cannot be read from the fixed directory.");
    throw error;
  } finally {
    await file?.close();
  }
}

export async function copyDocumentImages(directory, webRoot) {
  async function copy(segments) {
    const entries = await fs.readdir(path.join(directory, ...segments), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = [...segments, entry.name];
      if (entry.isDirectory()) await copy(child);
      if (!entry.isFile() || !localImageMimeType(entry.name)) continue;
      const source = DOCUMENT_IMAGE_PREFIX + child.map(encodeURIComponent).join("/");
      const { bytes } = await readDocumentImage(directory, source);
      const target = path.join(webRoot, DOCUMENT_IMAGE_PREFIX, ...child);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes);
    }
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await copy([]);
}
