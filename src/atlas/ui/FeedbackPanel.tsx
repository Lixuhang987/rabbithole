import type React from "react";
import { useState } from "react";
import type { FeedbackTargetKind } from "../core/schema.js";

const QUICK_TAGS: Record<FeedbackTargetKind, string[]> = {
  continent: ["划分太碎", "合并过度", "命名不准确"],
  module: ["因果主线不准", "命名不准确", "概念缺失"],
  concept: ["概念应合并", "太泛/属于背景词", "漏了关键机制"],
  lateral_link: ["连线牵强/太泛", "机制解释不准", "很有启发"],
  frontier: ["已知/太基础", "暂不关心", "提炼不够准确"],
  global: ["提取过于偏AI百科", "概念粒度太细", "希望更聚焦底层机制"],
};

interface FeedbackPanelProps {
  targetKind: FeedbackTargetKind;
  targetId: string;
  targetLabel: string;
  onSubmitted: (res: unknown) => void;
}

export function FeedbackPanel({ targetKind, targetId, targetLabel, onSubmitted }: FeedbackPanelProps) {
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [comment, setComment] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState("");

  const toggleTag = (tag: string) => {
    setSelectedTags((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!selectedTags.length && !comment.trim()) || submitting) return;
    setSubmitting(true);
    setNotice("");
    try {
      const resp = await fetch("/api/atlas/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target_kind: targetKind,
          target_id: targetId,
          target_label: targetLabel,
          tags: selectedTags,
          comment: comment.trim(),
        }),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = (await resp.json()) as { record?: { reflection_summary?: string } };
      setSelectedTags([]);
      setComment("");
      setNotice(json.record?.reflection_summary ?? "已沉淀反馈规则");
      onSubmitted(json);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="v3-card">
      <div className="v3-card-kicker">自进化反馈 · {targetLabel.slice(0, 24)}</div>
      <div className="v3-tag-row">
        {QUICK_TAGS[targetKind].map((tag) => (
          <button
            key={tag}
            type="button"
            className={`v3-chip ${selectedTags.includes(tag) ? "is-selected" : ""}`}
            onClick={() => toggleTag(tag)}
          >
            {tag}
          </button>
        ))}
      </div>
      <form className="v3-fb-form" onSubmit={handleSubmit}>
        <textarea
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="补充反馈意见（将沉淀为后续编译规则）…"
        />
        <button type="submit" className="v3-btn" disabled={submitting}>
          {submitting ? "提交中…" : "提交并进化规则"}
        </button>
      </form>
      {notice && <div className="v3-meta-text">{notice}</div>}
    </section>
  );
}
