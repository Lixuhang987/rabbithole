/** @protects Building a source-linked Atlas from saved questions across canvases. */
import assert from "node:assert/strict";
import { createStoreFixture } from "../support/backend-store.mjs";

const fixture = await createStoreFixture();
try {
  for (const hole_id of ["12345678", "abcdef12"]) {
    await fixture.store.saveHole({
      hole_id,
      root_id: "root",
      title: "Notes",
      nodes: [
        { id: "root", title: "Start", origin: { web_root_question: "What is Checkpoint?" } },
        {
          id: "child",
          parent_id: "root",
          origin: { question: "How does Session use Checkpoint?", selected_text: "Checkpoint" },
        },
      ],
    });
  }
  const graph = await fixture.store.loadAtlas();
  const child = graph.nodes.find((n) => n.holeId === "12345678" && n.nodeId === "child" && n.field === "question");
  assert.equal(child.kind, "method");
  assert.ok(child.facets.concepts.includes("Checkpoint"));
  assert.ok(
    graph.questions.some(
      (edge) => edge.to === child.id && graph.nodes.find((n) => n.id === edge.from)?.label === "Checkpoint",
    ),
  );
  assert.ok(
    graph.groups.some(
      (g) =>
        g.field === "concepts" &&
        g.value === "Checkpoint" &&
        g.members.includes(child.id) &&
        g.members.some((id) => graph.nodes.find((n) => n.id === id)?.holeId === "abcdef12"),
    ),
  );
  await fixture.store.deleteHole("12345678");
  assert.ok((await fixture.store.loadAtlas()).nodes.every((n) => n.holeId === "abcdef12"));
} finally {
  await fixture.close();
}
