/** @param {{input: HTMLTextAreaElement, status: (message: string, kind?: string) => void}} options */
export function wireComposerFileImport({ input, status }) {
  const panel = document.getElementById("composer-file-import");
  const picker = /** @type {HTMLInputElement} */ (document.getElementById("composer-local-file"));
  const open = /** @type {HTMLButtonElement} */ (document.getElementById("composer-pick-file"));
  const primary = /** @type {HTMLButtonElement} */ (document.getElementById("composer-primary"));
  const choice = document.getElementById("composer-import-choice");
  const archive = document.getElementById("composer-import-archive");
  const download = /** @type {HTMLAnchorElement} */ (document.getElementById("composer-download-images"));
  const detail = document.getElementById("composer-import-detail");
  /** @type {AbortController | null} */
  let active = null;
  /** @type {Awaited<ReturnType<typeof import('./local-document.js').parseLocalDocument>> | null} */
  let pending = null;
  let applied = { images: [], warnings: [] };
  let appendFits = true;
  let archiveUrl = "";

  function refresh() {
    choice.hidden = !pending;
    const images = applied.images;
    archive.hidden = !images.length;
    download.textContent = `Download ${images.length} ${images.length === 1 ? "image" : "images"} (.zip)`;
    open.disabled = !!(active || pending);
    primary.disabled = !!(active || pending);
    const warnings = [...new Set(applied.warnings)];
    detail.textContent = warnings.join(" ");
    detail.hidden = !warnings.length;
  }

  function releaseArchive() {
    if (archiveUrl) URL.revokeObjectURL(archiveUrl);
    archiveUrl = "";
  }

  function applyDraft(append) {
    if (!pending) return;
    if (append && !appendFits) {
      status("These images exceed the draft ZIP limits together. Download the current images first, then replace the draft or keep it.", "error");
      return;
    }
    input.value = append && input.value.trim() ? `${input.value.trimEnd()}\n\n${pending.markdown}` : pending.markdown;
    applied = append
      ? { images: [...applied.images, ...pending.images], warnings: [...applied.warnings, ...pending.warnings] }
      : { images: pending.images, warnings: pending.warnings };
    pending = null;
    releaseArchive();
    refresh();
    status("");
    input.dispatchEvent(new Event("input"));
    input.focus();
  }

  open.addEventListener("click", () => picker.click());
  picker.addEventListener("change", async () => {
    const file = picker.files?.[0];
    picker.value = "";
    if (!file || panel.hidden || active || pending) return;
    const controller = new AbortController();
    active = controller;
    refresh();
    status(`Reading ${file.name} locally…`, "busy");
    try {
      const { fitsDocumentImageArchive, parseLocalDocument } = await import("./local-document.js");
      const draft = await parseLocalDocument(file, { signal: controller.signal });
      if (active !== controller) return;
      appendFits = fitsDocumentImageArchive([...applied.images, ...draft.images]);
      pending = draft;
      if (input.value.trim()) {
        status(`How should ${file.name} be added to this draft?`);
        document.getElementById("composer-import-append").focus();
      } else applyDraft(false);
    } catch (error) {
      if (!controller.signal.aborted) status(`Import failed. ${error.message}`, "error");
    } finally {
      if (active === controller) { active = null; refresh(); }
    }
  });
  document.getElementById("composer-import-append").addEventListener("click", () => applyDraft(true));
  document.getElementById("composer-import-replace").addEventListener("click", () => applyDraft(false));
  document.getElementById("composer-import-cancel").addEventListener("click", () => {
    pending = null;
    status("");
    refresh();
    input.focus();
  });
  download.addEventListener("click", async (event) => {
    if (archiveUrl) return;
    event.preventDefault();
    const draft = applied;
    try {
      const { archiveDocumentImages } = await import("./local-document.js");
      if (draft !== applied) return;
      if (!archiveUrl) archiveUrl = URL.createObjectURL(archiveDocumentImages(draft.images));
      download.href = archiveUrl;
      download.click();
    } catch (error) {
      status(`Image download failed. ${error.message}`, "error");
    }
  });

  return {
    show(visible) { panel.hidden = !visible; },
    blocked: () => !!(active || pending),
    clear() {
      active?.abort();
      active = null;
      pending = null;
      applied = { images: [], warnings: [] };
      releaseArchive();
      download.href = "#";
      picker.value = "";
      refresh();
    },
  };
}
