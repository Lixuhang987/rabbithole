import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { AtlasModelRoleConfig, BridgeBackendName } from "../../core/schema.js";

export interface ModelCatalogItem {
  id: string;
  name: string;
  reasoning: {
    default: string;
    options: string[];
  };
}

export interface BackendCatalogEntry {
  id: BridgeBackendName;
  label: string;
  state: "ready" | "unavailable";
  detail?: string;
  models: ModelCatalogItem[];
}

const REASONING_LABELS: Record<string, string> = {
  default: "Default",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

function formatReasoningLabel(value: string): string {
  return REASONING_LABELS[value.toLowerCase()] ?? value;
}

export interface ModelChoiceFieldProps {
  idPrefix: string;
  title: string;
  description: string;
  backends: BackendCatalogEntry[];
  value: AtlasModelRoleConfig;
  loading?: boolean;
  onChange: (next: AtlasModelRoleConfig) => void;
}

/**
 * Reusable React model-selection control mirroring Rabbithole's model-settings UX:
 * Backend selector pills -> Searchable Model Combobox -> Reasoning effort segmented group.
 * Intentionally decoupled from Atlas domain logic so it can be reused across future React views.
 */
export function ModelChoiceField({
  idPrefix,
  title,
  description,
  backends,
  value,
  loading = false,
  onChange,
}: ModelChoiceFieldProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const activeBackendId: BridgeBackendName = value.backend ?? backends[0]?.id ?? "antigravity";
  const activeBackend = backends.find((b) => b.id === activeBackendId) ?? null;
  const models = activeBackend?.models ?? [];

  const selectedModel = useMemo(
    () => models.find((m) => m.id === value.model) ?? null,
    [models, value.model],
  );

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter((m) => `${m.name} ${m.id}`.toLowerCase().includes(q));
  }, [models, query]);

  const reasoningOptions = selectedModel?.reasoning.options ?? ["default", "low", "medium", "high", "xhigh"];
  const activeReasoning =
    value.reasoning && reasoningOptions.includes(value.reasoning)
      ? value.reasoning
      : (selectedModel?.reasoning.default ?? value.reasoning ?? "default");

  const handleSelectBackend = (backendId: BridgeBackendName) => {
    if (backendId === activeBackendId) return;
    const target = backends.find((b) => b.id === backendId);
    const firstModel = target?.models[0];
    onChange({
      backend: backendId,
      model: firstModel?.id ?? "",
      reasoning: firstModel?.reasoning.default ?? "default",
    });
  };

  const handleSelectModel = (model: ModelCatalogItem) => {
    const nextReasoning =
      value.reasoning && model.reasoning.options.includes(value.reasoning)
        ? value.reasoning
        : model.reasoning.default;
    onChange({
      backend: activeBackendId,
      model: model.id,
      reasoning: nextReasoning,
    });
    setOpen(false);
    setQuery("");
  };

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="m-0 text-[13.5px] font-semibold text-ink-bold">{title}</h3>
        <p className="m-0 text-xs leading-relaxed text-ink-dim">{description}</p>
      </div>

      {/* Backend Selector */}
      <div className="flex flex-col gap-1.5">
        <span
          id={`${idPrefix}-backend-label`}
          className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim"
        >
          Backend
        </span>
        <fieldset
          aria-labelledby={`${idPrefix}-backend-label`}
          className="m-0 flex flex-wrap gap-1.5 border-0 p-0"
        >
          {backends.map((b) => {
            const pressed = b.id === activeBackendId;
            return (
              <button
                key={b.id}
                type="button"
                aria-pressed={pressed}
                onClick={() => handleSelectBackend(b.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  pressed
                    ? "border-accent bg-hl text-ink-bold"
                    : "border-line bg-surface-head text-ink hover:border-line-focus hover:text-ink-bold"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    b.state === "ready" ? "bg-success" : "bg-ink-faint"
                  }`}
                />
                <span>{b.label}</span>
              </button>
            );
          })}
        </fieldset>
      </div>

      {/* Model Combobox */}
      <div className="flex flex-col gap-1.5">
        <span
          id={`${idPrefix}-model-label`}
          className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim"
        >
          Model
        </span>
        {models.length > 0 ? (
          <Popover.Root open={open} onOpenChange={setOpen}>
            <Popover.Trigger asChild>
              <button
                type="button"
                aria-labelledby={`${idPrefix}-model-label`}
                className="flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-line bg-canvas px-3 text-left text-xs text-ink-bold transition-colors hover:border-line-focus focus:border-line-focus focus:outline-none focus:ring-2 focus:ring-hl"
              >
                <span className="truncate">
                  {selectedModel ? `${selectedModel.name} (${selectedModel.id})` : value.model || "选择模型…"}
                </span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
              </button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content
                align="start"
                sideOffset={6}
                className="z-50 w-[var(--radix-popover-trigger-width)] overflow-hidden rounded-xl border border-line bg-surface shadow-lg"
              >
                <div className="flex items-center gap-2 border-b border-line bg-surface-head px-2.5 py-2">
                  <Search className="h-3.5 w-3.5 shrink-0 text-ink-faint" />
                  <input
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索模型名称或 ID…"
                    className="w-full bg-transparent text-xs text-ink-bold placeholder:text-ink-faint focus:outline-none"
                  />
                </div>
                <div className="max-h-56 overflow-y-auto p-1">
                  {filteredModels.length === 0 ? (
                    <div className="px-3 py-4 text-center text-xs text-ink-dim">未找到匹配模型</div>
                  ) : (
                    filteredModels.map((m) => {
                      const isSelected = m.id === value.model;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => handleSelectModel(m)}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                            isSelected
                              ? "bg-hl font-medium text-ink-bold"
                              : "text-ink hover:bg-surface-head hover:text-ink-bold"
                          }`}
                        >
                          <span className="min-w-0 truncate">
                            <span className="block truncate">{m.name}</span>
                            <span className="block truncate font-mono text-[10.5px] text-ink-dim">
                              {m.id}
                            </span>
                          </span>
                          {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                        </button>
                      );
                    })
                  )}
                </div>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        ) : (
          <div className="flex flex-col gap-1">
            <input
              type="text"
              aria-labelledby={`${idPrefix}-model-label`}
              value={value.model ?? ""}
              onChange={(e) => onChange({ ...value, backend: activeBackendId, model: e.target.value })}
              placeholder={loading ? "正在读取本地模型目录…" : "手动输入模型 ID，如 gemini-4-neon"}
              className="h-9 w-full rounded-lg border border-line bg-canvas px-3 font-mono text-xs text-ink-bold placeholder:text-ink-faint focus:border-line-focus focus:outline-none focus:ring-2 focus:ring-hl"
            />
            {activeBackend && activeBackend.state === "unavailable" && (
              <span className="text-[11px] text-ink-dim">
                {activeBackend.label} 当前不可用{activeBackend.detail ? `：${activeBackend.detail}` : ""}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Reasoning Effort Segmented Choice */}
      <div className="flex flex-col gap-1.5">
        <span
          id={`${idPrefix}-reasoning-label`}
          className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim"
        >
          Reasoning
        </span>
        <fieldset
          aria-labelledby={`${idPrefix}-reasoning-label`}
          className="m-0 flex flex-wrap gap-1.5 border-0 p-0"
        >
          {reasoningOptions.map((opt) => {
            const pressed = opt === activeReasoning;
            return (
              <button
                key={opt}
                type="button"
                aria-pressed={pressed}
                onClick={() => onChange({ ...value, backend: activeBackendId, reasoning: opt })}
                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                  pressed
                    ? "border-accent bg-hl text-ink-bold"
                    : "border-line bg-surface-head text-ink hover:border-line-focus hover:text-ink-bold"
                }`}
              >
                {formatReasoningLabel(opt)}
              </button>
            );
          })}
        </fieldset>
      </div>
    </section>
  );
}
