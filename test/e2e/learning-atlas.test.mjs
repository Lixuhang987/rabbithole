/** @protects Library to Atlas exploration and return to the recorded question. */
import assert from "node:assert/strict";
import { seedStorageBridge } from "../support/backend-store.mjs";
import { bootWebApp } from "../support/web-app-harness.mjs";

const app = await bootWebApp();
try {
  const context = await app.browser.newContext();
  const fixture = await seedStorageBridge(context);
  await fixture.store.saveHole({
    hole_id: "amber-acorn-000001",
    title: "Systems",
    root_id: "root",
    nodes: [
      { id: "root", title: "Systems", markdown: "Checkpoint", origin: { web_root_question: "What is Checkpoint?" } },
      {
        id: "child",
        parent_id: "root",
        title: "Session recovery",
        markdown: "Session recovery details",
        origin: { question: "How does Session recover?", selected_text: "Checkpoint" },
      },
    ],
  });
  await fixture.store.saveHole({
    hole_id: "calm-rabbit-000002",
    title: "Other canvas",
    root_id: "other",
    nodes: [{ id: "other", title: "Other question", origin: { web_root_question: "When is Session restored?" } }],
  });
  const page = await context.newPage();
  await page.goto(app.baseUrl);
  await page.getByRole("button", { name: "Toggle rabbitholes" }).click();
  await page.getByRole("link", { name: "Learning Atlas" }).click();
  await page.getByRole("combobox", { name: "Canvas scope" }).selectOption("amber-acorn-000001");
  assert.equal(await page.getByRole("button", { name: "When is Session restored?", exact: true }).count(), 0);
  await page.getByRole("combobox", { name: "Canvas scope" }).selectOption("");
  await page.getByRole("button", { name: "When is Session restored?", exact: true }).click();
  await page.getByRole("button", { name: /concepts · Session.*How does Session recover/ }).click();
  await page.getByRole("button", { name: "Asked from · Checkpoint", exact: true }).click();
  await page.getByRole("button", { name: /Follow question.*How does Session recover/ }).click();
  await page.getByRole("link", { name: "Open original question" }).click();
  await page.locator("#reader:visible").getByText("Session recovery details", { exact: true }).first().waitFor();
  assert.equal(new URL(page.url()).pathname, "/amber-acorn-000001");
  await page.goto(app.baseUrl + "/atlas");
  await page.getByRole("button", { name: "How does Session recover?", exact: true }).click();
  await page.getByRole("link", { name: "Open original question" }).click();
  await page.locator("#reader:visible").getByText("Session recovery details", { exact: true }).first().waitFor();
  await context.close();
} finally {
  await app.close();
}
