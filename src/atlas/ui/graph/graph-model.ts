import type { AtlasIndex } from "../../core/schema.js";
import type { ContinentFilterMode, GraphEdge, GraphNode } from "./types.js";

export interface AtlasGraphModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  nodeById: Map<string, GraphNode>;
  neighborsByNodeId: Map<string, Set<string>>;
  incidentEdgesByNodeId: Map<string, Set<string>>;
  continentHighlightIds: Set<string> | null;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

export function conceptGraphId(id: string): string {
  return `concept:${id}`;
}

export function moduleGraphId(id: string): string {
  return `module:${id}`;
}

export function frontierGraphId(id: string): string {
  return `frontier:${id}`;
}

/**
 * Projects AtlasIndex into a flat, Continent-free knowledge graph where
 * Continents act purely as logical filters (isolate vs highlight).
 * Concepts, TopicModules, and active Frontiers are all emitted as nodes.
 */
export function buildAtlasGraphModel(params: {
  index: AtlasIndex;
  continentFilterId: string | null;
  filterMode: ContinentFilterMode;
}): AtlasGraphModel {
  const { index, continentFilterId, filterMode } = params;

  const allNodes: GraphNode[] = [];
  const allNodeById = new Map<string, GraphNode>();

  for (const c of index.concepts) {
    const id = conceptGraphId(c.id);
    const node: GraphNode = {
      id,
      entityId: c.id,
      kind: "concept",
      label: c.canonical,
      radius: 4.5,
      degree: 0,
      isBridge: c.convergence_count >= 2,
      continentIds: [...c.continent_ids],
      x: 0,
      y: 0,
    };
    allNodes.push(node);
    allNodeById.set(id, node);
  }

  for (const m of index.modules) {
    const id = moduleGraphId(m.id);
    const node: GraphNode = {
      id,
      entityId: m.id,
      kind: "module",
      label: m.name,
      radius: clamp(5.2 + Math.sqrt(Math.max(m.concept_ids.length, 1)) * 0.9, 5.5, 9.5),
      degree: 0,
      isBridge: m.continent_ids.length >= 2,
      continentIds: [...m.continent_ids],
      x: 0,
      y: 0,
    };
    allNodes.push(node);
    allNodeById.set(id, node);
  }

  for (const f of index.frontiers) {
    if (f.status === "dismissed") continue;
    const id = frontierGraphId(f.id);
    const node: GraphNode = {
      id,
      entityId: f.id,
      kind: "frontier",
      label: f.label,
      radius: 4.6,
      degree: 0,
      isBridge: false,
      continentIds: [...f.continent_ids],
      x: 0,
      y: 0,
    };
    allNodes.push(node);
    allNodeById.set(id, node);
  }

  const allEdges: GraphEdge[] = [];
  const seenLateralPairs = new Set<string>();

  for (const l of index.lateral_links) {
    const sourceId = conceptGraphId(l.source_concept_id);
    const targetId = conceptGraphId(l.target_concept_id);
    if (!allNodeById.has(sourceId) || !allNodeById.has(targetId) || sourceId === targetId) continue;
    seenLateralPairs.add(pairKey(sourceId, targetId));
    allEdges.push({
      id: `lat:${l.id}`,
      sourceId,
      targetId,
      kind: l.kind,
      weight: l.weight,
      label: l.label,
      lateralLinkId: l.id,
    });
  }

  for (const m of index.modules) {
    const mId = moduleGraphId(m.id);
    if (!allNodeById.has(mId)) continue;
    for (const cid of m.concept_ids) {
      const cId = conceptGraphId(cid);
      if (!allNodeById.has(cId)) continue;
      allEdges.push({
        id: `mc:${m.id}:${cid}`,
        sourceId: mId,
        targetId: cId,
        kind: "module_concept",
        weight: 0.75,
      });
    }
  }

  for (const f of index.frontiers) {
    if (f.status === "dismissed") continue;
    const fId = frontierGraphId(f.id);
    if (!allNodeById.has(fId)) continue;
    let attached = false;
    for (const aid of f.anchor_concept_ids) {
      const cId = conceptGraphId(aid);
      if (allNodeById.has(cId)) {
        allEdges.push({
          id: `fa:${f.id}:${aid}`,
          sourceId: fId,
          targetId: cId,
          kind: "frontier_anchor",
          weight: 0.55,
        });
        attached = true;
      }
    }
    if (!attached && f.module_ids[0]) {
      const mId = moduleGraphId(f.module_ids[0]);
      if (allNodeById.has(mId)) {
        allEdges.push({
          id: `fm:${f.id}:${f.module_ids[0]}`,
          sourceId: fId,
          targetId: mId,
          kind: "frontier_anchor",
          weight: 0.5,
        });
      }
    }
  }

  // Add top retrieval links for organic nebula density without duplicating lateral links
  const sortedRetrieval = [...(index.retrieval_links ?? [])].sort((a, b) => b.weight - a.weight);
  const retrievalPerConcept = new Map<string, number>();
  const seenRetrievalPairs = new Set<string>();
  let retrievalCount = 0;

  for (const rl of sortedRetrieval) {
    if (retrievalCount >= 700) break;
    const sourceId = conceptGraphId(rl.source_concept_id);
    const targetId = conceptGraphId(rl.target_concept_id);
    if (!allNodeById.has(sourceId) || !allNodeById.has(targetId) || sourceId === targetId) continue;
    const pk = pairKey(sourceId, targetId);
    if (seenLateralPairs.has(pk) || seenRetrievalPairs.has(pk)) continue;
    const sc = retrievalPerConcept.get(sourceId) ?? 0;
    const tc = retrievalPerConcept.get(targetId) ?? 0;
    if (sc >= 5 || tc >= 5) continue;
    seenRetrievalPairs.add(pk);
    retrievalPerConcept.set(sourceId, sc + 1);
    retrievalPerConcept.set(targetId, tc + 1);
    retrievalCount += 1;
    allEdges.push({
      id: `ret:${rl.id}`,
      sourceId,
      targetId,
      kind: "retrieval",
      weight: rl.weight,
    });
  }

  // Apply logical Continent filter
  let nodes = allNodes;
  let edges = allEdges;
  let continentHighlightIds: Set<string> | null = null;

  if (continentFilterId) {
    const matching = new Set(
      allNodes.filter((n) => n.continentIds.includes(continentFilterId)).map((n) => n.id),
    );
    if (filterMode === "isolate") {
      nodes = allNodes.filter((n) => matching.has(n.id));
      edges = allEdges.filter((e) => matching.has(e.sourceId) && matching.has(e.targetId));
    } else {
      continentHighlightIds = matching;
    }
  }

  const nodeById = new Map<string, GraphNode>(nodes.map((n) => [n.id, n]));
  const neighborsByNodeId = new Map<string, Set<string>>();
  const incidentEdgesByNodeId = new Map<string, Set<string>>();

  for (const n of nodes) {
    neighborsByNodeId.set(n.id, new Set());
    incidentEdgesByNodeId.set(n.id, new Set());
  }

  for (const e of edges) {
    const sNode = nodeById.get(e.sourceId);
    const tNode = nodeById.get(e.targetId);
    if (!sNode || !tNode) continue;
    sNode.degree += 1;
    tNode.degree += 1;
    neighborsByNodeId.get(e.sourceId)?.add(e.targetId);
    neighborsByNodeId.get(e.targetId)?.add(e.sourceId);
    incidentEdgesByNodeId.get(e.sourceId)?.add(e.id);
    incidentEdgesByNodeId.get(e.targetId)?.add(e.id);
  }

  for (const n of nodes) {
    if (n.kind === "concept") {
      n.radius = clamp(3.2 + Math.sqrt(n.degree) * 1.45 + (n.isBridge ? 1.5 : 0), 3.4, 11.5);
    }
  }

  // Golden-angle spiral deterministic seed ordered by degree (hubs near center)
  const orderedForSeed = [...nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  orderedForSeed.forEach((n, idx) => {
    const r = 18 * Math.sqrt(idx + 1);
    const theta = idx * goldenAngle;
    n.x = Math.cos(theta) * r;
    n.y = Math.sin(theta) * r;
  });

  return {
    nodes,
    edges,
    nodeById,
    neighborsByNodeId,
    incidentEdgesByNodeId,
    continentHighlightIds,
  };
}
