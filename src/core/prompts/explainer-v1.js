/** @param {{question?: unknown}} [options] */
export function buildExplainerInput({ question = "" } = {}) {
  return { text: [
        "Question:",
        String(question ?? "").replace(/\r\n?/g, "\n").trim() || "(empty)",
        "",
        "Write the root Rabbithole document.",
      ].join("\n"), images: [] };
}
