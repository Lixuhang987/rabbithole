import type { GraphEdge, GraphNode, GraphRenderer, GraphRenderFrame } from "./types.js";

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  targetRadius: number,
  k: number,
): void {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < targetRadius + 8 / k) return;
  const ux = dx / len;
  const uy = dy / len;
  const tipX = x2 - ux * (targetRadius + 2.5 / k);
  const tipY = y2 - uy * (targetRadius + 2.5 / k);
  const size = Math.max(3.5, 5.5 / k ** 0.5);
  const angle = Math.atan2(uy, ux);
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - size * Math.cos(angle - 0.42), tipY - size * Math.sin(angle - 0.42));
  ctx.lineTo(tipX - size * Math.cos(angle + 0.42), tipY - size * Math.sin(angle + 0.42));
  ctx.closePath();
  ctx.fill();
}

function edgeColor(edge: GraphEdge, frame: GraphRenderFrame, emphasized: boolean): string {
  const { theme } = frame;
  if (!emphasized) return theme.edgeRest;
  if (edge.kind === "causal") return theme.edgeCausal;
  if (edge.kind === "contrast") return theme.edgeContrast;
  if (edge.kind === "resonance") return theme.edgeResonance;
  return theme.edgeHighlight;
}

function drawSingleNode(
  ctx: CanvasRenderingContext2D,
  node: GraphNode,
  alpha: number,
  emphasis: number,
  isPrimaryFocus: boolean,
  frame: GraphRenderFrame,
): void {
  const { theme, viewport } = frame;
  const k = viewport.k;
  const r = node.radius * (1 + emphasis * 0.24);

  ctx.save();
  ctx.globalAlpha = alpha;

  // Soft radial glow around hovered / selected node
  if (isPrimaryFocus || emphasis > 0.72) {
    const glowR = r * 3.1;
    const grad = ctx.createRadialGradient(node.x, node.y, r * 0.4, node.x, node.y, glowR);
    grad.addColorStop(0, theme.nodeHighlight);
    grad.addColorStop(1, "transparent");
    ctx.save();
    ctx.globalAlpha = alpha * (isPrimaryFocus ? 0.3 : 0.18);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(node.x, node.y, glowR, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  if (node.kind === "frontier") {
    const d = r * 1.18;
    ctx.beginPath();
    ctx.moveTo(node.x, node.y - d);
    ctx.lineTo(node.x + d, node.y);
    ctx.lineTo(node.x, node.y + d);
    ctx.lineTo(node.x - d, node.y);
    ctx.closePath();
    ctx.fillStyle = isPrimaryFocus ? theme.nodeHighlight : theme.bg;
    ctx.fill();
    ctx.lineWidth = Math.max(1.1, 1.5 / k ** 0.45);
    ctx.strokeStyle = isPrimaryFocus ? theme.nodeHighlight : theme.nodeFrontier;
    ctx.stroke();
    ctx.restore();
    return;
  }

  if (node.kind === "module") {
    ctx.beginPath();
    ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
    ctx.fillStyle = isPrimaryFocus
      ? theme.nodeHighlight
      : emphasis > 0.3
        ? theme.nodeNeighbor
        : theme.nodeModule;
    ctx.fill();

    // Crisp outer ring distinguishes TopicModules without heavy boxes
    ctx.beginPath();
    ctx.arc(node.x, node.y, r + 2.4 / k ** 0.35, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(0.85, 1.15 / k ** 0.4);
    ctx.strokeStyle = isPrimaryFocus ? theme.nodeHighlight : theme.nodeModule;
    ctx.globalAlpha = alpha * (isPrimaryFocus ? 0.85 : 0.48);
    ctx.stroke();
    ctx.restore();
    return;
  }

  // SharedConcept dot
  ctx.beginPath();
  ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
  ctx.fillStyle = isPrimaryFocus
    ? theme.nodeHighlight
    : emphasis > 0.3
      ? theme.nodeNeighbor
      : node.degree >= 6 || node.isBridge
        ? theme.nodeConceptStrong
        : theme.nodeConcept;
  ctx.fill();

  if (isPrimaryFocus) {
    ctx.lineWidth = Math.max(1.2, 1.8 / k ** 0.45);
    ctx.strokeStyle = theme.bg;
    ctx.stroke();
  } else if (node.isBridge) {
    ctx.beginPath();
    ctx.arc(node.x, node.y, r + 1.8 / k ** 0.35, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(0.65, 0.85 / k ** 0.4);
    ctx.strokeStyle = emphasis > 0.3 ? theme.nodeHighlight : theme.nodeConceptStrong;
    ctx.globalAlpha = alpha * (emphasis > 0.3 ? 0.65 : 0.28);
    ctx.stroke();
  }

  ctx.restore();
}

export function renderGraphCanvas2D(ctx: CanvasRenderingContext2D, frame: GraphRenderFrame): void {
  const { nodes, edges, nodeById, viewport, anim, hoveredNodeId, selectedNodeId, selectedLinkId, theme } =
    frame;
  const { width, height, dpr, x: vx, y: vy, k } = viewport;
  if (width <= 0 || height <= 0) return;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  ctx.translate(vx, vy);
  ctx.scale(k, k);

  const restEdgeWidth = Math.max(0.45, 0.72 / k ** 0.55);
  const focusEdgeWidth = Math.max(0.9, 1.35 / k ** 0.55);

  // 1. Rest edges pass
  const focusedEdges: GraphEdge[] = [];
  ctx.lineCap = "round";

  for (const edge of edges) {
    const eAlpha = anim.edgeAlpha.get(edge.id) ?? 0.25;
    const eEmph = anim.edgeEmphasis.get(edge.id) ?? 0;
    const isSelLink = selectedLinkId !== null && edge.lateralLinkId === selectedLinkId;
    if (eEmph > 0.08 || isSelLink) {
      focusedEdges.push(edge);
      continue;
    }
    if (eAlpha < 0.012) continue;
    const s = nodeById.get(edge.sourceId);
    const t = nodeById.get(edge.targetId);
    if (!s || !t) continue;
    ctx.globalAlpha = eAlpha;
    ctx.strokeStyle = theme.edgeRest;
    ctx.lineWidth = restEdgeWidth;
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(t.x, t.y);
    ctx.stroke();
  }

  // 2. Highlighted / semantic edges pass
  for (const edge of focusedEdges) {
    const s = nodeById.get(edge.sourceId);
    const t = nodeById.get(edge.targetId);
    if (!s || !t) continue;
    const eAlpha = anim.edgeAlpha.get(edge.id) ?? 0.85;
    const eEmph = anim.edgeEmphasis.get(edge.id) ?? 0.8;
    const isSelLink = selectedLinkId !== null && edge.lateralLinkId === selectedLinkId;
    const color = edgeColor(edge, frame, true);

    ctx.save();
    ctx.globalAlpha = Math.max(eAlpha, isSelLink ? 0.95 : 0);
    ctx.strokeStyle = color;
    ctx.lineWidth = isSelLink ? focusEdgeWidth * 1.7 : focusEdgeWidth * (0.85 + eEmph * 0.4);
    if (edge.kind === "contrast") {
      ctx.setLineDash([4 / k, 3 / k]);
    }
    ctx.beginPath();
    ctx.moveTo(s.x, s.y);
    ctx.lineTo(t.x, t.y);
    ctx.stroke();
    ctx.setLineDash([]);

    if (edge.kind === "causal" && (eEmph > 0.35 || isSelLink)) {
      ctx.fillStyle = color;
      drawArrowHead(ctx, s.x, s.y, t.x, t.y, t.radius, k);
    }
    ctx.restore();
  }

  // 3. Nodes pass: rest nodes first, emphasized nodes on top
  const topNodes: Array<{ node: GraphNode; alpha: number; emphasis: number; isPrimary: boolean }> = [];
  for (const node of nodes) {
    const alpha = anim.nodeAlpha.get(node.id) ?? 0.85;
    const emphasis = anim.nodeEmphasis.get(node.id) ?? 0;
    const isPrimary = node.id === hoveredNodeId || node.id === selectedNodeId;
    if (isPrimary || emphasis > 0.15) {
      topNodes.push({ node, alpha, emphasis, isPrimary });
    } else if (alpha > 0.015) {
      drawSingleNode(ctx, node, alpha, emphasis, false, frame);
    }
  }
  topNodes.sort((a, b) => a.emphasis - b.emphasis || Number(a.isPrimary) - Number(b.isPrimary));
  for (const item of topNodes) {
    drawSingleNode(ctx, item.node, item.alpha, item.emphasis, item.isPrimary, frame);
  }

  // 4. Screen-space collision-culled labels pass
  const fontSizeWorld = Math.max(9.5, Math.min(13.5, 11.5 / k ** 0.25)) / k;
  ctx.font = `500 ${fontSizeWorld}px ${theme.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";

  const labelCandidates: Array<{
    node: GraphNode;
    alpha: number;
    emphasis: number;
    isPrimary: boolean;
    priority: number;
  }> = [];

  for (const node of nodes) {
    const labelAlpha = anim.nodeLabelAlpha.get(node.id) ?? 0;
    if (labelAlpha < 0.04) continue;
    const isPrimary = node.id === hoveredNodeId || node.id === selectedNodeId;
    const emphasis = anim.nodeEmphasis.get(node.id) ?? 0;
    const priority = (isPrimary ? 10000 : 0) + emphasis * 500 + node.degree;
    labelCandidates.push({ node, alpha: labelAlpha, emphasis, isPrimary, priority });
  }
  labelCandidates.sort((a, b) => b.priority - a.priority);

  const occupied: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const padScreen = 6;
  const fontPxScreen = fontSizeWorld * k;

  for (const item of labelCandidates) {
    const { node, alpha, isPrimary, emphasis } = item;
    const text = node.label.length > 22 ? `${node.label.slice(0, 21)}…` : node.label;
    const sx = node.x * k + vx;
    const sy = (node.y + node.radius * (1 + emphasis * 0.24)) * k + vy + 4;
    if (sx < -120 || sx > width + 120 || sy < -40 || sy > height + 40) continue;

    const estW = Math.min(165, text.length * fontPxScreen * 0.78);
    const box = {
      x1: sx - estW / 2 - padScreen,
      y1: sy - 2,
      x2: sx + estW / 2 + padScreen,
      y2: sy + fontPxScreen + 4,
    };

    if (!isPrimary) {
      let overlaps = false;
      for (const o of occupied) {
        if (box.x1 < o.x2 && box.x2 > o.x1 && box.y1 < o.y2 && box.y2 > o.y1) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
    }
    occupied.push(box);

    const textY = node.y + node.radius * (1 + emphasis * 0.24) + 4 / k;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineJoin = "round";
    ctx.lineWidth = 3.2 / k;
    ctx.strokeStyle = theme.bg;
    ctx.strokeText(text, node.x, textY);
    ctx.fillStyle = isPrimary || emphasis > 0.2 ? theme.labelPrimary : theme.labelMuted;
    ctx.fillText(text, node.x, textY);
    ctx.restore();
  }

  ctx.restore();
}

export function createCanvas2DRenderer(canvas: HTMLCanvasElement): GraphRenderer {
  const ctx = canvas.getContext("2d", { alpha: false });
  return {
    resize(width: number, height: number, dpr: number) {
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
    },
    render(frame: GraphRenderFrame) {
      if (!ctx) return;
      renderGraphCanvas2D(ctx, frame);
    },
    destroy() {
      // No external resources held
    },
  };
}
