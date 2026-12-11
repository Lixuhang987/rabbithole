/**
 * Pure, zero-dependency sanitizer for Continent overview Markdown.
 * Strips Frontier callout blockquotes (`> **新边界 · 尚无个人探索记录**：...`),
 * standalone Frontier-only sections, and trailing `(Frontier)` heading tags
 * while preserving all explored prose and legitimate blockquotes.
 */

const FRONTIER_BLOCKQUOTE_PATTERNS = [
  /(?:^|\n)\s*新边界\s*[·•:\-：]/,
  /尚无个人探索记录/,
  /(?:^|\n)\s*建议切入问题\s*[：:]/,
  /(?:^|\n)\s*(?:潜在|待展开的?)?探索边界(?:\s*[（(]?\s*Frontier\s*[）)]?)?\s*[：:·]/i,
];

const STANDALONE_FRONTIER_SECTION_RE =
  /^(?:待展开的?探索边界|未探索的新边界|潜在探索边界|相关\s*Frontier|探索边界)(?:\s*[（(][^）)]*[）)])?$/i;

const HEADING_FRONTIER_TAG_RE = /\s*[（(]\s*(?:含\s*)?Frontier\s*[）)]\s*$/i;

const PLAIN_FRONTIER_LINE_PATTERNS = [
  /^\s*新边界\s*[·•:\-：]/,
  /^\s*建议切入问题\s*[：:]/,
  /尚无个人探索记录/,
];

function stripEmphasis(text: string): string {
  return text.replace(/[*_~`]/g, "");
}

function unwrapOuterMarkdownFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  return match?.[1] ?? text;
}

function isFrontierBlockquote(rawLines: string[]): boolean {
  const inner = rawLines.map((l) => l.replace(/^\s*>\s?/, "")).join("\n");
  const plain = stripEmphasis(inner);
  return FRONTIER_BLOCKQUOTE_PATTERNS.some((re) => re.test(plain));
}

function isStandaloneFrontierHeading(title: string): boolean {
  const normalized = stripEmphasis(title)
    .trim()
    .replace(/^(?:\d+[.、)\]]|[一二三四五六七八九十]+[、.．])\s*/, "")
    .trim();
  return STANDALONE_FRONTIER_SECTION_RE.test(normalized);
}

const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/;

function isFenceClose(line: string, markerChar: string, markerLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < markerLen) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== markerChar) return false;
  }
  return true;
}

export function sanitizeContinentOverviewMarkdown(markdown: string): string {
  const normalized = unwrapOuterMarkdownFence(String(markdown || "").replace(/\r\n/g, "\n"));
  const lines = normalized.split("\n");
  const out: string[] = [];

  let i = 0;
  let skippingSectionLevel: number | null = null;
  let activeFence: { char: string; len: number } | null = null;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (activeFence) {
      if (skippingSectionLevel === null) {
        out.push(line);
      }
      if (isFenceClose(line, activeFence.char, activeFence.len)) {
        activeFence = null;
      }
      i += 1;
      continue;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen?.[1]) {
      const marker = fenceOpen[1];
      activeFence = { char: marker[0] ?? "`", len: marker.length };
      if (skippingSectionLevel === null) {
        out.push(line);
      }
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);

    if (skippingSectionLevel !== null) {
      if (headingMatch && (headingMatch[1]?.length ?? 7) <= skippingSectionLevel) {
        skippingSectionLevel = null;
      } else {
        i += 1;
        continue;
      }
    }

    if (headingMatch) {
      const hashes = headingMatch[1] ?? "#";
      const title = headingMatch[2] ?? "";
      if (hashes.length >= 2 && hashes.length <= 4 && isStandaloneFrontierHeading(title)) {
        skippingSectionLevel = hashes.length;
        i += 1;
        continue;
      }
      const cleanedTitle = title.replace(HEADING_FRONTIER_TAG_RE, "").trimEnd();
      out.push(`${hashes} ${cleanedTitle}`);
      i += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const bqLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? "")) {
        bqLines.push(lines[i] ?? "");
        i += 1;
      }
      if (!isFrontierBlockquote(bqLines)) {
        out.push(...bqLines);
      }
      continue;
    }

    const plainLine = stripEmphasis(line);
    if (PLAIN_FRONTIER_LINE_PATTERNS.some((re) => re.test(plainLine))) {
      i += 1;
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type OverviewMarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph"; text: string }
  | { type: "hr" }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "blockquote"; lines: string[] }
  | { type: "code"; lang: string; code: string }
  | { type: "mermaid"; code: string }
  | { type: "table"; headers: string[]; rows: string[][] };

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

export function parseOverviewMarkdownBlocks(markdown: string): OverviewMarkdownBlock[] {
  const sanitized = sanitizeContinentOverviewMarkdown(markdown);
  if (!sanitized) return [];

  const lines = sanitized.split("\n");
  const blocks: OverviewMarkdownBlock[] = [];
  let ulItems: string[] = [];
  let olItems: string[] = [];
  let bqLines: string[] = [];

  const flushUl = () => {
    if (ulItems.length > 0) {
      blocks.push({ type: "ul", items: ulItems });
      ulItems = [];
    }
  };

  const flushOl = () => {
    if (olItems.length > 0) {
      blocks.push({ type: "ol", items: olItems });
      olItems = [];
    }
  };

  const flushBq = () => {
    if (bqLines.length > 0) {
      const innerLines = bqLines.filter((l) => l.trim().length > 0);
      if (innerLines.length > 0) {
        blocks.push({ type: "blockquote", lines: innerLines });
      }
      bqLines = [];
    }
  };

  const flushAll = () => {
    flushUl();
    flushOl();
    flushBq();
  };

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const line = rawLine.trimEnd();

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen?.[1]) {
      flushAll();
      const marker = fenceOpen[1];
      const markerChar = marker[0] ?? "`";
      const markerLen = marker.length;
      const info = (fenceOpen[2] ?? "").trim();
      const lang = (info.split(/\s+/)[0] ?? "").toLowerCase();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const current = lines[i] ?? "";
        if (isFenceClose(current, markerChar, markerLen)) {
          i += 1;
          break;
        }
        codeLines.push(current);
        i += 1;
      }
      const code = codeLines.join("\n").trim();
      if (lang === "mermaid") {
        blocks.push({ type: "mermaid", code });
      } else {
        blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      }
      continue;
    }

    if (!line.trim()) {
      flushAll();
      i += 1;
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? "")) {
      flushAll();
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (!rowLine?.includes("|")) break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushAll();
      blocks.push({ type: "hr" });
    } else if (line.startsWith("#### ")) {
      flushAll();
      blocks.push({ type: "heading", level: 4, text: line.slice(5) });
    } else if (line.startsWith("### ")) {
      flushAll();
      blocks.push({ type: "heading", level: 3, text: line.slice(4) });
    } else if (line.startsWith("## ")) {
      flushAll();
      blocks.push({ type: "heading", level: 2, text: line.slice(3) });
    } else if (line.startsWith("# ")) {
      flushAll();
      blocks.push({ type: "heading", level: 1, text: line.slice(2) });
    } else if (/^\s*>/.test(line)) {
      flushUl();
      flushOl();
      bqLines.push(line.replace(/^\s*>\s?/, ""));
    } else if (/^\s*[-*]\s+/.test(line)) {
      flushOl();
      flushBq();
      ulItems.push(line.replace(/^\s*[-*]\s+/, ""));
    } else if (/^\s*\d+\.\s+/.test(line)) {
      flushUl();
      flushBq();
      olItems.push(line.replace(/^\s*\d+\.\s+/, ""));
    } else {
      flushAll();
      blocks.push({ type: "paragraph", text: line });
    }
    i += 1;
  }

  flushAll();
  return blocks;
}
