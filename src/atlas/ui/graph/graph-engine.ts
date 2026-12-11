import {
  forceCenter,
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type Simulation,
  type SimulationLinkDatum,
} from "d3-force";
import { type Quadtree, quadtree } from "d3-quadtree";
import { select } from "d3-selection";
import { type ZoomBehavior, zoom, zoomIdentity } from "d3-zoom";
import type { AtlasGraphModel } from "./graph-model.js";
import type {
  GraphAnimationState,
  GraphEdge,
  GraphNode,
  GraphPhysicsConfig,
  GraphRenderer,
  GraphThemePalette,
  GraphViewport,
} from "./types.js";

interface SimLink extends SimulationLinkDatum<GraphNode> {
  edge: GraphEdge;
}

export interface HoverScreenInfo {
  node: GraphNode;
  screenX: number;
  screenY: number;
}

export interface GraphEngineCallbacks {
  onSelectNode: (node: GraphNode | null) => void;
  onSelectLateralLink: (lateralLinkId: string) => void;
  onDoubleClickNode: (node: GraphNode) => void;
  onHoverChange: (info: HoverScreenInfo | null) => void;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export class AtlasGraphEngine {
  private readonly container: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: GraphRenderer;
  private readonly callbacks: GraphEngineCallbacks;

  private model: AtlasGraphModel;
  private physics: GraphPhysicsConfig;
  private theme: GraphThemePalette;
  private viewport: GraphViewport = { x: 0, y: 0, k: 1, width: 800, height: 600, dpr: 1 };

  private simulation: Simulation<GraphNode, SimLink>;
  private zoomBehavior: ZoomBehavior<HTMLCanvasElement, unknown>;
  private tree: Quadtree<GraphNode> | null = null;
  private simTickCounter = 0;
  private treeTickCounter = -1;

  private hoveredNodeId: string | null = null;
  private selectedNodeId: string | null = null;
  private selectedLinkId: string | null = null;
  private searchMatchedIds: Set<string> | null = null;

  private draggingNode: GraphNode | null = null;
  private dragStartScreen: { x: number; y: number } | null = null;
  private didDragMove = false;
  private hasInitialFit = false;

  private rafId: number | null = null;
  private lastFrameTs = 0;
  private lastHoverEmitKey = "";

  private cameraAnim: {
    startTs: number;
    duration: number;
    fromX: number;
    fromY: number;
    fromK: number;
    toX: number;
    toY: number;
    toK: number;
  } | null = null;

  private readonly nodeAlpha = new Map<string, number>();
  private readonly nodeEmphasis = new Map<string, number>();
  private readonly nodeLabelAlpha = new Map<string, number>();
  private readonly edgeAlpha = new Map<string, number>();
  private readonly edgeEmphasis = new Map<string, number>();

  private resizeObserver: ResizeObserver;

  constructor(params: {
    container: HTMLElement;
    canvas: HTMLCanvasElement;
    renderer: GraphRenderer;
    model: AtlasGraphModel;
    physics: GraphPhysicsConfig;
    theme: GraphThemePalette;
    callbacks: GraphEngineCallbacks;
  }) {
    this.container = params.container;
    this.canvas = params.canvas;
    this.renderer = params.renderer;
    this.model = params.model;
    this.physics = params.physics;
    this.theme = params.theme;
    this.callbacks = params.callbacks;

    this.simulation = this.createSimulation(this.model, this.physics);
    this.seedAnimationMaps(this.model);

    this.zoomBehavior = zoom<HTMLCanvasElement, unknown>()
      .scaleExtent([0.16, 4.5])
      .filter((event) => {
        if (event.type === "wheel") return false;
        if (event.type === "mousedown" || event.type === "pointerdown") {
          const hit = this.pickNodeAtEvent(event as MouseEvent);
          return !hit;
        }
        return !event.ctrlKey;
      })
      .on("zoom", (event) => {
        this.cameraAnim = null;
        this.viewport = {
          ...this.viewport,
          x: event.transform.x,
          y: event.transform.y,
          k: event.transform.k,
        };
        this.emitHoverScreenUpdate();
        this.wake();
      });

    const sel = select(this.canvas);
    sel.call(this.zoomBehavior);
    sel.on("dblclick.zoom", null);

    this.bindPointerEvents();

    this.resizeObserver = new ResizeObserver(() => this.measureAndResize());
    this.resizeObserver.observe(this.container);
    this.measureAndResize();

    this.prewarmSimulation(140);
    this.zoomToFit(undefined, 0);
    this.hasInitialFit = true;
    this.wake();
  }

  private createSimulation(
    model: AtlasGraphModel,
    physics: GraphPhysicsConfig,
  ): Simulation<GraphNode, SimLink> {
    const links: SimLink[] = [];
    for (const edge of model.edges) {
      const s = model.nodeById.get(edge.sourceId);
      const t = model.nodeById.get(edge.targetId);
      if (s && t) links.push({ source: s, target: t, edge });
    }

    const sim = forceSimulation<GraphNode, SimLink>(model.nodes)
      .force(
        "link",
        forceLink<GraphNode, SimLink>(links)
          .id((d) => d.id)
          .distance((d) => {
            if (d.edge.kind === "module_concept") return physics.linkDistance * 0.72;
            if (d.edge.kind === "frontier_anchor") return physics.linkDistance * 0.9;
            if (d.edge.kind === "retrieval") return physics.linkDistance * 1.15;
            return physics.linkDistance;
          })
          .strength((d) => {
            if (d.edge.kind === "module_concept") return 0.52;
            if (d.edge.kind === "causal") return 0.45;
            if (d.edge.kind === "retrieval") return 0.14;
            return 0.28;
          }),
      )
      .force("charge", forceManyBody<GraphNode>().strength(physics.chargeStrength).theta(0.9))
      .force("x", forceX<GraphNode>(0).strength(physics.centerStrength))
      .force("y", forceY<GraphNode>(0).strength(physics.centerStrength))
      .force("center", forceCenter(0, 0).strength(0.04))
      .force("collide", forceCollide<GraphNode>((d) => d.radius + 3.5).iterations(1))
      .alphaDecay(0.028)
      .velocityDecay(0.36);

    sim.stop();
    sim.on("tick", () => {
      this.simTickCounter += 1;
      this.emitHoverScreenUpdate();
    });
    return sim;
  }

  private prewarmSimulation(ticks: number): void {
    this.simulation.alpha(0.95);
    for (let i = 0; i < ticks; i += 1) {
      this.simulation.tick();
    }
    this.simTickCounter += 1;
    this.simulation.alpha(0.03);
  }

  private seedAnimationMaps(model: AtlasGraphModel): void {
    for (const n of model.nodes) {
      if (!this.nodeAlpha.has(n.id)) this.nodeAlpha.set(n.id, 0.85);
      if (!this.nodeEmphasis.has(n.id)) this.nodeEmphasis.set(n.id, 0);
      if (!this.nodeLabelAlpha.has(n.id)) this.nodeLabelAlpha.set(n.id, 0);
    }
    for (const e of model.edges) {
      if (!this.edgeAlpha.has(e.id)) this.edgeAlpha.set(e.id, 0.25);
      if (!this.edgeEmphasis.has(e.id)) this.edgeEmphasis.set(e.id, 0);
    }
  }

  private measureAndResize(): void {
    const rect = this.container.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(2.5, window.devicePixelRatio || 1);
    this.viewport = { ...this.viewport, width, height, dpr };
    this.renderer.resize(width, height, dpr);
    if (!this.hasInitialFit && width > 10 && height > 10) {
      this.zoomToFit(undefined, 0);
      this.hasInitialFit = true;
    }
    this.wake();
  }

  private screenToWorld(
    clientX: number,
    clientY: number,
  ): { wx: number; wy: number; sx: number; sy: number } {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      sx,
      sy,
      wx: (sx - this.viewport.x) / this.viewport.k,
      wy: (sy - this.viewport.y) / this.viewport.k,
    };
  }

  private ensureQuadtree(): Quadtree<GraphNode> {
    if (!this.tree || this.treeTickCounter !== this.simTickCounter) {
      this.tree = quadtree<GraphNode>()
        .x((d) => d.x)
        .y((d) => d.y)
        .addAll(this.model.nodes);
      this.treeTickCounter = this.simTickCounter;
    }
    return this.tree;
  }

  private pickNodeAtWorld(wx: number, wy: number): GraphNode | null {
    const qt = this.ensureQuadtree();
    const searchRadius = Math.max(16, 18 / this.viewport.k);
    let best: GraphNode | null = null;
    let bestDist = Infinity;
    qt.visit((quad, x1, y1, x2, y2) => {
      if (!quad.length) {
        let leaf: typeof quad | undefined = quad;
        while (leaf) {
          const d = leaf.data;
          const dist = Math.hypot(d.x - wx, d.y - wy);
          const hitR = Math.max(d.radius + 4.5, 10 / this.viewport.k);
          if (dist <= hitR && dist < bestDist) {
            best = d;
            bestDist = dist;
          }
          leaf = leaf.next;
        }
      }
      return (
        x1 > wx + searchRadius || x2 < wx - searchRadius || y1 > wy + searchRadius || y2 < wy - searchRadius
      );
    });
    return best;
  }

  private pickNodeAtEvent(event: MouseEvent): GraphNode | null {
    const { wx, wy } = this.screenToWorld(event.clientX, event.clientY);
    return this.pickNodeAtWorld(wx, wy);
  }

  private pickLateralEdgeAtWorld(wx: number, wy: number): GraphEdge | null {
    const tol = 6 / this.viewport.k;
    let best: GraphEdge | null = null;
    let bestDist = tol;
    for (const edge of this.model.edges) {
      if (!edge.lateralLinkId) continue;
      const emph = this.edgeEmphasis.get(edge.id) ?? 0;
      if (emph < 0.15) continue;
      const s = this.model.nodeById.get(edge.sourceId);
      const t = this.model.nodeById.get(edge.targetId);
      if (!s || !t) continue;
      const d = distToSegment(wx, wy, s.x, s.y, t.x, t.y);
      if (d < bestDist) {
        bestDist = d;
        best = edge;
      }
    }
    return best;
  }

  private emitHoverScreenUpdate(): void {
    if (!this.hoveredNodeId || this.draggingNode) {
      if (this.lastHoverEmitKey !== "") {
        this.lastHoverEmitKey = "";
        this.callbacks.onHoverChange(null);
      }
      return;
    }
    const node = this.model.nodeById.get(this.hoveredNodeId);
    if (!node) {
      if (this.lastHoverEmitKey !== "") {
        this.lastHoverEmitKey = "";
        this.callbacks.onHoverChange(null);
      }
      return;
    }
    const screenX = Math.round(node.x * this.viewport.k + this.viewport.x);
    const screenY = Math.round(node.y * this.viewport.k + this.viewport.y);
    const key = `${node.id}:${screenX}:${screenY}`;
    if (key !== this.lastHoverEmitKey) {
      this.lastHoverEmitKey = key;
      this.callbacks.onHoverChange({ node, screenX, screenY });
    }
  }

  private readonly onPointerMove = (e: PointerEvent) => {
    const { wx, wy } = this.screenToWorld(e.clientX, e.clientY);
    if (this.draggingNode) {
      if (
        this.dragStartScreen &&
        Math.hypot(e.clientX - this.dragStartScreen.x, e.clientY - this.dragStartScreen.y) > 3
      ) {
        this.didDragMove = true;
      }
      this.draggingNode.fx = wx;
      this.draggingNode.fy = wy;
      this.wake();
      return;
    }
    const hit = this.pickNodeAtWorld(wx, wy);
    const nextHoverId = hit?.id ?? null;
    if (nextHoverId !== this.hoveredNodeId) {
      this.hoveredNodeId = nextHoverId;
      this.canvas.style.cursor = nextHoverId ? "pointer" : "grab";
      this.emitHoverScreenUpdate();
      this.wake();
    }
  };

  private readonly onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const { wx, wy } = this.screenToWorld(e.clientX, e.clientY);
    const hit = this.pickNodeAtWorld(wx, wy);
    if (!hit) return;
    e.stopPropagation();
    this.draggingNode = hit;
    this.dragStartScreen = { x: e.clientX, y: e.clientY };
    this.didDragMove = false;
    hit.fx = hit.x;
    hit.fy = hit.y;
    this.canvas.setPointerCapture(e.pointerId);
    this.canvas.style.cursor = "grabbing";
    this.simulation.alphaTarget(0.28).restart();
    this.emitHoverScreenUpdate();
    this.wake();
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    if (!this.draggingNode) {
      if (e.button === 0) {
        const { wx, wy } = this.screenToWorld(e.clientX, e.clientY);
        const hitNode = this.pickNodeAtWorld(wx, wy);
        if (!hitNode) {
          const hitEdge = this.pickLateralEdgeAtWorld(wx, wy);
          if (hitEdge?.lateralLinkId) {
            this.callbacks.onSelectLateralLink(hitEdge.lateralLinkId);
          } else if (
            !this.dragStartScreen ||
            Math.hypot(e.clientX - this.dragStartScreen.x, e.clientY - this.dragStartScreen.y) <= 4
          ) {
            this.callbacks.onSelectNode(null);
          }
        }
      }
      this.dragStartScreen = null;
      return;
    }
    const released = this.draggingNode;
    const wasClick = !this.didDragMove;
    this.draggingNode = null;
    this.dragStartScreen = null;
    this.didDragMove = false;
    released.fx = null;
    released.fy = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) {
      this.canvas.releasePointerCapture(e.pointerId);
    }
    this.canvas.style.cursor = this.hoveredNodeId ? "pointer" : "grab";
    this.simulation.alphaTarget(0);
    if (wasClick) {
      this.callbacks.onSelectNode(released);
    }
    this.emitHoverScreenUpdate();
    this.wake();
  };

  private readonly onPointerLeave = () => {
    if (!this.draggingNode && this.hoveredNodeId !== null) {
      this.hoveredNodeId = null;
      this.canvas.style.cursor = "grab";
      this.emitHoverScreenUpdate();
      this.wake();
    }
  };

  private readonly onDoubleClick = (e: MouseEvent) => {
    const hit = this.pickNodeAtEvent(e);
    if (hit) {
      this.callbacks.onDoubleClickNode(hit);
    }
  };

  private readonly onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
    const dx = e.deltaX * scale;
    const dy = e.deltaY * scale;
    this.cameraAnim = null;

    if (e.ctrlKey || e.metaKey) {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const nextK = clamp(this.viewport.k * Math.exp(-dy * 0.01), 0.16, 4.5);
      const ratio = nextK / this.viewport.k;
      const nextX = sx - (sx - this.viewport.x) * ratio;
      const nextY = sy - (sy - this.viewport.y) * ratio;
      select(this.canvas).call(
        this.zoomBehavior.transform,
        zoomIdentity.translate(nextX, nextY).scale(nextK),
      );
      return;
    }

    const nextX = this.viewport.x - dx;
    const nextY = this.viewport.y - dy;
    select(this.canvas).call(
      this.zoomBehavior.transform,
      zoomIdentity.translate(nextX, nextY).scale(this.viewport.k),
    );
  };

  private bindPointerEvents(): void {
    this.canvas.addEventListener("pointermove", this.onPointerMove);
    this.canvas.addEventListener("pointerdown", this.onPointerDown);
    this.canvas.addEventListener("pointerup", this.onPointerUp);
    this.canvas.addEventListener("pointerleave", this.onPointerLeave);
    this.canvas.addEventListener("dblclick", this.onDoubleClick);
    this.canvas.addEventListener("wheel", this.onWheel, { passive: false });
  }

  public updateModel(nextModel: AtlasGraphModel, options?: { fitAfter?: boolean }): void {
    const prevPos = new Map<string, { x: number; y: number; vx?: number; vy?: number }>();
    for (const n of this.model.nodes) {
      prevPos.set(n.id, {
        x: n.x,
        y: n.y,
        ...(n.vx !== undefined ? { vx: n.vx } : {}),
        ...(n.vy !== undefined ? { vy: n.vy } : {}),
      });
    }
    for (const n of nextModel.nodes) {
      const old = prevPos.get(n.id);
      if (old) {
        n.x = old.x;
        n.y = old.y;
        if (old.vx !== undefined) n.vx = old.vx;
        if (old.vy !== undefined) n.vy = old.vy;
      }
    }

    this.model = nextModel;
    this.tree = null;
    this.seedAnimationMaps(nextModel);
    this.simulation.stop();
    this.simulation = this.createSimulation(nextModel, this.physics);
    if (prevPos.size === 0) {
      this.prewarmSimulation(140);
    } else {
      this.simulation.alpha(0.32).restart();
    }
    if (options?.fitAfter) {
      this.zoomToFit(undefined, 360);
    }
    this.wake();
  }

  public updatePhysics(nextPhysics: GraphPhysicsConfig): void {
    this.physics = nextPhysics;
    const charge = this.simulation.force("charge") as ReturnType<typeof forceManyBody<GraphNode>> | undefined;
    charge?.strength(nextPhysics.chargeStrength);
    const link = this.simulation.force("link") as
      | ReturnType<typeof forceLink<GraphNode, SimLink>>
      | undefined;
    link?.distance((d) => {
      if (d.edge.kind === "module_concept") return nextPhysics.linkDistance * 0.72;
      if (d.edge.kind === "frontier_anchor") return nextPhysics.linkDistance * 0.9;
      if (d.edge.kind === "retrieval") return nextPhysics.linkDistance * 1.15;
      return nextPhysics.linkDistance;
    });
    const fx = this.simulation.force("x") as ReturnType<typeof forceX<GraphNode>> | undefined;
    const fy = this.simulation.force("y") as ReturnType<typeof forceY<GraphNode>> | undefined;
    fx?.strength(nextPhysics.centerStrength);
    fy?.strength(nextPhysics.centerStrength);
    this.simulation.alpha(0.42).restart();
    this.wake();
  }

  public updateState(params: {
    selectedNodeId: string | null;
    selectedLinkId: string | null;
    searchQuery: string;
    theme: GraphThemePalette;
  }): void {
    this.selectedNodeId = params.selectedNodeId;
    this.selectedLinkId = params.selectedLinkId;
    this.theme = params.theme;

    const q = params.searchQuery.trim().toLowerCase();
    if (q) {
      const matched = new Set<string>();
      for (const n of this.model.nodes) {
        if (n.label.toLowerCase().includes(q)) matched.add(n.id);
      }
      this.searchMatchedIds = matched;
    } else {
      this.searchMatchedIds = null;
    }
    this.wake();
  }

  public zoomToFit(nodeIds?: Set<string>, durationMs = 420): void {
    const targets = nodeIds ? this.model.nodes.filter((n) => nodeIds.has(n.id)) : this.model.nodes;
    if (targets.length === 0) return;

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const n of targets) {
      if (n.x - n.radius < minX) minX = n.x - n.radius;
      if (n.x + n.radius > maxX) maxX = n.x + n.radius;
      if (n.y - n.radius < minY) minY = n.y - n.radius;
      if (n.y + n.radius > maxY) maxY = n.y + n.radius;
    }
    const spanX = Math.max(80, maxX - minX);
    const spanY = Math.max(80, maxY - minY);
    const pad = 72;
    const k = clamp(
      Math.min((this.viewport.width - pad * 2) / spanX, (this.viewport.height - pad * 2) / spanY),
      0.22,
      1.85,
    );
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const toX = this.viewport.width / 2 - cx * k;
    const toY = this.viewport.height / 2 - cy * k;
    this.animateCamera(toX, toY, k, durationMs);
  }

  public flyToNode(nodeId: string, targetScale = 1.75, durationMs = 420): void {
    const n = this.model.nodeById.get(nodeId);
    if (!n) return;
    const k = Math.max(this.viewport.k, targetScale);
    const toX = this.viewport.width / 2 - n.x * k;
    const toY = this.viewport.height / 2 - n.y * k;
    this.animateCamera(toX, toY, k, durationMs);
  }

  private animateCamera(toX: number, toY: number, toK: number, durationMs: number): void {
    if (durationMs <= 0) {
      this.cameraAnim = null;
      select(this.canvas).call(this.zoomBehavior.transform, zoomIdentity.translate(toX, toY).scale(toK));
      return;
    }
    this.cameraAnim = {
      startTs: performance.now(),
      duration: durationMs,
      fromX: this.viewport.x,
      fromY: this.viewport.y,
      fromK: this.viewport.k,
      toX,
      toY,
      toK,
    };
    this.wake();
  }

  private wake(): void {
    if (this.rafId !== null) return;
    this.lastFrameTs = performance.now();
    this.rafId = window.requestAnimationFrame(this.tickFrame);
  }

  private readonly tickFrame = (now: number) => {
    this.rafId = null;
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTs) / 1000));
    this.lastFrameTs = now;

    if (this.simulation.alpha() >= this.simulation.alphaMin()) {
      this.simulation.tick();
    }

    if (this.cameraAnim) {
      const p = clamp((now - this.cameraAnim.startTs) / this.cameraAnim.duration, 0, 1);
      const eased = 1 - (1 - p) ** 3;
      const nx = this.cameraAnim.fromX + (this.cameraAnim.toX - this.cameraAnim.fromX) * eased;
      const ny = this.cameraAnim.fromY + (this.cameraAnim.toY - this.cameraAnim.fromY) * eased;
      const nk = this.cameraAnim.fromK + (this.cameraAnim.toK - this.cameraAnim.fromK) * eased;
      const cam = this.cameraAnim;
      select(this.canvas).call(this.zoomBehavior.transform, zoomIdentity.translate(nx, ny).scale(nk));
      if (p < 1) {
        this.cameraAnim = cam;
      } else {
        this.cameraAnim = null;
      }
    }

    const lerpStep = 1 - Math.exp(-dt * 14); // ~180ms smooth cross-fade
    const maxDelta = this.stepAnimationTargets(lerpStep);

    const anim: GraphAnimationState = {
      nodeAlpha: this.nodeAlpha,
      nodeEmphasis: this.nodeEmphasis,
      nodeLabelAlpha: this.nodeLabelAlpha,
      edgeAlpha: this.edgeAlpha,
      edgeEmphasis: this.edgeEmphasis,
    };

    this.renderer.render({
      nodes: this.model.nodes,
      edges: this.model.edges,
      nodeById: this.model.nodeById,
      viewport: this.viewport,
      anim,
      hoveredNodeId: this.hoveredNodeId,
      selectedNodeId: this.selectedNodeId,
      selectedLinkId: this.selectedLinkId,
      theme: this.theme,
    });

    const simActive = this.simulation.alpha() >= this.simulation.alphaMin() || this.draggingNode !== null;
    if (simActive || this.cameraAnim !== null || maxDelta > 0.002) {
      this.rafId = window.requestAnimationFrame(this.tickFrame);
    }
  };

  private stepAnimationTargets(step: number): number {
    let maxDelta = 0;
    const k = this.viewport.k;
    const focusNodeId = this.hoveredNodeId ?? this.selectedNodeId;
    const focusNeighbors = focusNodeId ? this.model.neighborsByNodeId.get(focusNodeId) : null;
    const focusEdges = focusNodeId ? this.model.incidentEdgesByNodeId.get(focusNodeId) : null;
    const searchHits = this.searchMatchedIds;
    const contHits = this.model.continentHighlightIds;

    const restLabelThresholdBase = this.physics.labelFadeZoom;

    for (const node of this.model.nodes) {
      let targetAlpha = 0.88;
      let targetEmph = 0;
      let targetLabel = clamp(
        (k - (restLabelThresholdBase - Math.min(0.42, node.degree * 0.025))) * 2.6,
        0,
        1,
      );

      if (focusNodeId) {
        if (node.id === focusNodeId) {
          targetAlpha = 1;
          targetEmph = 1;
          targetLabel = 1;
        } else if (focusNeighbors?.has(node.id)) {
          targetAlpha = 0.96;
          targetEmph = 0.62;
          targetLabel = focusNeighbors.size <= 22 ? 0.92 : 0;
        } else {
          targetAlpha = 0.12;
          targetEmph = 0;
          targetLabel = 0;
        }
      } else if (searchHits) {
        if (searchHits.has(node.id)) {
          targetAlpha = 1;
          targetEmph = 0.85;
          targetLabel = 1;
        } else {
          targetAlpha = 0.13;
          targetEmph = 0;
          targetLabel = 0;
        }
      } else if (contHits) {
        if (contHits.has(node.id)) {
          targetAlpha = 0.96;
          targetEmph = 0.45;
          targetLabel = Math.max(targetLabel, k >= 0.65 ? 0.72 : 0);
        } else {
          targetAlpha = 0.14;
          targetEmph = 0;
          targetLabel = 0;
        }
      }

      const curA = this.nodeAlpha.get(node.id) ?? targetAlpha;
      const curE = this.nodeEmphasis.get(node.id) ?? targetEmph;
      const curL = this.nodeLabelAlpha.get(node.id) ?? targetLabel;
      const nextA = curA + (targetAlpha - curA) * step;
      const nextE = curE + (targetEmph - curE) * step;
      const nextL = curL + (targetLabel - curL) * step;
      maxDelta = Math.max(
        maxDelta,
        Math.abs(nextA - targetAlpha),
        Math.abs(nextE - targetEmph),
        Math.abs(nextL - targetLabel),
      );
      this.nodeAlpha.set(node.id, nextA);
      this.nodeEmphasis.set(node.id, nextE);
      this.nodeLabelAlpha.set(node.id, nextL);
    }

    for (const edge of this.model.edges) {
      let targetAlpha = edge.kind === "retrieval" ? 0.16 : edge.kind === "resonance" ? 0.34 : 0.24;
      let targetEmph = edge.kind === "resonance" ? 0.25 : 0;

      if (this.selectedLinkId && edge.lateralLinkId === this.selectedLinkId) {
        targetAlpha = 1;
        targetEmph = 1;
      } else if (focusNodeId) {
        if (focusEdges?.has(edge.id)) {
          targetAlpha = 0.9;
          targetEmph = 1;
        } else {
          targetAlpha = 0.035;
          targetEmph = 0;
        }
      } else if (contHits) {
        if (contHits.has(edge.sourceId) && contHits.has(edge.targetId)) {
          targetAlpha = 0.48;
          targetEmph = edge.lateralLinkId ? 0.55 : 0.2;
        } else {
          targetAlpha = 0.04;
          targetEmph = 0;
        }
      }

      const curA = this.edgeAlpha.get(edge.id) ?? targetAlpha;
      const curE = this.edgeEmphasis.get(edge.id) ?? targetEmph;
      const nextA = curA + (targetAlpha - curA) * step;
      const nextE = curE + (targetEmph - curE) * step;
      maxDelta = Math.max(maxDelta, Math.abs(nextA - targetAlpha), Math.abs(nextE - targetEmph));
      this.edgeAlpha.set(edge.id, nextA);
      this.edgeEmphasis.set(edge.id, nextE);
    }

    return maxDelta;
  }

  public destroy(): void {
    if (this.rafId !== null) window.cancelAnimationFrame(this.rafId);
    this.simulation.stop();
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener("pointermove", this.onPointerMove);
    this.canvas.removeEventListener("pointerdown", this.onPointerDown);
    this.canvas.removeEventListener("pointerup", this.onPointerUp);
    this.canvas.removeEventListener("pointerleave", this.onPointerLeave);
    this.canvas.removeEventListener("dblclick", this.onDoubleClick);
    this.canvas.removeEventListener("wheel", this.onWheel);
    select(this.canvas).on(".zoom", null);
    this.renderer.destroy();
  }
}
