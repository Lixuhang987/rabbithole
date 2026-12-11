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
  onFeedbackSubmitted: (res: unknown) => void;
}

export function InspectorDrawer({
  index,
  selected,
  activeContinentId,
  rabbitholeUrl,
  onSelect,
  onSelectContinent,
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
    <aside className="v3-inspector">
      {activeConcept && (
        <section className="v3-card">
          <div className="v3-card-kicker">共享底层概念</div>
          <h3>{activeConcept.canonical}</h3>
          <div className="v3-tag-row">
            {activeConcept.continent_ids.map((cid) => (
              <button key={cid} type="button" className="v3-chip" onClick={() => onSelectContinent(cid)}>
                {contById.get(cid)?.title ?? cid}
              </button>
            ))}
          </div>
          {activeConcept.mechanisms.length > 0 && (
            <ul className="v3-list">
              {activeConcept.mechanisms.slice(0, 4).map((m) => (
                <li key={`${m.node_id}-${m.label}`}>
                  <strong>{m.label}</strong>：{m.summary}
                </li>
              ))}
            </ul>
          )}
          <div className="v3-subhead">原始画布提问足迹</div>
          <ul className="v3-list">
            {activeConcept.inquiry_evidence.slice(0, 6).map((ev) => (
              <li key={`${ev.hole_id}-${ev.node_id}`}>
                <a
                  href={`${baseUrl}/${encodeURIComponent(ev.hole_id)}#node=${encodeURIComponent(ev.node_id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  ↗ [{ev.hole_title}] {ev.resolved_question}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      {activeModule && (
        <section className="v3-card">
          <div className="v3-card-kicker">专题子岛 (Topic module)</div>
          <h3>{activeModule.name}</h3>
          <p className="v3-meta-text">{activeModule.one_liner}</p>
          {activeModule.causal_spine.length > 0 && (
            <>
              <div className="v3-subhead">有向机制因果主线</div>
              <ol className="v3-spine-list">
                {activeModule.causal_spine.map((step) => (
                  <li key={`${step.concept_id}-${step.order}`}>
                    <strong>{conceptById.get(step.concept_id)?.canonical ?? step.concept_id}</strong>{" "}
                    <span className="v3-meta-text">({step.role_label})</span>
                    {step.causal_link_to_next && (
                      <div className="v3-spine-next">→ {step.causal_link_to_next}</div>
                    )}
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      )}

      {activeFrontier && (
        <section className="v3-card">
          <div className="v3-card-kicker">潜在探索边界 · Frontier</div>
          <h3>{activeFrontier.label}</h3>
          {activeFrontier.context_overview && (
            <p className="v3-frontier-sec">
              <strong>此前出现概览：</strong>
              {activeFrontier.context_overview}
            </p>
          )}
          {activeFrontier.why_frontier && (
            <p className="v3-frontier-sec">
              <strong>桥接价值：</strong>
              {activeFrontier.why_frontier}
            </p>
          )}
          {activeFrontier.suggested_questions.length > 0 && (
            <div className="v3-frontier-qs">
              {activeFrontier.suggested_questions.map((q) => (
                <a
                  key={q}
                  className="v3-chip"
                  href={`${baseUrl}/?ask=${encodeURIComponent(q)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  新建画布探索：{q} ↗
                </a>
              ))}
            </div>
          )}
        </section>
      )}

      {activeLink && (
        <section className="v3-card">
          <div className="v3-card-kicker">横向机理边 · {activeLink.kind}</div>
          <h3>{activeLink.label}</h3>
          <p>{activeLink.explanation}</p>
          <div className="v3-tag-row">
            <button
              type="button"
              className="v3-chip"
              onClick={() => onSelect({ kind: "concept", id: activeLink.source_concept_id })}
            >
              {conceptById.get(activeLink.source_concept_id)?.canonical ?? activeLink.source_concept_id}
            </button>
            <span>↔</span>
            <button
              type="button"
              className="v3-chip"
              onClick={() => onSelect({ kind: "concept", id: activeLink.target_concept_id })}
            >
              {conceptById.get(activeLink.target_concept_id)?.canonical ?? activeLink.target_concept_id}
            </button>
          </div>
        </section>
      )}

      {activeContinent && (
        <section className="v3-card">
          <div className="v3-card-kicker">本大陆专题子岛与共享桥梁</div>
          <div className="v3-tag-row">
            {index.modules
              .filter((m) => activeContinent.module_ids.includes(m.id))
              .map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="v3-chip"
                  onClick={() => onSelect({ kind: "module", id: m.id })}
                >
                  {m.name} {m.continent_ids.length >= 2 ? `(复用×${m.continent_ids.length})` : ""}
                </button>
              ))}
          </div>
          <div className="v3-subhead">相关 Frontier</div>
          <div className="v3-tag-row">
            {index.frontiers
              .filter((f) => activeContinent.frontier_ids.includes(f.id))
              .slice(0, 6)
              .map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className="v3-chip v3-chip-frontier"
                  onClick={() => onSelect({ kind: "frontier", id: f.id })}
                >
                  ◇ {f.label}
                </button>
              ))}
          </div>
        </section>
      )}

      <FeedbackPanel
        targetKind={fbKind}
        targetId={fbId}
        targetLabel={fbLabel}
        onSubmitted={onFeedbackSubmitted}
      />
    </aside>
  );
}
