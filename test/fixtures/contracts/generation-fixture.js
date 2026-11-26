/** @typedef {import("../../../src/core/contracts/generation.js").Provider} Provider */
/** @typedef {import("../../../src/core/contracts/generation.js").GenerationEvent} GenerationEvent */

/** @type {GenerationEvent[]} */
export const generationEventFixtures = [
  { type: "text", delta: "A streamed paragraph." },
  { type: "title", title: "Typed generation" },
  { type: "search", id: "typed-search", status: "searching", action: "search" },
];

/** @type {Provider} */
export const brainFixture = {
  async *answerBranch(_context, _signal) {
    yield* generationEventFixtures;
  },
  async *authorExplainer(_context, _signal) {
    yield { type: "text", delta: "An explanation." };
  },
  async *continueAnswer({ nodeId, session }, _signal) {
    yield { type: "conversation", nodeId, conversation: session };
  },
};
