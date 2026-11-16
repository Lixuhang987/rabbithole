# GitHub Copilot CLI backend

Status: shipped.

## Intent and retained boundaries

Add GitHub Copilot CLI as a selectable backend in model settings, using the
existing semantic `/bridge/generate` contract. The bridge owns invocation and
product instructions; Copilot owns authentication and native answer history.
The browser continues to own the active document graph.

The [native conversation decision](../decisions/0002-native-backend-conversations.md)
applies unchanged: every attempt creates or forks a fresh session; generated
article Asks fork their associated session, while imported article Asks create
independently. Only successful current completions bind articles. Missing history
and cross-backend history fail explicitly. Portable documents omit associations.

## Protocol evidence

The official [programmatic reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference)
documents `copilot -p`, JSONL output, attachments and non-interactive permissions.
The [command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)
documents model/reasoning selection and exact session IDs; resuming a session
alone does not implement Rabbithole's independent article branches.

The official [SDK compatibility reference](https://docs.github.com/en/copilot/how-tos/copilot-sdk/troubleshooting/compatibility)
documents model discovery, streaming, native MCP, abort and experimental
`server.rpc.sessions.fork()`. Its
[wire contract](https://github.com/github/copilot-sdk/blob/main/nodejs/src/generated/rpc.ts)
uses `sessions.fork({sessionId, toEventId?, name?})` and returns a new session ID.
Omitting the boundary includes the source's complete history.

Local Copilot CLI 1.0.112 was probed without generation or session creation.
`--headless --stdio --no-auto-update` accepts Content-Length framed JSON-RPC;
`connect` reports protocol version 3. Forking a nonexistent random ID reports
missing native events, confirming the method exists. ACP initialization did not
advertise fork support, so ACP is not the proposed integration path.

Read-only `auth.getStatus` reports authentication locally, while `models.list`
returns no named models and exposes an enabled, picker-visible Auto tier.
An empty named-model array must not imply signed-out or unavailable: retain
usable native Auto entries and derive capabilities from their own metadata.

The current [Node SDK manifest](https://github.com/github/copilot-sdk/blob/main/nodejs/package.json)
requires Node `^20.19.0 || >=22.12.0`, above Rabbithole's Node >=18 baseline.
The accepted transport is a small bridge-owned client for the CLI's native
JSON-RPC, preserving that baseline. The tradeoff is owning protocol adaptation
and capability checks instead of delegating them to the SDK.

## Accepted scope

- Ship parity with the current backends: streamed generation, independent Asks,
  stop/retry, persisted history after restart, and native image attachments when
  advertised by the selected model.
- Discover accessible models, reasoning levels and image capabilities through
  Copilot; keep backend/model/reasoning explicit in browser settings.
- Reuse local CLI authentication without adding credential fields or changing
  user configuration. Report installation, login and capability errors through
  the existing bridge readiness flow; do not silently update the installed CLI.
- Preserve bridge-owned capability isolation: only the configured Ego skill and
  haiku.rag tools are exposed under their existing enablement and allowlists.
  General user/project instructions, skills, hooks, plugins and MCP servers must
  not become implicit capabilities. Apply the same policy to creates and forks.
- Own the CLI child's lifetime and shutdown through the bridge. Propagate text
  deltas, native errors and explicit successful completion through existing SSE;
  EOF alone is not completion. Unsupported native capabilities fail explicitly.

## Acceptance boundary

The [execution plan](../plans/copilot-backend.md) records the protocol and
verification seams. Deterministic bridge/browser coverage and installed-CLI
acceptance cover create/fork, stream completion, attachments, stop/retry, restart
and tool isolation. User configuration remains unchanged. The proposal adds two
independently executed cases (hard ceiling: four); [Testing](../testing.md) owns
the shared verification process.
