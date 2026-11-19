import { LEARN } from "./answering-v1.js";
import { normalizePromptText } from "./authoring-v1.js";

const EXPLAINER_SYSTEM_PROMPT_V1 = [
  LEARN,
].join("\n");

/** @param {{question?: unknown}} [options] */
export function buildExplainerInput({ question = "" } = {}) {
  return { instructions: EXPLAINER_SYSTEM_PROMPT_V1, text: [
        "Question:",
        normalizePromptText(question) || "(empty)",
        "",
        "Write the root Rabbithole document.",
      ].join("\n"), images: [] };
}
