import { CLUSTER_GAP, layoutBranches } from "../../core/branch-layout.js";
import { boundsOverlap, shiftBounds, TREE_STACK_GAP } from "../../core/layout.js";
import { nodes, view } from "../core.js";
import { layoutCards, measureBranches } from "./branch-geometry.js";
import { applyTransform, cancelViewAnimation } from "./camera.js";
import { cardFootprint } from "./card-measure.js";
import { scheduleEdges } from "./edges.js";
import { clearCollapseStack, discardAllCollapseStacks } from "./fold.js";
import { layoutNode } from "./gestures.js";
import { r } from "./runtime.js";
import { canvasCard } from "./shared.js";

// Project the tidy position onto the existing canvas, then find room in that
// column. A free-positioned canvas can have no room between ordered neighbors.
export function positionNewBranch(node) {
  const parent = nodes[node.parent_id];
  const cards = layoutCards({ includeUnbuilt: true });
  if (!cards.includes(parent)) cards.push(parent);
  const entries = measureBranches(cards);
  const { positions, trees } = layoutBranches(entries);
  const target = positions.get(node.id);
  const origin = positions.get(parent.id);
  const tree = new Set(trees.find(({ ids }) => ids.includes(node.id)).ids);
  const x = parent.position.x + target.x - origin.x;
  const y = parent.position.y + target.y - origin.y;
  const blocked = [];
  let first = -Infinity;
  let last = Infinity;

  for (const entry of entries) {
    if (entry.id === node.id) continue;
    const other = nodes[entry.id];
    const { x: left, y: top } = other.position;
    if (x >= left + entry.width || x + node.size.w <= left) continue;

    const planned = positions.get(entry.id);
    const sameColumn = tree.has(entry.id) && planned.x === target.x;
    const gap = sameColumn && entry.parent_id !== parent.id ? CLUSTER_GAP : TREE_STACK_GAP;
    // Leave room for a pending answer to grow to its card's height cap.
    const height = other.status === "pending" ? Math.max(entry.height, other.size.h) : entry.height;
    const start = top - node.size.h - gap;
    const end = top + height + gap;
    blocked.push({ start, end });
    if (sameColumn) {
      if (planned.y < target.y) first = Math.max(first, end);
      else last = Math.min(last, start);
    }
  }

  blocked.sort((a, b) => a.start - b.start);
  const ordered = first <= last ? nearestOpenY(Math.max(first, Math.min(last, y)), blocked, first, last) : null;
  node.position = { x, y: ordered ?? nearestOpenY(y, blocked) };
  if (canvasCard(node)) layoutNode(node);
}

function nearestOpenY(y, blocked, first = -Infinity, last = Infinity) {
  let below = y;
  for (const { start, end } of blocked) {
    if (start < below && below < end) below = end;
  }
  let above = y;
  for (let i = blocked.length - 1; i >= 0; i--) {
    const { start, end } = blocked[i];
    if (start < above && above < end) above = start;
  }
  if (above < first) return below <= last ? below : null;
  if (below > last) return above;
  return y - above <= below - y ? above : below;
}

export function organizeCanvas({ roots = null, anchorId = null } = {}) {
  // A full organization replaces every saved fold restore point. Scoped
  // organization retires only the stacks in the trees it actually replaces.
  if (!roots) discardAllCollapseStacks();
  const layout = layoutBranches(measureBranches());
  const anchor = nodes[anchorId];
  const before = anchor ? { ...anchor.position } : null;
  const moved = [];
  const cards = layoutCards();
  // A fold glide is a temporary screen-space correction. A settled layout
  // supersedes it; leaving the transform alive would make a freshly arranged
  // card intercept clicks at its old visual position.
  for (const node of cards) {
    const card = node.canvasEl || node.el;
    if (!card) continue;
    card.style.transition = "";
    card.style.transform = "";
  }
  for (const tree of layout.trees) {
    if (roots && !roots.has(tree.rootId)) continue;
    const root = nodes[tree.rootId];
    const rootPosition = layout.positions.get(tree.rootId);
    let dx = roots ? root.position.x - rootPosition.x : 0;
    let dy = roots ? root.position.y - rootPosition.y : 0;
    if (roots) {
      const members = new Set(tree.ids);
      const obstacles = cards
        .filter((node) => !members.has(node.id))
        .map((node) => {
          const size = cardFootprint(node);
          return {
            minX: node.position.x,
            minY: node.position.y,
            maxX: node.position.x + size.width,
            maxY: node.position.y + size.height,
          };
        })
        .sort((a, b) => a.minY - b.minY);
      let bounds = shiftBounds(tree.bounds, dx, dy);
      for (const obstacle of obstacles) {
        if (!boundsOverlap(bounds, obstacle)) continue;
        const shift = obstacle.maxY + TREE_STACK_GAP - bounds.minY;
        dy += shift;
        bounds = shiftBounds(bounds, 0, shift);
      }
    }
    for (const id of tree.ids) {
      const node = nodes[id];
      const position = layout.positions.get(id);
      const x = position.x + dx,
        y = position.y + dy;
      if (roots) clearCollapseStack(node);
      if (Math.abs(node.position.x - x) < 0.001 && Math.abs(node.position.y - y) < 0.001) continue;
      node.position.x = x;
      node.position.y = y;
      layoutNode(node);
      moved.push(node);
    }
  }
  if (before && anchor && (before.x !== anchor.position.x || before.y !== anchor.position.y)) {
    cancelViewAnimation();
    view.x += (before.x - anchor.position.x) * view.scale;
    view.y += (before.y - anchor.position.y) * view.scale;
    applyTransform();
  }
  if (moved.length) r.lifecycle.hooks.persistNodesBulk(moved);
  scheduleEdges();
  return moved;
}
