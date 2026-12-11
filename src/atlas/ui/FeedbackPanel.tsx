import { Check, MessageSquarePlus } from "lucide-react";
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
    <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-surface p-3.5">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-dim">
        <MessageSquarePlus className="h-3.5 w-3.5 text-ink-dim" />
        <span className="truncate">自进化反馈 · {targetLabel.slice(0, 24)}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {QUICK_TAGS[targetKind].map((tag) => {
          const active = selectedTags.includes(tag);
          return (
            <button
              key={tag}
              type="button"
              onClick={() => toggleTag(tag)}
              className={`rounded-full border px-2.5 py-0.5 text-[11.5px] transition-colors ${
                active
                  ? "border-accent bg-accent text-accent-contrast"
                  : "border-line bg-surface-head text-ink hover:border-line-focus hover:text-ink-bold"
              }`}
            >
              {tag}
            </button>
          );
        })}
      </div>
      <form className="flex flex-col gap-2" onSubmit={handleSubmit}>
        <textarea
          rows={2}
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder="补充反馈意见（将沉淀为后续编译规则）…"
          className="w-full resize-none rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-xs text-ink-bold placeholder:text-ink-faint focus:border-line-focus focus:outline-none focus:ring-2 focus:ring-hl"
        />
        <button
          type="submit"
          disabled={submitting || (!selectedTags.length && !comment.trim())}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-line bg-surface-head px-3 py-1.5 text-xs font-medium text-ink-bold transition-colors hover:border-line-focus hover:bg-hl disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? "提交中…" : "提交并进化规则"}
        </button>
      </form>
      {notice && (
        <div className="flex items-start gap-1.5 text-[11.5px] text-success">
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
    </section>
  );
}
