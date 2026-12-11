import { PanelLeftOpen, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AtlasIndex } from "../core/schema.js";
import { GraphControls } from "./GraphControls.js";
import { createCanvas2DRenderer } from "./graph/canvas2d-renderer.js";
import { AtlasGraphEngine, type HoverScreenInfo } from "./graph/graph-engine.js";
import { buildAtlasGraphModel, conceptGraphId, frontierGraphId, moduleGraphId } from "./graph/graph-model.js";
import {
  type ContinentFilterMode,
  DEFAULT_GRAPH_PHYSICS,
  type GraphNode,
  type GraphPhysicsConfig,
} from "./graph/types.js";
import { HoverPreviewCard } from "./HoverPreviewCard.js";
import { type ResolvedTheme, readGraphThemePalette, type ThemePreference } from "./theme.js";

export type SelectedEntity =
  | { kind: "continent"; id: string }
  | { kind: "module"; id: string }
  | { kind: "concept"; id: string }
  | { kind: "frontier"; id: string }
  | { kind: "lateral_link"; id: string }
  | null;

interface SemanticMapProps {
  index: AtlasIndex;
  selected: SelectedEntity;
  searchQuery: string;
  continentFilterId: string | null;
  filterMode: ContinentFilterMode;
  leftCollapsed: boolean;
  rabbitholeUrl: string;
  resolvedTheme: ResolvedTheme;
  themePreference: ThemePreference;
  flyToTrigger: { entity: SelectedEntity; seq: number } | null;
  onSelect: (entity: SelectedEntity) => void;
  onExpandLeft: () => void;
  onClearContinentFilter: () => void;
  onCycleTheme: () => void;
}

function selectedToGraphNodeId(selected: SelectedEntity): string | null {
  if (!selected) return null;
  if (selected.kind === "concept") return conceptGraphId(selected.id);
  if (selected.kind === "module") return moduleGraphId(selected.id);
  if (selected.kind === "frontier") return frontierGraphId(selected.id);
  return null;
}

function graphNodeToSelected(node: GraphNode): SelectedEntity {
  if (node.kind === "concept") return { kind: "concept", id: node.entityId };
  if (node.kind === "module") return { kind: "module", id: node.entityId };
  return { kind: "frontier", id: node.entityId };
}

export function SemanticMap({
  index,
  selected,
  searchQuery,
  continentFilterId,
  filterMode,
  leftCollapsed,
  rabbitholeUrl,
  resolvedTheme,
  themePreference,
  flyToTrigger,
  onSelect,
  onExpandLeft,
  onClearContinentFilter,
  onCycleTheme,
}: SemanticMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<AtlasGraphEngine | null>(null);

  const [physics, setPhysics] = useState<GraphPhysicsConfig>(DEFAULT_GRAPH_PHYSICS);
  const [hoverInfo, setHoverInfo] = useState<HoverScreenInfo | null>(null);
  const hoverTimerRef = useRef<number | null>(null);
  const cardHoveredRef = useRef(false);

  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  const model = useMemo(
    () =>
      buildAtlasGraphModel({
        index,
        continentFilterId,
        filterMode,
      }),
    [index, continentFilterId, filterMode],
  );

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const handleEngineHover = useCallback(
    (info: HoverScreenInfo | null) => {
      clearHoverTimer();
      if (!info) {
        hoverTimerRef.current = window.setTimeout(() => {
          if (!cardHoveredRef.current) setHoverInfo(null);
        }, 160);
        return;
      }
      hoverTimerRef.current = window.setTimeout(() => {
        setHoverInfo(info);
      }, 220);
    },
    [clearHoverTimer],
  );

  const initialModelRef = useRef(model);
  const initialPhysicsRef = useRef(physics);

  // Mount GraphEngine once per canvas mount
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const renderer = createCanvas2DRenderer(canvas);
    const engine = new AtlasGraphEngine({
      container,
      canvas,
      renderer,
      model: initialModelRef.current,
      physics: initialPhysicsRef.current,
      theme: readGraphThemePalette(),
      callbacks: {
        onSelectNode: (node) => onSelectRef.current(node ? graphNodeToSelected(node) : null),
        onSelectLateralLink: (id) => onSelectRef.current({ kind: "lateral_link", id }),
        onDoubleClickNode: (node) => engine.flyToNode(node.id, 1.85),
        onHoverChange: handleEngineHover,
      },
    });
    engineRef.current = engine;

    return () => {
      clearHoverTimer();
      engine.destroy();
      engineRef.current = null;
    };
  }, [clearHoverTimer, handleEngineHover]);

  // Push model updates smoothly
  const prevFilterKeyRef = useRef(`${continentFilterId ?? ""}:${filterMode}`);
  useEffect(() => {
    const filterKey = `${continentFilterId ?? ""}:${filterMode}`;
    const changedFilter = filterKey !== prevFilterKeyRef.current;
    prevFilterKeyRef.current = filterKey;
    engineRef.current?.updateModel(model, { fitAfter: changedFilter && filterMode === "isolate" });
  }, [model, continentFilterId, filterMode]);

  // Push physics updates
  useEffect(() => {
    engineRef.current?.updatePhysics(physics);
  }, [physics]);

  // Push selection, search, and theme palette updates
  useEffect(() => {
    const themePalette = readGraphThemePalette();
    engineRef.current?.updateState({
      selectedNodeId: selectedToGraphNodeId(selected),
      selectedLinkId: selected?.kind === "lateral_link" ? selected.id : null,
      searchQuery,
      theme: { ...themePalette, isDark: resolvedTheme === "dark" },
    });
  }, [selected, searchQuery, resolvedTheme]);

  // Handle explicit fly-to triggers (from search Enter or left sidebar chips)
  useEffect(() => {
    if (!flyToTrigger?.entity) return;
    const nodeId = selectedToGraphNodeId(flyToTrigger.entity);
    if (nodeId) {
      engineRef.current?.flyToNode(nodeId, 1.75);
    }
  }, [flyToTrigger]);

  // Keyboard shortcut 'F' to zoom-to-fit when not typing in an input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        engineRef.current?.zoomToFit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeContinentTitle = useMemo(() => {
    if (!continentFilterId) return null;
    return index.continents.find((c) => c.id === continentFilterId)?.title ?? continentFilterId;
  }, [continentFilterId, index.continents]);

  return (
    <div ref={containerRef} className="relative h-full w-full overflow-hidden bg-canvas">
      <canvas ref={canvasRef} className="block h-full w-full touch-none" />

      {/* Top-Left Floating Pill when Left Sidebar is collapsed */}
      {leftCollapsed && (
        <div className="pointer-events-auto absolute left-3.5 top-3.5 z-20 flex items-center gap-1.5 rounded-xl border border-line bg-bar/85 px-2 py-1.5 shadow-sm backdrop-blur-md">
          <button
            type="button"
            onClick={onExpandLeft}
            title="展开左侧大陆筛选栏 ([)"
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-ink transition-colors hover:bg-surface-head hover:text-ink-bold"
          >
            <PanelLeftOpen className="h-3.5 w-3.5" />
            <span>{activeContinentTitle ?? "全部大陆"}</span>
          </button>
          {activeContinentTitle && (
            <button
              type="button"
              onClick={onClearContinentFilter}
              title="清除大陆筛选"
              className="rounded-md p-1 text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      {/* Top-Right Floating Graph Controls */}
      <div className="pointer-events-auto absolute right-3.5 top-3.5 z-20">
        <GraphControls
          physics={physics}
          onPhysicsChange={setPhysics}
          onZoomToFit={() => engineRef.current?.zoomToFit()}
          themePreference={themePreference}
          onCycleTheme={onCycleTheme}
        />
      </div>

      {/* Bottom-Left Minimalist Legend */}
      <div className="pointer-events-none absolute bottom-3.5 left-3.5 z-10 hidden items-center gap-3 rounded-lg border border-line/70 bg-bar/75 px-3 py-1.5 text-[11px] text-ink-dim backdrop-blur-md sm:flex">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-ink-bold" /> 概念
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-full border border-ink-dim bg-ink/40" /> 子岛
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rotate-45 border border-success bg-canvas" /> 边界
        </span>
        <span className="h-3 w-px bg-line" />
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 rounded-full bg-warn" /> 因果
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 rounded-full bg-danger" /> 对比
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-0.5 w-3 rounded-full bg-accent" /> 共振
        </span>
      </div>

      <HoverPreviewCard
        hoverInfo={hoverInfo}
        containerEl={containerRef.current}
        index={index}
        rabbitholeUrl={rabbitholeUrl}
        onCardEnter={() => {
          cardHoveredRef.current = true;
          clearHoverTimer();
        }}
        onCardLeave={() => {
          cardHoveredRef.current = false;
          setHoverInfo(null);
        }}
        onInspectNode={(info) => {
          onSelect(graphNodeToSelected(info.node));
          setHoverInfo(null);
        }}
      />
    </div>
  );
}
