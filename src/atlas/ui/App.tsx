import { Brain, GitFork, Moon, RefreshCw, Repeat, Search, Sparkles, Sun } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  type AtlasIndex,
  type AtlasManifest,
  type AtlasOverrides,
  type AtlasRules,
  type AtlasTerritory,
  emptyManifest,
  emptyOverrides,
  emptyRules,
  type FeedbackRecord,
  type FeedbackTargetKind,
  type LocalLinkBreadth,
} from "../core/schema.js";
import { FeedbackModal, RulesManagerModal } from "./FeedbackPanel.js";
import { InspectorDrawer } from "./InspectorDrawer.js";
import { type AtlasSelection, SemanticMap } from "./SemanticMap.js";

interface ApiPayload {
  index: AtlasIndex | null;
  manifest: AtlasManifest;
  rules: AtlasRules;
  overrides: AtlasOverrides;
  feedback: FeedbackRecord[];
  compileState: {
    running: boolean;
    progress: { phase: string; completed: number; total: number; message: string } | null;
    error: string | null;
  };
  rabbitholeUrl: string;
}

export function App() {
  const [data, setData] = useState<ApiPayload>({
    index: null,
    manifest: emptyManifest(),
    rules: emptyRules(),
    overrides: emptyOverrides(),
    feedback: [],
    compileState: { running: false, progress: null, error: null },
    rabbitholeUrl: "http://localhost:3000",
  });
  const [loading, setLoading] = useState(true);
  const [selection, setSelection] = useState<AtlasSelection>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showBridges, setShowBridges] = useState(true);
  const [showCausalSpine, setShowCausalSpine] = useState(true);
  const [showFrontiers, setShowFrontiers] = useState(true);
  const [localBreadth, setLocalBreadth] = useState<LocalLinkBreadth>("medium");
  const [highlightRevisitsOnly, setHighlightRevisitsOnly] = useState(false);
  const [activeTerritoryId, setActiveTerritoryId] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{
    x: number;
    y: number;
    scale?: number;
    seq: number;
  } | null>(null);
  const [fitAllSeq, setFitAllSeq] = useState(0);
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const saved = localStorage.getItem("rh-theme");
    return saved === "light" ? "light" : "dark";
  });
  const [feedbackTarget, setFeedbackTarget] = useState<{
    target_kind: FeedbackTargetKind;
    target_id: string;
    target_label: string;
  } | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("rh-theme", theme);
  }, [theme]);

  const fetchAll = useCallback(async () => {
    const res = await fetch("/api/atlas/index");
    if (!res.ok) throw new Error(`Failed to load Atlas (${res.status})`);
    const payload = (await res.json()) as ApiPayload;
    setData(payload);
    setLoading(false);
  }, []);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    if (!data.compileState.running) return;
    const timer = window.setInterval(() => {
      void (async () => {
        const res = await fetch("/api/atlas/status");
        if (!res.ok) return;
        const st = (await res.json()) as ApiPayload["compileState"];
        setData((prev) => ({ ...prev, compileState: st }));
        if (!st.running) {
          await fetchAll();
          showToast(st.error ? `编译失败：${st.error}` : "Learning Atlas 已增量更新");
        }
      })();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [data.compileState.running, fetchAll, showToast]);

  const triggerRefresh = async (mode: "incremental" | "relink" | "local-only") => {
    const res = await fetch("/api/atlas/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    if (res.ok) {
      setData((prev) => ({
        ...prev,
        compileState: {
          running: true,
          progress: { phase: "loading", completed: 0, total: 1, message: "启动编译..." },
          error: null,
        },
      }));
    } else {
      showToast("刷新请求未成功启动");
    }
  };

  const handlePinTerritory = async (territoryId: string, x: number, y: number) => {
    const res = await fetch("/api/atlas/pin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ territory_id: territoryId, x, y }),
    });
    if (res.ok) {
      const updated = (await res.json()) as { index: AtlasIndex; overrides: AtlasOverrides };
      setData((prev) => ({ ...prev, index: updated.index, overrides: updated.overrides }));
      showToast("已记住岛屿空间坐标");
    }
  };

  const handleQuickAction = async (payload: Record<string, unknown>) => {
    const res = await fetch("/api/atlas/quick-action", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const updated = (await res.json()) as { index: AtlasIndex; overrides: AtlasOverrides };
      setData((prev) => ({ ...prev, index: updated.index, overrides: updated.overrides }));
      setSelection(null);
      showToast("已应用修正并更新地图");
    }
  };

  const handleSubmitFeedback = async (payload: {
    target_kind: FeedbackTargetKind;
    target_id: string;
    target_label: string;
    tags: string[];
    comment: string;
  }) => {
    const res = await fetch("/api/atlas/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error("提交反馈失败");
    const out = (await res.json()) as {
      record: FeedbackRecord;
      overrides: AtlasOverrides;
      rules: AtlasRules;
      index: AtlasIndex | null;
    };
    setData((prev) => ({
      ...prev,
      index: out.index ?? prev.index,
      overrides: out.overrides,
      rules: out.rules,
      feedback: [out.record, ...prev.feedback],
    }));
    return {
      reflection_summary: out.record.reflection_summary,
      applied_l1_count: out.record.applied_l1_count,
      applied_l2_count: out.record.applied_l2_count,
    };
  };

  const handleSaveRules = async (nextRules: AtlasRules) => {
    const res = await fetch("/api/atlas/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(nextRules),
    });
    if (res.ok) {
      setData((prev) => ({ ...prev, rules: nextRules }));
      showToast("已更新进化规则库");
    }
  };

  const handleFocusConcept = (conceptId: string) => {
    const pos = data.index?.layout.concepts[conceptId];
    if (!pos) return;
    const concept = data.index?.concepts.find((c) => c.id === conceptId);
    if (concept) setActiveTerritoryId(concept.territory_id);
    setFocusTarget((prev) => ({ x: pos.x, y: pos.y, scale: 1.32, seq: (prev?.seq ?? 0) + 1 }));
  };

  const handleDrillTerritory = (territoryId: string | null) => {
    setActiveTerritoryId(territoryId);
    if (!territoryId) {
      setFitAllSeq((s) => s + 1);
      return;
    }
    const tLayout = data.index?.layout.territories[territoryId];
    if (!tLayout) return;
    const targetScale = Math.max(0.45, Math.min(1.65, 290 / Math.max(80, tLayout.radius)));
    setFocusTarget((prev) => ({
      x: tLayout.x,
      y: tLayout.y,
      scale: targetScale,
      seq: (prev?.seq ?? 0) + 1,
    }));
  };

  const breadcrumbPath: AtlasTerritory[] = [];
  if (data.index && activeTerritoryId) {
    const byId = new Map(data.index.territories.map((t) => [t.id, t]));
    let cur = byId.get(activeTerritoryId);
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      breadcrumbPath.unshift(cur);
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
  }

  const totalActiveRules =
    data.rules.extraction_rules.filter((r) => r.enabled).length +
    data.rules.bridge_rules.filter((r) => r.enabled).length +
    data.rules.territory_rules.filter((r) => r.enabled).length +
    data.rules.frontier_rules.filter((r) => r.enabled).length;

  return (
    <div className="atlas-shell">
      <header className="atlas-topbar">
        <div className="atlas-pill-group">
          <div className="atlas-brand">
            <div>
              <div className="atlas-brand-title">Learning Atlas</div>
              <div className="atlas-brand-sub">
                {data.index
                  ? `${data.index.stats.hole_count} 画布 · ${data.index.stats.explored_concept_count} 概念 · ${data.index.stats.bridge_count} 机制桥 · ${data.index.stats.frontier_count + data.index.stats.todo_count} 边界`
                  : "尚未编译"}
              </div>
            </div>
          </div>

          <div className="atlas-search">
            <Search size={13} color="var(--fg-dim)" />
            <input
              type="text"
              placeholder="搜索概念、机制、画布..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </div>

        <div className="atlas-pill-group">
          <button
            type="button"
            className={`atlas-btn ${showBridges ? "active" : ""}`}
            onClick={() => setShowBridges((v) => !v)}
          >
            <GitFork size={13} /> 机制航线
          </button>
          <button
            type="button"
            className={`atlas-btn ${showCausalSpine ? "active" : ""}`}
            onClick={() => setShowCausalSpine((v) => !v)}
          >
            因果主线
          </button>
          <div className="atlas-segmented" title="点击/悬停概念时展示的局部关联网广度">
            <span className="atlas-seg-label">关联</span>
            {(["low", "medium", "high"] as const).map((b) => (
              <button
                key={b}
                type="button"
                className={`atlas-seg-btn ${localBreadth === b ? "active" : ""}`}
                onClick={() => setLocalBreadth(b)}
              >
                {b === "low" ? "低" : b === "medium" ? "中" : "高"}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`atlas-btn ${showFrontiers ? "active" : ""}`}
            onClick={() => setShowFrontiers((v) => !v)}
          >
            <Sparkles size={13} /> Frontier
          </button>
          <button
            type="button"
            className={`atlas-btn ${highlightRevisitsOnly ? "active" : ""}`}
            onClick={() => setHighlightRevisitsOnly((v) => !v)}
          >
            <Repeat size={13} /> 仅看回访/纠偏
          </button>
          <button
            type="button"
            className="atlas-btn"
            onClick={() => setRulesOpen(true)}
            title="管理自进化规则与确定性覆盖层"
          >
            <Brain size={13} /> 规则 ({totalActiveRules})
          </button>
          <button
            type="button"
            className="atlas-btn primary"
            disabled={data.compileState.running}
            onClick={() => void triggerRefresh("incremental")}
          >
            <RefreshCw size={13} />
            {data.compileState.running
              ? (data.compileState.progress?.message.slice(0, 20) ?? "编译中...")
              : "增量刷新"}
          </button>
          <button
            type="button"
            className="atlas-btn"
            onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
            title="切换深/浅色主题"
          >
            {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </header>

      {breadcrumbPath.length > 0 && (
        <nav className="atlas-breadcrumbs" aria-label="岛屿层级导航">
          <button
            type="button"
            className="crumb-btn"
            onClick={() => {
              setSelection(null);
              handleDrillTerritory(null);
            }}
          >
            全部群岛
          </button>
          {breadcrumbPath.map((t, i) => (
            <span key={t.id} className="crumb-item">
              <span className="crumb-sep">/</span>
              <button
                type="button"
                className={`crumb-btn ${i === breadcrumbPath.length - 1 ? "active" : ""}`}
                onClick={() => {
                  setSelection({ kind: "territory", id: t.id });
                  handleDrillTerritory(t.id);
                }}
              >
                {t.name}
              </button>
            </span>
          ))}
        </nav>
      )}

      {loading ? (
        <div className="empty-state">加载 Learning Atlas 中...</div>
      ) : !data.index ? (
        <div className="empty-state">
          <h2 style={{ fontFamily: "var(--font-serif)", margin: 0 }}>尚未生成 Learning Atlas</h2>
          <p style={{ color: "var(--fg-dim)", maxWidth: 420 }}>
            点击下方按钮将使用 Rabbithole 本地 Bridge 后端（零额外配置）增量蒸馏你的所有探索树，并生成 2D
            空间语义地图。
          </p>
          <div style={{ display: "flex", gap: 10 }}>
            <button
              type="button"
              className="atlas-btn primary"
              onClick={() => void triggerRefresh("incremental")}
            >
              <RefreshCw size={14} /> 开始 LLM 语义编译
            </button>
            <button type="button" className="atlas-btn" onClick={() => void triggerRefresh("local-only")}>
              仅跑本地基线预览（0 LLM）
            </button>
          </div>
        </div>
      ) : (
        <SemanticMap
          index={data.index}
          selection={selection}
          onSelect={setSelection}
          searchQuery={searchQuery}
          showBridges={showBridges}
          showCausalSpine={showCausalSpine}
          showFrontiers={showFrontiers}
          localBreadth={localBreadth}
          highlightRevisitsOnly={highlightRevisitsOnly}
          focusTarget={focusTarget}
          fitAllSeq={fitAllSeq}
          onDrillTerritory={handleDrillTerritory}
          onPinTerritory={(tid, x, y) => void handlePinTerritory(tid, x, y)}
        />
      )}

      {data.index && (
        <InspectorDrawer
          index={data.index}
          selection={selection}
          rabbitholeUrl={data.rabbitholeUrl}
          localBreadth={localBreadth}
          onClose={() => setSelection(null)}
          onSelect={setSelection}
          onFocusConcept={handleFocusConcept}
          onDrillTerritory={handleDrillTerritory}
          onQuickAction={handleQuickAction}
          onOpenFeedback={(target) => setFeedbackTarget(target)}
          onToast={showToast}
        />
      )}

      {feedbackTarget && (
        <FeedbackModal
          target={feedbackTarget}
          onClose={() => setFeedbackTarget(null)}
          onSubmit={handleSubmitFeedback}
        />
      )}

      {rulesOpen && (
        <RulesManagerModal
          rules={data.rules}
          overrides={data.overrides}
          feedbackHistory={data.feedback}
          onClose={() => setRulesOpen(false)}
          onSaveRules={handleSaveRules}
        />
      )}

      {toast && <div className="toast-banner">{toast}</div>}
    </div>
  );
}
