# Architecture

The browser host owns the active document graph; the local bridge owns document
persistence and native generation. `HttpStore` implements the shared store port
through authenticated `/bridge/store/` routes, backed by `FsStore` under the bridge
data directory. Browser preferences and pairing remain local to each origin.
All generation entry surfaces converge on semantic task input through
`/bridge/generate`. Backend, model and reasoning are explicit configuration.
The frontend never builds system messages or serializes native conversation history.
The Bridge uses one static product prompt for explain and Ask, including
document-image guidance. Keep per-request context in the user message so native
forks can keep a stable cache prefix. Imports save the readable source without
model rewriting.

The Bridge owns canvas folders and their working directories. It resolves the
directory from the stored canvas for each generation attempt. Folder instructions
live in native instruction files and follow each backend's discovery and reload
behavior. See [Local canvas folders](decisions/0005-local-canvas-folders.md).

Codex, OpenCode, GitHub Copilot CLI, Claude Code, and Antigravity implement native sessions. Creates start
persistent sessions;
generated-article Asks fork their associated sessions. Imported articles have no
baseline: every Ask creates independently with the full readable body. An
incomplete node keeps its own local session reference so Retry can send a new
turn to the same session. A successful current completion makes the session
available as a source for new Asks. Unavailable or cross-backend history
causes an explicit error.
OpenCode runs as a bridge-owned, authenticated loopback
`opencode serve` child; its events provide text deltas while the final native
assistant response establishes completion. Copilot runs as a bridge-owned stdio
JSON-RPC child. Claude Code runs one non-interactive CLI process per attempt,
uses native resume and fork, and requires an explicit successful result.
Each backend retains its own history.
Antigravity streams through the official CLI's headless JSON protocol. Its CLI
does not expose fork through headless mode or ACP, so the bridge invokes the
official interactive `/fork` in a PTY and confirms the new native conversation
is persisted before continuing it headlessly. PTY forks serialize to distinguish
new session files; only the native conversation ID is stored by Rabbithole.
Its generation processes use a private HTTPS proxy that removes the built-in
conversation-ID and artifact-directory system lines to keep fork prefixes stable.
Only those Google generation requests are rewritten; native identities stay independent.

For Responses providers, the bridge privately forwards Codex HTTP requests and
shares the root `Session-Id` and `prompt_cache_key` across a fork tree. Native
thread identity and history remain independent. Codex ancestry metadata restores
this cache affinity after restart; the browser stores no additional identity.
Runtime endpoint overrides leave user configuration unchanged. Shared identity
permits cache reuse but cannot guarantee an upstream cache hit.
Claude Messages forks use the same private transport but group only the upstream
metadata ID. Their root mappings are local to the Bridge and never part of
document or session references. See [Claude Code operation](deploy/claude-code.md#fork-cache-reuse).

Asks on imported articles split the exact readable body from the changing
question before backend adaptation. Codex Responses and Claude Messages use a
history-scoped cache identity for that body starting with the first Ask, without
sharing native histories. Completed answers retain the identity for descendant
forks in local Bridge storage. Opening an article does not prewarm the model.

The shared kernel owns documents, anchors, tree relationships, asset ownership,
rendering and artifact projections. It remains independent of Node, the DOM and
backend execution. Reader and canvas are views of the same graph.

Live canvas transport is in-page and explicitly injected; only persistence crosses
the store HTTP interface. The public MCP host and HTTP canvas transport have been
removed. The bridge-owned Ego browser and haiku.rag knowledge-base tools
remain internal to backend execution. Ego uses an explicitly selected skill;
all backends connect directly to haiku.rag over HTTP with a native-tool allowlist.
The general user skill catalog and user MCP servers remain disabled. Antigravity
gets read-only access to local files accessible to the Bridge account and document-image, configured
haiku.rag, and explicitly selected Ego tools through a bridge-owned workspace
MCP profile; known global/plugin MCP servers are denied without rewriting user
configuration.

Native histories and local node associations survive reopening. Portable files
and frozen snapshots exclude those associations. Frozen snapshots embed all
needed assets/runtimes; live document assets load from authenticated bridge fetches
and render through browser object URLs. Static runtimes load from the app's origin.
Local document images are the exception: the browser parses the source and the
paired Bridge saves only the extracted images. The local frontend serves
`/docs/` from the same fixed root used by `read_image`. Files are not managed or
exported as document assets. See [local operation](deploy/local-dev.md#import-a-local-document).

The bridge is the sole document store. Pairing precedes library loading, while
Backend authentication/model readiness gates generation only. Completed saves survive browser
storage clearing and bridge replacement. The application assumes reliable local
requests and one active editor per document; it has no offline document cache,
automatic migration, retry queue, conflict handling or backup system.

The CLI launcher owns bridge process lifetime. Restart Bridge replaces the
HTTP-serving process after acknowledgment and shutdown, loading source afresh.
Port, environment and pairing persist; ephemeral instance IDs let the browser
distinguish a replacement from the old process during reconnection.
