import { fileURLToPath } from "node:url";
import { documentImageDirectory } from "../../shared/document-images.js";

export const DOCUMENT_IMAGE_SERVER = "rabbithole_document_images";
export const DOCUMENT_IMAGE_TOOL = "read_image";

export function documentImageCommand(env) {
  return [process.execPath, fileURLToPath(new URL("./document-image-mcp.js", import.meta.url)), documentImageDirectory(env)];
}

export function documentImageInstructions(modelImages) {
  const access = modelImages
    ? "Use read_image with the exact path when a figure is relevant. If you embed the figure in your answer, reuse that same Markdown image path."
    : "The selected model cannot view these images; say so if a figure is relevant.";
  return `\n\nLocal document images use Markdown paths under /docs/. ${access} Continue from the available text when a figure cannot be viewed, and never claim to have seen a figure unless its image was successfully provided.`;
}
