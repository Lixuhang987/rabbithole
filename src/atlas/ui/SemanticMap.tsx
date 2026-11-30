import { select } from "d3-selection";
import { curveCatmullRomClosed, line } from "d3-shape";
import { type ZoomBehavior, type ZoomTransform, zoom, zoomIdentity } from "d3-zoom";
import { Compass, LocateFixed, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AtlasIndex,
  AtlasTerritory,
  FrontierItem,
  LocalLink,
  LocalLinkBreadth,
  MechanismBridge,
  Point2D,
} from "../core/schema.js";

export type AtlasSelection =
  | { kind: "territory"; id: string }
  | { kind: "concept"; id: string }
  | { kind: "bridge"; id: string }
  | { kind: "frontier"; id: string }
  | null;

interface SemanticMapProps {
  index: AtlasIndex;
  selection: AtlasSelection;
  onSelect: (selection: AtlasSelection) => void;
  searchQuery: string;
  showBridges: boolean;
  showCausalSpine: boolean;
  showFrontiers: boolean;
  localBreadth: LocalLinkBreadth;
  highlightRevisitsOnly: boolean;
  focusTarget: { x: number; y: number; scale?: number; seq: number } | null;
  fitAllSeq: number;
  onDrillTerritory: (territoryId: string | null) => void;
  onPinTerritory: (territoryId: string, x: number, y: number) => void;
}

const coastPathGen = line<Point2D>()
  .x((d) => d[0])
  .y((d) => d[1])
  .curve(curveCatmullRomClosed.alpha(0.65));

const BREADTH_RANK: Record<LocalLinkBreadth, number> = { low: 0, medium: 1, high: 2 };

function curvedBridgePath(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  curvature = 0.2,
): {
  d: string;
  mx: number;
  my: number;
} {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy) || 1;
  const nx = -dy / dist;
  const ny = dx / dist;
  const bend = Math.min(130, dist * curvature);
  const cx = (x1 + x2) / 2 + nx * bend;
  const cy = (y1 + y2) / 2 + ny * bend;
  const mx = 0.25 * x1 + 0.5 * cx + 0.25 * x2;
  const my = 0.25 * y1 + 0.5 * cy + 0.25 * y2;
  return { d: `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`, mx, my };
}

function zoomTierOf(k: number): "macro" | "meso" | "micro" {
  if (k < 0.62) return "macro";
  if (k < 1.32) return "meso";
  return "micro";
}

export function SemanticMap({
  index,
  selection,
  onSelect,
  searchQuery,
  showBridges,
  showCausalSpine,
  showFrontiers,
  localBreadth,
  highlightRevisitsOnly,
  focusTarget,
  fitAllSeq,
  onDrillTerritory,
  onPinTerritory,
}: SemanticMapProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const zoomBehaviorRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const [transform, setTransform] = useState<ZoomTransform>(() => zoomIdentity);
  const [hoveredBridgeId, setHoveredBridgeId] = useState<string | null>(null);
  const [hoveredConceptId, setHoveredConceptId] = useState<string | null>(null);
  const [draggingIsland, setDraggingIsland] = useState<{
    id: string;
    startClientX: number;
    startClientY: number;
    dx: number;
    dy: number;
  } | null>(null);

  const zoomTier = zoomTierOf(transform.k);

  const territoriesById = useMemo(
    () => new Map<string, AtlasTerritory>(index.territories.map((t) => [t.id, t])),
    [index.territories],
  );

  const bounds = useMemo(() => {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const t of Object.values(index.layout.territories)) {
      xs.push(t.x - t.radius - 70, t.x + t.radius + 70);
      ys.push(t.y - t.radius - 70, t.y + t.radius + 70);
    }
    if (xs.length === 0) return { minX: -400, maxX: 400, minY: -300, maxY: 300 };
    return {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
    };
  }, [index.layout.territories]);

  const fitAll = useCallback(() => {
    const svg = svgRef.current;
    const zb = zoomBehaviorRef.current;
    if (!svg || !zb) return;
    const rect = svg.getBoundingClientRect();
    const w = Math.max(300, rect.width);
    const h = Math.max(300, rect.height);
    const bw = Math.max(200, bounds.maxX - bounds.minX);
    const bh = Math.max(200, bounds.maxY - bounds.minY);
    const k = Math.max(0.24, Math.min(1.15, Math.min((w - 140) / bw, (h - 140) / bh)));
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    const next = zoomIdentity.translate(w / 2 - cx * k, h / 2 - cy * k).scale(k);
    select(svg).call(zb.transform, next);
  }, [bounds]);

  const panTo = useCallback(
    (x: number, y: number, targetScale?: number) => {
      const svg = svgRef.current;
      const zb = zoomBehaviorRef.current;
      if (!svg || !zb) return;
      const rect = svg.getBoundingClientRect();
      const k = targetScale ?? Math.max(transform.k, 1.05);
      const next = zoomIdentity.translate(rect.width / 2 - x * k, rect.height / 2 - y * k).scale(k);
      select(svg).call(zb.transform, next);
    },
    [transform.k],
  );

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const zb = zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.18, 3.2])
      .filter((event: Event) => {
        if (event.type === "mousedown" && (event as MouseEvent).shiftKey) return false;
        return true;
      })
      .on("zoom", (event) => {
        setTransform(event.transform as ZoomTransform);
      });
    zoomBehaviorRef.current = zb;
    select(svg).call(zb);
    fitAll();
    return () => {
      select(svg).on(".zoom", null);
    };
  }, [fitAll]);

  useEffect(() => {
    if (!focusTarget) return;
    panTo(focusTarget.x, focusTarget.y, focusTarget.scale);
  }, [focusTarget, panTo]);

  useEffect(() => {
    if (fitAllSeq > 0) fitAll();
  }, [fitAllSeq, fitAll]);

  const matchedIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    const set = new Set<string>();
    for (const c of index.concepts) {
      if (
        c.canonical.toLowerCase().includes(q) ||
        c.aliases.some((a) => a.toLowerCase().includes(q)) ||
        c.abstract_tags.some((t) => t.toLowerCase().includes(q)) ||
        c.mechanisms.some((m) => m.label.toLowerCase().includes(q)) ||
        c.inquiry_evidence.some(
          (e) => e.resolved_question.toLowerCase().includes(q) || e.hole_title.toLowerCase().includes(q),
        )
      ) {
        set.add(c.id);
      }
    }
    for (const f of index.frontiers) {
      if (f.label.toLowerCase().includes(q) || f.reason.toLowerCase().includes(q)) {
        set.add(f.id);
      }
    }
    for (const t of index.territories) {
      if (t.name.toLowerCase().includes(q) || t.top_keywords.some((k) => k.toLowerCase().includes(q))) {
        set.add(t.id);
      }
    }
    return set;
  }, [index, searchQuery]);

  const activeFrontiers = useMemo<FrontierItem[]>(
    () => index.frontiers.filter((f) => f.status === "frontier"),
    [index.frontiers],
  );

  // Per-territory screen projection diameter drives adaptive recursive reveal
  const territoryVisibility = useMemo(() => {
    const map = new Map<
      string,
      {
        screenDia: number;
        visible: boolean;
        expanded: boolean;
        showLandmarks: boolean;
        showDetailLandmarks: boolean;
      }
    >();

    const evalTerritory = (t: AtlasTerritory): void => {
      const tLayout = index.layout.territories[t.id];
      const screenDia = tLayout ? tLayout.radius * 2 * transform.k : 0;
      const parentState = t.parent_id ? map.get(t.parent_id) : undefined;
      const visible = t.depth === 0 || Boolean(parentState?.expanded);
      const expanded = !t.is_leaf && screenDia >= 360;
      const showLandmarks = visible && t.is_leaf && screenDia >= 240;
      const showDetailLandmarks = visible && t.is_leaf && screenDia >= 470;
      map.set(t.id, { screenDia, visible, expanded, showLandmarks, showDetailLandmarks });
    };

    const sortedByDepth = [...index.territories].sort((a, b) => a.depth - b.depth);
    for (const t of sortedByDepth) evalTerritory(t);
    return map;
  }, [index.territories, index.layout.territories, transform.k]);

  // L2 On-Demand Local Star Graph around hovered or selected concept
  const focalConceptId = hoveredConceptId ?? (selection?.kind === "concept" ? selection.id : null);

  const activeLocalLinks = useMemo<LocalLink[]>(() => {
    if (!focalConceptId) return [];
    const maxRank = BREADTH_RANK[localBreadth];
    return index.local_links.filter(
      (l) =>
        BREADTH_RANK[l.breadth] <= maxRank &&
        (l.source_concept_id === focalConceptId || l.target_concept_id === focalConceptId),
    );
  }, [index.local_links, focalConceptId, localBreadth]);

  const localNeighborIds = useMemo(() => {
    const set = new Set<string>();
    if (!focalConceptId) return set;
    set.add(focalConceptId);
    for (const l of activeLocalLinks) {
      set.add(l.source_concept_id);
      set.add(l.target_concept_id);
    }
    return set;
  }, [focalConceptId, activeLocalLinks]);

  const handleIslandPointerDown = (e: React.PointerEvent, territoryId: string) => {
    if (!e.shiftKey) return;
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    setDraggingIsland({
      id: territoryId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      dx: 0,
      dy: 0,
    });
  };

  const handleIslandPointerMove = (e: React.PointerEvent) => {
    if (!draggingIsland) return;
    e.stopPropagation();
    setDraggingIsland((prev) =>
      prev
        ? {
            ...prev,
            dx: (e.clientX - prev.startClientX) / transform.k,
            dy: (e.clientY - prev.startClientY) / transform.k,
          }
        : null,
    );
  };

  const handleIslandPointerUp = (e: React.PointerEvent) => {
    if (!draggingIsland) return;
    e.stopPropagation();
    const base = index.layout.territories[draggingIsland.id];
    const moved = Math.hypot(draggingIsland.dx, draggingIsland.dy) > 6;
    if (base && moved) {
      onPinTerritory(
        draggingIsland.id,
        Math.round(base.x + draggingIsland.dx),
        Math.round(base.y + draggingIsland.dy),
      );
    }
    setDraggingIsland(null);
  };

  const zoomBy = (factor: number) => {
    const svg = svgRef.current;
    const zb = zoomBehaviorRef.current;
    if (!svg || !zb) return;
    const rect = svg.getBoundingClientRect();
    const k = Math.max(0.18, Math.min(3.2, transform.k * factor));
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const worldX = (cx - transform.x) / transform.k;
    const worldY = (cy - transform.y) / transform.k;
    select(svg).call(zb.transform, zoomIdentity.translate(cx - worldX * k, cy - worldY * k).scale(k));
  };

  const visibleBridges = useMemo<MechanismBridge[]>(() => {
    if (!showBridges) return [];
    if (zoomTier === "macro") {
      return index.bridges.filter(
        (b) => b.is_cross_territory || (selection?.kind === "bridge" && selection.id === b.id),
      );
    }
    return index.bridges;
  }, [index.bridges, showBridges, zoomTier, selection]);

  const sortedTerritories = useMemo(
    () => [...index.territories].sort((a, b) => a.depth - b.depth),
    [index.territories],
  );

  return (
    <div className="atlas-stage">
      <svg
        ref={svgRef}
        className="atlas-svg"
        role="img"
        aria-label="Learning Atlas 2D Semantic Map"
        onClick={() => {
          onSelect(null);
          onDrillTerritory(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") onSelect(null);
        }}
      >
        <defs>
          <marker
            id="causal-arrow"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--warn)" fillOpacity="0.9" />
          </marker>
        </defs>

        <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.k})`}>
          {/* 1. Recursive Geographic Territories (Continents -> Nested Sub-Islands) */}
          {sortedTerritories.map((territory) => {
            const tLayout = index.layout.territories[territory.id];
            const vis = territoryVisibility.get(territory.id);
            if (!tLayout || tLayout.hull.length < 3 || !vis?.visible) return null;

            const pathD = coastPathGen(tLayout.hull) ?? "";
            const colorIdx = territory.color_index % 7;
            const isSelected = selection?.kind === "territory" && selection.id === territory.id;
            const isDragging = draggingIsland?.id === territory.id;
            const offset = isDragging ? `translate(${draggingIsland.dx}, ${draggingIsland.dy})` : undefined;
            const dimmed =
              matchedIds !== null &&
              !matchedIds.has(territory.id) &&
              !territory.concept_ids.some((cid) => matchedIds.has(cid)) &&
              !territory.frontier_ids.some((fid) => matchedIds.has(fid));

            const showMacroCard =
              (!territory.is_leaf && !vis.expanded) || (territory.is_leaf && !vis.showLandmarks);

            return (
              <g
                key={territory.id}
                transform={offset}
                opacity={dimmed ? 0.25 : 1}
                onPointerDown={(e) => territory.depth === 0 && handleIslandPointerDown(e, territory.id)}
                onPointerMove={handleIslandPointerMove}
                onPointerUp={handleIslandPointerUp}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "territory", id: territory.id });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "territory", id: territory.id });
                  onDrillTerritory(territory.id);
                }}
              >
                {!vis.expanded && (
                  <path
                    d={pathD}
                    fill="none"
                    stroke={`var(--island-${colorIdx}-stroke)`}
                    strokeOpacity={0.18}
                    strokeWidth={16}
                    strokeLinejoin="round"
                  />
                )}
                <path
                  className={vis.expanded ? "island-coast continent-border" : "island-coast"}
                  d={pathD}
                  fill={`var(--island-${colorIdx}-fill)`}
                  fillOpacity={vis.expanded ? 0.22 : territory.depth > 0 ? 0.85 : 1}
                  stroke={`var(--island-${colorIdx}-stroke)`}
                  strokeWidth={isSelected ? 3.0 : vis.expanded ? 1.4 : 1.8}
                  strokeDasharray={vis.expanded ? "8 6" : undefined}
                />
                {showMacroCard ? (
                  <>
                    <text
                      className="island-title-macro"
                      x={tLayout.x}
                      y={tLayout.y - 6}
                      fontSize={Math.max(13, (territory.depth === 0 ? 20 : 15) / Math.max(0.45, transform.k))}
                    >
                      {territory.name}
                    </text>
                    <text
                      className="island-meta-macro"
                      x={tLayout.x}
                      y={tLayout.y + 18 / Math.max(0.5, transform.k)}
                      fontSize={Math.max(10, 11.5 / Math.max(0.5, transform.k))}
                    >
                      {territory.is_leaf
                        ? `${territory.concept_ids.length} 概念 · ${territory.frontier_ids.length} 边界`
                        : `${territory.children_ids.length} 子岛 · ${territory.concept_ids.length} 概念（双击下钻）`}
                    </text>
                  </>
                ) : (
                  <text
                    className="island-title-macro"
                    x={tLayout.x}
                    y={tLayout.y - tLayout.radius - 14}
                    fontSize={territory.depth === 0 ? 18 : 13.5}
                    opacity={vis.expanded ? 0.72 : 0.94}
                  >
                    {territory.name}
                  </text>
                )}
              </g>
            );
          })}

          {/* 2. Directed Causal Mechanism Spines inside visible Leaf Islands */}
          {showCausalSpine &&
            index.territories
              .filter((t) => t.is_leaf && t.causal_spine.length >= 2)
              .map((territory) => {
                const vis = territoryVisibility.get(territory.id);
                if (!vis?.showLandmarks) return null;
                return territory.causal_spine.slice(0, -1).map((step, i) => {
                  const next = territory.causal_spine[i + 1];
                  if (!next) return null;
                  const p1 = index.layout.concepts[step.concept_id];
                  const p2 = index.layout.concepts[next.concept_id];
                  if (!p1 || !p2) return null;
                  const dx = p2.x - p1.x;
                  const dy = p2.y - p1.y;
                  const dLen = Math.hypot(dx, dy) || 1;
                  const sx = p1.x + (dx / dLen) * (p1.r + 3);
                  const sy = p1.y + (dy / dLen) * (p1.r + 3);
                  const ex = p2.x - (dx / dLen) * (p2.r + 6);
                  const ey = p2.y - (dy / dLen) * (p2.r + 6);
                  const { d, mx, my } = curvedBridgePath(sx, sy, ex, ey, 0.12);
                  return (
                    <g key={`spine-${territory.id}-${step.concept_id}-${next.concept_id}`}>
                      <path
                        d={d}
                        fill="none"
                        stroke="var(--warn)"
                        strokeWidth={2.2}
                        strokeOpacity={0.78}
                        markerEnd="url(#causal-arrow)"
                      />
                      {vis.showDetailLandmarks && step.causal_link_to_next && (
                        <text className="spine-step-label" x={mx} y={my - 4}>
                          {step.causal_link_to_next.slice(0, 18)}
                        </text>
                      )}
                    </g>
                  );
                });
              })}

          {/* 3. L1 Persistent Cross-Branch / Cross-Continent Mechanism Bridges */}
          {visibleBridges.map((bridge) => {
            const p1 = index.layout.concepts[bridge.source_concept_id];
            const p2 = index.layout.concepts[bridge.target_concept_id];
            if (!p1 || !p2) return null;
            const { d, mx, my } = curvedBridgePath(
              p1.x,
              p1.y,
              p2.x,
              p2.y,
              bridge.is_cross_territory ? 0.18 : 0.24,
            );
            const isSelected = selection?.kind === "bridge" && selection.id === bridge.id;
            const isHovered = hoveredBridgeId === bridge.id;
            const relatedToFocal =
              focalConceptId !== null &&
              (bridge.source_concept_id === focalConceptId || bridge.target_concept_id === focalConceptId);
            const emphasized = isSelected || isHovered || relatedToFocal;

            return (
              <g
                key={bridge.id}
                onMouseEnter={() => setHoveredBridgeId(bridge.id)}
                onMouseLeave={() => setHoveredBridgeId((cur) => (cur === bridge.id ? null : cur))}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "bridge", id: bridge.id });
                }}
              >
                <path d={d} fill="none" stroke="transparent" strokeWidth={14} style={{ cursor: "pointer" }} />
                <path
                  className="bridge-path"
                  d={d}
                  stroke={bridge.verified_by_llm ? "var(--success)" : "var(--accent)"}
                  strokeWidth={emphasized ? 2.8 : bridge.is_cross_territory ? 1.8 : 1.3}
                  strokeOpacity={emphasized ? 0.95 : zoomTier === "macro" ? 0.5 : 0.34}
                  strokeDasharray={bridge.verified_by_llm ? "6 4" : "3 5"}
                />
                {(emphasized || zoomTier === "micro") && (
                  <text className="bridge-pill-text" x={mx} y={my - 5}>
                    {bridge.label.slice(0, 26)}
                  </text>
                )}
              </g>
            );
          })}

          {/* 4. L2 On-Demand Local Star Graph Edges (Lit on Hover or Click) */}
          {activeLocalLinks.map((link) => {
            const p1 = index.layout.concepts[link.source_concept_id];
            const p2 = index.layout.concepts[link.target_concept_id];
            if (!p1 || !p2) return null;
            const { d, mx, my } = curvedBridgePath(p1.x, p1.y, p2.x, p2.y, 0.16);
            return (
              <g key={link.id} style={{ pointerEvents: "none" }}>
                <path
                  d={d}
                  fill="none"
                  stroke="var(--accent)"
                  strokeWidth={link.breadth === "low" ? 2.1 : 1.5}
                  strokeOpacity={link.breadth === "high" ? 0.65 : 0.85}
                  strokeDasharray={link.breadth === "high" ? "4 3" : undefined}
                />
                <text className="local-link-pill" x={mx} y={my - 4}>
                  {link.label.slice(0, 22)}
                </text>
              </g>
            );
          })}

          {/* 5. Coastal Frontier Reefs & Explicit Todo Flags */}
          {showFrontiers &&
            activeFrontiers.map((frontier) => {
              const fPos = index.layout.frontiers[frontier.id];
              const vis = territoryVisibility.get(frontier.territory_id);
              if (!fPos || !vis?.showLandmarks) return null;
              const isSelected = selection?.kind === "frontier" && selection.id === frontier.id;
              const dimmed =
                highlightRevisitsOnly ||
                (matchedIds !== null && !matchedIds.has(frontier.id)) ||
                (focalConceptId !== null && !frontier.anchor_concept_ids.includes(focalConceptId));
              const anchorPos = frontier.anchor_concept_ids
                .map((cid) => index.layout.concepts[cid])
                .find((pt) => Boolean(pt));

              return (
                <g
                  key={frontier.id}
                  opacity={dimmed ? 0.18 : 1}
                  style={{ cursor: "pointer" }}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect({ kind: "frontier", id: frontier.id });
                  }}
                >
                  {anchorPos && (
                    <line
                      x1={anchorPos.x}
                      y1={anchorPos.y}
                      x2={fPos.x}
                      y2={fPos.y}
                      stroke="var(--warn)"
                      strokeOpacity={isSelected ? 0.75 : 0.28}
                      strokeWidth={1.1}
                      strokeDasharray="2 4"
                    />
                  )}
                  {frontier.kind === "explicit_todo" ? (
                    <g transform={`translate(${fPos.x}, ${fPos.y})`}>
                      <rect
                        x={-8}
                        y={-8}
                        width={16}
                        height={16}
                        rx={4}
                        transform="rotate(45)"
                        fill="var(--warn-soft)"
                        stroke="var(--warn)"
                        strokeWidth={isSelected ? 2.5 : 1.5}
                      />
                    </g>
                  ) : (
                    <circle
                      cx={fPos.x}
                      cy={fPos.y}
                      r={isSelected ? fPos.r + 3 : fPos.r}
                      fill="var(--warn-soft)"
                      stroke="var(--warn)"
                      strokeWidth={isSelected ? 2.4 : 1.5}
                      strokeDasharray="3 2.5"
                    />
                  )}
                  <text className="frontier-label" x={fPos.x} y={fPos.y + fPos.r + 13} fontSize={10.5}>
                    {frontier.kind === "explicit_todo"
                      ? `⚑ ${frontier.label.slice(0, 14)}`
                      : frontier.label.slice(0, 16)}
                  </text>
                </g>
              );
            })}

          {/* 6. Explored Concept Landmarks (Adaptive LOD + On-Demand L2 Highlight) */}
          {index.concepts
            .filter((c) => c.status === "explored")
            .map((concept) => {
              const pos = index.layout.concepts[concept.id];
              const vis = territoryVisibility.get(concept.territory_id);
              const isSelected = selection?.kind === "concept" && selection.id === concept.id;
              const isFocalOrNeighbor = localNeighborIds.has(concept.id);
              const isSearchHit = matchedIds !== null && matchedIds.has(concept.id);
              if (!pos) return null;

              const allowLandmark =
                isSelected ||
                isFocalOrNeighbor ||
                isSearchHit ||
                (vis?.showLandmarks && (concept.importance_tier !== "detail" || vis.showDetailLandmarks));
              if (!allowLandmark) return null;

              const territory = territoriesById.get(concept.territory_id);
              const colorIdx = (territory?.color_index ?? 0) % 7;
              const dimmed =
                (highlightRevisitsOnly && !concept.revisit.is_revisited) ||
                (matchedIds !== null && !matchedIds.has(concept.id)) ||
                (focalConceptId !== null && !isFocalOrNeighbor);

              return (
                <g
                  key={concept.id}
                  opacity={dimmed ? 0.16 : 1}
                  style={{ cursor: "pointer" }}
                  onMouseEnter={() => setHoveredConceptId(concept.id)}
                  onMouseLeave={() => setHoveredConceptId((cur) => (cur === concept.id ? null : cur))}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect({ kind: "concept", id: concept.id });
                  }}
                >
                  {concept.revisit.is_revisited && (
                    <circle
                      cx={pos.x}
                      cy={pos.y}
                      r={pos.r + 5}
                      fill="none"
                      stroke="var(--warn)"
                      strokeWidth={1.6}
                      strokeOpacity={0.85}
                    />
                  )}
                  <circle
                    cx={pos.x}
                    cy={pos.y}
                    r={isSelected ? pos.r + 2.5 : pos.r}
                    fill={`var(--island-${colorIdx}-dot)`}
                    fillOpacity={concept.is_generic_territory_tag ? 0.45 : 0.92}
                    stroke={isSelected || isFocalOrNeighbor ? "var(--fg-bold)" : "var(--bg)"}
                    strokeWidth={isSelected ? 2.6 : 1.6}
                  />
                  <text
                    className="concept-label"
                    x={pos.x}
                    y={pos.y + pos.r + 14}
                    fontSize={concept.importance_tier === "hub" || pos.r >= 15 ? 12.5 : 10.8}
                    fontWeight={concept.importance_tier === "hub" || pos.r >= 15 ? 600 : 500}
                  >
                    {concept.canonical.slice(0, 18)}
                  </text>
                  {(vis?.showDetailLandmarks || isSelected) && concept.mechanisms[0] && (
                    <text
                      x={pos.x}
                      y={pos.y + pos.r + 27}
                      textAnchor="middle"
                      fontSize={9.5}
                      fill="var(--fg-dim)"
                      style={{ pointerEvents: "none" }}
                    >
                      {concept.mechanisms[0].label.slice(0, 22)}
                    </text>
                  )}
                </g>
              );
            })}
        </g>
      </svg>

      {/* Bottom-left Semantic Zoom HUD & Cartographic Legend */}
      <div className="atlas-bottom-hud">
        <div className="atlas-pill-group">
          <button type="button" className="atlas-btn" onClick={() => zoomBy(1.25)} title="放大">
            <Plus size={14} />
          </button>
          <button type="button" className="atlas-btn" onClick={() => zoomBy(0.8)} title="缩小">
            <Minus size={14} />
          </button>
          <button
            type="button"
            className="atlas-btn"
            onClick={() => {
              onDrillTerritory(null);
              fitAll();
            }}
            title="适配全景"
          >
            <LocateFixed size={14} /> 全景
          </button>
          <span
            style={{
              fontSize: 11.5,
              color: "var(--fg-dim)",
              padding: "0 6px",
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
            }}
          >
            <Compass size={13} />
            {zoomTier === "macro"
              ? "宏观 · 群岛版图"
              : zoomTier === "meso"
                ? "中观 · 专题子岛与主线"
                : "微观 · 细节地标下钻"}
            <span style={{ opacity: 0.65 }}>({Math.round(transform.k * 100)}%)</span>
          </span>
        </div>

        <div className="atlas-pill-group atlas-legend">
          <span className="legend-item">
            <span className="legend-dot" style={{ background: "var(--accent)" }} /> 地标（悬停显局部关联）
          </span>
          <span className="legend-item">
            <span className="legend-ring" /> 回访/纠偏
          </span>
          <span className="legend-item">
            <span className="legend-spine" /> 因果主线
          </span>
          <span className="legend-item">
            <span className="legend-frontier" /> Frontier
          </span>
          <span style={{ opacity: 0.7 }}>双击岛屿下钻 · Shift+拖拽锚定</span>
        </div>
      </div>
    </div>
  );
}
