/** @protects Library to Atlas exploration and return to the recorded question. */
import assert from "node:assert/strict";
import { seedStorageBridge } from "../support/backend-store.mjs";
import { bootWebApp } from "../support/web-app-harness.mjs";

const app = await bootWebApp();
try {
  const context = await app.browser.newContext();
  const fixture = await seedStorageBridge(context);
  await fixture.store.saveHole({
    hole_id: "12345678",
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
  const page = await context.newPage();
  await page.goto(app.baseUrl);
  await page.getByRole("button", { name: "Toggle rabbitholes" }).click();
  await page.getByRole("link", { name: "Learning Atlas" }).click();
  await page.getByRole("button", { name: "Checkpoint", exact: true }).click();
  await page.getByRole("button", { name: /Follow question.*How does Session recover/ }).click();
  await page.getByRole("link", { name: "Open original question" }).click();
  await page.locator("#reader:visible").getByText("Session recovery details", { exact: true }).first().waitFor();
  assert.equal(new URL(page.url()).pathname, "/12345678");
  await context.close();
} finally {
  await app.close();
}
