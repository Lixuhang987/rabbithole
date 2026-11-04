# Codex required-integration failure

## Proven failure and intended result

With haiku.rag enabled and its endpoint unavailable, authenticated model discovery
succeeds but Codex `thread/start` returns a required-MCP initialization error.
`turn/start` is never reached, so no model HTTP request occurs. The bridge maps
that dependency failure to a generic generation error, hiding the recovery action.
Preserve the required-integration boundary and show an actionable haiku.rag error.

## Flow and contracts

Browser/provider → `/bridge/generate` → catalog validation → Codex native
`thread/start` or `thread/fork` → native MCP initialization → `turn/start` → model.
Translate the native required-haiku failure at the existing Codex error boundary
into HTTP 503 with the existing `turn_failed` code and an actionable message.
The same message reaches article failure state through the existing provider.
Keep credentials/raw native errors private. Missing histories retain their
separate error, and haiku.rag is never silently disabled or bypassed.

## Test first and implementation

Extend `test/integration/bridge-failure-modes.test.mjs` at its existing public
provider → real bridge → fake native CLI seam. Reproduce successful discovery
followed by the real required-MCP thread error. Assert actionable error/status,
no `turn/start` before failure, and successful retry after the service recovers.
The fake CLI models one external initialization failure, not bridge internals.
Extend installed-Codex acceptance's existing unavailable-haiku assertion to check
the same message and status against a real native error.

New independent tests: 0. Fresh `99623dd` baseline: 74 passed, 0 failed.
After red, change only the error mapping, run focused checks, build/generated
docs and the full suite. Restore the local service environment, retry the
original live bridge request, then verify a successful independent fork.

## Verification

- Red: the public provider received HTTP 500 and the generic Codex failure.
- Green: bridge failure/recovery and haiku integration suites pass; the native
  Codex acceptance verifies an actionable 503 for the real required-MCP error.
- The local MCP process failed startup because its SOCKS proxy dependency was
  missing. Restoring that environment and service made the original live Codex
  create and independent fork both return `OK` with valid completion events.
