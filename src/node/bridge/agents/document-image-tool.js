import { fileURLToPath } from "node:url";
import { documentImageDirectory } from "../../shared/document-images.js";

export { DOCUMENT_IMAGE_TOOL } from "../../../core/document-image-path.js";
export const DOCUMENT_IMAGE_SERVER = "rabbithole_document_images";

export function documentImageCommand(env) {
  return [process.execPath, fileURLToPath(new URL("./document-image-mcp.js", import.meta.url)), documentImageDirectory(env)];
}
