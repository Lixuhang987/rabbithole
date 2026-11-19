/** @protects copied Markdown math typesets through import, storage, reload, and frozen snapshots. */
import assert from "node:assert/strict";
import { routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";
import { bootWebApp } from "../support/web-app-harness.mjs";

const markdown = [
  "# ADC notes",
  "",
  String.raw`\[ ADC_{value}\approx \frac{V_{in}}{5.0}\times4095 \]`,
  "",
  "例如，一个 12 位 ADC，假设参考电压为 5V，理想情况下：",
  "",
  String.raw`\\[ ADC\_{value}\approx \frac{V\_{in}}{5.0}\times4095 \\]`,
  "",
  "## After the formula",
  "",
  "A 2.5V input produces approximately 2048.",
].join("\n");

const app = await bootWebApp();
try {
  const context = await app.browser.newContext();
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  await routeProvider(page);
  await page.goto(app.baseUrl, { waitUntil: "networkidle" });
  await page.locator("#blank-start-new").click();
  await page.getByRole("button", { name: /Paste text or Markdown/ }).click();
  await page.locator("#composer-input").fill(markdown);
  await page.locator("#composer-primary").click();
  await page.locator(".card.current").waitFor();
  await assertReadable(page);
  const stored = await page.evaluate(() => window.__rabbitholeTest.readStoredHole());
  assert.equal(stored.nodes[0].markdown, markdown, "import preserves the authored source");

  await page.reload({ waitUntil: "networkidle" });
  await page.locator(".card.current").waitFor();
  await assertReadable(page);

  const snapshot = await page.evaluate(() => window.__rabbitholeTest.exportSnapshot());
  const frozenContext = await app.browser.newContext({ offline: true });
  const frozenPage = await frozenContext.newPage();
  await frozenPage.setContent(snapshot, { waitUntil: "load" });
  await frozenPage.locator(".card.current").waitFor();
  await assertReadable(frozenPage);
  console.log("ok Markdown import: copied formulas typeset with subscripts through reload and offline snapshots");
} finally {
  await app.close();
}

async function assertReadable(page) {
  const body = page.locator(".card.current .card-body");
  assert.equal(await body.locator(".math-pending").count(), 0, "imported text must not wait forever for a formula terminator");
  assert.equal(await body.getByRole("heading", { name: "After the formula" }).count(), 1);
  assert.match(await body.textContent(), /2048/);
  const formulas = body.locator(".katex-display");
  assert.equal(await formulas.count(), 2, "standard and copied formulas both typeset");
  assert.equal(await formulas.nth(1).innerHTML(), await formulas.nth(0).innerHTML(), "copied math renders the same subscripts and fraction as standard TeX");
}
