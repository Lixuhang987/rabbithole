import { select } from "d3-selection";
import { zoom, zoomIdentity } from "d3-zoom";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AtlasIndex,
  Continent,
  FrontierItem,
  LateralLink,
  SharedConcept,
  TopicModule,
} from "../core/schema.js";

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
  onSelect: (entity: SelectedEntity) => void;
  onOpenContinentOverview: (continentId: string) => void;
}

const PALETTE = ["#60a5fa", "#34d399", "#f59e0b", "#a78bfa", "#f472b6", "#2dd4bf", "#fb7185", "#38bdf8"];

export function SemanticMap({
  index,
  selected,
  searchQuery,
  onSelect,
  onOpenContinentOverview,
}: SemanticMapProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [transform, setTransform] = useState({ x: 0, y: 0, k: 0.72 });

  useEffect(() => {
    const svgEl = svgRef.current;
    if (!svgEl) return;
    const width = svgEl.clientWidth || 960;
    const height = svgEl.clientHeight || 680;
    const z = zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.25, 3.2])
      .on("zoom", (event) => {
        setTransform({ x: event.transform.x, y: event.transform.y, k: event.transform.k });
      });
    const sel = select(svgEl);
    sel.call(z);
    sel.call(z.transform, zoomIdentity.translate(width / 2, height / 2 + 20).scale(0.66));
    return () => {
      sel.on(".zoom", null);
    };
  }, []);

  const conceptById = useMemo(
    () => new Map<string, SharedConcept>(index.concepts.map((c) => [c.id, c])),
    [index.concepts],
  );
  const moduleById = useMemo(
    () => new Map<string, TopicModule>(index.modules.map((m) => [m.id, m])),
    [index.modules],
  );
  const continentById = useMemo(
    () => new Map<string, Continent>(index.continents.map((c) => [c.id, c])),
    [index.continents],
  );

  // Compute highlighted sets based on current focus
  const focusSets = useMemo(() => {
    const contIds = new Set<string>();
    const modIds = new Set<string>();
    const conceptIds = new Set<string>();
    const linkIds = new Set<string>();

    if (!selected) {
      // Default: show clean skeleton + cross-Continent resonance links
      for (const l of index.lateral_links) {
        if (l.kind === "resonance") linkIds.add(l.id);
      }
      return { active: false, contIds, modIds, conceptIds, linkIds };
    }

    if (selected.kind === "continent") {
      const cont = continentById.get(selected.id);
      if (cont) {
        contIds.add(cont.id);
        for (const mid of cont.module_ids) modIds.add(mid);
        for (const cid of cont.concept_ids) {
          conceptIds.add(cid);
          const c = conceptById.get(cid);
          if (c && c.convergence_count >= 2) {
            for (const otherCid of c.continent_ids) contIds.add(otherCid);
          }
        }
      }
    } else if (selected.kind === "module") {
      const mod = moduleById.get(selected.id);
      if (mod) {
        modIds.add(mod.id);
        for (const cid of mod.continent_ids) contIds.add(cid);
        for (const cid of mod.concept_ids) conceptIds.add(cid);
        for (const l of index.lateral_links) {
          if (
            l.kind === "causal" &&
            conceptIds.has(l.source_concept_id) &&
            conceptIds.has(l.target_concept_id)
          ) {
            linkIds.add(l.id);
          }
        }
      }
    } else if (selected.kind === "concept") {
      const c = conceptById.get(selected.id);
      if (c) {
        conceptIds.add(c.id);
        for (const cid of c.continent_ids) contIds.add(cid);
        for (const mid of c.module_ids) modIds.add(mid);
        for (const l of index.lateral_links) {
          if (l.source_concept_id === c.id || l.target_concept_id === c.id) {
            linkIds.add(l.id);
            conceptIds.add(l.source_concept_id);
            conceptIds.add(l.target_concept_id);
          }
        }
      }
    } else if (selected.kind === "lateral_link") {
      const l = index.lateral_links.find((x) => x.id === selected.id);
      if (l) {
        linkIds.add(l.id);
        conceptIds.add(l.source_concept_id);
        conceptIds.add(l.target_concept_id);
      }
    } else if (selected.kind === "frontier") {
      const f = index.frontiers.find((x) => x.id === selected.id);
      if (f) {
        for (const cid of f.continent_ids) contIds.add(cid);
        for (const mid of f.module_ids) modIds.add(mid);
        for (const aid of f.anchor_concept_ids) conceptIds.add(aid);
      }
    }

    return { active: true, contIds, modIds, conceptIds, linkIds };
  }, [selected, index, continentById, moduleById, conceptById]);

  const qLower = searchQuery.trim().toLowerCase();

  return (
    <div className="v3-map-wrap">
      <div className="v3-map-legend">
        <span>三层汇聚拓扑：上层「主题大陆」→ 中层「专题子岛」→ 下层「共享桥梁概念」</span>
        <span className="v3-legend-pills">
          <i style={{ background: "#f59e0b" }} /> causal 因果
          <i style={{ background: "#ec4899" }} /> contrast 对比权衡
          <i style={{ background: "#38bdf8" }} /> resonance 跨界共振
        </span>
      </div>
      <svg
        ref={svgRef}
        className="v3-map-svg"
        onClick={(e) => {
          if (e.target === e.currentTarget) onSelect(null);
        }}
      >
        <title>Learning Atlas 三层桥梁拓扑地图</title>
        <g transform={`translate(${transform.x}, ${transform.y}) scale(${transform.k})`}>
          {/* Tier 1 -> Tier 2: Continent -> TopicModule DAG edges */}
          {index.modules.flatMap((mod) => {
            const mp = index.layout.modules[mod.id];
            if (!mp) return [];
            return mod.continent_ids.map((contId) => {
              const cp = index.layout.continents[contId];
              if (!cp) return null;
              const isLit =
                !focusSets.active || (focusSets.contIds.has(contId) && focusSets.modIds.has(mod.id));
              const cont = continentById.get(contId);
              const color = PALETTE[(cont?.color_index ?? 0) % PALETTE.length];
              return (
                <path
                  key={`cm-${contId}-${mod.id}`}
                  d={`M ${cp.x} ${cp.y} Q ${(cp.x + mp.x) / 2} ${(cp.y + mp.y) / 2 - 20} ${mp.x} ${mp.y}`}
                  fill="none"
                  stroke={color}
                  strokeWidth={isLit ? 1.8 : 0.7}
                  strokeOpacity={isLit ? 0.55 : 0.08}
                />
              );
            });
          })}

          {/* Tier 2 -> Tier 3: TopicModule -> SharedConcept edges */}
          {index.concepts.flatMap((c) => {
            const cp = index.layout.concepts[c.id];
            if (!cp) return [];
            return c.module_ids.map((modId) => {
              const mp = index.layout.modules[modId];
              if (!mp) return null;
              const isLit = !focusSets.active
                ? c.convergence_count >= 2
                : focusSets.modIds.has(modId) && focusSets.conceptIds.has(c.id);
              return (
                <line
                  key={`mc-${modId}-${c.id}`}
                  x1={mp.x}
                  y1={mp.y}
                  x2={cp.x}
                  y2={cp.y}
                  stroke={c.convergence_count >= 2 ? "#fbbf24" : "#94a3b8"}
                  strokeWidth={isLit ? (c.convergence_count >= 2 ? 1.5 : 1.0) : 0.5}
                  strokeOpacity={isLit ? 0.5 : 0.05}
                />
              );
            });
          })}

          {/* Lateral Links (causal / contrast / resonance) */}
          {index.lateral_links.map((link: LateralLink) => {
            const sp = index.layout.concepts[link.source_concept_id];
            const tp = index.layout.concepts[link.target_concept_id];
            if (!sp || !tp) return null;
            const visible = focusSets.linkIds.has(link.id);
            if (!visible && focusSets.active) return null;
            if (!visible && link.kind !== "resonance") return null;
            const stroke =
              link.kind === "causal" ? "#f59e0b" : link.kind === "contrast" ? "#ec4899" : "#38bdf8";
            return (
              <path
                key={link.id}
                d={`M ${sp.x} ${sp.y} Q ${(sp.x + tp.x) / 2} ${(sp.y + tp.y) / 2 + 36} ${tp.x} ${tp.y}`}
                fill="none"
                stroke={stroke}
                strokeWidth={selected?.kind === "lateral_link" && selected.id === link.id ? 3 : 1.8}
                strokeDasharray={link.kind === "contrast" ? "5 3" : undefined}
                strokeOpacity={0.85}
                style={{ cursor: "pointer" }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "lateral_link", id: link.id });
                }}
              />
            );
          })}

          {/* SharedConcepts */}
          {index.concepts.map((c) => {
            const pos = index.layout.concepts[c.id];
            if (!pos) return null;
            const isBridge = c.convergence_count >= 2;
            const isMatch = qLower ? c.canonical.toLowerCase().includes(qLower) : true;
            const isLit = (!focusSets.active || focusSets.conceptIds.has(c.id)) && isMatch;
            const isSel = selected?.kind === "concept" && selected.id === c.id;
            return (
              <g
                key={c.id}
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ cursor: "pointer", opacity: isLit ? 1 : 0.16 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "concept", id: c.id });
                }}
              >
                <circle
                  r={pos.r}
                  fill={isBridge ? "#fbbf24" : "#64748b"}
                  stroke={isSel ? "#ffffff" : "#0f172a"}
                  strokeWidth={isSel ? 2.5 : 1}
                />
                {(isBridge || isSel || transform.k >= 0.9 || focusSets.conceptIds.has(c.id)) && (
                  <text y={pos.r + 12} textAnchor="middle" className="v3-map-label-sm">
                    {c.canonical.slice(0, 16)}
                  </text>
                )}
              </g>
            );
          })}

          {/* TopicModules */}
          {index.modules.map((m) => {
            const pos = index.layout.modules[m.id];
            if (!pos) return null;
            const isLit = !focusSets.active || focusSets.modIds.has(m.id);
            const isSel = selected?.kind === "module" && selected.id === m.id;
            return (
              <g
                key={m.id}
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ cursor: "pointer", opacity: isLit ? 1 : 0.2 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "module", id: m.id });
                }}
              >
                <rect
                  x={-pos.r * 1.4}
                  y={-15}
                  width={pos.r * 2.8}
                  height={30}
                  rx={8}
                  fill="#1e293b"
                  stroke={isSel ? "#ffffff" : m.continent_ids.length >= 2 ? "#fbbf24" : "#475569"}
                  strokeWidth={isSel ? 2.2 : 1.2}
                />
                <text y={4} textAnchor="middle" className="v3-map-label-md">
                  {m.name.slice(0, 14)}
                </text>
              </g>
            );
          })}

          {/* Continents */}
          {index.continents.map((cont) => {
            const pos = index.layout.continents[cont.id];
            if (!pos) return null;
            const isLit = !focusSets.active || focusSets.contIds.has(cont.id);
            const isSel = selected?.kind === "continent" && selected.id === cont.id;
            const color = PALETTE[cont.color_index % PALETTE.length];
            return (
              <g
                key={cont.id}
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ cursor: "pointer", opacity: isLit ? 1 : 0.22 }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "continent", id: cont.id });
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onOpenContinentOverview(cont.id);
                }}
              >
                <circle
                  r={pos.r}
                  fill={color}
                  fillOpacity={0.22}
                  stroke={isSel ? "#ffffff" : color}
                  strokeWidth={isSel ? 3 : 2}
                />
                <text y={-4} textAnchor="middle" className="v3-map-label-lg">
                  {cont.pinned ? "★ " : ""}
                  {cont.title.slice(0, 16)}
                </text>
                <text y={14} textAnchor="middle" className="v3-map-label-sub">
                  {cont.module_ids.length} 子岛 · {cont.concept_ids.length} 概念
                </text>
              </g>
            );
          })}

          {/* Frontiers */}
          {index.frontiers.slice(0, 24).map((f: FrontierItem) => {
            const pos = index.layout.frontiers[f.id];
            if (!pos) return null;
            const isSel = selected?.kind === "frontier" && selected.id === f.id;
            return (
              <g
                key={f.id}
                transform={`translate(${pos.x}, ${pos.y})`}
                style={{ cursor: "pointer" }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect({ kind: "frontier", id: f.id });
                }}
              >
                <polygon
                  points="0,-9 9,0 0,9 -9,0"
                  fill="#0f172a"
                  stroke={isSel ? "#ffffff" : "#2dd4bf"}
                  strokeWidth={1.6}
                />
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
