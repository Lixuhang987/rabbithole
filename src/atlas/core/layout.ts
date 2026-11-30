import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { polygonCentroid, polygonHull } from "d3-polygon";
import {
  ATLAS_SCHEMA_VERSION,
  type AtlasConcept,
  type AtlasLayout,
  type AtlasOverrides,
  type AtlasTerritory,
  type FrontierItem,
  fnv1aHex,
  type LandmarkLayout,
  type MechanismBridge,
  type Point2D,
  type TerritoryLayout,
} from "./schema.js";

interface IslandSimNode extends SimulationNodeDatum {
  id: string;
  radius: number;
  x: number;
  y: number;
  fx?: number | null;
  fy?: number | null;
}

interface ConceptSimNode extends SimulationNodeDatum {
  id: string;
  r: number;
  x: number;
  y: number;
  targetX?: number;
  targetY?: number;
}

interface SimEdge extends SimulationLinkDatum<IslandSimNode> {
  weight: number;
}

function deterministicUnit(seedKey: string): number {
  const hex = fnv1aHex(seedKey).slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function buildIslandCoastline(
  centerX: number,
  centerY: number,
  points: Array<{ x: number; y: number; r: number }>,
  minRadius: number,
  seedId: string,
  padding = 52,
): { hull: Point2D[]; radius: number } {
  const halo: Array<[number, number]> = [];

  if (points.length === 0) {
    const r = Math.max(minRadius, 115);
    const ring: Point2D[] = [];
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      const wobble = 0.92 + deterministicUnit(`${seedId}:empty:${i}`) * 0.16;
      ring.push([round1(centerX + Math.cos(a) * r * wobble), round1(centerY + Math.sin(a) * r * wobble)]);
    }
    return { hull: ring, radius: round1(r) };
  }

  for (const pt of points) {
    const pad = pt.r + padding;
    const samples = 8;
    for (let s = 0; s < samples; s += 1) {
      const a = (s / samples) * Math.PI * 2;
      const jitter = 0.92 + deterministicUnit(`${seedId}:${pt.x}:${pt.y}:${s}`) * 0.16;
      halo.push([pt.x + Math.cos(a) * pad * jitter, pt.y + Math.sin(a) * pad * jitter]);
    }
  }

  for (let s = 0; s < 10; s += 1) {
    const a = (s / 10) * Math.PI * 2;
    const wobble = 0.92 + deterministicUnit(`${seedId}:base:${s}`) * 0.16;
    halo.push([centerX + Math.cos(a) * minRadius * wobble, centerY + Math.sin(a) * minRadius * wobble]);
  }

  const rawHull = polygonHull(halo);
  if (!rawHull || rawHull.length < 3) {
    return buildIslandCoastline(centerX, centerY, [], minRadius, seedId, padding);
  }

  const centroid = polygonCentroid(rawHull);
  const refined: Point2D[] = [];
  let maxDist = minRadius;

  for (let i = 0; i < rawHull.length; i += 1) {
    const p1 = rawHull[i];
    const p2 = rawHull[(i + 1) % rawHull.length];
    if (!p1 || !p2) continue;

    refined.push([round1(p1[0]), round1(p1[1])]);
    const dist1 = Math.hypot(p1[0] - centerX, p1[1] - centerY);
    if (dist1 > maxDist) maxDist = dist1;

    const edgeLen = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (edgeLen > 85) {
      const mx = (p1[0] + p2[0]) / 2;
      const my = (p1[1] + p2[1]) / 2;
      const dx = mx - centroid[0];
      const dy = my - centroid[1];
      const d = Math.hypot(dx, dy) || 1;
      const indent = (deterministicUnit(`${seedId}:edge:${i}`) - 0.35) * 16;
      refined.push([round1(mx + (dx / d) * indent), round1(my + (dy / d) * indent)]);
    }
  }

  return { hull: refined, radius: round1(maxDist) };
}

interface SubtreeLayoutResult {
  territories: Map<string, TerritoryLayout>;
  concepts: Map<string, LandmarkLayout>;
  rootRadius: number;
}

/**
 * Computes a deterministic, bottom-up recursive 2D geographic layout:
 *  1. Leaf islands lay out their concepts around (0,0), with causal_spine nodes
 *     gently guided along a smooth left-to-right arc.
 *  2. Parent continents pack their child sub-islands without overlap, translate
 *     all descendant concepts/hulls, and wrap an outer coastline around them.
 *  3. Top-level continents settle with warm-start anchoring + user pins.
 *  4. Active Frontier reefs & Todo flags orbit their leaf island coastline.
 */
export function computeGeographicLayout(params: {
  territories: AtlasTerritory[];
  concepts: AtlasConcept[];
  bridges: MechanismBridge[];
  frontiers: FrontierItem[];
  previousLayout?: AtlasLayout | null;
  overrides?: AtlasOverrides;
}): AtlasLayout {
  const { territories, concepts, bridges, frontiers, previousLayout, overrides } = params;
  const territoriesById = new Map(territories.map((t) => [t.id, t]));
  const conceptsById = new Map(concepts.map((c) => [c.id, c]));

  // Pre-build intra-territory link index
  const bridgePairs = bridges.map((b) => [b.source_concept_id, b.target_concept_id] as const);

  const layoutSubtree = (territory: AtlasTerritory): SubtreeLayoutResult => {
    const tOut = new Map<string, TerritoryLayout>();
    const cOut = new Map<string, LandmarkLayout>();

    const children = territory.children_ids
      .map((cid) => territoriesById.get(cid))
      .filter((t): t is AtlasTerritory => Boolean(t));

    if (territory.is_leaf || children.length === 0) {
      const members = territory.concept_ids
        .map((cid) => conceptsById.get(cid))
        .filter((c): c is AtlasConcept => Boolean(c) && c?.status === "explored")
        .sort((a, b) => b.engagement_score - a.engagement_score || a.id.localeCompare(b.id));

      const spineIndex = new Map(territory.causal_spine.map((s, idx) => [s.concept_id, idx]));
      const spineCount = territory.causal_spine.length;
      const spineSpan = Math.max(180, (spineCount - 1) * 92);

      const localNodes: ConceptSimNode[] = members.map((c, idx) => {
        const r = Math.min(24, Math.max(9, Math.round(9 + Math.sqrt(c.engagement_score) * 3.6)));
        const sIdx = spineIndex.get(c.id);
        if (sIdx !== undefined && spineCount >= 2) {
          const frac = sIdx / (spineCount - 1) - 0.5;
          const tx = frac * spineSpan;
          const ty = Math.sin(frac * Math.PI) * -36;
          return { id: c.id, r, x: tx, y: ty, targetX: tx, targetY: ty };
        }
        const goldenAngle = idx * 2.399963229728653;
        const dist = idx === 0 ? 0 : 42 + Math.sqrt(idx) * 44;
        return {
          id: c.id,
          r,
          x: Math.cos(goldenAngle) * dist,
          y: Math.sin(goldenAngle) * dist,
        };
      });

      const memberSet = new Set(members.map((m) => m.id));
      const localLinks: Array<SimulationLinkDatum<ConceptSimNode>> = [];
      for (const [u, v] of bridgePairs) {
        if (memberSet.has(u) && memberSet.has(v)) {
          localLinks.push({ source: u, target: v });
        }
      }
      for (let i = 0; i < territory.causal_spine.length - 1; i += 1) {
        const s1 = territory.causal_spine[i];
        const s2 = territory.causal_spine[i + 1];
        if (s1 && s2 && memberSet.has(s1.concept_id) && memberSet.has(s2.concept_id)) {
          localLinks.push({ source: s1.concept_id, target: s2.concept_id });
        }
      }

      if (localNodes.length > 1) {
        const sim = forceSimulation<ConceptSimNode>(localNodes)
          .force(
            "x",
            forceX<ConceptSimNode>((d) => d.targetX ?? 0).strength((d) =>
              d.targetX !== undefined ? 0.28 : 0.12,
            ),
          )
          .force(
            "y",
            forceY<ConceptSimNode>((d) => d.targetY ?? 0).strength((d) =>
              d.targetY !== undefined ? 0.28 : 0.12,
            ),
          )
          .force("charge", forceManyBody<ConceptSimNode>().strength(-75))
          .force("collide", forceCollide<ConceptSimNode>((d) => d.r + 32).iterations(4))
          .force(
            "link",
            forceLink<ConceptSimNode, SimulationLinkDatum<ConceptSimNode>>(localLinks)
              .id((d) => d.id)
              .distance(98)
              .strength(0.18),
          )
          .stop();

        for (let tick = 0; tick < 150; tick += 1) sim.tick();
      }

      for (const ln of localNodes) {
        cOut.set(ln.id, { x: round1(ln.x), y: round1(ln.y), r: ln.r });
      }

      const minR = Math.round(105 + Math.sqrt(Math.max(1, members.length)) * 32);
      const { hull, radius } = buildIslandCoastline(
        0,
        0,
        localNodes.map((n) => ({ x: n.x, y: n.y, r: n.r })),
        minR,
        territory.id,
        46,
      );
      tOut.set(territory.id, { x: 0, y: 0, radius, hull });
      return { territories: tOut, concepts: cOut, rootRadius: radius };
    }

    // Non-leaf continent: lay out children recursively, then pack child disks
    const childResults = children.map((child) => ({
      child,
      res: layoutSubtree(child),
    }));

    const childNodes: IslandSimNode[] = childResults.map(({ child, res }, idx) => {
      const a = (idx / Math.max(1, childResults.length)) * Math.PI * 2 + 0.3;
      const dist = childResults.length <= 1 ? 0 : res.rootRadius * 0.9 + 90;
      return {
        id: child.id,
        radius: res.rootRadius,
        x: Math.cos(a) * dist,
        y: Math.sin(a) * dist,
      };
    });

    if (childNodes.length > 1) {
      const childSim = forceSimulation<IslandSimNode>(childNodes)
        .force("x", forceX<IslandSimNode>(0).strength(0.12))
        .force("y", forceY<IslandSimNode>(0).strength(0.12))
        .force("charge", forceManyBody<IslandSimNode>().strength(-140))
        .force("collide", forceCollide<IslandSimNode>((d) => d.radius + 78).iterations(5))
        .stop();
      for (let tick = 0; tick < 160; tick += 1) childSim.tick();
    }

    // Re-center packed child nodes around (0,0)
    const meanX = childNodes.reduce((s, n) => s + n.x, 0) / Math.max(1, childNodes.length);
    const meanY = childNodes.reduce((s, n) => s + n.y, 0) / Math.max(1, childNodes.length);

    const outerSamples: Array<{ x: number; y: number; r: number }> = [];
    const childNodeById = new Map(childNodes.map((n) => [n.id, n]));

    for (const { child, res } of childResults) {
      const pos = childNodeById.get(child.id);
      if (!pos) continue;
      const dx = pos.x - meanX;
      const dy = pos.y - meanY;

      for (const [cid, cl] of res.concepts) {
        cOut.set(cid, { x: round1(cl.x + dx), y: round1(cl.y + dy), r: cl.r });
      }
      for (const [tid, tl] of res.territories) {
        const shiftedHull: Point2D[] = tl.hull.map(([hx, hy]) => [round1(hx + dx), round1(hy + dy)]);
        tOut.set(tid, {
          x: round1(tl.x + dx),
          y: round1(tl.y + dy),
          radius: tl.radius,
          hull: shiftedHull,
        });
        if (tid === child.id) {
          for (const [hx, hy] of shiftedHull) {
            outerSamples.push({ x: hx, y: hy, r: 0 });
          }
        }
      }
    }

    const { hull, radius } = buildIslandCoastline(0, 0, outerSamples, 180, territory.id, 52);
    tOut.set(territory.id, { x: 0, y: 0, radius, hull });
    return { territories: tOut, concepts: cOut, rootRadius: radius };
  };

  // Layout all top-level (depth === 0) continents
  const rootTerritories = territories.filter((t) => t.depth === 0 || !t.parent_id);
  const rootSubtrees = rootTerritories.map((root) => ({
    root,
    res: layoutSubtree(root),
  }));

  const macroNodes: IslandSimNode[] = rootSubtrees.map(({ root, res }, index) => {
    const pinned = overrides?.territory_pins[root.id];
    const prev = previousLayout?.territories[root.id];
    const angle = (index / Math.max(1, rootSubtrees.length)) * Math.PI * 2 + 0.4;
    const ring = rootSubtrees.length <= 1 ? 0 : 480 + res.rootRadius * 0.65;
    return {
      id: root.id,
      radius: res.rootRadius,
      x: pinned?.x ?? prev?.x ?? Math.cos(angle) * ring,
      y: pinned?.y ?? prev?.y ?? Math.sin(angle) * ring,
      ...(pinned ? { fx: pinned.x, fy: pinned.y } : {}),
    };
  });

  // Inter-continent bridge attraction
  const rootOfTerritory = (tid: string): string => {
    let cur = territoriesById.get(tid);
    while (cur?.parent_id && territoriesById.has(cur.parent_id)) {
      cur = territoriesById.get(cur.parent_id);
    }
    return cur?.id ?? tid;
  };

  const macroLinks = new Map<string, SimEdge>();
  for (const [u, v] of bridgePairs) {
    const ca = conceptsById.get(u);
    const cb = conceptsById.get(v);
    if (!ca || !cb) continue;
    const ra = rootOfTerritory(ca.territory_id);
    const rb = rootOfTerritory(cb.territory_id);
    if (ra === rb) continue;
    const key = ra < rb ? `${ra}::${rb}` : `${rb}::${ra}`;
    const existing = macroLinks.get(key);
    if (existing) existing.weight += 1;
    else macroLinks.set(key, { source: ra, target: rb, weight: 1 });
  }

  if (macroNodes.length > 1) {
    const macroSim = forceSimulation<IslandSimNode>(macroNodes)
      .force("charge", forceManyBody<IslandSimNode>().strength(-320))
      .force("collide", forceCollide<IslandSimNode>((d) => d.radius + 160).iterations(5))
      .force(
        "link",
        forceLink<IslandSimNode, SimEdge>([...macroLinks.values()])
          .id((d) => d.id)
          .distance((l) => {
            const s = l.source as IslandSimNode;
            const t = l.target as IslandSimNode;
            return (s.radius ?? 220) + (t.radius ?? 220) + 190;
          })
          .strength(0.16),
      )
      .force(
        "anchorX",
        forceX<IslandSimNode>((d) => previousLayout?.territories[d.id]?.x ?? 0).strength((d) =>
          previousLayout?.territories[d.id] ? 0.24 : 0.04,
        ),
      )
      .force(
        "anchorY",
        forceY<IslandSimNode>((d) => previousLayout?.territories[d.id]?.y ?? 0).strength((d) =>
          previousLayout?.territories[d.id] ? 0.24 : 0.04,
        ),
      )
      .stop();
    for (let tick = 0; tick < 180; tick += 1) macroSim.tick();
  }

  const territoryLayout: Record<string, TerritoryLayout> = {};
  const conceptLayout: Record<string, LandmarkLayout> = {};
  const frontierLayout: Record<string, LandmarkLayout> = {};

  const macroById = new Map(macroNodes.map((n) => [n.id, n]));
  for (const { root, res } of rootSubtrees) {
    const mPos = macroById.get(root.id);
    if (!mPos) continue;
    const dx = mPos.x;
    const dy = mPos.y;
    const isPinned = Boolean(overrides?.territory_pins[root.id]);

    for (const [cid, cl] of res.concepts) {
      conceptLayout[cid] = { x: round1(cl.x + dx), y: round1(cl.y + dy), r: cl.r };
    }
    for (const [tid, tl] of res.territories) {
      territoryLayout[tid] = {
        x: round1(tl.x + dx),
        y: round1(tl.y + dy),
        radius: tl.radius,
        hull: tl.hull.map(([hx, hy]) => [round1(hx + dx), round1(hy + dy)]),
        ...(tid === root.id && isPinned ? { pinned: true } : {}),
      };
    }
  }

  // Place active Frontier reefs & Todo flags around their LEAF island coastline
  const frontiersByLeaf = new Map<string, FrontierItem[]>();
  for (const f of frontiers) {
    if (f.status !== "frontier") continue;
    const list = frontiersByLeaf.get(f.territory_id) ?? [];
    list.push(f);
    frontiersByLeaf.set(f.territory_id, list);
  }

  for (const [tid, list] of frontiersByLeaf) {
    const tLayout = territoryLayout[tid];
    if (!tLayout) continue;

    const desired = list.map((f, idx) => {
      const anchorPt = f.anchor_concept_ids
        .map((cid) => conceptLayout[cid])
        .find((pt): pt is LandmarkLayout => Boolean(pt));
      const baseAngle = anchorPt
        ? Math.atan2(anchorPt.y - tLayout.y, anchorPt.x - tLayout.x)
        : (idx / Math.max(1, list.length)) * Math.PI * 2;
      return { f, angle: baseAngle };
    });

    desired.sort((a, b) => a.angle - b.angle || a.f.id.localeCompare(b.f.id));

    const minAngularGap = Math.min(0.45, (Math.PI * 2) / Math.max(4, desired.length + 1));
    const adjustedAngles = desired.map((d) => d.angle);
    for (let pass = 0; pass < 6; pass += 1) {
      for (let i = 0; i < adjustedAngles.length; i += 1) {
        const nextIdx = (i + 1) % adjustedAngles.length;
        const a1 = adjustedAngles[i] ?? 0;
        let a2 = adjustedAngles[nextIdx] ?? 0;
        if (nextIdx === 0) a2 += Math.PI * 2;
        const diff = a2 - a1;
        if (diff < minAngularGap && adjustedAngles.length > 1) {
          const push = (minAngularGap - diff) / 2;
          adjustedAngles[i] = a1 - push;
          adjustedAngles[nextIdx] = (adjustedAngles[nextIdx] ?? 0) + push;
        }
      }
    }

    for (let i = 0; i < desired.length; i += 1) {
      const item = desired[i];
      if (!item) continue;
      const angle = adjustedAngles[i] ?? item.angle;
      const reefRadius = item.f.kind === "explicit_todo" ? 10.5 : 9.5;
      const coastDist = tLayout.radius + 38 + (i % 2) * 18;
      frontierLayout[item.f.id] = {
        x: round1(tLayout.x + Math.cos(angle) * coastDist),
        y: round1(tLayout.y + Math.sin(angle) * coastDist),
        r: reefRadius,
      };
    }
  }

  return {
    schema_version: ATLAS_SCHEMA_VERSION,
    territories: territoryLayout,
    concepts: conceptLayout,
    frontiers: frontierLayout,
  };
}
