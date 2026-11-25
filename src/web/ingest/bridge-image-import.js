import { DOCUMENT_IMAGE_IMPORT_ROUTE } from "../../core/document-image-path.js";
import { binaryToBase64 } from "../../core/portable-projection.js";
import { bridgeRootUrl } from "../provider/bridge-catalog.js";
import { addressSpaceHint, addressSpaceOf } from "../provider/network.js";
import { loadSettings } from "../settings/settings.js";

/** @param {Awaited<ReturnType<typeof import('./local-document.js').parseLocalDocument>>} draft @param {AbortSignal} signal */
export async function saveImportedImages(draft, signal) {
  const { base_url, token } = loadSettings();
  const url = `${bridgeRootUrl(base_url)}${DOCUMENT_IMAGE_IMPORT_ROUTE}`;
  if (!token || addressSpaceOf(url) !== "loopback") throw new Error("Connect to a local Rabbithole Bridge to save images.");
  const images = await Promise.all(draft.images.map(async ({ extension, bytes }) => ({ extension, data: await binaryToBase64(bytes) })));
  signal.throwIfAborted();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ importId: draft.importId, images }),
      redirect: "error",
      signal,
      ...addressSpaceHint(url),
    });
  } catch {
    throw new Error("Could not reach the local Bridge to save images. Check the connection and import again.");
  }
  if (response.status === 404) throw new Error("The local Bridge does not support saving import images. Restart Bridge and import again.");
  const payload = await response.json().catch(() => null);
  if (!response.ok || payload?.saved !== images.length) {
    throw new Error(payload?.error?.message || `The local Bridge could not save the images (HTTP ${response.status}).`);
  }
}
