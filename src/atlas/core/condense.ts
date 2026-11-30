/**
 * Anti-dilution structural condenser for AI-generated node answers.
 *
 * Design invariant:
 *   User questions, selected anchors, and human notes are NEVER condensed.
 *   Only verbose AI prose is structurally distilled before entering the LLM
 *   Pass-1 context, preserving headings, direct answer lead, bold terms,
 *   formula lines, branched anchor neighborhoods, and correction caveats while
 *   stripping repetitive textbook elaboration so the LLM focuses on the user's
 *   true thinking trajectory instead of being diluted by AI verbosity.
 */

export interface CondenseOptions {
  /** Snippets inside this node that child nodes selected to branch from. */
  childSelectedTexts?: string[];
  /** Character cap for the condensed AI reference skeleton. */
  maxChars?: number;
}

export interface CondensedAnswer {
  /** Compact structural skeleton safe to place inside <ai_answer_reference>. */
  skeleton: string;
  /** Extracted section headings for structural overview. */
  headings: string[];
  /** Bolded or emphasized key terms found in the answer. */
  emphasizedTerms: string[];
  /** Compression ratio (condensed / original). */
  compressionRatio: number;
  originalChars: number;
  condensedChars: number;
}

const CORRECTION_RE = /(纠正|纠错|误解|常见误区|并不是|不是.*而是|关键区别|本质区别|注意：|核心结论)/;
const FORMULA_RE = /([=≈→←↔]|\\frac|\\sum|\\partial|\$\$|tanh|softmax|ReLU|GELU|SwiGLU|W_[0-9a-zA-Z]|h_t)/;

function stripCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, (block) => {
    const firstLine = block.split("\n")[0]?.trim() ?? "```";
    return `${firstLine} [code omitted] \`\`\``;
  });
}

function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function extractEmphasizedTerms(markdown: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const match of markdown.matchAll(/\*\*([^*\n]{2,48})\*\*/g)) {
    const raw = (match[1] ?? "").replace(/[：:，,。.；;]+$/g, "").trim();
    if (!raw || raw.length < 2 || /^\d+[.、]?$/.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(raw);
    if (terms.length >= 24) break;
  }
  return terms;
}

function findAnchorNeighborhood(plainLines: string[], selectedText: string): string | null {
  const needle = selectedText.replace(/\s+/g, " ").trim().slice(0, 40);
  if (needle.length < 3) return null;
  const lowerNeedle = needle.toLowerCase();
  for (let i = 0; i < plainLines.length; i += 1) {
    const line = plainLines[i] ?? "";
    if (line.toLowerCase().includes(lowerNeedle)) {
      const prev = i > 0 ? (plainLines[i - 1] ?? "") : "";
      const next = i + 1 < plainLines.length ? (plainLines[i + 1] ?? "") : "";
      const joined = [prev, line, next]
        .filter((part) => part.length > 0 && !part.startsWith("#"))
        .join(" ")
        .slice(0, 220);
      return joined || null;
    }
  }
  return null;
}

export function condenseAiAnswer(markdown: string, options: CondenseOptions = {}): CondensedAnswer {
  const originalChars = markdown.length;
  const maxChars = options.maxChars ?? 820;
  const childSelectedTexts = options.childSelectedTexts ?? [];

  if (!markdown.trim()) {
    return {
      skeleton: "",
      headings: [],
      emphasizedTerms: [],
      compressionRatio: 1,
      originalChars: 0,
      condensedChars: 0,
    };
  }

  const stripped = stripCodeBlocks(markdown);
  const rawLines = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^\|?[-:\s|]+\|?$/.test(line));

  const headings: string[] = [];
  for (const line of rawLines) {
    const m = /^(#{1,4})\s+(.+)$/.exec(line);
    if (m?.[2]) {
      const headingText = cleanInlineMarkdown(m[2]);
      if (headingText) headings.push(headingText);
    }
  }

  const emphasizedTerms = extractEmphasizedTerms(stripped);

  // Short answers don't need aggressive surgery — keep clean & readable.
  if (originalChars <= maxChars) {
    const compact = rawLines.map(cleanInlineMarkdown).join("\n").slice(0, maxChars);
    return {
      skeleton: compact,
      headings,
      emphasizedTerms,
      compressionRatio: originalChars ? compact.length / originalChars : 1,
      originalChars,
      condensedChars: compact.length,
    };
  }

  const sections: string[] = [];
  let budget = maxChars;
  const pushSection = (label: string, body: string): void => {
    const clean = body.trim();
    if (!clean || budget <= 40) return;
    const entry = `${label}: ${clean}`;
    const sliced = entry.length > budget ? `${entry.slice(0, Math.max(24, budget - 1))}…` : entry;
    sections.push(sliced);
    budget -= sliced.length + 1;
  };

  // 1. Direct answer lead (first 1-2 substantive non-heading lines)
  const bodyLines = rawLines.filter((line) => !/^#{1,6}\s/.test(line) && !/^---+$/.test(line));
  const lead = bodyLines.slice(0, 2).map(cleanInlineMarkdown).join(" ").slice(0, 220);
  if (lead) pushSection("核心回应", lead);

  // 2. Section outline (preserves full scope of AI reply without prose dilution)
  if (headings.length > 0) {
    pushSection("结构小节", headings.slice(0, 10).join(" | ").slice(0, 200));
  }

  // 3. Correction / distinction / core mechanism lines (high epistemic value)
  const highValueLines: string[] = [];
  for (const line of bodyLines.slice(2)) {
    const cleaned = cleanInlineMarkdown(line);
    if (cleaned.length < 12 || cleaned.length > 260) continue;
    if (CORRECTION_RE.test(cleaned) || (FORMULA_RE.test(cleaned) && highValueLines.length < 2)) {
      highValueLines.push(cleaned);
      if (highValueLines.length >= 3) break;
    }
  }
  if (highValueLines.length > 0) {
    pushSection("关键机制/纠偏", highValueLines.join(" / ").slice(0, 240));
  }

  // 4. Anchor neighborhoods where the user forked children
  if (childSelectedTexts.length > 0) {
    const plainLines = rawLines.map(cleanInlineMarkdown);
    const neighborhoods: string[] = [];
    for (const sel of childSelectedTexts.slice(0, 3)) {
      const found = findAnchorNeighborhood(plainLines, sel);
      if (found && !neighborhoods.includes(found)) neighborhoods.push(found);
    }
    if (neighborhoods.length > 0) {
      pushSection("分叉锚点语境", neighborhoods.join(" | ").slice(0, 200));
    }
  }

  // 5. Emphasized key terms (essential for surfacing unbranched Frontier concepts!)
  if (emphasizedTerms.length > 0) {
    pushSection("文中加粗术语", emphasizedTerms.slice(0, 14).join("、"));
  }

  const skeleton = sections.join("\n");
  return {
    skeleton,
    headings,
    emphasizedTerms,
    compressionRatio: originalChars ? skeleton.length / originalChars : 1,
    originalChars,
    condensedChars: skeleton.length,
  };
}
