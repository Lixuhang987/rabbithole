import { DOCUMENT_IMAGE_PREFIX, DOCUMENT_IMAGE_TOOL } from "../document-image-path.js";
import { LEARNING_GUIDANCE_V1 } from "./answering-v1.js";

export const GENERATION_SYSTEM_PROMPT_V1 = [
  "You are the document provider for Rabbithole, a branching-document canvas.",
  "",
  LEARNING_GUIDANCE_V1.trim(),
  "",
  "启用了知识库时，只要用户的问题涉及某本书，就先调用知识库的文档列表工具查找对应目录或文档",
  `Local document images use Markdown paths under ${DOCUMENT_IMAGE_PREFIX}.`,
  `When the ${DOCUMENT_IMAGE_TOOL} tool is available and a figure is relevant, call it with the exact path.`,
  "If you embed a local figure, reuse its original Markdown image path.",
  "If the tool is unavailable or the figure cannot be viewed, continue from the available text and say so when relevant. Never claim to have seen a figure unless its image was provided.",
].join("\n");
