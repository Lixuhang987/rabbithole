# Generation interruption and retry

This plan records the initial rollout. The [product behavior](../proposals/generation-interruption-retry.md)
and [generation protocol](../compatibility.md#generation-protocol) describe the
later change to resume the incomplete node's own session.

## Flow and contracts

- Stop: canvas/reader/menu posts `stop_generation` with `node_id`; host aborts
  that node's controller, records stopped state, emits the extension change and
  saves partial output. Late callbacks must match the current controller.
- Retry: existing `retry_branch` command accepts an inactive incomplete article;
  the host clears output, records running state and starts a fresh create/fork
  using the existing provider and context assembly. Duplicate clicks during an
  active attempt do not replace it.
- State: keep `status: pending` for every incomplete article, protecting existing
  Ask-source gates. `extensions.generation` owns `state` (running/failed/stopped),
  optional user-facing `message` and `code`. Success removes this extension and
  binds its conversation through the existing completion reducer.
- Reopen: before hydration, pending nodes without a live controller become
  stopped unless already failed/stopped. Only newly submitted root questions
  explicitly start generation. Disposal stops active nodes and flushes saves;
  unload sends best-effort saves and reopening recovers unfinished attempts.
- Rendering: the shared pending renderer owns state and actions for both empty
  and partial output. Extension updates repaint reader/canvas status and clear
  obsolete search/error state. Frozen exports expose no controls or private
  diagnostics. No stored native identities enter portable generation metadata.
- Failure: keep the existing note-conversion rollback exception. Other errors
  persist failed state, including before first output. Settings recovery offers
  configuration access but never an on-ready retry callback.

## Test selection and implementation

1. Extend `test/integration/generation-lifecycle.test.mjs` first: stop a streamed
   root, save/reload, retry successfully, and reject delayed completion/error;
   extend the existing branch failure and retry coverage for persistent states
   and current provider/context. Extend disposal coverage for retained output.
2. Extend existing browser failure/streaming journey coverage to exercise buttons
   after partial output, reader and folded menu, then reload and retry.
3. Implement host lifecycle and command vocabulary; document the extension
   boundary in compatibility docs. Reuse extension patches and existing pending
   gates rather than adding a second generation transport.
4. Add shared UI controls and settings recovery, then regenerate dist and docs.
5. Run targeted integration/browser checks, build, types/docs checks and npm test.

New independently executed flows: 3 (two lifecycle integration scenarios and
`test/e2e/generation-controls.test.mjs`), within the <=4 budget. Existing projection
and artifact-roundtrip cases also cover lifecycle and diagnostic portability.
No new tests proving removed PDF behavior are planned.

## Verification

Build, generated docs, types, UI checks, generation lifecycle, browser controls,
bridge interruption, and persisted/portable data contracts pass. The browser
journey also verifies keyboard focus survives streamed text updates.

The full suite reports 73 passed and two existing title-expectation failures in
`web-app-branching.test.mjs` and `web-app-notes.test.mjs`: branch mark labels use
question titles, and canvas headings take precedence over renamed metadata.
These rules and stale assertions predate this change; title behavior is unchanged.
