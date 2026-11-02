import { escapeHtml } from "../../core/utils.js";
import { fetchBridgeConfig, saveBridgeConfig } from "../provider/bridge-catalog.js";
import { loadSettings, subscribeSettings } from "./settings.js";

export function mountIntegrationSettings(host, { beforeRestart = async () => {} } = {}) {
  let disposed = false;
  let enabled = false;
  let loaded = false;
  let saving = false;
  let notice = "Loading bridge settings…";
  let request = 0;

  function render() {
    if (disposed) return;
    host.innerHTML = `<div class="settings-section"><label class="settings-row" for="haiku-rag-enabled">
      <span class="switch-copy"><strong id="haiku-rag-label">haiku.rag knowledge base</strong><small>Search and cite your ingested documents when answering.</small></span>
      <span class="switch"><input id="haiku-rag-enabled" type="checkbox" role="switch" aria-labelledby="haiku-rag-label" ${enabled ? "checked" : ""} ${!loaded || saving ? "disabled" : ""}><span class="switch-track"></span></span>
      </label><p class="field-hint">Applies to this bridge. Finish active answers before switching; saving restarts the bridge.</p>
      <p class="field-hint" role="status">${escapeHtml(notice)}</p></div>`;
    const toggle = /** @type {HTMLInputElement | null} */ (host.querySelector("#haiku-rag-enabled"));
    toggle?.addEventListener("change", async () => {
      const previous = enabled;
      enabled = toggle.checked;
      saving = true;
      notice = "Saving and restarting bridge…";
      render();
      const settings = loadSettings();
      try {
        await beforeRestart();
        await saveBridgeConfig(settings.base_url, settings.token, { haiku_rag: { enabled } });
        notice = "Saved. Future answers use this setting.";
      } catch (error) {
        enabled = previous;
        notice = error.message;
        // Re-read persisted state if the save succeeded but reconnection failed.
        try { enabled = (await fetchBridgeConfig(settings.base_url, settings.token)).haiku_rag.enabled; } catch {}
      } finally {
        saving = false;
        render();
      }
    });
  }

  async function load() {
    if (saving) return;
    const current = ++request;
    const settings = loadSettings();
    loaded = false;
    notice = settings.token ? "Loading bridge settings…" : "Connect your bridge in Model settings first.";
    render();
    if (!settings.token) return;
    try {
      const config = await fetchBridgeConfig(settings.base_url, settings.token);
      if (disposed || current !== request) return;
      enabled = config.haiku_rag.enabled;
      loaded = true;
      notice = "";
    } catch (error) {
      if (disposed || current !== request) return;
      notice = error.message;
    }
    render();
  }

  const unsubscribe = subscribeSettings(() => { void load(); });
  void load();
  return () => { disposed = true; request++; unsubscribe(); };
}
