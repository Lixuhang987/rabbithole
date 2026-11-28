/** @protects reaction note normalization. */
import assert from "node:assert/strict";
import { isReactionNote } from "../../src/core/hole/ask.js";
import { makeNode, projectNode } from "../../src/core/hole/node.js";

const reaction = makeNode({
  id: "reaction",
  parent_id: "root",
  markdown: "👍",
  origin: {
    kind: "note",
    selected_text: "the marked passage",
    anchor: { offset_start: 4, offset_end: 22 },
    branch_type: "selection",
  },
  extensions: {
    note: { docked: true, reaction: true, future_note_key: "drop me" },
  },
});

assert.deepEqual(reaction.view, { docked: true, reaction: true },
  "canonical node normalization preserves the two owned note presentation flags");
assert.deepEqual(projectNode(reaction, "persist").extensions.note, { docked: true, reaction: true },
  "note projection drops unknown note-extension keys while retaining reaction presentation");
assert.equal(isReactionNote(reaction), true);

const typedGlyph = makeNode({
  id: "typed-glyph",
  parent_id: "root",
  markdown: "👍",
  origin: { kind: "note" },
  extensions: { note: { docked: true } },
});
assert.equal(isReactionNote(typedGlyph), false, "glyph text alone never turns an ordinary note into a reaction");

console.log("ok reactions unit: note flags normalize narrowly");
