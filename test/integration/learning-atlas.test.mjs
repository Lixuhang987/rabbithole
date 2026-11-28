/** @protects Building a source-linked Atlas from saved questions across canvases. */
import assert from "node:assert/strict";
import { createStoreFixture } from "../support/backend-store.mjs";

const fixture = await createStoreFixture();
try {
  for (const hole_id of ["amber-acorn-000001", "calm-rabbit-000002"]) {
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
        {
          id: "scope",
          parent_id: "child",
          origin: { question: "讲解一下示波器，结合图片讲解", selected_text: "PREADY" },
        },
        {
          id: "preset",
          parent_id: "child",
          origin: { lens: "eli5", instruction: "Explain like I am five", selected_text: "分布式系统：状态持久化" },
        },
      ],
    });
  }
  const graph = await fixture.store.loadAtlas();
  const child = graph.nodes.find((n) => n.holeId === "amber-acorn-000001" && n.nodeId === "child" && n.field === "question");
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
        g.members.some((id) => graph.nodes.find((n) => n.id === id)?.holeId === "calm-rabbit-000002"),
    ),
  );
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  assert.ok(graph.questions.some((e) => byId.get(e.from).focus === "PREADY" && byId.get(e.to).focus === "示波器"));
  const preset = graph.nodes.find((n) => n.field === "instruction");
  assert.ok(preset.facets.topics.includes("分布式系统"));
  assert.ok(preset.facets.mechanisms.includes("状态持久化"));
  assert.ok(!preset.facets.concepts.includes("five"));
  await fixture.store.deleteHole("amber-acorn-000001");
  assert.ok((await fixture.store.loadAtlas()).nodes.every((n) => n.holeId === "calm-rabbit-000002"));
} finally {
  await fixture.close();
}
