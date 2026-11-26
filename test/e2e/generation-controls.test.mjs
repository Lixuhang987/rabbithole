/** @protects Per-article generation stop, durable partial failures and explicit retry in canvas and reader. */
import assert from "node:assert/strict";
import { bootWebApp } from "../support/web-app-harness.mjs";
import { BRIDGE_URL, routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";
import { selectVisibleText } from "../support/visible-selection.mjs";

const app = await bootWebApp();
const context = await app.browser.newContext();
try {
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  await routeProvider(page);
  await page.addInitScript(({ bridgeUrl }) => {
    const fetchOriginal = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const requests = [];
    let current;
    window.__generationFixture = {
      requests,
      append() { current.send({ type: "text", delta: "\n\nMore streamed text." }); },
      fail() {
        current.send({ type: "error", code: "network", message: "Fixture connection lost" });
        current.controller.close();
      },
      finish() {
        current.send({ type: "text", delta: "\n\nFinal answer." });
        current.send({ type: "completed", session: current.session });
        current.controller.close();
      },
    };
    window.fetch = (input, options = {}) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== `${bridgeUrl}/bridge/generate`) return fetchOriginal(input, options);
      const body = JSON.parse(typeof options.body === "string" ? options.body : "{}");
      requests.push(body);
      sessionStorage.setItem("fixture-generation-count", String(Number(sessionStorage.getItem("fixture-generation-count") || 0) + 1));
      const session = body.resumeSession || { backend: "codex", sessionId: `fixture-${sessionStorage.getItem("fixture-generation-count")}`, scopeId: "fixture" };
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          const send = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
          current = { controller, send, session };
          options.signal?.addEventListener("abort", () => {
            try { controller.error(new DOMException("Aborted", "AbortError")); } catch {}
          }, { once: true });
          send({ type: "session", session });
          if (body.input.kind === "explain") send({ type: "text", delta: "# Partial root\n\nRoot passage for follow-up." });
          if (body.input.kind === "ask") send({ type: "text", delta: "Partial branch fragment." });
        },
      }), { headers: { "Content-Type": "text/event-stream" } }));
    };
  }, { bridgeUrl: BRIDGE_URL });
  await page.goto(app.baseUrl, { waitUntil: "networkidle" });
  await page.click("#blank-start-new");
  await page.click("#composer-path-ask");
  await page.fill("#composer-input", "Explain generation controls");
  await page.click("#composer-primary");
  const root = page.locator(".card.root");
  await root.getByRole("button", { name: "Stop generation", exact: true }).waitFor();
  await root.getByRole("button", { name: "Expand document", exact: true }).click();
  const reader = page.locator("#reader-main");
  await reader.getByRole("button", { name: "Stop generation", exact: true }).focus();
  await page.evaluate(() => window.__generationFixture.append());
  await reader.getByText("More streamed text.", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Stop generation", "stream updates retain keyboard focus on generation controls");
  await page.keyboard.press("Enter");
  await reader.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.match(await reader.innerText(), /Root passage for follow-up/);
  assert.equal(await reader.locator(".stream-caret").count(), 0);
  await page.reload({ waitUntil: "networkidle" });
  await root.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem("fixture-generation-count")), "1", "reopening never starts generation");
  await root.getByRole("button", { name: "Collapse card", exact: true }).click();
  await root.getByRole("button", { name: "Card menu", exact: true }).click();
  await page.getByRole("menuitem", { name: "Retry", exact: true }).click();
  await page.waitForFunction(() => window.__generationFixture.requests.length === 1);
  const rootRetry = await page.evaluate(() => window.__generationFixture.requests[0]);
  assert.deepEqual(rootRetry.input, { kind: "continue" });
  assert.equal(rootRetry.resumeSession.sessionId, "fixture-1");
  await page.evaluate(() => window.__generationFixture.finish());
  await waitForStored(page, (hole) => hole.nodes[0].status === "answered");
  await root.getByRole("button", { name: "Expand card", exact: true }).click();
  await page.evaluate(() => window.__rabbitholeTest.waitForCanvasViewSettled());
  await selectVisibleText(page, { rootSelector: ".card.root .doc-content", text: "Root passage for follow-up" });
  await page.fill("#ask #ask-text", "What about this passage?");
  await page.click('#ask [data-commit="ask"]');
  const child = page.locator(".card:not(.root)");
  await child.getByRole("button", { name: "Stop generation", exact: true }).waitFor();
  const childId = await child.getAttribute("data-id");
  await page.waitForFunction(() => window.__generationFixture.requests.length === 2);
  await page.evaluate(() => window.__generationFixture.fail());
  await child.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.match(await child.innerText(), /Partial branch fragment/);
  assert.match(await child.innerText(), /Fixture connection lost/);
  await waitForStored(page, (hole) => hole.nodes.find((node) => node.id === childId)?.extensions.generation?.state === "failed");
  await page.reload({ waitUntil: "networkidle" });
  await child.getByRole("button", { name: "Retry", exact: true }).waitFor();
  assert.match(await child.innerText(), /Fixture connection lost/);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("fixture-generation-count")), "3");
  await child.getByRole("button", { name: "Retry", exact: true }).click();
  await page.waitForFunction(() => window.__generationFixture.requests.length === 1);
  const branchRetry = await page.evaluate(() => window.__generationFixture.requests[0]);
  assert.deepEqual(branchRetry.input, { kind: "continue" });
  assert.equal(branchRetry.resumeSession.sessionId, "fixture-3");
  await page.evaluate(() => window.__generationFixture.finish());
  await waitForStored(page, (hole) => hole.nodes.find((node) => node.id === childId)?.status === "answered");
  assert.match(await child.innerText(), /Final answer/);
  assert.match(await child.innerText(), /Partial branch fragment/);
  assert.equal(await child.locator(".generation-action").count(), 0);
  console.log("ok generation controls: reader stop, folded retry, partial branch failure and refresh recovery");
} finally {
  await context.close();
  await app.close();
}

async function waitForStored(page, predicate) {
  for (let i = 0; i < 100; i++) {
    const hole = await page.evaluate(() => window.__rabbitholeTest.readStoredHole());
    if (hole && predicate(hole)) return hole;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("Expected generation state was not persisted");
}
