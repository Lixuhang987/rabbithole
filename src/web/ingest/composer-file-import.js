/** @param {{input: HTMLTextAreaElement, status: (message: string, kind?: string) => void}} options */
export function wireComposerFileImport({ input, status }) {
  const panel = document.getElementById("composer-file-import");
  const picker = /** @type {HTMLInputElement} */ (document.getElementById("composer-local-file"));
  const open = /** @type {HTMLButtonElement} */ (document.getElementById("composer-pick-file"));
  const primary = /** @type {HTMLButtonElement} */ (document.getElementById("composer-primary"));
  const choice = document.getElementById("composer-import-choice");
  const detail = document.getElementById("composer-import-detail");
  /** @type {AbortController | null} */
  let active = null;
  /** @typedef {Awaited<ReturnType<typeof import('./local-document.js').parseLocalDocument>>} ImportDraft */
  /** @type {ImportDraft | null} */
  let pending = null;
  /** @type {string[]} */
  let appliedWarnings = [];

  function refresh() {
    choice.hidden = !pending;
    open.disabled = !!(active || pending);
    primary.disabled = !!(active || pending);
    input.readOnly = !!active;
    const warnings = [...new Set(appliedWarnings)];
    detail.textContent = warnings.join(" ");
    detail.hidden = !warnings.length;
  }

  /** @param {ImportDraft} draft @param {boolean} append @param {AbortSignal} signal */
  async function applyDraft(draft, append, signal) {
    if (draft.images.length) {
      status("Saving extracted images to the local Bridge…", "busy");
      const { saveImportedImages } = await import("./bridge-image-import.js");
      await saveImportedImages(draft, signal);
    }
    signal.throwIfAborted();
    input.value = append && input.value.trim() ? `${input.value.trimEnd()}\n\n${draft.markdown}` : draft.markdown;
    appliedWarnings = append ? [...appliedWarnings, ...draft.warnings] : draft.warnings;
    status("");
    input.dispatchEvent(new Event("input"));
    input.focus();
  }

  /** @param {(signal: AbortSignal) => Promise<void>} action */
  async function runImport(action) {
    const controller = new AbortController();
    active = controller;
    refresh();
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) status(`Import failed. ${error.message}`, "error");
    } finally {
      if (active === controller) { active = null; refresh(); }
    }
  }

  function applyPending(append) {
    if (active || !pending) return;
    const draft = pending;
    pending = null;
    void runImport((signal) => applyDraft(draft, append, signal));
  }

  open.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (!file || panel.hidden || active || pending) return;
    void runImport(async (signal) => {
      status(`Reading ${file.name} locally…`, "busy");
      const { parseLocalDocument } = await import("./local-document.js");
      const draft = await parseLocalDocument(file, { signal, onPage(number, total) {
        status(`Reading ${file.name} locally · page ${number} of ${total}…`, "busy");
      } });
      signal.throwIfAborted();
      if (input.value.trim()) {
        pending = draft;
        status(`How should ${file.name} be added to this draft?`);
        refresh();
        document.getElementById("composer-import-append").focus();
      } else await applyDraft(draft, false, signal);
    });
  });
  document.getElementById("composer-import-append").addEventListener("click", () => applyPending(true));
  document.getElementById("composer-import-replace").addEventListener("click", () => applyPending(false));
  document.getElementById("composer-import-cancel").addEventListener("click", () => {
    pending = null;
    status("");
    refresh();
    input.focus();
  });
  return {
    show(visible) { panel.hidden = !visible; },
    blocked: () => !!(active || pending),
    clear() {
      active?.abort();
      active = null;
      pending = null;
      appliedWarnings = [];
      picker.value = "";
      refresh();
    },
  };
}
