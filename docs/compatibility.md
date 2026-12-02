# Data and protocol contracts

Every persistence boundary accepts one current representation.

## Persisted holes

Local and portable documents use the same current schema. Local canvases carry
a nullable `folderId`; null places the canvas in the library root. The runtime
authority is `src/core/schema.js`.

Persisted records are validated by their fields, without a schema-version gate.
Producers, consumers, and fixtures change together; readers do not migrate records.

Library summaries report `null` for root canvases. Folder membership belongs
to the local library.
Portable files and snapshots omit it, and readers can assign a local folder
when importing a canvas.

Persisted nodes contain Markdown source, base-URL provenance, origin metadata,
layout and read state, timestamps, and an `extensions` object. Rendered HTML is
derived and is never persisted.

### Markdown dialect

Rabbithole uses GFM with one deliberate ambiguity removed: strikethrough
requires double tildes (`~~deleted~~`). Single tildes remain literal so common
approximation notation such as `~77%`, `~zero`, and `~1,000` cannot pair across
an arbitrary span and silently render intervening prose as deleted. Escaped
tildes and tildes inside code retain their normal Markdown behavior.

This rule belongs to the shared renderer and therefore applies identically to
live canvases, browser documents, Node rendering, and newly generated frozen
snapshots. Markdown source is not rewritten.

## Portable files and snapshots

Local `/docs/` images are references, not managed assets. Portable files retain
the paths; frozen export refuses them to stay self-contained. See
[local document import](deploy/local-dev.md#import-a-local-document).

Imports validate the envelope, size caps, asset names and bytes, and the current
hole schema before writing anything. Identity collisions receive a fresh hole
ID. Partial imports are removed if asset persistence fails.

Snapshot HTML is self-contained and carries the same portable envelope in one
inert `application/vnd.rabbithole+json` script element. Snapshot projection:

- includes only referenced assets and the shareable canvas view;
- clears personal extensions while retaining note and canvas presentation;
- contains no credentials, settings, live transport, or external assets;
- embeds the pinned Mermaid runtime only when a node contains a Mermaid fence,
  preserving offline diagram rendering without changing the portable payload.

The frozen client derives hydration exclusively from that portable payload.

## Local storage

The paired bridge owns documents, assets, and staging under `RABBITHOLE_DIR`.
Authenticated store routes acknowledge only completed saves. The browser has no
document cache or synchronization layer. Document IDs locate documents within
the paired bridge; they are not network share tokens.

Folders live under `folders/<folderId>/`. Folder metadata and instruction text
are available through authenticated `/bridge/store/folders` routes. See
[Local canvas folders](decisions/0005-local-canvas-folders.md) for workspace
identity and instruction ownership.

Model choices and bridge pairing stay separate from document storage. Only a
successful generation binds the local `backend_conversation` reference. Portable
projections remove it without mutating live state.

Incomplete articles keep `status: pending`. Their local `extensions.generation`
records `state` as `running`, `failed` or `stopped`, the native turn's `session`
reference when available, and optional failure `message` and `code`. An
incomplete Quick Ask carries `quick_ask: true` so retry uses the current Quick
Ask model and reasoning for the selected backend. Success clears the lifecycle
record. Reopening recovers unfinished attempts as stopped
without automatically generating again. Portable files and snapshots remove this
machine-local metadata, retain partial Markdown, and expose no frozen generation
controls. See [generation controls](proposals/generation-interruption-retry.md).

## Generation protocol

The authenticated loopback `/bridge/generate` endpoint accepts backend, model,
reasoning, semantic input, and an optional `holeId` to resolve a stored canvas's
working directory. Explain creates a persistent session. Ask creates
or forks using `sourceSession`. Continue requires the node's `resumeSession` and
sends only `继续` to that session. The bridge owns product instructions.
Ask input can carry `quick_ask: true` to append the one-answer instruction for
focused research and a brief reply. The original question stays in the article.
The `session` SSE event identifies the native turn's session before text or
search output. The terminal `completed` event confirms its identity. EOF alone
fails. Missing history, scope and backend mismatch fail explicitly.

The browser gives each POST a distinct local `attemptId`. A lost response
leaves the original generation running. An authenticated GET to
`/bridge/generate/<attemptId>` waits for that attempt and returns one
`synchronized` event with its complete Markdown and native session on
success. The browser replaces this attempt's draft and uses the normal
completion path to bind the session. A backend failure preserves the
browser's draft. Recovery is for an open canvas and uses up to 32 recent
results retained in the current Bridge process for up to ten minutes.
An explicit Stop uses a separate authenticated POST to
`/bridge/generate/<attemptId>/cancel`.
Bridge stderr correlates generation, disconnect, cancellation and
synchronization events by attempt ID under `[generation]`. Browser console
warnings use the same ID and include the local stream error.

Antigravity treats native text as a turn-level transaction. The Bridge observes
each generation response without changing its bytes. A response that has emitted
visible text and then aborts or ends with an incomplete frame marks the native
turn retryable. The adapter forks once from the source or incomplete session,
reruns the turn, and publishes only the successful complete text. Unknown request
or response shapes are logged as diagnostics and continue through the proxy.

## Security and resource limits

Markdown source is authoritative. Live and frozen rendering share the same
sanitizing renderer, reject unsafe URLs, and keep imported HTML inert. Portable
imports enforce file, payload, node, asset-count, per-asset, and aggregate-byte
caps before decoding expensive data.

The breaking-change policy lives in [AGENTS.md](../AGENTS.md). Update the current
schema, producers, consumers, fixtures, and docs together. Keep validation at
trust boundaries; add no historical readers, migrations, or downgrade paths.
