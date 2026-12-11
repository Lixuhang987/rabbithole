export type GraphNodeKind = "concept" | "module" | "frontier";

export type GraphEdgeKind =
  | "causal"
  | "contrast"
  | "resonance"
  | "module_concept"
  | "frontier_anchor"
  | "retrieval";

export type ContinentFilterMode = "isolate" | "highlight";

export interface GraphNode {
  id: string;
  entityId: string;
  kind: GraphNodeKind;
  label: string;
  radius: number;
  degree: number;
  isBridge: boolean;
  continentIds: string[];
  x: number;
  y: number;
  vx?: number;
  vy?: number;
  fx?: number | null;
  fy?: number | null;
}

export interface GraphEdge {
  id: string;
  sourceId: string;
  targetId: string;
  kind: GraphEdgeKind;
  weight: number;
  label?: string;
  lateralLinkId?: string;
}

export interface GraphPhysicsConfig {
  chargeStrength: number;
  linkDistance: number;
  centerStrength: number;
  labelFadeZoom: number;
}

export const DEFAULT_GRAPH_PHYSICS: GraphPhysicsConfig = {
  chargeStrength: -105,
  linkDistance: 64,
  centerStrength: 0.055,
  labelFadeZoom: 0.85,
};

export interface GraphViewport {
  x: number;
  y: number;
  k: number;
  width: number;
  height: number;
  dpr: number;
}

export interface GraphThemePalette {
  isDark: boolean;
  bg: string;
  nodeConcept: string;
  nodeConceptStrong: string;
  nodeModule: string;
  nodeFrontier: string;
  nodeHighlight: string;
  nodeNeighbor: string;
  edgeRest: string;
  edgeHighlight: string;
  edgeCausal: string;
  edgeContrast: string;
  edgeResonance: string;
  labelPrimary: string;
  labelMuted: string;
  fontFamily: string;
}

export interface GraphAnimationState {
  nodeAlpha: ReadonlyMap<string, number>;
  nodeEmphasis: ReadonlyMap<string, number>;
  nodeLabelAlpha: ReadonlyMap<string, number>;
  edgeAlpha: ReadonlyMap<string, number>;
  edgeEmphasis: ReadonlyMap<string, number>;
}

export interface GraphRenderFrame {
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
  nodeById: ReadonlyMap<string, GraphNode>;
  viewport: GraphViewport;
  anim: GraphAnimationState;
  hoveredNodeId: string | null;
  selectedNodeId: string | null;
  selectedLinkId: string | null;
  theme: GraphThemePalette;
}

export interface GraphRenderer {
  resize(width: number, height: number, dpr: number): void;
  render(frame: GraphRenderFrame): void;
  destroy(): void;
}
