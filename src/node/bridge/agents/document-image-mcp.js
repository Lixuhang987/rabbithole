import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readDocumentImage } from "../../shared/document-images.js";
import { DOCUMENT_IMAGE_TOOL } from "./document-image-tool.js";

const [directory] = process.argv.slice(2);
if (!directory) throw new Error("A fixed document image directory is required.");
const server = new McpServer({ name: "rabbithole_document_images", version: "1.0.0" });
server.registerTool(DOCUMENT_IMAGE_TOOL, {
  description: "Read a local PNG, JPEG, or WebP referenced in the article. Pass its exact /docs/ Markdown image path. Returns the image itself.",
  inputSchema: { path: z.string().describe("The article's exact /docs/ image path.") },
}, async ({ path }) => {
  try {
    const { bytes, mimeType } = await readDocumentImage(directory, path);
    return { content: [{ type: "text", text: `Local image source: ${path}` }, { type: "image", mimeType, data: bytes.toString("base64") }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
});
await server.connect(new StdioServerTransport());
