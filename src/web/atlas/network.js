import { forceSimulation, forceLink, forceManyBody, forceX, forceY, forceCollide } from "d3-force";

const ns = "http://www.w3.org/2000/svg";
function svgElement(tag, attrs) {
  const el = document.createElementNS(ns, tag);
  for (const [key, val] of Object.entries(attrs)) el.setAttribute(key, String(val));
  return el;
}

/** Show a connected sample of each shared field in the overview. Selecting a
 * node draws every incident relationship, including the remaining group peers. */
export function drawNetwork(container, graph, onSelect) {
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("role", "group");
  svg.setAttribute("aria-label", "Question network");
  container.prepend(svg);
  const points = graph.nodes.map((n) => ({ ...n }));
  const byId = new Map(points.map((n) => [n.id, n]));
  const edges = [...graph.questions];
  const seen = new Set();
  for (const group of graph.groups) {
    for (let i = 1; i < group.members.length; i++) {
      const from = group.members[i - 1],
        to = group.members[i];
      const key = JSON.stringify([from, to]);
      if (!seen.has(key)) {
        seen.add(key);
        edges.push({ from, to });
      }
    }
  }
  const links = edges.map((e) => ({ source: byId.get(e.from), target: byId.get(e.to) }));
  const sim = forceSimulation(points)
    .force("links", forceLink(links).distance(34).strength(0.16))
    .force("charge", forceManyBody().strength(-34))
    .force("x", forceX(0).strength(0.04))
    .force("y", forceY(0).strength(0.04))
    .force("collide", forceCollide(7))
    .stop();
  sim.tick(Math.min(140, Math.max(25, Math.floor(35000 / Math.max(points.length, 1)))));
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  const extent = (values) => values.reduce(([min, max], v) => [Math.min(min, v), Math.max(max, v)], [0, 0]);
  const [xmin, xmax] = extent(xs),
    [ymin, ymax] = extent(ys);
  const initial = { x: xmin - 28, y: ymin - 28, w: xmax - xmin + 56, h: ymax - ymin + 56 };
  let view = { ...initial };
  function update() {
    svg.setAttribute("viewBox", [view.x, view.y, view.w, view.h].join(" "));
  }
  function scale(factor) {
    const w = Math.max(initial.w / 12, Math.min(initial.w * 3, view.w * factor));
    const h = (w * initial.h) / initial.w;
    view = { x: view.x + (view.w - w) / 2, y: view.y + (view.h - h) / 2, w, h };
    update();
  }
  update();
  const path = (a, b) => "M" + a.x + "," + a.y + "L" + b.x + "," + b.y;
  svg.append(svgElement("path", { class: "atlas-lines", d: links.map((l) => path(l.source, l.target)).join("") }));
  // A small triangle at the midpoint gives each question its direction even
  // when both endpoints also share a facet.
  function arrow(edge) {
    const a = byId.get(edge.from),
      b = byId.get(edge.to);
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    if (!length) return "";
    const dx = (b.x - a.x) / length,
      dy = (b.y - a.y) / length;
    const x = (a.x + b.x) / 2,
      y = (a.y + b.y) / 2;
    return (
      "M" +
      (x + dx * 2.5) +
      "," +
      (y + dy * 2.5) +
      "l" +
      (-dx * 4 + dy * 2) +
      "," +
      (-dy * 4 - dx * 2) +
      "l" +
      -dy * 4 +
      "," +
      dx * 4 +
      "z"
    );
  }
  svg.append(svgElement("path", { class: "atlas-arrows", d: graph.questions.map(arrow).join("") }));
  const highlights = svgElement("path", { class: "atlas-highlight" });
  svg.append(highlights);
  const circles = new Map();
  for (const n of points) {
    const dot = svgElement("circle", { cx: n.x, cy: n.y, r: 4, tabindex: 0, role: "button", "aria-label": n.label });
    const title = svgElement("title", {});
    title.textContent = n.label;
    dot.append(title);
    dot.addEventListener("click", () => onSelect(n));
    dot.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect(n);
      }
    });
    svg.append(dot);
    circles.set(n.id, dot);
  }
  svg.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      scale(e.deltaY < 0 ? 0.85 : 1 / 0.85);
    },
    { passive: false },
  );
  let drag = null;
  svg.addEventListener("pointerdown", (e) => {
    if (e.target instanceof Element && e.target.closest("circle")) return;
    drag = { x: e.clientX, y: e.clientY, view: { ...view } };
    svg.setPointerCapture(e.pointerId);
  });
  svg.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const units = 1 / (svg.getScreenCTM()?.a || 1);
    view.x = drag.view.x - (e.clientX - drag.x) * units;
    view.y = drag.view.y - (e.clientY - drag.y) * units;
    update();
  });
  svg.addEventListener("lostpointercapture", () => {
    drag = null;
  });
  const caption = svgElement("text", { class: "atlas-caption" });
  svg.append(caption);
  let selected;
  return {
    scale,
    reset() {
      view = { ...initial };
      update();
    },
    select(id, peers) {
      circles.get(selected)?.classList.remove("selected");
      selected = id;
      circles.get(id)?.classList.add("selected");
      const n = byId.get(id);
      if (n.x < view.x || n.x > view.x + view.w || n.y < view.y || n.y > view.y + view.h) {
        view.x = n.x - view.w / 2;
        view.y = n.y - view.h / 2;
        update();
      }
      caption.setAttribute("x", n.x + 6);
      caption.setAttribute("y", n.y - 6);
      const label = n.focus || n.label;
      caption.textContent = label.length > 32 ? label.slice(0, 32) + "…" : label;
      highlights.setAttribute("d", [...peers].map((peer) => path(byId.get(id), byId.get(peer))).join(""));
    },
  };
}
