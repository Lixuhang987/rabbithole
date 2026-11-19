/** @protects folder selection on canvas creation, single-level library grouping and persistence through generation and reload. */
import assert from "node:assert/strict";
import { bootWebApp } from "../support/web-app-harness.mjs";
import { corsHeaders, routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";

const app = await bootWebApp();
try {
  const context = await app.browser.newContext();
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  await routeProvider(page, { streams: [["# Generated notes\n\nFolder assignment survives generation."]] });
  const articleUrl = "https://folder-example.test/article";
  await page.route(articleUrl, (route) => route.fulfill({ headers: corsHeaders(), contentType: "text/html", body:
    "<article><h1>Linked notes</h1><p>This example tests the link path with enough readable text for the importer to keep it.</p></article>" }));
  await page.goto(app.baseUrl);
  await page.waitForFunction(() => !!window.__rabbitholeTest);

  const folderName = "Study / Notes";
  const modal = page.locator("#composer-modal");
  const folder = modal.getByLabel("Folder", { exact: true });
  const useExistingFolder = async () => { await folder.selectOption({ label: folderName }); };
  const create = async (path, text, chooseFolder = async () => {}) => {
    await page.locator("#t-new").click();
    assert.equal(await folder.inputValue(), "");
    await modal.getByRole("button", { name: path }).click();
    await modal.locator("#composer-input").fill(text);
    await chooseFolder();
    await modal.locator("#composer-primary").click();
    await modal.waitFor({ state: "hidden" });
    await page.locator(".card.root .doc-content").waitFor();
  };

  await create(/Paste text/, "# Unfiled notes\n\nNo folder was selected.");
  await create(/Paste text/, "# Pasted notes\n\nThis canvas creates the folder.", async () => {
    await folder.selectOption({ label: "New folder…" });
    await modal.getByLabel("Folder name", { exact: true }).fill(`  ${folderName}  `);
  });
  await create(/Open a link/, articleUrl, useExistingFolder);
  await create(/Ask a question/, "Which folder holds the answer?", useExistingFolder);
  await page.waitForFunction(async () => {
    const hole = await window.__rabbitholeTest.readStoredHole();
    return hole?.nodes.find((node) => node.id === hole.root_id)?.extensions.backend_conversation;
  });
  assert.equal(await page.evaluate(async () => (await window.__rabbitholeTest.readStoredHole()).folderName), folderName);

  await page.reload();
  await page.waitForFunction(() => !!window.__rabbitholeTest);
  await page.getByRole("button", { name: "Toggle rabbitholes" }).click();
  const rail = page.getByRole("complementary", { name: "Rabbitholes" });
  const group = rail.locator("details", { has: page.getByText(folderName, { exact: true }) });
  await group.getByRole("button", { name: "Pasted notes", exact: true }).waitFor();
  assert.equal(await rail.locator("details").count(), 1, "a slash in a folder name does not create nested folders");
  assert.equal(await group.getByRole("button", { name: "Linked notes", exact: true }).count(), 1);
  assert.equal(await group.getByRole("button", { name: "Generated notes", exact: true }).count(), 1);
  const unfiled = rail.getByRole("button", { name: "Unfiled notes", exact: true });
  assert.equal(await unfiled.evaluate((button) => button.closest("details") === null), true);
  await group.getByText(folderName, { exact: true }).click();
  await group.getByRole("button", { name: "Pasted notes", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await unfiled.isVisible(), true);
} finally {
  await app.close();
}
