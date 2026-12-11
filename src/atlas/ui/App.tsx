import type React from "react";
import { useCallback, useEffect, useState } from "react";
import type { AtlasIndex, AtlasManifest, AtlasRules } from "../core/schema.js";
import { ContinentReader } from "./ContinentReader.js";
import { InspectorDrawer } from "./InspectorDrawer.js";
import { type SelectedEntity, SemanticMap } from "./SemanticMap.js";

interface AtlasApiState {
  index: AtlasIndex | null;
  manifest: AtlasManifest | null;
  rules: AtlasRules | null;
  rabbitholeUrl: string;
  compileState: {
    running: boolean;
    progress: { phase: string; message: string } | null;
    error: string | null;
  };
}

export function App() {
  const [data, setData] = useState<AtlasApiState | null>(null);
  const [viewMode, setViewMode] = useState<"reader" | "map">("reader");
  const [activeContinentId, setActiveContinentId] = useState("");
  const [selected, setSelected] = useState<SelectedEntity>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [steerInput, setSteerInput] = useState("");
  const [steering, setSteering] = useState(false);
  const [evolving, setEvolving] = useState(false);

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

  const index = data?.index ?? null;
  const activeContinent =
    index?.continents.find((c) => c.id === activeContinentId) ?? index?.continents[0] ?? null;

  const allHoles = index
    ? [...new Map(index.threads.map((t) => [t.hole_id, { id: t.hole_id, title: t.hole_title }])).values()]
    : [];

  const bridgeHubs = index ? index.concepts.filter((c) => c.convergence_count >= 2).slice(0, 12) : [];

  return (
    <div className="v3-shell">
      <header className="v3-topbar">
        <div className="v3-brand">
          <strong>Rabbithole Learning Atlas</strong>
          {index && (
            <span className="v3-meta-text">
              {index.stats.continent_count} 大陆 · {index.stats.module_count} 子岛 ·{" "}
              {index.stats.explored_concept_count} 概念（{index.stats.shared_bridge_concept_count} 桥梁）
            </span>
          )}
        </div>
        <div className="v3-topbar-controls">
          <div className="v3-tabs">
            <button
              type="button"
              className={`v3-tab ${viewMode === "reader" ? "is-active" : ""}`}
              onClick={() => setViewMode("reader")}
            >
              综合文档
            </button>
            <button
              type="button"
              className={`v3-tab ${viewMode === "map" ? "is-active" : ""}`}
              onClick={() => setViewMode("map")}
            >
              桥梁地图
            </button>
          </div>
          <input
            type="search"
            className="v3-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="检索共享概念…"
          />
          <button
            type="button"
            className="v3-btn v3-btn-primary"
            disabled={data?.compileState.running}
            onClick={handleRefresh}
          >
            {data?.compileState.running
              ? (data.compileState.progress?.message ?? "编译中…")
              : "增量刷新 Atlas"}
          </button>
        </div>
      </header>

      <div className="v3-workspace">
        <aside className="v3-sidebar">
          <form className="v3-steer-form" onSubmit={handleSteer}>
            <label htmlFor="v3-steer-input">用提示词调整大陆划分</label>
            <div className="v3-steer-row">
              <input
                id="v3-steer-input"
                type="text"
                value={steerInput}
                onChange={(e) => setSteerInput(e.target.value)}
                placeholder="如：把中断与并发单独拆成大陆"
              />
              <button type="submit" className="v3-btn" disabled={steering}>
                {steering ? "…" : "调整"}
              </button>
            </div>
          </form>

          <div className="v3-side-section">
            <div className="v3-side-title">主题大陆 ({index?.continents.length ?? 0})</div>
            <div className="v3-cont-list">
              {(index?.continents ?? []).map((cont) => (
                <button
                  key={cont.id}
                  type="button"
                  className={`v3-cont-item ${cont.id === activeContinent?.id ? "is-active" : ""}`}
                  onClick={() => {
                    setActiveContinentId(cont.id);
                    setSelected({ kind: "continent", id: cont.id });
                  }}
                >
                  <span className="v3-cont-name">
                    {cont.pinned ? "★ " : ""}
                    {cont.title}
                  </span>
                  <small>
                    {cont.module_ids.length} 子岛 · {cont.concept_ids.length} 概念
                  </small>
                </button>
              ))}
            </div>
          </div>

          {bridgeHubs.length > 0 && (
            <div className="v3-side-section">
              <div className="v3-side-title">高收敛底层桥梁概念</div>
              <div className="v3-tag-row">
                {bridgeHubs.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className="v3-chip"
                    onClick={() => setSelected({ kind: "concept", id: c.id })}
                  >
                    {c.canonical} ({c.convergence_count})
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>

        <main className="v3-main">
          {!index ? (
            <div className="v3-reader-empty">暂无 Atlas 编译结果，请点击右上角「增量刷新 Atlas」。</div>
          ) : viewMode === "reader" ? (
            <ContinentReader
              continent={activeContinent}
              concepts={index.concepts}
              allHoles={allHoles}
              rabbitholeUrl={data?.rabbitholeUrl ?? "http://localhost:3000"}
              evolving={evolving}
              onEvolve={handleEvolve}
              onSelectConcept={(cid) => setSelected({ kind: "concept", id: cid })}
            />
          ) : (
            <SemanticMap
              index={index}
              selected={selected}
              searchQuery={searchQuery}
              onSelect={setSelected}
              onOpenContinentOverview={(cid) => {
                setActiveContinentId(cid);
                setViewMode("reader");
              }}
            />
          )}
        </main>

        {index && (
          <InspectorDrawer
            index={index}
            selected={selected}
            activeContinentId={activeContinent?.id ?? ""}
            rabbitholeUrl={data?.rabbitholeUrl ?? "http://localhost:3000"}
            onSelect={setSelected}
            onSelectContinent={(cid) => {
              setActiveContinentId(cid);
              setSelected({ kind: "continent", id: cid });
            }}
            onFeedbackSubmitted={() => void loadData()}
          />
        )}
      </div>
    </div>
  );
}
