import { escapeHtml } from "../../core/utils.js";
import { iconSvg } from "../../core/html/icons.js";
import { BUTTON_TAG, buttonMarkup, iconButtonMarkup } from "../../core/html/markup.js";

/**
 * Lightweight, DOM-safe Markdown renderer for Continent overviews inside the canvas drawer.
 * Preserves `[↗ label](atlas-node://<hole_id>/<node_id>)` links as clickable source-jump anchors.
 * @param {string} markdown
 */
function renderOverviewHtml(markdown) {
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  /** @type {string[]} */
  const out = [];
  let inList = false;

  /** @param {string} text */
  const inlineHtml = (text) => {
    let html = escapeHtml(text);
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
    html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    html = html.replace(/\[([^\]]+)\]\((atlas-node:\/\/([^/)]+)\/([^)]+))\)/g, (_m, label, _url, holeId, nodeId) =>
      buttonMarkup({
        bare: true,
        className: "atlas-source-link",
        label,
        dataAttrs: { atlasHole: holeId, atlasNode: nodeId },
      }),
    );
    html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    );
    return html;
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      if (inList) { out.push("</ul>"); inList = false; }
      continue;
    }
    if (line.startsWith("### ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h3>${inlineHtml(line.slice(4))}</h3>`);
    } else if (line.startsWith("## ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h2>${inlineHtml(line.slice(3))}</h2>`);
    } else if (line.startsWith("# ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<h1>${inlineHtml(line.slice(2))}</h1>`);
    } else if (line.startsWith("> ")) {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<blockquote class="atlas-frontier-callout">${inlineHtml(line.slice(2))}</blockquote>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inlineHtml(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
    } else {
      if (inList) { out.push("</ul>"); inList = false; }
      out.push(`<p>${inlineHtml(line)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  return out.join("\n");
}

/**
 * @param {{
 *   drawer: HTMLElement,
 *   toggleButton: HTMLElement | null,
 *   getSettings: () => { base_url: string, token: string, backend: string, model: string, reasoning?: string },
 *   getCurrentHoleId: () => string | null,
 *   getHost: () => { createStandaloneRootExplainer?: (q: string) => Promise<string | null> } | null,
 *   navigateToNode: (holeId: string, nodeId: string) => Promise<void>,
 *   notify: (msg: string) => void,
 * }} deps
 */
export function initAtlasPanel(deps) {
  const { drawer, toggleButton, getSettings, getCurrentHoleId, getHost, navigateToNode, notify } = deps;
  /** @type {any[]} */
  let continents = [];
  let activeContinentId = "";
  let runningAbort = /** @type {AbortController | null} */ (null);
  let selectedSnippet = "";

  drawer.innerHTML = `
    <header class="atlas-drawer-head">
      <div class="atlas-drawer-title">
        <strong>Learning Atlas · 全局综合</strong>
        <a class="atlas-open-standalone" href="http://127.0.0.1:41420" target="_blank" rel="noopener noreferrer">打开独立 Atlas ↗</a>
      </div>
      ${iconButtonMarkup({ id: "atlas-drawer-close", className: "atlas-close-btn", ariaLabel: "关闭", svgIconHtml: iconSvg("close") })}
    </header>
    <form class="atlas-ask-form" id="atlas-ask-form">
      <textarea id="atlas-ask-input" rows="2" placeholder="发起全局综合提问（自动增量同步最新画布并跨分支/跨画布召回）…"></textarea>
      <div class="atlas-ask-actions">
        <span id="atlas-ask-status" class="atlas-ask-status"></span>
        ${buttonMarkup({ bare: true, id: "atlas-ask-cancel", className: "provider-retry", label: "取消", hidden: true })}
        <${BUTTON_TAG} type="submit" id="atlas-ask-submit" class="web-primary">全局提问</${BUTTON_TAG}>
      </div>
    </form>
    <div class="atlas-continent-bar">
      <select id="atlas-continent-select" aria-label="选择大陆总览"></select>
      ${buttonMarkup({ bare: true, id: "atlas-continent-evolve", className: "provider-retry", title: "带上旧版与最新探索事实演进替换", label: "演进更新" })}
    </div>
    <div id="atlas-source-pills" class="atlas-source-pills"></div>
    <article id="atlas-overview-body" class="atlas-overview-body">
      <p class="atlas-empty-hint">输入问题发起全局提问，或选择已有大陆总览。阅读时划词可直接在当前画布新开独立探索树。</p>
    </article>
    <form id="atlas-highlight-bar" class="atlas-highlight-bar" hidden>
      <div class="atlas-highlight-quote" id="atlas-highlight-quote"></div>
      <div class="atlas-highlight-row">
        <input id="atlas-highlight-question" type="text" placeholder="基于选中片段在当前画布新开独立探索树…" />
        <${BUTTON_TAG} type="submit" class="web-primary">新开探索树</${BUTTON_TAG}>
      </div>
    </form>
  `;

  const openStandaloneLink = /** @type {HTMLAnchorElement | null} */ (drawer.querySelector(".atlas-open-standalone"));
  openStandaloneLink?.addEventListener("click", () => {
    const theme = document.documentElement.dataset.theme;
    if (theme === "light" || theme === "dark") {
      openStandaloneLink.href = `http://127.0.0.1:41420?theme=${encodeURIComponent(theme)}`;
    }
  });
  const closeBtn = /** @type {HTMLButtonElement} */ (drawer.querySelector("#atlas-drawer-close"));
  const askForm = /** @type {HTMLFormElement} */ (drawer.querySelector("#atlas-ask-form"));
  const askInput = /** @type {HTMLTextAreaElement} */ (drawer.querySelector("#atlas-ask-input"));
  const askStatus = /** @type {HTMLElement} */ (drawer.querySelector("#atlas-ask-status"));
  const askCancel = /** @type {HTMLButtonElement} */ (drawer.querySelector("#atlas-ask-cancel"));
  const askSubmit = /** @type {HTMLButtonElement} */ (drawer.querySelector("#atlas-ask-submit"));
  const contSelect = /** @type {HTMLSelectElement} */ (drawer.querySelector("#atlas-continent-select"));
  const evolveBtn = /** @type {HTMLButtonElement} */ (drawer.querySelector("#atlas-continent-evolve"));
  const sourcePills = /** @type {HTMLElement} */ (drawer.querySelector("#atlas-source-pills"));
  const bodyEl = /** @type {HTMLElement} */ (drawer.querySelector("#atlas-overview-body"));
  const highlightBar = /** @type {HTMLFormElement} */ (drawer.querySelector("#atlas-highlight-bar"));
  const highlightQuote = /** @type {HTMLElement} */ (drawer.querySelector("#atlas-highlight-quote"));
  const highlightInput = /** @type {HTMLInputElement} */ (drawer.querySelector("#atlas-highlight-question"));

  function bridgeHeaders(extra = {}) {
    const { token } = getSettings();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    };
  }

  function renderActiveContinent() {
    const currentHole = getCurrentHoleId();
    const sorted = [...continents].sort((a, b) => {
      const aMatch = a.anchor_hole_id && a.anchor_hole_id === currentHole ? 1 : 0;
      const bMatch = b.anchor_hole_id && b.anchor_hole_id === currentHole ? 1 : 0;
      if (aMatch !== bMatch) return bMatch - aMatch;
      return Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    });

    contSelect.innerHTML = sorted.length
      ? sorted
          .map(
            (c) =>
              `<option value="${escapeHtml(c.id)}" ${c.id === activeContinentId ? "selected" : ""}>${c.pinned ? "★ " : ""}${escapeHtml(c.title)}</option>`,
          )
          .join("")
      : '<option value="">暂无大陆总览</option>';

    const active = sorted.find((c) => c.id === activeContinentId) || sorted[0] || null;
    if (active) activeContinentId = active.id;

    evolveBtn.disabled = !active;
    if (!active) {
      sourcePills.innerHTML = "";
      bodyEl.innerHTML = '<p class="atlas-empty-hint">输入问题发起全局提问，或点击「演进更新」生成大陆综合文档。</p>';
      return;
    }

    const refs = Array.isArray(active.source_node_refs) ? active.source_node_refs.slice(0, 8) : [];
    sourcePills.innerHTML = refs
      .map(
        (r) =>
          buttonMarkup({
            bare: true,
            className: "atlas-source-pill",
            label: r.resolved_question.slice(0, 28),
            title: r.hole_title,
            dataAttrs: { atlasHole: r.hole_id, atlasNode: r.node_id },
          }),
      )
      .join("");

    bodyEl.innerHTML = active.document_markdown
      ? renderOverviewHtml(active.document_markdown)
      : '<p class="atlas-empty-hint">该大陆尚未生成综合文档，点击上方「演进更新」即可生成。</p>';
  }

  async function refreshContinents() {
    const { base_url } = getSettings();
    if (!base_url) return;
    try {
      const resp = await fetch(`${base_url}/bridge/atlas/continents`, { headers: bridgeHeaders() });
      if (!resp.ok) return;
      const data = await resp.json();
      continents = Array.isArray(data.continents) ? data.continents : [];
      renderActiveContinent();
    } catch {
      // Bridge offline or not compiled yet
    }
  }

  function setOpen(open) {
    drawer.hidden = !open;
    toggleButton?.setAttribute("aria-expanded", String(open));
    if (open) void refreshContinents();
  }

  toggleButton?.addEventListener("click", () => setOpen(drawer.hidden));
  closeBtn.addEventListener("click", () => setOpen(false));
  contSelect.addEventListener("change", () => {
    activeContinentId = contSelect.value;
    renderActiveContinent();
  });

  drawer.addEventListener("click", (event) => {
    const target = /** @type {HTMLElement | null} */ (
      event.target instanceof Element ? event.target.closest("[data-atlas-hole][data-atlas-node]") : null
    );
    if (!target) return;
    const holeId = target.getAttribute("data-atlas-hole");
    const nodeId = target.getAttribute("data-atlas-node");
    if (holeId && nodeId) {
      void navigateToNode(holeId, nodeId);
    }
  });

  bodyEl.addEventListener("mouseup", () => {
    const sel = window.getSelection()?.toString().trim() || "";
    if (sel.length < 4) {
      selectedSnippet = "";
      highlightBar.hidden = true;
      return;
    }
    selectedSnippet = sel.slice(0, 500);
    highlightQuote.textContent = `选中：${selectedSnippet.slice(0, 90)}${selectedSnippet.length > 90 ? "…" : ""}`;
    highlightBar.hidden = false;
  });

  highlightBar.addEventListener("submit", async (event) => {
    event.preventDefault();
    const q = highlightInput.value.trim();
    if (!q && !selectedSnippet) return;
    const host = getHost();
    if (!host?.createStandaloneRootExplainer) {
      notify("请先打开一个画布再新建独立探索树。");
      return;
    }
    const promptText = selectedSnippet
      ? `关于以下内容：\n> ${selectedSnippet}\n\n${q || "请深入展开这段内容的核心机制。"}`
      : q;
    await host.createStandaloneRootExplainer(promptText);
    highlightInput.value = "";
    selectedSnippet = "";
    highlightBar.hidden = true;
    notify("已在当前画布新建独立探索树");
  });

  askCancel.addEventListener("click", () => {
    runningAbort?.abort();
  });

  askForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const question = askInput.value.trim();
    if (!question || runningAbort) return;
    const settings = getSettings();
    if (!settings.base_url) {
      notify("请先连接本地 Bridge。");
      return;
    }

    runningAbort = new AbortController();
    askSubmit.disabled = true;
    askCancel.hidden = false;
    askStatus.textContent = "准备增量同步...";
    let streamedMarkdown = "";

    try {
      const resp = await fetch(`${settings.base_url}/bridge/atlas/global-ask`, {
        method: "POST",
        headers: bridgeHeaders({ "Content-Type": "application/json" }),
        signal: runningAbort.signal,
        body: JSON.stringify({
          question,
          holeId: getCurrentHoleId(),
          backend: settings.backend,
          model: settings.model,
          reasoning: settings.reasoning,
        }),
      });
      if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        const frames = buf.split(/\r?\n\r?\n/);
        buf = frames.pop() || "";
        for (const frame of frames) {
          const eventMatch = /^event:\s*(\S+)/m.exec(frame);
          const dataLines = frame
            .split(/\r?\n/)
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trimStart())
            .join("\n");
          if (!dataLines) continue;
          const payload = JSON.parse(dataLines);
          const evType = eventMatch?.[1] || "message";
          if (evType === "stage") {
            askStatus.textContent = payload.message || "";
          } else if (evType === "delta") {
            streamedMarkdown += payload.delta || "";
            bodyEl.innerHTML = renderOverviewHtml(streamedMarkdown);
          } else if (evType === "completed" && payload.continent) {
            continents = [payload.continent, ...continents.filter((c) => c.id !== payload.continent.id)];
            activeContinentId = payload.continent.id;
            renderActiveContinent();
            askInput.value = "";
            askStatus.textContent = `已生成（召回 ${payload.recallCount ?? 0} 个节点）`;
          } else if (evType === "error") {
            throw new Error(payload.message || "全局提问失败");
          }
        }
      }
    } catch (err) {
      if (runningAbort.signal.aborted) {
        askStatus.textContent = "已取消（已同步的脉络缓存已保留）";
      } else {
        askStatus.textContent = err instanceof Error ? err.message : String(err);
      }
    } finally {
      runningAbort = null;
      askSubmit.disabled = false;
      askCancel.hidden = true;
    }
  });

  evolveBtn.addEventListener("click", async () => {
    if (!activeContinentId) return;
    const settings = getSettings();
    evolveBtn.disabled = true;
    askStatus.textContent = "正在基于旧版与最新探索事实演进...";
    try {
      const resp = await fetch(
        `${settings.base_url}/bridge/atlas/continents/${encodeURIComponent(activeContinentId)}/evolve`,
        {
          method: "POST",
          headers: bridgeHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            holeId: getCurrentHoleId(),
            backend: settings.backend,
            model: settings.model,
            reasoning: settings.reasoning,
          }),
        },
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      if (data.continent) {
        continents = continents.map((c) => (c.id === data.continent.id ? data.continent : c));
        renderActiveContinent();
        askStatus.textContent = "演进更新完成";
      }
    } catch (err) {
      askStatus.textContent = err instanceof Error ? err.message : String(err);
    } finally {
      evolveBtn.disabled = false;
    }
  });

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    refresh: () => refreshContinents(),
  };
}
