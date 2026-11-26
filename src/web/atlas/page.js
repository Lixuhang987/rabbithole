import { buttonMarkup } from "../../core/html/markup.js";
import { HttpStore } from "../store/http-store.js";
import { loadSettings } from "../settings/settings.js";
import { pathnameForHole } from "../hole-id.js";
import { askOfNode } from "../../core/hole/ask.js";
import { drawNetwork } from "./network.js";

function element(tag, text) {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}

export async function mountAtlas() {
  document.title = "Learning Atlas · Rabbithole";
  document.body.innerHTML = `<main class="atlas-page">
    <header><div><a href="/">← Rabbithole</a><h1>Learning Atlas</h1></div><p role="status">Loading questions…</p></header>
    <section class="atlas-workspace"><div class="atlas-plot"><svg role="group" aria-label="Question network"></svg>
    <div class="atlas-controls" hidden>${buttonMarkup({ bare: true, label: "−", ariaLabel: "Zoom out" })}${buttonMarkup({ bare: true, label: "+", ariaLabel: "Zoom in" })}${buttonMarkup({ bare: true, label: "Fit graph" })}</div></div>
    <aside class="atlas-detail" aria-label="Node details" hidden></aside></section></main>`;
  const page = document.querySelector(".atlas-page");
  const status = page.querySelector('[role="status"]');
  const settings = loadSettings();
  if (!settings.token) {
    status.textContent = "Connect your local bridge in Rabbithole to open the Atlas.";
    return;
  }
  const store = new HttpStore(settings);
  let graph;
  try {
    graph = await store.loadAtlas();
  } catch (error) {
    status.textContent = error.message || "Unable to load the Atlas.";
    return;
  }
  if (!graph.nodes.length) {
    status.textContent = "Your saved questions will appear here.";
    return;
  }
  status.textContent = graph.nodes.length + " nodes";
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const detail = page.querySelector("aside");
  const network = drawNetwork(page.querySelector("svg"), graph, select);
  const controls = /** @type {HTMLElement} */ (page.querySelector(".atlas-controls"));
  controls.hidden = false;
  const [out, zoom, fit] = controls.querySelectorAll("button");
  out.onclick = () => network.scale(1.3);
  zoom.onclick = () => network.scale(1 / 1.3);
  fit.onclick = () => network.reset();

  function select(n) {
    detail.hidden = false;
    detail.replaceChildren(element("small", n.kind), element("h2", n.focus || n.label), element("p", n.canvas));
    if (n.focus && n.focus !== n.label) detail.append(element("blockquote", n.label));
    const source = element("a", n.field === "title" ? "Open source document" : "Open original question");
    source.href = pathnameForHole(n.holeId) + "?node=" + encodeURIComponent(n.nodeId);
    source.onclick = async (event) => {
      event.preventDefault();
      try {
        const hole = await store.loadHole(n.holeId);
        const node = hole?.nodes.find((node) => node.id === n.nodeId);
        let evidence = node?.title;
        if (n.field === "question") evidence = node && askOfNode(node)?.question;
        if (n.field === "selected_text") evidence = node?.origin?.selected_text;
        if (evidence?.trim() !== n.label) {
          status.textContent = "The source changed. Reload the Atlas to see its current connections.";
          return;
        }
        location.assign(source.href);
      } catch (error) {
        status.textContent = error.message || "Unable to open source.";
      }
    };
    detail.append(source);
    for (const [field, values] of Object.entries(n.facets)) {
      if (Array.isArray(values) && values.length) detail.append(element("h3", field), element("p", values.join(" · ")));
    }
    const peers = new Set();
    function connection(id, reason) {
      peers.add(id);
      const other = nodes.get(id);
      const button = element("button", "");
      button.append(element("small", reason), element("span", other.label));
      button.setAttribute("aria-label", reason + " · " + other.label);
      button.onclick = () => {
        select(other);
        detail.scrollTop = 0;
        detail.querySelector("a").focus();
      };
      detail.append(button);
    }
    for (const edge of graph.questions) {
      if (edge.from === n.id) connection(edge.to, "Follow question");
      if (edge.to === n.id) connection(edge.from, "Asked from");
    }
    const shared = new Map();
    for (const g of graph.groups) {
      if (!g.members.includes(n.id)) continue;
      for (const id of g.members) {
        if (id === n.id) continue;
        if (!shared.has(id)) shared.set(id, []);
        shared.get(id).push(g.field + " · " + g.value);
      }
    }
    for (const [id, reasons] of shared) connection(id, reasons.join(" / "));
    network.select(n.id, peers);
  }
}
