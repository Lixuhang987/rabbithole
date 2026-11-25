import fs from "node:fs/promises";
import path from "node:path";
import { MAX_ASSET_BYTES } from "../../core/assets.js";
import {
  MAX_DOCUMENT_IMPORT_IMAGE_BYTES, MAX_DOCUMENT_IMPORT_IMAGES,
  hasLocalImageSignature, importedDocumentImageName, localImageMimeType,
} from "../../core/document-image-path.js";
import { BridgeError } from "./errors.js";

export const MAX_IMPORT_REQUEST_BYTES = 4 * Math.ceil(MAX_DOCUMENT_IMPORT_IMAGE_BYTES / 3) + 16 * 1024;
const IMPORT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const EXTENSIONS = new Set(["png", "jpeg", "webp"]);

function importImages(body) {
  const { importId, images } = body ?? {};
  if (typeof importId !== "string" || !IMPORT_ID.test(importId) || !Array.isArray(images) || !images.length) {
    throw new BridgeError("Invalid document image import.", "invalid_image_import");
  }
  if (images.length > MAX_DOCUMENT_IMPORT_IMAGES) {
    throw new BridgeError("Too many images in this import (max 100).", "image_import_too_large", 413);
  }
  let totalBytes = 0;
  const files = images.map((image, index) => {
    const { extension, data } = image ?? {};
    if (!EXTENSIONS.has(extension) || typeof data !== "string") {
      throw new BridgeError("Invalid image format or data.", "invalid_image_import");
    }
    if (data.length > 4 * Math.ceil(MAX_ASSET_BYTES / 3)) {
      throw new BridgeError("An image exceeds the 20 MiB limit.", "image_import_too_large", 413);
    }
    const name = importedDocumentImageName(index, extension);
    const bytes = Buffer.from(data, "base64");
    totalBytes += bytes.byteLength;
    if (bytes.byteLength > MAX_ASSET_BYTES || totalBytes > MAX_DOCUMENT_IMPORT_IMAGE_BYTES) {
      throw new BridgeError("Image import exceeds the size limit (20 MiB per image, 48 MiB total).", "image_import_too_large", 413);
    }
    if (!hasLocalImageSignature(bytes, localImageMimeType(name)) || bytes.toString("base64") !== data) {
      throw new BridgeError("Invalid image data for the requested format.", "invalid_image_import");
    }
    return { name, bytes };
  });
  return { importId, files };
}

export async function saveDocumentImageImport(directory, body) {
  const { importId, files } = importImages(body);
  let destination;
  let created = false;
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const imports = path.join(await fs.realpath(directory), "imports");
    await fs.mkdir(imports, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error; });
    if (!(await fs.lstat(imports)).isDirectory()) {
      throw new BridgeError("The image imports directory must be a real directory, not a symbolic link.", "image_import_write_failed", 500);
    }
    destination = path.join(imports, importId);
    await fs.mkdir(destination, { mode: 0o700 });
    created = true;
    for (const { name, bytes } of files) {
      await fs.writeFile(path.join(destination, name), bytes, { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    if (created) await fs.rm(destination, { recursive: true, force: true }).catch(() => {});
    if (error instanceof BridgeError) throw error;
    if (error.code === "EEXIST" && !created) throw new BridgeError("This image import already exists. Choose the file again.", "image_import_exists", 409);
    throw new BridgeError("Could not save images to the Bridge image directory.", "image_import_write_failed", 500);
  }
  return { saved: files.length };
}
