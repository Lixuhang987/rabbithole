export const DOCUMENT_IMAGE_PREFIX = "/docs/";
export const DOCUMENT_IMAGE_TOOL = "read_image";
export const DOCUMENT_IMAGE_IMPORT_ROUTE = "/bridge/document-images";
export const MAX_DOCUMENT_IMPORT_IMAGES = 100;
export const MAX_DOCUMENT_IMPORT_IMAGE_BYTES = 48 * 1024 * 1024;
const types = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["webp", "image/webp"],
]);

/** @param {number} index @param {string} extension */
export function importedDocumentImageName(index, extension) {
  return `figure-${index + 1}.${extension}`;
}

/** @param {unknown} value */
export function isDocumentImagePath(value) {
  return typeof value === "string" && value.startsWith(DOCUMENT_IMAGE_PREFIX);
}

/** @param {string} value */
export function isDocumentImageHref(value) {
  if (isDocumentImagePath(value)) return true;
  const base = "https://rabbithole-local.invalid";
  try {
    const url = new URL(value, base);
    return url.origin === base && isDocumentImagePath(decodeURI(url.pathname));
  } catch { return false; }
}

/** @param {string} name */
export function localImageMimeType(name) {
  const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1];
  return extension && types.get(extension.toLowerCase());
}

/** @param {Uint8Array} bytes @param {string} mimeType */
export function hasLocalImageSignature(bytes, mimeType) {
  /** @param {number} offset @param {string} label */
  const asciiAt = (offset, label) => [...label].every((letter, index) => bytes[offset + index] === letter.charCodeAt(0));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mimeType === "image/png") {
    const signature = [137, 80, 78, 71, 13, 10, 26, 10];
    if (bytes.length < 45 || !signature.every((byte, index) => bytes[index] === byte) || !asciiAt(12, "IHDR")
      || view.getUint32(8) !== 13 || !view.getUint32(16) || !view.getUint32(20)) return false;
    let hasPixels = false;
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const size = view.getUint32(offset);
      const end = offset + size + 12;
      if (end > bytes.length) return false;
      if (size && asciiAt(offset + 4, "IDAT")) hasPixels = true;
      if (asciiAt(offset + 4, "IEND")) return hasPixels && size === 0 && end === bytes.length;
      offset = end;
    }
  }
  if (mimeType === "image/jpeg") {
    if (bytes.length < 16 || view.getUint16(0) !== 0xffd8 || view.getUint16(bytes.length - 2) !== 0xffd9) return false;
    let hasFrame = false;
    for (let offset = 2; offset + 4 <= bytes.length;) {
      if (bytes[offset++] !== 255) return false;
      while (bytes[offset] === 255) offset += 1;
      const marker = bytes[offset++] ?? 0;
      if (offset + 2 > bytes.length) return false;
      const size = view.getUint16(offset);
      if (size < 2 || offset + size >= bytes.length - 2) return false;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        hasFrame = size >= 8 && view.getUint16(offset + 3) > 0 && view.getUint16(offset + 5) > 0;
      }
      if (marker === 0xda) return hasFrame && size >= 6;
      offset += size;
    }
  }
  if (mimeType === "image/webp") {
    if (bytes.length < 20 || !asciiAt(0, "RIFF") || !asciiAt(8, "WEBP") || view.getUint32(4, true) !== bytes.length - 8) return false;
    let hasPixels = false;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const size = view.getUint32(offset + 4, true);
      if ((asciiAt(offset, "VP8 ") && size >= 10) || (asciiAt(offset, "VP8L") && size >= 5) || (asciiAt(offset, "ANMF") && size > 16)) hasPixels = true;
      offset += 8 + size + (size % 2);
    }
    return hasPixels && offset === bytes.length;
  }
  return false;
}
