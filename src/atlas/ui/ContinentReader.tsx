import { ArrowUpRight, Pin, RefreshCw, Sparkles } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type React from "react";
import { useState } from "react";
import type { Continent, SharedConcept } from "../core/schema.js";

interface ContinentReaderProps {
  continent: Continent | null;
  concepts: SharedConcept[];
  allHoles: Array<{ id: string; title: string }>;
  rabbitholeUrl: string;
  evolving: boolean;
  onEvolve: (continentId: string) => void;
  onSelectConcept: (conceptId: string) => void;
}

function renderInlineMarkdown(line: string, rabbitholeUrl: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRegex.exec(line);
  let keyIdx = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={keyIdx++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={keyIdx++} className="font-semibold text-ink-bold">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      if (linkMatch) {
        const label = linkMatch[1] ?? "";
        const href = linkMatch[2] ?? "";
        if (href.startsWith("atlas-node://")) {
          const parts = href.slice("atlas-node://".length).split("/");
          const holeId = parts[0] ?? "";
          const nodeId = parts[1] ?? "";
          const targetUrl = `${rabbitholeUrl.replace(/\/+$/, "")}/${encodeURIComponent(holeId)}#node=${encodeURIComponent(nodeId)}`;
          nodes.push(
            <a
              key={keyIdx++}
              href={targetUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="跳回 Rabbithole 原画布节点"
              className="mx-0.5 inline-flex items-center gap-0.5 rounded-full border border-line bg-surface-head px-2 py-0.5 font-sans text-[11.5px] font-medium text-accent no-underline transition-colors hover:border-line-focus hover:bg-hl"
            >
              <span>{label}</span>
              <ArrowUpRight className="h-3 w-3" />
            </a>,
          );
        } else if (/^https?:\/\//.test(href)) {
          nodes.push(
            <a
              key={keyIdx++}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
            >
              {label}
            </a>,
          );
        } else {
          nodes.push(label);
        }
      }
    }
    lastIndex = tokenRegex.lastIndex;
    match = tokenRegex.exec(line);
  }
  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

export function ContinentReader({
  continent,
  concepts,
  allHoles,
  rabbitholeUrl,
  evolving,
  onEvolve,
  onSelectConcept,
}: ContinentReaderProps) {
  const [selectedText, setSelectedText] = useState("");
  const [followUpQuestion, setFollowUpQuestion] = useState("");
  const [targetHoleId, setTargetHoleId] = useState("");

  if (!continent) {
    return (
      <div className="flex h-full items-center justify-center p-10 text-center text-sm text-ink-dim">
        请从左侧选择一个主题大陆，或点击右上角「增量刷新 Atlas」编译学习库。
      </div>
    );
  }

  const lines = (continent.document_markdown || "").replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let listItems: React.ReactNode[] = [];
  let blockKey = 0;

  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push(<ul key={`ul-${blockKey++}`}>{listItems}</ul>);
      listItems = [];
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      flushList();
      continue;
    }
    if (line.startsWith("### ")) {
      flushList();
      blocks.push(<h3 key={`h3-${blockKey++}`}>{renderInlineMarkdown(line.slice(4), rabbitholeUrl)}</h3>);
    } else if (line.startsWith("## ")) {
      flushList();
      blocks.push(<h2 key={`h2-${blockKey++}`}>{renderInlineMarkdown(line.slice(3), rabbitholeUrl)}</h2>);
    } else if (line.startsWith("# ")) {
      flushList();
      blocks.push(<h1 key={`h1-${blockKey++}`}>{renderInlineMarkdown(line.slice(2), rabbitholeUrl)}</h1>);
    } else if (line.startsWith("> ")) {
      flushList();
      blocks.push(
        <blockquote key={`bq-${blockKey++}`}>
          {renderInlineMarkdown(line.slice(2), rabbitholeUrl)}
        </blockquote>,
      );
    } else if (/^\s*[-*]\s+/.test(line)) {
      listItems.push(
        <li key={`li-${blockKey++}`}>
          {renderInlineMarkdown(line.replace(/^\s*[-*]\s+/, ""), rabbitholeUrl)}
        </li>,
      );
    } else {
      flushList();
      blocks.push(<p key={`p-${blockKey++}`}>{renderInlineMarkdown(line, rabbitholeUrl)}</p>);
    }
  }
  flushList();

  const handleMouseUp = () => {
    const sel = window.getSelection()?.toString().trim() ?? "";
    setSelectedText(sel.length >= 4 ? sel.slice(0, 400) : "");
  };

  const launchExploration = (e: React.FormEvent) => {
    e.preventDefault();
    const q = followUpQuestion.trim() || `深入探索：${selectedText.slice(0, 120)}`;
    const base = rabbitholeUrl.replace(/\/+$/, "");
    const targetUrl = targetHoleId
      ? `${base}/${encodeURIComponent(targetHoleId)}?ask=${encodeURIComponent(q)}`
      : `${base}/?ask=${encodeURIComponent(q)}`;
    window.open(targetUrl, "_blank", "noopener,noreferrer");
    setSelectedText("");
    setFollowUpQuestion("");
  };

  const bridgeConcepts = concepts.filter(
    (c) => continent.concept_ids.includes(c.id) && c.convergence_count >= 2,
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-bar/60 px-6 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                continent.pinned ? "bg-warn/15 text-warn" : "bg-hl text-accent"
              }`}
            >
              {continent.pinned ? <Pin className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
              {continent.origin === "user_global_ask" ? "全局提问大陆 · Pinned" : "AI 主题大陆"}
            </span>
            <span className="text-xs text-ink-dim">
              {continent.module_ids.length} 个子岛 · {continent.concept_ids.length} 个共享概念 ·{" "}
              {continent.hole_ids.length} 个画布
            </span>
          </div>
          {continent.steering_notes && (
            <div className="mt-1 truncate text-xs text-ink-dim">微调偏好：{continent.steering_notes}</div>
          )}
        </div>
        <button
          type="button"
          disabled={evolving}
          onClick={() => onEvolve(continent.id)}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-contrast transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${evolving ? "animate-spin" : ""}`} />
          {evolving ? "演进中…" : "演进更新"}
        </button>
      </div>

      {bridgeConcepts.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-line bg-surface-head/50 px-6 py-2">
          <span className="text-[11.5px] text-ink-dim">跨大陆桥梁概念：</span>
          {bridgeConcepts.slice(0, 12).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => onSelectConcept(c.id)}
              className="rounded-full border border-line bg-surface px-2.5 py-0.5 text-[11.5px] text-accent transition-colors hover:border-line-focus hover:bg-hl"
            >
              {c.canonical} ({c.convergence_count})
            </button>
          ))}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-7">
        <article className="atlas-prose mx-auto max-w-[740px]" onMouseUp={handleMouseUp}>
          {blocks.length > 0 ? (
            blocks
          ) : (
            <p className="text-sm text-ink-dim">该大陆尚无综合文档，点击右上角「演进更新」即可生成。</p>
          )}
        </article>
      </div>

      <AnimatePresence>
        {selectedText && (
          <motion.form
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.16, ease: [0.23, 1, 0.32, 1] }}
            onSubmit={launchExploration}
            className="flex flex-col gap-2 border-t border-line bg-bar px-6 py-3 shadow-sm"
          >
            <div className="truncate text-xs text-ink-dim">
              选中片段：{selectedText.slice(0, 90)}
              {selectedText.length > 90 ? "…" : ""}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={followUpQuestion}
                onChange={(e) => setFollowUpQuestion(e.target.value)}
                placeholder="输入要深入追问的问题…"
                className="min-w-[200px] flex-1 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs text-ink-bold placeholder:text-ink-faint focus:border-line-focus focus:outline-none focus:ring-2 focus:ring-hl"
              />
              <select
                value={targetHoleId}
                onChange={(e) => setTargetHoleId(e.target.value)}
                className="rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-ink focus:border-line-focus focus:outline-none"
              >
                <option value="">新建独立画布（推荐）</option>
                {allHoles.map((h) => (
                  <option key={h.id} value={h.id}>
                    追加到：{h.title.slice(0, 28)}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="inline-flex items-center gap-1 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-contrast transition-opacity hover:opacity-90"
              >
                开始探索
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </motion.form>
        )}
      </AnimatePresence>
    </div>
  );
}
