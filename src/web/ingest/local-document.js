import { zipSync } from "fflate";
import { MAX_ASSET_BYTES } from "../../core/assets.js";
import { DOCUMENT_IMAGE_PREFIX } from "../../core/document-image-path.js";
import { parseOfficeDocument } from "./office-document.js";

const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
const MAX_TEXT_LENGTH = 500_000;
const MAX_IMAGES = 100;
const MAX_IMAGES_BYTES = 48 * 1024 * 1024;

/** @param {string} value */
function literalMarkdown(value) {
  return value.trim().replace(/[\\`*_{}\[\]<>~$|&]/g, "\\$&")
    .replace(/^(\d+)([.)])(?=\s)/gm, "$1\\$2").replace(/^[#+-](?=\s|$)/gm, "\\$&");
}

/** @param {File} file @param {{signal: AbortSignal}} options */
export async function parseLocalDocument(file, { signal }) {
  const format = /\.(pdf|docx|pptx)$/i.exec(file.name)?.[1]?.toLowerCase();
  if (!format) throw new Error("Choose a PDF, DOCX, or PPTX file.");
  if (file.size > MAX_SOURCE_BYTES) throw new RangeError("The document exceeds the 48 MiB file size limit.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  const folder = `imports/${crypto.randomUUID()}`;
  /** @type {{name: string, bytes: Uint8Array}[]} */
  const images = [];
  const warnings = new Set();
  let imageBytes = 0;
  const output = {
    escapeText: literalMarkdown,
    /** @param {string} message */
    warn: (message) => warnings.add(message),
    /** @param {Uint8Array} data @param {string} extension @param {string} caption */
    image(data, extension, caption) {
      if (data.byteLength > MAX_ASSET_BYTES || imageBytes + data.byteLength > MAX_IMAGES_BYTES || images.length >= MAX_IMAGES) {
        throw new RangeError("Extracted images exceed the import limits (100 files, 20 MiB each, 48 MiB total).");
      }
      imageBytes += data.byteLength;
      const name = `${folder}/figure-${images.length + 1}.${extension}`;
      images.push({ name, bytes: data });
      return `![${literalMarkdown(caption)}](${DOCUMENT_IMAGE_PREFIX}${name})`;
    },
  };
  const body = format === "pdf"
    ? await (await import("./pdf-document.js")).parsePdfDocument(bytes, output, signal)
    : parseOfficeDocument(bytes, format, output);
  signal.throwIfAborted();
  if (!body.trim()) throw new Error(`No readable text or images were found. ${[...warnings].join(" ")}`.trim());
  if (body.length > MAX_TEXT_LENGTH) throw new RangeError("Extracted text exceeds the 500,000-character import limit.");
  const title = literalMarkdown(file.name.replace(/\.[^.]+$/, "").replace(/\s+/g, " ")) || "Imported document";
  return { markdown: `# ${title}\n\n${body}`, warnings: [...warnings], images };
}

/** @param {{name: string, bytes: Uint8Array}[]} images */
export function fitsDocumentImageArchive(images) {
  return images.length <= MAX_IMAGES && images.reduce((total, image) => total + image.bytes.byteLength, 0) <= MAX_IMAGES_BYTES;
}

/** @param {{name: string, bytes: Uint8Array}[]} images */
export function archiveDocumentImages(images) {
  if (!fitsDocumentImageArchive(images)) throw new RangeError("The draft's images exceed the ZIP limits.");
  const zip = zipSync(Object.fromEntries(images.map(({ name, bytes }) => [name, bytes])), { level: 0 });
  return new Blob([zip], { type: "application/zip" });
}
