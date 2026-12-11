import { flip, offset, shift, useFloating } from "@floating-ui/react";
import { ArrowUpRight, Compass, Layers, PanelRightOpen, Sparkles } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useMemo } from "react";
import type { AtlasIndex } from "../core/schema.js";
import type { HoverScreenInfo } from "./graph/graph-engine.js";

interface HoverPreviewCardProps {
  hoverInfo: HoverScreenInfo | null;
  containerEl: HTMLElement | null;
  index: AtlasIndex;
  rabbitholeUrl: string;
  onCardEnter: () => void;
  onCardLeave: () => void;
  onInspectNode: (info: HoverScreenInfo) => void;
}

export function HoverPreviewCard({
  hoverInfo,
  containerEl,
  index,
  rabbitholeUrl,
  onCardEnter,
  onCardLeave,
  onInspectNode,
}: HoverPreviewCardProps) {
  const { refs, floatingStyles, update } = useFloating({
    placement: "right-start",
    middleware: [offset(16), flip({ padding: 14 }), shift({ padding: 14 })],
  });

  useEffect(() => {
    if (!hoverInfo || !containerEl) {
      refs.setReference(null);
      return;
    }
    const virtualEl = {
      getBoundingClientRect() {
        const rect = containerEl.getBoundingClientRect();
        const cx = rect.left + hoverInfo.screenX;
        const cy = rect.top + hoverInfo.screenY;
        const r = Math.max(8, hoverInfo.node.radius);
        return {
          width: r * 2,
          height: r * 2,
          top: cy - r,
          left: cx - r,
          right: cx + r,
          bottom: cy + r,
          x: cx - r,
          y: cy - r,
          toJSON() {
            return {};
          },
        };
      },
    };
    refs.setReference(virtualEl);
    update();
  }, [hoverInfo, containerEl, refs, update]);

  const contTitleMap = useMemo(
    () => new Map(index.continents.map((c) => [c.id, c.title])),
    [index.continents],
  );

  const detail = useMemo(() => {
    if (!hoverInfo) return null;
    const { node } = hoverInfo;
    if (node.kind === "concept") {
      const c = index.concepts.find((x) => x.id === node.entityId);
      if (!c) return null;
      const firstEv = c.inquiry_evidence[0];
      const base = rabbitholeUrl.replace(/\/+$/, "");
      return {
        badge: c.convergence_count >= 2 ? `跨界桥梁概念 · ${c.convergence_count} 大陆` : "共享概念",
        icon: <Sparkles className="h-3.5 w-3.5 text-accent" />,
        title: c.canonical,
        continents: c.continent_ids.map((id) => contTitleMap.get(id) ?? id).slice(0, 3),
        summary: c.mechanisms[0]?.summary ?? firstEv?.resolved_question ?? "",
        mechanismLabel: c.mechanisms[0]?.label,
        sourceUrl: firstEv
          ? `${base}/${encodeURIComponent(firstEv.hole_id)}#node=${encodeURIComponent(firstEv.node_id)}`
          : null,
        sourceTitle: firstEv?.hole_title ?? null,
      };
    }
    if (node.kind === "module") {
      const m = index.modules.find((x) => x.id === node.entityId);
      if (!m) return null;
      return {
        badge: `专题子岛 · ${m.concept_ids.length} 概念`,
        icon: <Layers className="h-3.5 w-3.5 text-ink-bold" />,
        title: m.name,
        continents: m.continent_ids.map((id) => contTitleMap.get(id) ?? id).slice(0, 3),
        summary: m.one_liner,
        mechanismLabel: m.causal_spine[0]?.role_label,
        sourceUrl: null,
        sourceTitle: null,
      };
    }
    const f = index.frontiers.find((x) => x.id === node.entityId);
    if (!f) return null;
    const base = rabbitholeUrl.replace(/\/+$/, "");
    const firstQ = f.suggested_questions[0] ?? `深入探索：${f.label}`;
    return {
      badge: "探索边界 · Frontier",
      icon: <Compass className="h-3.5 w-3.5 text-success" />,
      title: f.label,
      continents: f.continent_ids.map((id) => contTitleMap.get(id) ?? id).slice(0, 3),
      summary: f.why_frontier ?? f.context_overview ?? f.reason,
      mechanismLabel: undefined,
      sourceUrl: `${base}/?ask=${encodeURIComponent(firstQ)}`,
      sourceTitle: "新建画布探索",
    };
  }, [hoverInfo, index, contTitleMap, rabbitholeUrl]);

  return (
    <AnimatePresence>
      {hoverInfo && detail && (
        <div
          ref={refs.setFloating}
          style={floatingStyles}
          className="z-40 pointer-events-auto"
          onMouseEnter={onCardEnter}
          onMouseLeave={onCardLeave}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 4 }}
            transition={{ duration: 0.14, ease: [0.23, 1, 0.32, 1] }}
            className="w-72 rounded-xl border border-line bg-surface/95 p-3.5 shadow-lg backdrop-blur-xl"
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-ink-dim">
                {detail.icon}
                {detail.badge}
              </span>
              <span className="font-mono text-[10px] text-ink-faint">{hoverInfo.node.degree} 关联</span>
            </div>

            <div className="text-[14px] font-semibold leading-snug text-ink-bold">{detail.title}</div>

            {detail.continents.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1">
                {detail.continents.map((title) => (
                  <span
                    key={title}
                    className="rounded-full border border-line bg-surface-head px-2 py-0.5 text-[10.5px] text-ink-dim"
                  >
                    {title}
                  </span>
                ))}
              </div>
            )}

            {detail.summary && (
              <p className="mt-2 line-clamp-3 text-[12px] leading-relaxed text-ink">
                {detail.mechanismLabel ? (
                  <strong className="font-semibold text-ink-bold">{detail.mechanismLabel}：</strong>
                ) : null}
                {detail.summary}
              </p>
            )}

            <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2.5">
              <button
                type="button"
                onClick={() => onInspectNode(hoverInfo)}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium text-accent transition-colors hover:bg-hl"
              >
                <PanelRightOpen className="h-3.5 w-3.5" />
                查看详情
              </button>
              {detail.sourceUrl && (
                <a
                  href={detail.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex max-w-[140px] items-center gap-1 truncate rounded-md border border-line bg-surface-head px-2 py-1 text-[11px] text-ink transition-colors hover:border-line-focus hover:text-ink-bold"
                >
                  <span className="truncate">{detail.sourceTitle ?? "打开画布"}</span>
                  <ArrowUpRight className="h-3 w-3 shrink-0" />
                </a>
              )}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
