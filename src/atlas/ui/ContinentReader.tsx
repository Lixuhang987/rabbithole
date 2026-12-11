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
      nodes.push(<strong key={keyIdx++}>{token.slice(2, -2)}</strong>);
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
              className="v3-source-chip"
              href={targetUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="跳回 Rabbithole 原画布节点"
            >
              {label}
            </a>,
          );
        } else if (/^https?:\/\//.test(href)) {
          nodes.push(
            <a key={keyIdx++} href={href} target="_blank" rel="noopener noreferrer">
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
      <div className="v3-reader-empty">
        <p>请从左侧选择一个主题大陆，或点击「增量刷新 Atlas」编译学习库。</p>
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
        <blockquote key={`bq-${blockKey++}`} className="v3-frontier-callout">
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
    <div className="v3-reader">
      <div className="v3-reader-header">
        <div>
          <div className="v3-reader-badges">
            <span className={`v3-badge ${continent.pinned ? "v3-badge-pinned" : "v3-badge-auto"}`}>
              {continent.origin === "user_global_ask" ? "★ 全局提问大陆 · Pinned" : "AI 主题大陆"}
            </span>
            <span className="v3-meta-text">
              {continent.module_ids.length} 个子岛 · {continent.concept_ids.length} 个共享概念 ·{" "}
              {continent.hole_ids.length} 个画布
            </span>
          </div>
          {continent.steering_notes && (
            <div className="v3-steer-note">微调偏好：{continent.steering_notes}</div>
          )}
        </div>
        <button
          type="button"
          className="v3-btn v3-btn-primary"
          disabled={evolving}
          onClick={() => onEvolve(continent.id)}
        >
          {evolving ? "演进中…" : "演进更新"}
        </button>
      </div>

      {bridgeConcepts.length > 0 && (
        <div className="v3-bridge-strip">
          <span className="v3-bridge-strip-label">跨大陆共享桥梁概念：</span>
          {bridgeConcepts.slice(0, 12).map((c) => (
            <button key={c.id} type="button" className="v3-bridge-pill" onClick={() => onSelectConcept(c.id)}>
              {c.canonical} ({c.convergence_count})
            </button>
          ))}
        </div>
      )}

      <article className="v3-reader-body" onMouseUp={handleMouseUp}>
        {blocks.length > 0 ? (
          blocks
        ) : (
          <p className="v3-meta-text">该大陆尚无综合文档，点击右上角「演进更新」即可生成。</p>
        )}
      </article>

      {selectedText && (
        <form className="v3-highlight-launch" onSubmit={launchExploration}>
          <div className="v3-highlight-preview">
            选中片段：{selectedText.slice(0, 90)}
            {selectedText.length > 90 ? "…" : ""}
          </div>
          <div className="v3-highlight-controls">
            <input
              type="text"
              value={followUpQuestion}
              onChange={(e) => setFollowUpQuestion(e.target.value)}
              placeholder="输入要深入追问的问题…"
            />
            <select value={targetHoleId} onChange={(e) => setTargetHoleId(e.target.value)}>
              <option value="">新建独立画布（推荐）</option>
              {allHoles.map((h) => (
                <option key={h.id} value={h.id}>
                  追加到：{h.title.slice(0, 28)}
                </option>
              ))}
            </select>
            <button type="submit" className="v3-btn v3-btn-primary">
              开始探索 ↗
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
