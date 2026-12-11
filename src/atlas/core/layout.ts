import {
  ATLAS_V3_SCHEMA_VERSION,
  type AtlasLayout,
  type Continent,
  type FrontierItem,
  fnv1aHex,
  type NodePosition,
  type SharedConcept,
  type TopicModule,
} from "./schema.js";

function deterministicUnit(seedKey: string): number {
  const hex = fnv1aHex(seedKey).slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

function round1(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 10) / 10 : 0;
}

/**
 * Computes a clean 3-tier Convergence Bridge Map layout:
 * - Top band: Continents (y ~ -380)
 * - Middle band: TopicModules positioned beneath the centroid of their parent Continents (y ~ -40)
 * - Lower/Central convergence core: SharedConcepts (multi-Continent bridges centered & larger; y ~ 280..480)
 * - Perimeter: Frontiers near their primary Continent/Module
 */
export function computeConvergenceDagLayout(params: {
  continents: Continent[];
  modules: TopicModule[];
  concepts: SharedConcept[];
  frontiers: FrontierItem[];
  previousLayout?: AtlasLayout | null;
}): AtlasLayout {
  const continentsPos: Record<string, NodePosition> = {};
  const modulesPos: Record<string, NodePosition> = {};
  const conceptsPos: Record<string, NodePosition> = {};
  const frontiersPos: Record<string, NodePosition> = {};

  const sortedContinents = [...params.continents].sort((a, b) => a.title.localeCompare(b.title));
  const contCount = Math.max(sortedContinents.length, 1);
  const contSpacing = Math.max(300, Math.min(440, 2600 / contCount));
  const contStartX = -((contCount - 1) * contSpacing) / 2;

  sortedContinents.forEach((cont, idx) => {
    const prev = params.previousLayout?.continents[cont.id];
    if (prev?.pinned && Number.isFinite(prev.x) && Number.isFinite(prev.y)) {
      continentsPos[cont.id] = prev;
      return;
    }
    const arcY = -360 - Math.sin((idx / Math.max(contCount - 1, 1)) * Math.PI) * 70;
    continentsPos[cont.id] = {
      x: round1(contStartX + idx * contSpacing),
      y: round1(arcY),
      r: Math.max(46, Math.min(72, 40 + Math.sqrt(Math.max(cont.concept_ids.length, 1)) * 4)),
    };
  });

  // Middle band: TopicModules positioned near average X of parent Continents
  const modulesWithIdealX = params.modules.map((mod, idx) => {
    const parents = mod.continent_ids
      .map((id) => continentsPos[id])
      .filter((p): p is NodePosition => Boolean(p));
    const idealX =
      parents.length > 0
        ? parents.reduce((acc, p) => acc + p.x, 0) / parents.length
        : (idx - params.modules.length / 2) * 180;
    return { mod, idealX };
  });
  modulesWithIdealX.sort((a, b) => a.idealX - b.idealX || a.mod.id.localeCompare(b.mod.id));

  const modCount = Math.max(modulesWithIdealX.length, 1);
  const modSpacing = Math.max(150, Math.min(240, 2800 / modCount));
  const modStartX = -((modCount - 1) * modSpacing) / 2;

  modulesWithIdealX.forEach(({ mod, idealX }, idx) => {
    const gridX = modStartX + idx * modSpacing;
    const x = gridX * 0.55 + idealX * 0.45;
    const multiBonus = mod.continent_ids.length >= 2 ? -28 : 22;
    const jitterY = (deterministicUnit(`mod:${mod.id}`) - 0.5) * 44;
    modulesPos[mod.id] = {
      x: round1(x),
      y: round1(-30 + multiBonus + jitterY),
      r: Math.max(24, Math.min(40, 20 + Math.sqrt(Math.max(mod.concept_ids.length, 1)) * 3.2)),
    };
  });

  // Lower band: SharedConcepts — bridges (convergence_count >= 2) sit higher and larger in the bridge core
  const conceptsWithIdeal = params.concepts.map((c, idx) => {
    const modParents = c.module_ids.map((id) => modulesPos[id]).filter((p): p is NodePosition => Boolean(p));
    const contParents = c.continent_ids
      .map((id) => continentsPos[id])
      .filter((p): p is NodePosition => Boolean(p));
    const anchors = modParents.length > 0 ? modParents : contParents;
    const idealX =
      anchors.length > 0
        ? anchors.reduce((acc, p) => acc + p.x, 0) / anchors.length
        : (idx - params.concepts.length / 2) * 80;
    return { concept: c, idealX };
  });

  const bridgeConcepts = conceptsWithIdeal
    .filter((x) => x.concept.convergence_count >= 2)
    .sort((a, b) => b.concept.convergence_count - a.concept.convergence_count || a.idealX - b.idealX);
  const localConcepts = conceptsWithIdeal
    .filter((x) => x.concept.convergence_count < 2)
    .sort((a, b) => a.idealX - b.idealX || a.concept.id.localeCompare(b.concept.id));

  const placeRow = (
    items: Array<{ concept: SharedConcept; idealX: number }>,
    baseY: number,
    rowSize: number,
    rowStepY: number,
    minGap: number,
  ): void => {
    for (let start = 0; start < items.length; start += rowSize) {
      const slice = items.slice(start, start + rowSize).sort((a, b) => a.idealX - b.idealX);
      const rowIdx = Math.floor(start / rowSize);
      const span = Math.max(slice.length - 1, 1) * minGap;
      const leftX = -span / 2;
      slice.forEach(({ concept, idealX }, i) => {
        const slotX = leftX + i * minGap;
        const x = slotX * 0.6 + idealX * 0.4;
        const y = baseY + rowIdx * rowStepY + (deterministicUnit(`c:${concept.id}`) - 0.5) * 26;
        const baseR =
          concept.convergence_count >= 2
            ? Math.min(24, 13 + concept.convergence_count * 2.5)
            : concept.importance_tier === "hub"
              ? 13
              : concept.importance_tier === "standard"
                ? 9.5
                : 7;
        conceptsPos[concept.id] = {
          x: round1(x),
          y: round1(y),
          r: round1(baseR),
        };
      });
    }
  };

  placeRow(bridgeConcepts, 230, 14, 72, 140);
  const bridgeRows = Math.max(1, Math.ceil(bridgeConcepts.length / 14));
  placeRow(localConcepts, 270 + bridgeRows * 72, 26, 56, 86);

  // Frontiers around the upper-right / outer flanks near their primary Continent
  params.frontiers.forEach((f, idx) => {
    const anchorPos = (f.continent_ids[0] ? continentsPos[f.continent_ids[0]] : undefined) ??
      (f.module_ids[0] ? modulesPos[f.module_ids[0]] : undefined) ?? { x: 0, y: -360, r: 50 };
    const angle = -Math.PI / 2 + ((idx % 9) - 4) * 0.28;
    const dist = anchorPos.r + 58 + Math.floor(idx / 9) * 26;
    frontiersPos[f.id] = {
      x: round1(anchorPos.x + Math.cos(angle) * dist),
      y: round1(anchorPos.y + Math.sin(angle) * dist * 0.75),
      r: 8,
    };
  });

  return {
    schema_version: ATLAS_V3_SCHEMA_VERSION,
    continents: continentsPos,
    modules: modulesPos,
    concepts: conceptsPos,
    frontiers: frontiersPos,
  };
}
