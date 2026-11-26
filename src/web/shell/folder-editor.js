import { openDialog } from "../../ui/primitives/dialog.js";

/** @param {{trigger: HTMLElement, folder?: import("../../core/contracts/store.js").FolderDetails, save: (input: import("../../core/contracts/store.js").FolderInput) => Promise<void>}} options */
export function openFolderEditor({ trigger, folder, save }) {
  const form = /** @type {HTMLFormElement} */ (document.getElementById("folder-editor"));
  const name = /** @type {HTMLInputElement} */ (document.getElementById("folder-editor-name"));
  const instructions = /** @type {HTMLTextAreaElement} */ (document.getElementById("folder-editor-instructions"));
  const directory = /** @type {HTMLInputElement} */ (document.getElementById("folder-editor-directory"));
  const submitButton = /** @type {HTMLButtonElement} */ (document.getElementById("folder-editor-save"));
  const cancel = document.getElementById("folder-editor-cancel");
  const status = document.getElementById("folder-editor-status");
  name.value = folder?.name || "";
  instructions.value = folder?.instructions || "";
  const originalInstructions = instructions.value;
  directory.value = folder?.directory || "";
  document.getElementById("folder-editor-location").hidden = !folder;
  document.getElementById("folder-editor-title").textContent = folder ? "Edit folder" : "New folder";
  submitButton.textContent = folder ? "Save folder" : "Create folder";
  submitButton.disabled = false;
  status.textContent = "";

  const dialog = openDialog({
    backdrop: document.getElementById("folder-editor-modal"),
    dialog: form,
    labelledby: "folder-editor-title",
    trigger,
    initialFocus: name,
    onClose: () => { form.onsubmit = null; cancel.onclick = null; },
  });
  cancel.onclick = () => dialog.close("cancel");
  form.onsubmit = async function submit(event) {
    event.preventDefault();
    if (submitButton.disabled) return;
    if (!name.value.trim()) {
      status.textContent = "Enter a folder name.";
      name.focus();
      return;
    }
    submitButton.disabled = true;
    status.textContent = "";
    try {
      await save({
        name: name.value,
        ...(instructions.value === originalInstructions ? {} : { instructions: instructions.value }),
      });
      dialog.close("submit");
    } catch (error) {
      if (form.onsubmit !== submit) return;
      status.textContent = error?.message || "Could not save the folder.";
    } finally {
      if (form.onsubmit === submit) submitButton.disabled = false;
    }
  };
}
