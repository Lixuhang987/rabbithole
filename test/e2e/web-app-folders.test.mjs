/** @protects folder creation and editing, canvas membership through generation and reload, and portable import placement. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { bootWebApp } from "../support/web-app-harness.mjs";
import { installStoreRoutes } from "../support/backend-store.mjs";
import { corsHeaders, routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";

const app = await bootWebApp();
try {
  const context = await app.browser.newContext();
  const storage = await installStoreRoutes(context);
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  const generationCalls = [];
  await routeProvider(page, {
    streams: [["# Generated notes\n\nFolder assignment survives generation."]],
    onProviderCall: (body) => generationCalls.push(body),
  });
  const articleUrl = "https://folder-example.test/article";
  await page.route(articleUrl, (route) => route.fulfill({ headers: corsHeaders(), contentType: "text/html", body:
    "<article><h1>Linked notes</h1><p>This example tests the link path with enough readable text for the importer to keep it.</p></article>" }));
  await page.goto(app.baseUrl);
  await page.waitForFunction(() => !!window.__rabbitholeTest);

  const folderName = "Study / Notes";
  const renamedFolder = "Reading / Notes";
  const rail = page.getByRole("complementary", { name: "Rabbitholes" });
  const toggleRail = page.getByRole("button", { name: "Toggle rabbitholes" });
  await toggleRail.click();
  await rail.getByRole("button", { name: "New folder", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "New folder" });
  await editor.getByLabel("Folder name").fill(`  ${folderName}  `);
  await editor.getByLabel("Folder instructions").fill("Start with an example.");
  await editor.getByRole("button", { name: "Create folder" }).click();
  await editor.waitFor({ state: "hidden" });
  const [{ folderId }] = await storage.store.listFolders();
  const created = await storage.store.loadFolder(folderId);
  assert.equal(created.instructions, "Start with an example.");
  const source = path.join(created.directory, "AGENTS.md");
  await fs.writeFile(source, "Start with an example.\r\nKeep it concrete.\r\n");
  const group = rail.locator("details", { has: page.getByText(renamedFolder, { exact: true }) });
  const initialGroup = rail.locator("details", { has: page.getByText(folderName, { exact: true }) });
  await initialGroup.getByRole("button", { name: `Edit folder ${folderName}` }).click();
  const edit = page.getByRole("dialog", { name: "Edit folder" });
  assert.equal(await edit.getByLabel("Folder instructions").inputValue(), "Start with an example.\nKeep it concrete.\n");
  const directory = await edit.getByLabel("Working directory").inputValue();
  const externalEdit = "Another editor updated this file.\r\n";
  await fs.writeFile(source, externalEdit);
  await edit.getByLabel("Folder name").fill(renamedFolder);
  await edit.getByRole("button", { name: "Save folder" }).click();
  await group.waitFor();
  assert.equal(await fs.readFile(source, "utf8"), externalEdit);
  await group.getByRole("button", { name: `Edit folder ${renamedFolder}` }).click();
  assert.equal(await edit.getByLabel("Working directory").inputValue(), directory);
  await edit.getByLabel("Folder instructions").fill("Give the concrete example first.");
  await edit.getByRole("button", { name: "Save folder" }).click();
  await edit.waitFor({ state: "hidden" });
  assert.equal(await fs.readFile(path.join(directory, "CLAUDE.md"), "utf8"), "Give the concrete example first.");

  const modal = page.locator("#composer-modal");
  const folder = modal.getByLabel("Folder", { exact: true });
  const useExistingFolder = async () => { await folder.selectOption({ label: renamedFolder }); };
  /** @param {RegExp} path @param {string} text @param {{fromFolder?: boolean, chooseFolder?: () => Promise<void>}} [options] */
  const create = async (path, text, { fromFolder = false, chooseFolder } = {}) => {
    const trigger = fromFolder
      ? group.getByRole("button", { name: `New Rabbithole in ${renamedFolder}` })
      : page.locator("#t-new");
    await trigger.click();
    const selectedFolder = await folder.inputValue();
    if (fromFolder) assert.equal(selectedFolder, directory.split("/").at(-1));
    else assert.equal(selectedFolder, "");
    await modal.getByRole("button", { name: path }).click();
    await modal.locator("#composer-input").fill(text);
    await chooseFolder?.();
    await modal.locator("#composer-primary").click();
    await modal.waitFor({ state: "hidden" });
    await page.locator(".card.root .doc-content").waitFor();
  };

  await create(/Paste text/, "# Unfiled notes\n\nNo folder was selected.");
  await create(/Paste text/, "# Pasted notes\n\nThis canvas belongs to the folder.", { fromFolder: true });
  await create(/Open a link/, articleUrl, { chooseFolder: useExistingFolder });
  await create(/Ask a question/, "Which folder holds the answer?", { fromFolder: true });
  await page.waitForFunction(async () => {
    const hole = await window.__rabbitholeTest.readStoredHole();
    return hole?.nodes.find((node) => node.id === hole.root_id)?.extensions.backend_conversation;
  });
  const generatedHole = await page.evaluate(() => window.__rabbitholeTest.readStoredHole());
  assert.equal(generatedHole.folderId, directory.split("/").at(-1));
  assert.equal(generationCalls.at(-1).holeId, generatedHole.hole_id);
  const portable = await page.evaluate(() => window.__rabbitholeTest.exportPortable());
  assert.equal(portable.hole.folderId, undefined);

  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem("rh-web-settings"));
    localStorage.setItem("rh-web-settings", JSON.stringify({ ...settings, model: "" }));
  });
  await page.locator("#t-new").click();
  await modal.getByRole("button", { name: "Import a Rabbithole" }).click();
  await useExistingFolder();
  await modal.getByLabel("Rabbithole file").setInputFiles({
    name: "answer.rabbithole", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(portable)),
  });
  await modal.locator("#composer-primary").click();
  await modal.waitFor({ state: "hidden" });
  const imported = await page.evaluate(() => window.__rabbitholeTest.readStoredHole());
  assert.notEqual(imported.hole_id, generatedHole.hole_id);
  assert.equal(imported.folderId, generatedHole.folderId);

  await page.reload();
  await page.waitForFunction(() => !!window.__rabbitholeTest);
  await toggleRail.click();
  await group.getByRole("button", { name: "Pasted notes", exact: true }).waitFor();
  assert.equal(await rail.locator("details").count(), 1, "a slash in a folder name does not create nested folders");
  assert.equal(await group.getByRole("button", { name: "Linked notes", exact: true }).count(), 1);
  assert.equal(await group.getByRole("button", { name: "Generated notes", exact: true }).count(), 2);
  const unfiled = rail.getByRole("button", { name: "Unfiled notes", exact: true });
  assert.equal(await unfiled.evaluate((button) => button.closest("details") === null), true);
  await group.getByText(renamedFolder, { exact: true }).click();
  await group.getByRole("button", { name: "Pasted notes", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await unfiled.isVisible(), true);
} finally {
  await app.close();
}
