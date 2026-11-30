import { Brain, Check, Send, Trash2, X } from "lucide-react";
import { useState } from "react";
import type {
  AtlasOverrides,
  AtlasRules,
  FeedbackRecord,
  FeedbackTargetKind,
  RuleScope,
} from "../core/schema.js";

const QUICK_TAGS_BY_KIND: Record<FeedbackTargetKind, string[]> = {
  territory: ["岛屿划分太碎", "岛屿合并过度", "命名不准确"],
  concept: ["概念应合并", "太泛/属于背景词", "漏了关键机制", "归类到错的岛屿"],
  bridge: ["连线牵强/太泛", "机制解释不准", "很有启发（正向）"],
  frontier: ["已知/太基础", "暂不关心", "提炼不够准确"],
  global: ["提取过于偏AI百科", "概念粒度太细", "希望更聚焦底层机制"],
};

interface FeedbackModalProps {
  target: {
    target_kind: FeedbackTargetKind;
    target_id: string;
    target_label: string;
  };
  onClose: () => void;
  onSubmit: (payload: {
    target_kind: FeedbackTargetKind;
    target_id: string;
    target_label: string;
    tags: string[];
    comment: string;
  }) => Promise<{ reflection_summary: string; applied_l1_count: number; applied_l2_count: number }>;
}

export function FeedbackModal({ target, onClose, onSubmit }: FeedbackModalProps) {
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<{
    reflection_summary: string;
    applied_l1_count: number;
    applied_l2_count: number;
  } | null>(null);

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  };

  const handleSubmit = async () => {
    if (selectedTags.length === 0 && !comment.trim()) return;
    setSubmitting(true);
    try {
      const res = await onSubmit({
        ...target,
        tags: selectedTags,
        comment: comment.trim(),
      });
      setResult(res);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" role="dialog" aria-modal="true" aria-label={target.target_label}>
        <div className="drawer-header">
          <div>
            <span className="drawer-kind-tag">
              <Brain size={11} /> 读者评价 · 自进化反思
            </span>
            <h2 className="drawer-title">{target.target_label}</h2>
          </div>
          <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="modal-body">
          {result ? (
            <div className="evidence-card" style={{ borderColor: "var(--success)" }}>
              <div
                className="evidence-q"
                style={{ color: "var(--success)", display: "flex", alignItems: "center", gap: 6 }}
              >
                <Check size={15} /> AI 反思完成并已沉淀记忆
              </div>
              <div className="evidence-step">{result.reflection_summary}</div>
              <div className="badge-row">
                <span className="meta-badge">L1 硬覆盖即时生效：{result.applied_l1_count} 条</span>
                <span className="meta-badge">L2 进化规则更新：{result.applied_l2_count} 条</span>
              </div>
            </div>
          ) : (
            <>
              <div>
                <h3 className="drawer-section-title">哪里生成得不好？（可多选）</h3>
                <div className="badge-row">
                  {QUICK_TAGS_BY_KIND[target.target_kind].map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={`tag-chip ${selectedTags.includes(tag) ? "selected" : ""}`}
                      onClick={() => toggleTag(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <h3 className="drawer-section-title">补充说明（AI 将反思并提炼为规则/覆盖）</h3>
                <textarea
                  className="feedback-textarea"
                  placeholder="例如：不要把纯缩写名当成核心概念；我更关心软硬件边界和底层计算机制..."
                  value={comment}
                  onChange={(e) => setComment(e.target.value)}
                />
              </div>
            </>
          )}
        </div>

        <div className="drawer-actions" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="atlas-btn" onClick={onClose}>
            {result ? "关闭" : "取消"}
          </button>
          {!result && (
            <button
              type="button"
              className="atlas-btn primary"
              disabled={submitting || (selectedTags.length === 0 && !comment.trim())}
              onClick={() => void handleSubmit()}
            >
              <Send size={13} /> {submitting ? "AI 反思中..." : "提交并进化"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

interface RulesManagerModalProps {
  rules: AtlasRules;
  overrides: AtlasOverrides;
  feedbackHistory: FeedbackRecord[];
  onClose: () => void;
  onSaveRules: (rules: AtlasRules) => Promise<void>;
}

const SCOPE_LABELS: Record<RuleScope, string> = {
  extraction_rules: "Pass 1 脉络蒸馏规则（防稀释与概念提炼）",
  bridge_rules: "Pass 2 机制共振规则（跨分支连线标准）",
  territory_rules: "Pass 2 岛屿组织规则（主题聚类粒度）",
  frontier_rules: "Frontier 边界过滤规则（待探索提示偏好）",
};

export function RulesManagerModal({
  rules,
  overrides,
  feedbackHistory,
  onClose,
  onSaveRules,
}: RulesManagerModalProps) {
  const scopes: RuleScope[] = ["extraction_rules", "bridge_rules", "territory_rules", "frontier_rules"];

  const toggleRule = (scope: RuleScope, ruleId: string) => {
    const next: AtlasRules = {
      ...rules,
      [scope]: rules[scope].map((r) => (r.id === ruleId ? { ...r, enabled: !r.enabled } : r)),
    };
    void onSaveRules(next);
  };

  const deleteRule = (scope: RuleScope, ruleId: string) => {
    const next: AtlasRules = {
      ...rules,
      [scope]: rules[scope].filter((r) => r.id !== ruleId),
    };
    void onSaveRules(next);
  };

  return (
    <div className="modal-backdrop">
      <div
        className="modal-card"
        style={{ width: "min(640px, 100%)" }}
        role="dialog"
        aria-modal="true"
        aria-label="Atlas 规则库"
      >
        <div className="drawer-header">
          <div>
            <span className="drawer-kind-tag">
              <Brain size={11} /> 自进化记忆与规则面板
            </span>
            <h2 className="drawer-title">Atlas 规则库与确定性覆盖层</h2>
          </div>
          <button type="button" className="atlas-btn" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="modal-body">
          <div className="badge-row">
            <span className="meta-badge">L1 概念合并：{overrides.merges.length}</span>
            <span className="meta-badge">L1 屏蔽连线：{overrides.blocked_bridges.length}</span>
            <span className="meta-badge">L1 忽略边界：{overrides.dismissed_frontiers.length}</span>
            <span className="meta-badge">L1 岛屿锚定：{Object.keys(overrides.territory_pins).length}</span>
          </div>

          {scopes.map((scope) => (
            <div key={scope}>
              <h3 className="drawer-section-title">
                {SCOPE_LABELS[scope]}（{rules[scope].length}/{rules.max_per_scope}）
              </h3>
              {rules[scope].length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--fg-faint)" }}>
                  暂无规则。点击地图任意元素右上角的「评价」即可让 AI 自动反思提炼。
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {rules[scope].map((r) => (
                    <div
                      key={r.id}
                      className="evidence-card"
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        opacity: r.enabled ? 1 : 0.45,
                      }}
                    >
                      <label
                        style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, cursor: "pointer" }}
                      >
                        <input type="checkbox" checked={r.enabled} onChange={() => toggleRule(scope, r.id)} />
                        <span>{r.text}</span>
                      </label>
                      <button
                        type="button"
                        className="atlas-btn danger"
                        onClick={() => deleteRule(scope, r.id)}
                        title="删除规则"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}

          {feedbackHistory.length > 0 && (
            <div>
              <h3 className="drawer-section-title">最近反思日志（{feedbackHistory.length}）</h3>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {feedbackHistory.slice(0, 6).map((fb) => (
                  <div key={fb.id} className="evidence-card">
                    <div className="evidence-meta">
                      <span>{fb.target_label}</span>
                      <span>{fb.created_at.slice(0, 16).replace("T", " ")}</span>
                    </div>
                    <div className="evidence-step">{fb.reflection_summary}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
