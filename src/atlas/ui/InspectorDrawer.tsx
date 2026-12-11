import { ArrowLeft, ArrowUpRight, Compass, GitBranch, Layers, Sparkles, X } from "lucide-react";
import type { AtlasIndex, FeedbackTargetKind } from "../core/schema.js";
import { FeedbackPanel } from "./FeedbackPanel.js";
import type { SelectedEntity } from "./SemanticMap.js";

interface InspectorDrawerProps {
  index: AtlasIndex;
  selected: SelectedEntity;
  activeContinentId: string;
  rabbitholeUrl: string;
  onSelect: (entity: SelectedEntity) => void;
  onSelectContinent: (continentId: string) => void;
  onClose: () => void;
  onFeedbackSubmitted: (res: unknown) => void;
}

export function InspectorDrawer({
  index,
  selected,
  activeContinentId,
  rabbitholeUrl,
  onSelect,
  onSelectContinent,
  onClose,
  onFeedbackSubmitted,
}: InspectorDrawerProps) {
  const baseUrl = rabbitholeUrl.replace(/\/+$/, "");
  const contById = new Map(index.continents.map((c) => [c.id, c]));
  const conceptById = new Map(index.concepts.map((c) => [c.id, c]));

  const activeContinent = contById.get(activeContinentId) ?? index.continents[0] ?? null;
  const activeConcept =
    selected?.kind === "concept" ? (index.concepts.find((c) => c.id === selected.id) ?? null) : null;
  const activeModule =
    selected?.kind === "module" ? (index.modules.find((m) => m.id === selected.id) ?? null) : null;
  const activeFrontier =
    selected?.kind === "frontier" ? (index.frontiers.find((f) => f.id === selected.id) ?? null) : null;
  const activeLink =
    selected?.kind === "lateral_link"
      ? (index.lateral_links.find((l) => l.id === selected.id) ?? null)
      : null;

  const hasSpecificSelection = Boolean(activeConcept || activeModule || activeFrontier || activeLink);
  const incidentLinks = activeConcept
    ? index.lateral_links
        .filter((l) => l.source_concept_id === activeConcept.id || l.target_concept_id === activeConcept.id)
        .slice(0, 8)
    : [];

  const linkKindLabel = (kind: string) =>
    kind === "contrast" ? "对比" : kind === "resonance" ? "共振" : "因果";

  let fbKind: FeedbackTargetKind = "global";
  let fbId = activeContinent?.id ?? "global";
  let fbLabel = activeContinent?.title ?? "Learning Atlas";
  if (activeConcept) {
    fbKind = "concept";
    fbId = activeConcept.id;
    fbLabel = activeConcept.canonical;
  } else if (activeModule) {
    fbKind = "module";
    fbId = activeModule.id;
    fbLabel = activeModule.name;
  } else if (activeFrontier) {
    fbKind = "frontier";
    fbId = activeFrontier.id;
    fbLabel = activeFrontier.label;
  } else if (activeLink) {
    fbKind = "lateral_link";
    fbId = activeLink.id;
    fbLabel = activeLink.label;
  } else if (activeContinent) {
    fbKind = "continent";
  }

  return (
    <div className="flex h-full w-[348px] flex-col border-l border-line bg-bar">
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-line px-3.5">
        <span className="text-xs font-semibold text-ink-dim">详情与溯源</span>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起右侧详情栏"
          className="flex h-6 w-6 items-center justify-center rounded-md text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
        {hasSpecificSelection && activeContinent && (
          <button
            type="button"
            onClick={() => onSelect(null)}
            className="inline-flex items-center gap-1.5 self-start rounded-lg px-2 py-1 text-[11.5px] text-ink-dim transition-colors hover:bg-surface-head hover:text-ink-bold"
          >
            <ArrowLeft className="h-3 w-3" />
            <span className="truncate">返回 {activeContinent.title} · 子岛与边界</span>
          </button>
        )}

        {activeConcept && (
          <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-accent">
              <Sparkles className="h-3.5 w-3.5" />
              共享概念
            </div>
            <h3 className="m-0 text-[15px] font-semibold text-ink-bold">{activeConcept.canonical}</h3>
            {activeConcept.continent_ids.length > 0 && (
              <>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                  所属大陆（点击查看综合文档）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {activeConcept.continent_ids.map((cid) => (
                    <button
                      key={cid}
                      type="button"
                      onClick={() => onSelectContinent(cid)}
                      className="rounded-full border border-line bg-surface-head px-2.5 py-0.5 text-[11.5px] text-accent transition-colors hover:border-line-focus hover:bg-hl"
                    >
                      {contById.get(cid)?.title ?? cid}
                    </button>
                  ))}
                </div>
              </>
            )}
            {incidentLinks.length > 0 && (
              <>
                <div className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                  相关机理连线
                </div>
                <ul className="m-0 flex list-none flex-col gap-1.5 pl-0 text-xs leading-relaxed">
                  {incidentLinks.map((link) => {
                    const peerId =
                      link.source_concept_id === activeConcept.id
                        ? link.target_concept_id
                        : link.source_concept_id;
                    const peerName = conceptById.get(peerId)?.canonical ?? peerId;
                    return (
                      <li
                        key={link.id}
                        className="flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-surface-head/60 px-2.5 py-1.5"
                      >
                        <button
                          type="button"
                          onClick={() => onSelect({ kind: "lateral_link", id: link.id })}
                          className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
                            link.kind === "resonance"
                              ? "bg-accent/15 text-accent"
                              : link.kind === "contrast"
                                ? "bg-warn/15 text-warn"
                                : "bg-surface text-ink-dim"
                          }`}
                        >
                          {linkKindLabel(link.kind)}
                        </button>
                        <button
                          type="button"
                          onClick={() => onSelect({ kind: "concept", id: peerId })}
                          className="font-semibold text-ink-bold hover:text-accent"
                        >
                          {peerName}
                        </button>
                        <span className="text-[11px] text-ink-dim">· {link.label}</span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            <div className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
              原始画布提问足迹
            </div>
            <ul className="m-0 flex flex-col gap-1.5 pl-0 list-none text-xs leading-relaxed">
              {activeConcept.inquiry_evidence.slice(0, 6).map((ev) => (
                <li key={`${ev.hole_id}-${ev.node_id}`}>
                  <a
                    href={`${baseUrl}/${encodeURIComponent(ev.hole_id)}#node=${encodeURIComponent(ev.node_id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-start gap-1 text-accent no-underline hover:underline"
                  >
                    <ArrowUpRight className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      [{ev.hole_title}] {ev.resolved_question}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        )}

        {activeModule && (
          <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
              <Layers className="h-3.5 w-3.5" />
              专题子岛 (Topic module)
            </div>
            <h3 className="m-0 text-[15px] font-semibold text-ink-bold">{activeModule.name}</h3>
            {activeModule.one_liner && (
              <p className="m-0 text-xs leading-relaxed text-ink-dim">{activeModule.one_liner}</p>
            )}
            {activeModule.causal_spine.length > 0 && (
              <>
                <div className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                  有向机制因果主线
                </div>
                <ol className="m-0 flex flex-col gap-2 pl-4 text-xs leading-relaxed text-ink">
                  {activeModule.causal_spine.map((step) => (
                    <li key={`${step.concept_id}-${step.order}`}>
                      <button
                        type="button"
                        onClick={() => onSelect({ kind: "concept", id: step.concept_id })}
                        className="font-semibold text-ink-bold hover:text-accent"
                      >
                        {conceptById.get(step.concept_id)?.canonical ?? step.concept_id}
                      </button>{" "}
                      <span className="text-ink-dim">({step.role_label})</span>
                      {step.causal_link_to_next && (
                        <div className="mt-0.5 text-[11px] text-warn">→ {step.causal_link_to_next}</div>
                      )}
                    </li>
                  ))}
                </ol>
              </>
            )}
          </section>
        )}

        {activeFrontier && (
          <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-success">
              <Compass className="h-3.5 w-3.5" />
              潜在探索边界 · Frontier
            </div>
            <h3 className="m-0 text-[15px] font-semibold text-ink-bold">{activeFrontier.label}</h3>
            {activeFrontier.context_overview && (
              <p className="m-0 text-xs leading-relaxed text-ink">
                <strong className="font-semibold text-ink-bold">此前出现概览：</strong>
                {activeFrontier.context_overview}
              </p>
            )}
            {activeFrontier.why_frontier && (
              <p className="m-0 text-xs leading-relaxed text-ink">
                <strong className="font-semibold text-ink-bold">桥接价值：</strong>
                {activeFrontier.why_frontier}
              </p>
            )}
            {activeFrontier.suggested_questions.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                {activeFrontier.suggested_questions.map((q) => (
                  <a
                    key={q}
                    href={`${baseUrl}/?ask=${encodeURIComponent(q)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-between gap-2 rounded-lg border border-line bg-surface-head px-2.5 py-1.5 text-xs text-accent no-underline transition-colors hover:border-line-focus hover:bg-hl"
                  >
                    <span>新建画布探索：{q}</span>
                    <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
                  </a>
                ))}
              </div>
            )}
          </section>
        )}

        {activeLink && (
          <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-warn">
              <GitBranch className="h-3.5 w-3.5" />
              横向机理边 · {activeLink.kind}
            </div>
            <h3 className="m-0 text-[15px] font-semibold text-ink-bold">{activeLink.label}</h3>
            <p className="m-0 text-xs leading-relaxed text-ink">{activeLink.explanation}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => onSelect({ kind: "concept", id: activeLink.source_concept_id })}
                className="rounded-full border border-line bg-surface-head px-2.5 py-0.5 text-[11.5px] text-accent transition-colors hover:border-line-focus hover:bg-hl"
              >
                {conceptById.get(activeLink.source_concept_id)?.canonical ?? activeLink.source_concept_id}
              </button>
              <span className="text-xs text-ink-faint">↔</span>
              <button
                type="button"
                onClick={() => onSelect({ kind: "concept", id: activeLink.target_concept_id })}
                className="rounded-full border border-line bg-surface-head px-2.5 py-0.5 text-[11.5px] text-accent transition-colors hover:border-line-focus hover:bg-hl"
              >
                {conceptById.get(activeLink.target_concept_id)?.canonical ?? activeLink.target_concept_id}
              </button>
            </div>
          </section>
        )}

        {!hasSpecificSelection && activeContinent && (
          <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
              {activeContinent.title} · 子岛与边界
            </div>
            <div className="flex flex-wrap gap-1.5">
              {index.modules
                .filter((m) => activeContinent.module_ids.includes(m.id))
                .map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onSelect({ kind: "module", id: m.id })}
                    className="rounded-full border border-line bg-surface-head px-2.5 py-0.5 text-[11.5px] text-ink transition-colors hover:border-line-focus hover:text-ink-bold"
                  >
                    {m.name} {m.continent_ids.length >= 2 ? `(×${m.continent_ids.length})` : ""}
                  </button>
                ))}
            </div>
            {activeContinent.frontier_ids.length > 0 && (
              <>
                <div className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
                  相关 Frontier
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {index.frontiers
                    .filter((f) => activeContinent.frontier_ids.includes(f.id))
                    .slice(0, 6)
                    .map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => onSelect({ kind: "frontier", id: f.id })}
                        className="rounded-full border border-line bg-surface-head px-2.5 py-0.5 text-[11.5px] text-success transition-colors hover:border-line-focus hover:bg-hl"
                      >
                        ◇ {f.label}
                      </button>
                    ))}
                </div>
              </>
            )}
          </section>
        )}

        <FeedbackPanel
          targetKind={fbKind}
          targetId={fbId}
          targetLabel={fbLabel}
          onSubmitted={onFeedbackSubmitted}
        />
      </div>
    </div>
  );
}
