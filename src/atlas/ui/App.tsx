import * as Tooltip from "@radix-ui/react-tooltip";
import {
  BookOpen,
  Globe2,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { motion } from "motion/react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AtlasIndex, AtlasManifest, AtlasModelConfig, AtlasRules } from "../core/schema.js";
import { ContinentReader } from "./ContinentReader.js";
import { ModelConfigDialog } from "./components/ModelConfigDialog.js";
import type { ContinentFilterMode } from "./graph/types.js";
import { InspectorDrawer } from "./InspectorDrawer.js";
import { type SelectedEntity, SemanticMap } from "./SemanticMap.js";
import { useAtlasTheme } from "./theme.js";

interface AtlasApiState {
  index: AtlasIndex | null;
  manifest: AtlasManifest | null;
  rules: AtlasRules | null;
  modelConfig: AtlasModelConfig | null;
  rabbitholeUrl: string;
  compileState: {
    running: boolean;
    progress: { phase: string; message: string } | null;
    error: string | null;
  };
}

const LEFT_COLLAPSED_KEY = "atlas-left-collapsed";

function readInitialLeftCollapsed(): boolean {
  try {
    return localStorage.getItem(LEFT_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  const { preference: themePreference, resolved: resolvedTheme, cycleTheme } = useAtlasTheme();
  const [data, setData] = useState<AtlasApiState | null>(null);
  const [viewMode, setViewMode] = useState<"map" | "reader">("map");
  const [continentFilterId, setContinentFilterId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<ContinentFilterMode>("isolate");
  const [activeContinentId, setActiveContinentId] = useState("");
  const [selected, setSelected] = useState<SelectedEntity>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [steerInput, setSteerInput] = useState("");
  const [steering, setSteering] = useState(false);
  const [evolving, setEvolving] = useState(false);
  const [modelDialogOpen, setModelDialogOpen] = useState(false);

  const [leftCollapsed, setLeftCollapsed] = useState<boolean>(readInitialLeftCollapsed);
  const [rightOpen, setRightOpen] = useState<boolean>(false);
  const [flyToTrigger, setFlyToTrigger] = useState<{ entity: SelectedEntity; seq: number } | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const toggleLeft = useCallback(() => {
    setLeftCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LEFT_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const loadData = useCallback(async () => {
    const resp = await fetch("/api/atlas/index");
    if (!resp.ok) return;
    const json = (await resp.json()) as AtlasApiState;
    setData(json);
    if (json.index?.continents.length && !activeContinentId) {
      setActiveContinentId(json.index.continents[0]?.id ?? "");
    }
  }, [activeContinentId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!data?.compileState.running) return;
    const timer = window.setInterval(() => void loadData(), 1500);
    return () => window.clearInterval(timer);
  }, [data?.compileState.running, loadData]);

  // Global keyboard shortcuts: [ toggle left, ] toggle right, Cmd/Ctrl+K focus search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "[") {
        e.preventDefault();
        toggleLeft();
      } else if (e.key === "]") {
        e.preventDefault();
        setRightOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleLeft]);

  const handleRefresh = async () => {
    await fetch("/api/atlas/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "incremental" }),
    });
    void loadData();
  };

  const handleSteer = async (e: React.FormEvent) => {
    e.preventDefault();
    const inst = steerInput.trim();
    if (!inst || steering) return;
    setSteering(true);
    try {
      const resp = await fetch("/api/atlas/steer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: inst }),
      });
      if (resp.ok) {
        setSteerInput("");
        await loadData();
      }
    } finally {
      setSteering(false);
    }
  };

  const handleEvolve = async (continentId: string) => {
    setEvolving(true);
    try {
      const resp = await fetch(`/api/atlas/continents/${encodeURIComponent(continentId)}/evolve`, {
        method: "POST",
      });
      if (resp.ok) await loadData();
    } finally {
      setEvolving(false);
    }
  };

  const handleSelectEntity = useCallback((entity: SelectedEntity) => {
    setSelected(entity);
    if (entity) {
      setRightOpen(true);
    }
  }, []);

  const handleJumpToEntity = useCallback((entity: SelectedEntity) => {
    setSelected(entity);
    setRightOpen(true);
    setFlyToTrigger((prev) => ({ entity, seq: (prev?.seq ?? 0) + 1 }));
  }, []);

  const index = data?.index ?? null;
  const activeContinent =
    index?.continents.find((c) => c.id === activeContinentId) ?? index?.continents[0] ?? null;

  const allHoles = useMemo(
    () =>
      index
        ? [...new Map(index.threads.map((t) => [t.hole_id, { id: t.hole_id, title: t.hole_title }])).values()]
        : [],
    [index],
  );

  const bridgeHubs = useMemo(
    () => (index ? index.concepts.filter((c) => c.convergence_count >= 2).slice(0, 12) : []),
    [index],
  );

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || !index) return;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return;
    const hitConcept = index.concepts.find((c) => c.canonical.toLowerCase().includes(q));
    if (hitConcept) {
      handleJumpToEntity({ kind: "concept", id: hitConcept.id });
      return;
    }
    const hitModule = index.modules.find((m) => m.name.toLowerCase().includes(q));
    if (hitModule) {
      handleJumpToEntity({ kind: "module", id: hitModule.id });
    }
  };

  return (
    <Tooltip.Provider delayDuration={250}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-canvas text-ink">
        {/* Slim Translucent Top Bar */}
        <header className="z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-line bg-bar/90 px-3 backdrop-blur-md">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={toggleLeft}
              title={leftCollapsed ? "展开左侧栏 ([)" : "收起左侧栏 ([)"}
              aria-label={leftCollapsed ? "展开左侧栏" : "收起左侧栏"}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
            >
              {leftCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            </button>
            <div className="flex items-baseline gap-2.5 truncate">
              <strong className="text-[13.5px] font-semibold tracking-tight text-ink-bold">
                Rabbithole Atlas
              </strong>
              {index && (
                <span className="hidden text-[11.5px] text-ink-dim lg:inline">
                  {index.stats.continent_count} 大陆 · {index.stats.module_count} 子岛 ·{" "}
                  {index.stats.explored_concept_count} 概念
                </span>
              )}
            </div>
          </div>

          {/* Segmented View Switcher with Motion layoutId */}
          <div className="flex items-center rounded-lg border border-line bg-surface-head p-0.5">
            {(
              [
                { id: "map", label: "关系星图", icon: Network },
                { id: "reader", label: "综合文档", icon: BookOpen },
              ] as const
            ).map(({ id, label, icon: Icon }) => {
              const active = viewMode === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setViewMode(id)}
                  className={`relative inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                    active ? "text-ink-bold" : "text-ink-dim hover:text-ink"
                  }`}
                >
                  {active && (
                    <motion.span
                      layoutId="atlas-view-tab"
                      transition={{ type: "spring", stiffness: 460, damping: 36 }}
                      className="absolute inset-0 rounded-md border border-line bg-surface shadow-xs"
                    />
                  )}
                  <Icon className="relative z-10 h-3.5 w-3.5" />
                  <span className="relative z-10">{label}</span>
                </button>
              );
            })}
          </div>

          {/* Right Controls: Search + Refresh + Right Drawer Toggle */}
          <div className="flex items-center gap-2">
            <div className="relative hidden sm:block">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" />
              <input
                ref={searchInputRef}
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={handleSearchKeyDown}
                placeholder="检索概念 (⌘K)…"
                className="h-8 w-44 rounded-lg border border-line bg-surface pl-8 pr-2.5 text-xs text-ink-bold placeholder:text-ink-faint transition-all focus:w-56 focus:border-line-focus focus:outline-none focus:ring-2 focus:ring-hl"
              />
            </div>

            <button
              type="button"
              onClick={() => setModelDialogOpen(true)}
              title={
                data?.modelConfig
                  ? `模型配置 · Strong: ${data.modelConfig.strong.model ?? "auto"} | Fast: ${data.modelConfig.fast.model ?? "auto"}`
                  : "配置 Atlas 分层模型"
              }
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-focus hover:text-ink-bold"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-accent" />
              <span className="hidden lg:inline">模型配置</span>
            </button>

            <button
              type="button"
              disabled={data?.compileState.running}
              onClick={handleRefresh}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${data?.compileState.running ? "animate-spin" : ""}`} />
              <span className="hidden md:inline">
                {data?.compileState.running ? (data.compileState.progress?.message ?? "编译中…") : "增量刷新"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setRightOpen((prev) => !prev)}
              title={rightOpen ? "收起右侧详情栏 (])" : "展开右侧详情栏 (])"}
              aria-label={rightOpen ? "收起右侧详情栏" : "展开右侧详情栏"}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
            >
              {rightOpen ? <PanelRightClose className="h-4 w-4" /> : <PanelRightOpen className="h-4 w-4" />}
            </button>
          </div>
        </header>

        {/* Main Workspace: Collapsible Left + Canvas/Reader + Collapsible Right */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <motion.aside
            initial={false}
            animate={{ width: leftCollapsed ? 0 : 276, opacity: leftCollapsed ? 0 : 1 }}
            transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }}
            className="shrink-0 overflow-hidden border-r border-line bg-bar"
          >
            <div className="flex h-full w-[276px] flex-col gap-4 overflow-y-auto p-3.5">
              {/* Continent Logical Filter */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                    主题大陆筛选 ({index?.continents.length ?? 0})
                  </span>
                  {viewMode === "map" && continentFilterId && (
                    <div className="flex rounded-md border border-line bg-surface-head p-0.5 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() => setFilterMode("isolate")}
                        className={`rounded px-1.5 py-0.5 transition-colors ${
                          filterMode === "isolate"
                            ? "bg-surface font-medium text-ink-bold shadow-2xs"
                            : "text-ink-dim hover:text-ink"
                        }`}
                      >
                        过滤
                      </button>
                      <button
                        type="button"
                        onClick={() => setFilterMode("highlight")}
                        className={`rounded px-1.5 py-0.5 transition-colors ${
                          filterMode === "highlight"
                            ? "bg-surface font-medium text-ink-bold shadow-2xs"
                            : "text-ink-dim hover:text-ink"
                        }`}
                      >
                        高亮
                      </button>
                    </div>
                  )}
                </div>

                <div className="flex flex-col gap-1">
                  {viewMode === "map" && (
                    <button
                      type="button"
                      onClick={() => setContinentFilterId(null)}
                      className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-left text-xs transition-colors ${
                        continentFilterId === null
                          ? "border-accent/50 bg-hl font-medium text-ink-bold"
                          : "border-transparent bg-transparent text-ink hover:bg-surface-head"
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <Globe2 className="h-3.5 w-3.5 text-accent" />
                        全部大陆
                      </span>
                      <span className="font-mono text-[10.5px] text-ink-dim">
                        {index?.stats.explored_concept_count ?? 0}
                      </span>
                    </button>
                  )}

                  {(index?.continents ?? []).map((cont) => {
                    const isActive =
                      viewMode === "map" ? continentFilterId === cont.id : activeContinent?.id === cont.id;
                    return (
                      <button
                        key={cont.id}
                        type="button"
                        onClick={() => {
                          setActiveContinentId(cont.id);
                          if (viewMode === "map") {
                            setContinentFilterId((prev) => (prev === cont.id ? null : cont.id));
                          } else {
                            setSelected({ kind: "continent", id: cont.id });
                          }
                        }}
                        className={`flex flex-col gap-0.5 rounded-lg border px-2.5 py-2 text-left transition-colors ${
                          isActive
                            ? "border-accent/50 bg-hl text-ink-bold"
                            : "border-transparent bg-transparent text-ink hover:bg-surface-head"
                        }`}
                      >
                        <span className="flex items-center gap-1.5 text-xs font-medium">
                          {cont.pinned && <Pin className="h-3 w-3 shrink-0 text-warn" />}
                          <span className="truncate">{cont.title}</span>
                        </span>
                        <span className="text-[11px] text-ink-dim">
                          {cont.module_ids.length} 子岛 · {cont.concept_ids.length} 概念
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Continent Steering Form */}
              <form
                onSubmit={handleSteer}
                className="flex flex-col gap-1.5 rounded-xl border border-line bg-surface p-2.5"
              >
                <label htmlFor="atlas-steer-input" className="text-[11px] font-medium text-ink-dim">
                  用提示词调整大陆划分
                </label>
                <div className="flex gap-1.5">
                  <input
                    id="atlas-steer-input"
                    type="text"
                    value={steerInput}
                    onChange={(e) => setSteerInput(e.target.value)}
                    placeholder="如：把中断与并发拆成大陆"
                    className="min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2 py-1 text-xs text-ink-bold placeholder:text-ink-faint focus:border-line-focus focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={steering || !steerInput.trim()}
                    className="rounded-lg border border-line bg-surface-head px-2.5 py-1 text-xs font-medium text-ink-bold transition-colors hover:border-line-focus hover:bg-hl disabled:opacity-50"
                  >
                    {steering ? "…" : "调整"}
                  </button>
                </div>
              </form>

              {/* High-Convergence Bridge Concepts */}
              {bridgeHubs.length > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                    <Sparkles className="h-3 w-3 text-accent" />
                    多大陆共享概念
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {bridgeHubs.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => handleJumpToEntity({ kind: "concept", id: c.id })}
                        className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] text-ink transition-colors hover:border-line-focus hover:bg-hl hover:text-accent"
                      >
                        {c.canonical}{" "}
                        <span className="font-mono text-[10px] text-ink-dim">{c.convergence_count}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </motion.aside>

          {/* Center Main Surface */}
          <main className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
            {!index ? (
              <div className="flex h-full items-center justify-center p-10 text-center text-sm text-ink-dim">
                暂无 Atlas 编译结果，请点击右上角「增量刷新」。
              </div>
            ) : viewMode === "map" ? (
              <SemanticMap
                index={index}
                selected={selected}
                searchQuery={searchQuery}
                continentFilterId={continentFilterId}
                filterMode={filterMode}
                leftCollapsed={leftCollapsed}
                rabbitholeUrl={data?.rabbitholeUrl ?? "http://localhost:3000"}
                resolvedTheme={resolvedTheme}
                themePreference={themePreference}
                flyToTrigger={flyToTrigger}
                onSelect={handleSelectEntity}
                onExpandLeft={toggleLeft}
                onClearContinentFilter={() => setContinentFilterId(null)}
                onCycleTheme={cycleTheme}
              />
            ) : (
              <ContinentReader
                continent={activeContinent}
                concepts={index.concepts}
                allHoles={allHoles}
                rabbitholeUrl={data?.rabbitholeUrl ?? "http://localhost:3000"}
                evolving={evolving}
                onEvolve={handleEvolve}
                onSelectConcept={(cid) => handleSelectEntity({ kind: "concept", id: cid })}
              />
            )}
          </main>

          {/* Collapsible Right Inspector Drawer */}
          {index && (
            <motion.aside
              initial={false}
              animate={{ width: rightOpen ? 348 : 0, opacity: rightOpen ? 1 : 0 }}
              transition={{ duration: 0.22, ease: [0.23, 1, 0.32, 1] }}
              className="shrink-0 overflow-hidden"
            >
              <InspectorDrawer
                index={index}
                selected={selected}
                activeContinentId={activeContinent?.id ?? ""}
                rabbitholeUrl={data?.rabbitholeUrl ?? "http://localhost:3000"}
                onSelect={handleJumpToEntity}
                onSelectContinent={(cid) => {
                  setActiveContinentId(cid);
                  setViewMode("reader");
                  setSelected({ kind: "continent", id: cid });
                }}
                onClose={() => setRightOpen(false)}
                onFeedbackSubmitted={() => void loadData()}
              />
            </motion.aside>
          )}
        </div>

        <ModelConfigDialog
          open={modelDialogOpen}
          initialConfig={data?.modelConfig ?? null}
          onClose={() => setModelDialogOpen(false)}
          onSaved={(config) => setData((prev) => (prev ? { ...prev, modelConfig: config } : prev))}
        />
      </div>
    </Tooltip.Provider>
  );
}
