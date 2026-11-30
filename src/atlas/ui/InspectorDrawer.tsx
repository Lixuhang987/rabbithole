import {
  ArrowUpRight,
  CheckCircle2,
  Compass,
  Copy,
  GitFork,
  Layers,
  MessageSquareWarning,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import type {
  AtlasConcept,
  AtlasIndex,
  AtlasTerritory,
  FrontierItem,
  LocalLinkBreadth,
  MechanismBridge,
} from "../core/schema.js";
import type { AtlasSelection } from "./SemanticMap.js";

interface InspectorDrawerProps {
  index: AtlasIndex;
  selection: AtlasSelection;
  rabbitholeUrl: string;
  localBreadth: LocalLinkBreadth;
  onClose: () => void;
  onSelect: (selection: AtlasSelection) => void;
  onFocusConcept: (conceptId: string) => void;
  onDrillTerritory: (territoryId: string | null) => void;
  onQuickAction: (payload: Record<string, unknown>) => Promise<void>;
  onOpenFeedback: (target: {
    target_kind: "territory" | "concept" | "bridge" | "frontier";
    target_id: string;
    target_label: string;
  }) => void;
  onToast: (msg: string) => void;
}

function holeCardLink(baseUrl: string, holeId: string, nodeId: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return `${cleanBase}/${encodeURIComponent(holeId)}#${encodeURIComponent(nodeId)}`;
}

const ACT_LABELS: Record<string, string> = {
  concept_lookup: "概念查询",
  mechanism_deepdive: "机制深挖",
  mental_model_check: "心智模型校验",
  revisit_forgotten: "遗忘回访",
  correction: "认知纠偏",
  explicit_todo: "自留 Todo",
  root_exploration: "探索起点",
};

export function InspectorDrawer({
  index,
  selection,
  rabbitholeUrl,
  localBreadth,
  onClose,
  onSelect,
  onFocusConcept,
  onDrillTerritory,
  onQuickAction,
  onOpenFeedback,
  onToast,
}: InspectorDrawerProps) {
  if (!selection) return null;

  const breadthRank: Record<LocalLinkBreadth, number> = { low: 0, medium: 1, high: 2 };

  const conceptsById = new Map<string, AtlasConcept>(index.concepts.map((c) => [c.id, c]));
  const territoriesById = new Map<string, AtlasTerritory>(index.territories.map((t) => [t.id, t]));
  const bridgesById = new Map<string, MechanismBridge>(index.bridges.map((b) => [b.id, b]));
  const frontiersById = new Map<string, FrontierItem>(index.frontiers.map((f) => [f.id, f]));

  if (selection.kind === "territory") {
    const territory = territoriesById.get(selection.id);
    if (!territory) return null;
    const members = territory.concept_ids
      .map((cid) => conceptsById.get(cid))
      .filter((c): c is AtlasConcept => Boolean(c));
    const tFrontiers = territory.frontier_ids
      .map((fid) => frontiersById.get(fid))
      .filter((f): f is FrontierItem => Boolean(f));

    return (
      <aside className="atlas-drawer">
        <div className="drawer-header">
          <div>
            <span className="drawer-kind-tag">
              <Compass size={11} /> {territory.is_leaf ? "专题岛屿 · Leaf Island" : "主题大陆 · Continent"}
            </span>
            <h2 className="drawer-title">{territory.name}</h2>
          </div>
          <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <div className="drawer-body">
          <p style={{ margin: 0, lineHeight: 1.55, color: "var(--fg)" }}>{territory.description}</p>
          <div className="badge-row">
            <span className="meta-badge">{territory.hole_ids.length} 个关联画布</span>
            <span className="meta-badge">{territory.thread_count} 条探索脉络</span>
            <span className="meta-badge">{territory.concept_ids.length} 个概念</span>
          </div>

          {!territory.is_leaf && territory.children_ids.length > 0 && (
            <div>
              <h3 className="drawer-section-title">
                <Layers size={11} style={{ marginRight: 4, verticalAlign: "-1px" }} />
                下属专题子岛（点击下钻）
              </h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {territory.children_ids
                  .map((cid) => territoriesById.get(cid))
                  .filter((child): child is AtlasTerritory => Boolean(child))
                  .map((child) => (
                    <button
                      key={child.id}
                      type="button"
                      className="evidence-card"
                      style={{ textAlign: "left", cursor: "pointer" }}
                      onClick={() => {
                        onSelect({ kind: "territory", id: child.id });
                        onDrillTerritory(child.id);
                      }}
                    >
                      <div className="evidence-meta">
                        <strong style={{ color: "var(--fg-bold)", fontSize: 13 }}>{child.name}</strong>
                        <span>{child.concept_ids.length} 概念</span>
                      </div>
                      <div className="evidence-step">{child.description}</div>
                    </button>
                  ))}
              </div>
            </div>
          )}

          {territory.causal_spine.length > 0 && (
            <div>
              <h3 className="drawer-section-title">机制因果主线（{territory.causal_spine.length} 步）</h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {territory.causal_spine.map((step, idx) => {
                  const sc = conceptsById.get(step.concept_id);
                  return (
                    <button
                      key={`${step.concept_id}-${step.order}`}
                      type="button"
                      className="evidence-card spine-card"
                      style={{ textAlign: "left", cursor: "pointer" }}
                      onClick={() => {
                        onSelect({ kind: "concept", id: step.concept_id });
                        onFocusConcept(step.concept_id);
                      }}
                    >
                      <div className="evidence-meta">
                        <strong style={{ color: "var(--warn)", fontSize: 12.5 }}>
                          {idx + 1}. {sc?.canonical ?? step.concept_id}
                        </strong>
                        <span>{step.role_label}</span>
                      </div>
                      {step.causal_link_to_next && (
                        <div className="evidence-step" style={{ color: "var(--fg-dim)" }}>
                          ↳ {step.causal_link_to_next}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <h3 className="drawer-section-title">岛内核心概念地标（点击定位）</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {members.slice(0, 18).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="evidence-card"
                  style={{ textAlign: "left", cursor: "pointer" }}
                  onClick={() => {
                    onSelect({ kind: "concept", id: c.id });
                    onFocusConcept(c.id);
                  }}
                >
                  <div className="evidence-meta">
                    <strong style={{ color: "var(--fg-bold)", fontSize: 13 }}>{c.canonical}</strong>
                    <span>
                      {c.revisit.is_revisited ? "↻ 回访 · " : ""}
                      {c.inquiry_evidence.length} 次追问
                    </span>
                  </div>
                  {c.mechanisms[0] && <div className="evidence-step">{c.mechanisms[0].label}</div>}
                </button>
              ))}
            </div>
          </div>

          {tFrontiers.length > 0 && (
            <div>
              <h3 className="drawer-section-title">海岸线待探索边界（{tFrontiers.length}）</h3>
              <div className="badge-row">
                {tFrontiers.map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    className="tag-chip"
                    onClick={() => onSelect({ kind: "frontier", id: f.id })}
                  >
                    {f.kind === "explicit_todo" ? `⚑ ${f.label}` : f.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <div className="drawer-actions">
          <button
            type="button"
            className="atlas-btn"
            onClick={() =>
              onOpenFeedback({
                target_kind: "territory",
                target_id: territory.id,
                target_label: territory.name,
              })
            }
          >
            <MessageSquareWarning size={13} /> 评价此岛屿划分
          </button>
        </div>
      </aside>
    );
  }

  if (selection.kind === "concept") {
    const concept = conceptsById.get(selection.id);
    if (!concept) return null;
    const connectedBridges = index.bridges.filter(
      (b) => b.source_concept_id === concept.id || b.target_concept_id === concept.id,
    );

    return (
      <aside className="atlas-drawer">
        <div className="drawer-header">
          <div>
            <span className="drawer-kind-tag">概念地标 · Concept</span>
            <h2 className="drawer-title">{concept.canonical}</h2>
            {concept.aliases.length > 0 && (
              <div style={{ fontSize: 11.5, color: "var(--fg-dim)", marginTop: 3 }}>
                别名：{concept.aliases.join(" / ")}
              </div>
            )}
          </div>
          <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="drawer-body">
          <div className="badge-row">
            <span className="meta-badge">{concept.inquiry_evidence.length} 次主动追问</span>
            <span className="meta-badge">{concept.revisit.distinct_holes} 个画布</span>
            {concept.revisit.is_revisited && (
              <span className="meta-badge revisit">
                ↻ 跨时空回访{concept.revisit.span_days >= 1 ? `（跨 ${concept.revisit.span_days} 天）` : ""}
              </span>
            )}
            {concept.revisit.has_forgotten_signal && <span className="meta-badge revisit">曾标记遗忘</span>}
            {concept.revisit.has_correction_signal && <span className="meta-badge revisit">含认知纠偏</span>}
          </div>

          {concept.abstract_tags.length > 0 && (
            <div className="badge-row">
              {concept.abstract_tags.map((tag) => (
                <span key={tag} className="meta-badge abstract-tag">
                  # {tag}
                </span>
              ))}
            </div>
          )}

          {(() => {
            const maxR = breadthRank[localBreadth];
            const locals = index.local_links
              .filter(
                (l) =>
                  breadthRank[l.breadth] <= maxR &&
                  (l.source_concept_id === concept.id || l.target_concept_id === concept.id),
              )
              .slice(0, 8);
            if (locals.length === 0) return null;
            return (
              <div>
                <h3 className="drawer-section-title">
                  局部关联网络（{locals.length} ·{" "}
                  {localBreadth === "low" ? "低" : localBreadth === "medium" ? "中" : "高"}广度）
                </h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  {locals.map((l) => {
                    const otherId =
                      l.source_concept_id === concept.id ? l.target_concept_id : l.source_concept_id;
                    const other = conceptsById.get(otherId);
                    return (
                      <button
                        key={l.id}
                        type="button"
                        className="evidence-card"
                        style={{ textAlign: "left", cursor: "pointer" }}
                        onClick={() => {
                          onSelect({ kind: "concept", id: otherId });
                          onFocusConcept(otherId);
                        }}
                      >
                        <div className="evidence-meta">
                          <strong style={{ color: "var(--accent)" }}>→ {other?.canonical ?? otherId}</strong>
                          <span>{l.breadth}</span>
                        </div>
                        <div className="evidence-step">{l.label}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })()}

          {concept.mechanisms.length > 0 && (
            <div>
              <h3 className="drawer-section-title">提炼的底层机制</h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {concept.mechanisms.map((m) => (
                  <div key={`${m.hole_id}-${m.node_id}-${m.label}`} className="evidence-card">
                    <div className="evidence-q">{m.label}</div>
                    <div className="evidence-step">{m.summary}</div>
                    <div className="evidence-quote">“{m.evidence_quote}”</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {connectedBridges.length > 0 && (
            <div>
              <h3 className="drawer-section-title">跨分支机制航线（{connectedBridges.length}）</h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {connectedBridges.map((b) => {
                  const otherId =
                    b.source_concept_id === concept.id ? b.target_concept_id : b.source_concept_id;
                  const other = conceptsById.get(otherId);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className="evidence-card"
                      style={{ textAlign: "left", cursor: "pointer" }}
                      onClick={() => onSelect({ kind: "bridge", id: b.id })}
                    >
                      <div className="evidence-meta">
                        <strong style={{ color: "var(--success)" }}>↔ {other?.canonical ?? otherId}</strong>
                        <span>{b.is_cross_hole ? "跨画布" : "跨分支"}</span>
                      </div>
                      <div className="evidence-step">{b.label}</div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <h3 className="drawer-section-title">跨画布追问时间线（原始证据）</h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {concept.inquiry_evidence.map((ev) => (
                <div key={`${ev.hole_id}-${ev.node_id}-${ev.thread_id}`} className="evidence-card">
                  <div className="evidence-meta">
                    <span>
                      《{ev.hole_title.slice(0, 22)}》 · {ev.created_at?.slice(0, 10) ?? "无日期"}
                    </span>
                    <span>{ACT_LABELS[ev.inquiry_act] ?? ev.inquiry_act}</span>
                  </div>
                  <div className="evidence-q">{ev.resolved_question}</div>
                  {ev.selected_text && (
                    <div className="evidence-quote">选区锚点：{ev.selected_text.slice(0, 140)}</div>
                  )}
                  <div className="evidence-step">{ev.thinking_step}</div>
                  <a
                    className="jump-link"
                    href={holeCardLink(rabbitholeUrl, ev.hole_id, ev.node_id)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    跳回原 Rabbithole Canvas 卡片 <ArrowUpRight size={13} />
                  </a>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="drawer-actions">
          <button
            type="button"
            className="atlas-btn"
            onClick={() =>
              onOpenFeedback({
                target_kind: "concept",
                target_id: concept.id,
                target_label: concept.canonical,
              })
            }
          >
            <MessageSquareWarning size={13} /> 评价 / 纠偏此概念
          </button>
        </div>
      </aside>
    );
  }

  if (selection.kind === "bridge") {
    const bridge = bridgesById.get(selection.id);
    if (!bridge) return null;
    const src = conceptsById.get(bridge.source_concept_id);
    const tgt = conceptsById.get(bridge.target_concept_id);

    return (
      <aside className="atlas-drawer">
        <div className="drawer-header">
          <div>
            <span className="drawer-kind-tag bridge">
              <GitFork size={11} /> {bridge.verified_by_llm ? "深层机制共振 · LLM 精判" : "跨分支候选关联"}
            </span>
            <h2 className="drawer-title">{bridge.label}</h2>
          </div>
          <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <div className="drawer-body">
          <div className="badge-row">
            <button
              type="button"
              className="tag-chip"
              onClick={() => {
                onSelect({ kind: "concept", id: bridge.source_concept_id });
                onFocusConcept(bridge.source_concept_id);
              }}
            >
              {src?.canonical ?? bridge.source_concept_id}
            </button>
            <span style={{ alignSelf: "center", color: "var(--fg-dim)" }}>↔</span>
            <button
              type="button"
              className="tag-chip"
              onClick={() => {
                onSelect({ kind: "concept", id: bridge.target_concept_id });
                onFocusConcept(bridge.target_concept_id);
              }}
            >
              {tgt?.canonical ?? bridge.target_concept_id}
            </button>
          </div>

          <p style={{ margin: 0, lineHeight: 1.6, color: "var(--fg-bold)" }}>{bridge.explanation}</p>

          <div>
            <h3 className="drawer-section-title">路径 A 原文证据</h3>
            <div className="evidence-card">
              <div className="evidence-meta">
                <span>《{bridge.source_evidence.hole_title}》</span>
              </div>
              <div className="evidence-q">{bridge.source_evidence.resolved_question}</div>
              {bridge.source_evidence.quote && (
                <div className="evidence-quote">“{bridge.source_evidence.quote}”</div>
              )}
              <a
                className="jump-link"
                href={holeCardLink(
                  rabbitholeUrl,
                  bridge.source_evidence.hole_id,
                  bridge.source_evidence.node_id,
                )}
                target="_blank"
                rel="noreferrer"
              >
                跳回路径 A 原卡片 <ArrowUpRight size={13} />
              </a>
            </div>
          </div>

          <div>
            <h3 className="drawer-section-title">路径 B 原文证据</h3>
            <div className="evidence-card">
              <div className="evidence-meta">
                <span>《{bridge.target_evidence.hole_title}》</span>
              </div>
              <div className="evidence-q">{bridge.target_evidence.resolved_question}</div>
              {bridge.target_evidence.quote && (
                <div className="evidence-quote">“{bridge.target_evidence.quote}”</div>
              )}
              <a
                className="jump-link"
                href={holeCardLink(
                  rabbitholeUrl,
                  bridge.target_evidence.hole_id,
                  bridge.target_evidence.node_id,
                )}
                target="_blank"
                rel="noreferrer"
              >
                跳回路径 B 原卡片 <ArrowUpRight size={13} />
              </a>
            </div>
          </div>
        </div>
        <div className="drawer-actions">
          <button
            type="button"
            className="atlas-btn danger"
            onClick={() =>
              void onQuickAction({
                action: "block_bridge",
                source_concept_id: bridge.source_concept_id,
                target_concept_id: bridge.target_concept_id,
              })
            }
          >
            屏蔽此牵强连线
          </button>
          <button
            type="button"
            className="atlas-btn"
            onClick={() =>
              onOpenFeedback({
                target_kind: "bridge",
                target_id: bridge.id,
                target_label: bridge.label,
              })
            }
          >
            <MessageSquareWarning size={13} /> 评价并沉淀规则
          </button>
        </div>
      </aside>
    );
  }

  const frontier = frontiersById.get(selection.id);
  if (!frontier) return null;

  return (
    <aside className="atlas-drawer">
      <div className="drawer-header">
        <div>
          <span className="drawer-kind-tag frontier">
            <Sparkles size={11} />{" "}
            {frontier.kind === "explicit_todo" ? "自留伏笔 · Todo" : "潜在探索边界 · Frontier"}
          </span>
          <h2 className="drawer-title">{frontier.label}</h2>
        </div>
        <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
          <X size={14} />
        </button>
      </div>
      <div className="drawer-body">
        {frontier.context_overview || frontier.why_frontier ? (
          <>
            {frontier.context_overview && (
              <div className="evidence-card">
                <div className="evidence-meta">
                  <strong style={{ color: "var(--fg-bold)" }}>此前出现场景概览</strong>
                  <span>
                    {frontier.branch_count} 分支 · {frontier.hole_count} 画布
                  </span>
                </div>
                <div className="evidence-step">{frontier.context_overview}</div>
              </div>
            )}
            {frontier.why_frontier && (
              <div className="evidence-card" style={{ borderColor: "var(--warn)" }}>
                <div className="evidence-meta">
                  <strong style={{ color: "var(--warn)" }}>为什么它是一个 Frontier</strong>
                </div>
                <div className="evidence-step">{frontier.why_frontier}</div>
              </div>
            )}
            {frontier.suggested_questions.length > 0 && (
              <div>
                <h3 className="drawer-section-title">潜在切入问句（点击复制）</h3>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {frontier.suggested_questions.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className="evidence-card"
                      style={{ textAlign: "left", cursor: "pointer" }}
                      onClick={() => {
                        void navigator.clipboard?.writeText(q);
                        onToast("已复制探索问句");
                      }}
                    >
                      <div className="evidence-meta">
                        <span style={{ color: "var(--fg-bold)" }}>{q}</span>
                        <Copy size={12} />
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : (
          <p style={{ margin: 0, lineHeight: 1.6, color: "var(--fg)" }}>{frontier.reason}</p>
        )}
        <p style={{ margin: 0, fontSize: 11.5, color: "var(--fg-dim)", lineHeight: 1.5 }}>
          提示：未出现主动追问仅代表缺乏可观察探索记录，不代表你不理解。当你真正发起追问并刷新地图后，它会自动从海岸边界并入已探索大陆。
        </p>

        {frontier.anchor_concept_ids.length > 0 && (
          <div>
            <h3 className="drawer-section-title">关联的已探索地标</h3>
            <div className="badge-row">
              {frontier.anchor_concept_ids.map((cid) => {
                const c = conceptsById.get(cid);
                return (
                  <button
                    key={cid}
                    type="button"
                    className="tag-chip"
                    onClick={() => {
                      onSelect({ kind: "concept", id: cid });
                      onFocusConcept(cid);
                    }}
                  >
                    {c?.canonical ?? cid}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div>
          <h3 className="drawer-section-title">出现上下文与原文引语</h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {frontier.mentions.map((m) => (
              <div
                key={`${m.hole_id}-${m.node_id}-${m.role}-${m.quote.slice(0, 16)}`}
                className="evidence-card"
              >
                <div className="evidence-meta">
                  <span>《{m.hole_title}》</span>
                  <span>{m.role}</span>
                </div>
                <div className="evidence-quote">“{m.quote}”</div>
                <a
                  className="jump-link"
                  href={holeCardLink(rabbitholeUrl, m.hole_id, m.node_id)}
                  target="_blank"
                  rel="noreferrer"
                >
                  前往原卡片展开探索 <ArrowUpRight size={13} />
                </a>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="drawer-actions">
        {frontier.status === "frontier" ? (
          <button
            type="button"
            className="atlas-btn"
            onClick={() =>
              void onQuickAction({
                action: "dismiss_frontier",
                concept_key: frontier.kind === "explicit_todo" ? frontier.id : frontier.concept_id,
              })
            }
          >
            <CheckCircle2 size={13} /> 标记已熟悉 / 不再提示
          </button>
        ) : (
          <button
            type="button"
            className="atlas-btn"
            onClick={() =>
              void onQuickAction({
                action: "restore_frontier",
                concept_key: frontier.kind === "explicit_todo" ? frontier.id : frontier.concept_id,
              })
            }
          >
            <RotateCcw size={13} /> 恢复显示
          </button>
        )}
        <button
          type="button"
          className="atlas-btn"
          onClick={() =>
            onOpenFeedback({
              target_kind: "frontier",
              target_id: frontier.id,
              target_label: frontier.label,
            })
          }
        >
          <MessageSquareWarning size={13} /> 评价此边界
        </button>
      </div>
    </aside>
  );
}
