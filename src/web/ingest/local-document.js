import { MAX_ASSET_BYTES } from "../../core/assets.js";
import {
  DOCUMENT_IMAGE_PREFIX, MAX_DOCUMENT_IMPORT_IMAGE_BYTES, MAX_DOCUMENT_IMPORT_IMAGES, importedDocumentImageName,
} from "../../core/document-image-path.js";
import { parseWordDocument } from "./office-document.js";

const MAX_SOURCE_BYTES = 48 * 1024 * 1024;
const MAX_TEXT_LENGTH = 500_000;

/** @param {string} value */
function literalMarkdown(value) {
  return value.trim().replace(/[\\`*_{}\[\]<>~$|&]/g, "\\$&")
    .replace(/^(\d+)([.)])(?=\s)/gm, "$1\\$2").replace(/^[#+-](?=\s|$)/gm, "\\$&");
}

/** @param {File} file @param {{signal: AbortSignal, onPage?: (number: number, total: number) => void}} options */
export async function parseLocalDocument(file, { signal, onPage }) {
  const format = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  if (format && /^ppt[xm]?$/.test(format)) throw new Error("Export the PowerPoint presentation as a PDF, then import the PDF.");
  if (format !== "pdf" && format !== "docx") throw new Error("Choose a PDF or DOCX file.");
  if (file.size > MAX_SOURCE_BYTES) throw new RangeError("The document exceeds the 48 MiB file size limit.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  const importId = crypto.randomUUID();
  /** @type {{extension: string, bytes: Uint8Array}[]} */
  const images = [];
  const warnings = new Set();
  let imageBytes = 0;
  const output = {
    escapeText: literalMarkdown,
    /** @param {string} message */
    warn: (message) => warnings.add(message),
    /** @param {Uint8Array} data @param {string} extension @param {string} caption */
    image(data, extension, caption) {
      if (data.byteLength > MAX_ASSET_BYTES || imageBytes + data.byteLength > MAX_DOCUMENT_IMPORT_IMAGE_BYTES || images.length >= MAX_DOCUMENT_IMPORT_IMAGES) {
        throw new RangeError("Extracted images exceed the import limits (100 files, 20 MiB each, 48 MiB total).");
      }
      imageBytes += data.byteLength;
      const name = importedDocumentImageName(images.length, extension);
      images.push({ extension, bytes: data });
      return `![${literalMarkdown(caption)}](${DOCUMENT_IMAGE_PREFIX}imports/${importId}/${name})`;
    },
  };
  const body = format === "pdf"
    ? await (await import("./pdf-document.js")).parsePdfDocument(bytes, output, { signal, onPage })
    : parseWordDocument(bytes, output);
  signal.throwIfAborted();
  if (!body.trim()) throw new Error(`No readable text or images were found. ${[...warnings].join(" ")}`.trim());
  if (body.length > MAX_TEXT_LENGTH) throw new RangeError("Extracted text exceeds the 500,000-character import limit.");
  const title = literalMarkdown(file.name.replace(/\.[^.]+$/, "").replace(/\s+/g, " ")) || "Imported document";
  return { importId, markdown: `# ${title}\n\n${body}`, warnings: [...warnings], images };
}
