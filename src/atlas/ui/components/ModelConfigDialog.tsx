import { RefreshCw, RotateCcw, SlidersHorizontal, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import { type AtlasModelConfig, defaultAtlasModelConfig } from "../../core/schema.js";
import { type BackendCatalogEntry, ModelChoiceField } from "./ModelChoiceField.js";

const FALLBACK_BACKENDS: BackendCatalogEntry[] = [
  { id: "antigravity", label: "Antigravity", state: "unavailable", models: [] },
  { id: "codex", label: "Codex", state: "unavailable", models: [] },
  { id: "claude", label: "Claude Code", state: "unavailable", models: [] },
  { id: "opencode", label: "OpenCode", state: "unavailable", models: [] },
  { id: "copilot", label: "GitHub Copilot CLI", state: "unavailable", models: [] },
];

export interface ModelConfigDialogProps {
  open: boolean;
  initialConfig: AtlasModelConfig | null;
  onClose: () => void;
  onSaved: (config: AtlasModelConfig) => void;
}

export function ModelConfigDialog({ open, initialConfig, onClose, onSaved }: ModelConfigDialogProps) {
  const [backends, setBackends] = useState<BackendCatalogEntry[]>(FALLBACK_BACKENDS);
  const [draft, setDraft] = useState<AtlasModelConfig>(initialConfig ?? defaultAtlasModelConfig());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadCatalog = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`/api/atlas/models${forceRefresh ? "?refresh=1" : ""}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as {
        backends?: BackendCatalogEntry[];
        config?: AtlasModelConfig;
      };
      if (Array.isArray(json.backends) && json.backends.length > 0) {
        setBackends(json.backends);
      }
      if (json.config) {
        setDraft(json.config);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载模型目录失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    if (initialConfig) setDraft(initialConfig);
    void loadCatalog(false);
  }, [open, initialConfig, loadCatalog]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const resp = await fetch("/api/atlas/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { config?: AtlasModelConfig };
      onSaved(json.config ?? draft);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模型配置失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          onClick={onClose}
          className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/70 p-4 backdrop-blur-xs"
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-labelledby="atlas-model-config-title"
            initial={{ opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[86vh] w-full max-w-[600px] flex-col overflow-hidden rounded-2xl border border-line bg-bar shadow-xl"
          >
            {/* Header */}
            <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-3.5">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-accent" />
                <h2 id="atlas-model-config-title" className="m-0 text-sm font-semibold text-ink-bold">
                  Atlas 分层模型配置
                </h2>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadCatalog(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink transition-colors hover:border-line-focus hover:text-ink-bold disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
                  刷新目录
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="关闭模型配置"
                  className="flex h-7 w-7 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </header>

            {/* Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-5">
              {error && (
                <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
                  {error}
                </div>
              )}

              <ModelChoiceField
                idPrefix="atlas-strong"
                title="主题大陆模型（Strong）"
                description="用于主题大陆划分与横向机理边（Pass 2A）、大陆综合文档生成/演进以及提示词调整大陆。"
                backends={backends}
                value={draft.strong}
                loading={loading}
                onChange={(strong) => setDraft((prev) => ({ ...prev, strong }))}
              />

              <ModelChoiceField
                idPrefix="atlas-fast"
                title="底层解析模型（Fast）"
                description="用于脉络蒸馏（Pass 1）、概念实体提纯（Pass 1.5）、子岛因果主线（Pass 2B）、Frontier 简报（Pass 2C）与反馈反思。"
                backends={backends}
                value={draft.fast}
                loading={loading}
                onChange={(fast) => setDraft((prev) => ({ ...prev, fast }))}
              />
            </div>

            {/* Footer */}
            <footer className="flex items-center justify-between gap-2 border-t border-line bg-surface-head/60 px-5 py-3">
              <button
                type="button"
                onClick={() => setDraft(defaultAtlasModelConfig())}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink transition-colors hover:border-line-focus hover:text-ink-bold"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                恢复默认
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink transition-colors hover:border-line-focus hover:text-ink-bold"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="rounded-lg bg-accent px-3.5 py-1.5 text-xs font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-60"
                >
                  {saving ? "保存中…" : "保存配置"}
                </button>
              </div>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
