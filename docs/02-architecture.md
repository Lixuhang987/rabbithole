# Architecture

The browser host owns the active document graph; the local bridge owns document
persistence and native generation. `HttpStore` implements the shared store port
through authenticated `/bridge/store/` routes, backed by `FsStore` under the bridge
data directory. Browser preferences and pairing remain local to each origin.
All generation entry surfaces converge on semantic task input through
`/bridge/generate`. Backend, model and reasoning are explicit configuration.
The frontend never builds system messages or serializes native conversation history.

Codex, OpenCode and GitHub Copilot CLI implement native sessions. Creates start
persistent sessions;
generated-article Asks fork their associated sessions. Imported articles have no
baseline: every Ask creates independently with the full readable body. Only a
successful current completion binds the resulting session to its answer node.
Unavailable or cross-backend history fails rather than being reconstructed.
Claude Code is a TODO. OpenCode runs as a bridge-owned, authenticated loopback
`opencode serve` child; its events provide text deltas while the final native
assistant response establishes completion. Copilot runs as a bridge-owned stdio
JSON-RPC child, using native create/fork and explicit turn completion. Each backend retains its own history.

For Responses providers, the bridge privately forwards Codex HTTP requests and
shares the root `Session-Id` and `prompt_cache_key` across a fork tree. Native
thread identity and history remain independent. Codex ancestry metadata restores
this cache affinity after restart; the browser stores no additional identity.
Runtime endpoint overrides leave user configuration unchanged. Shared identity
permits cache reuse but cannot guarantee an upstream cache hit.

The shared kernel owns documents, anchors, tree relationships, asset ownership,
rendering and artifact projections. It remains independent of Node, the DOM and
backend execution. Reader and canvas are views of the same graph.

Live canvas transport is in-page and explicitly injected; only persistence crosses
the store HTTP interface. The public MCP host and HTTP canvas transport have been
removed. The bridge-owned Ego browser and haiku.rag knowledge-base tools
remain internal to backend execution. Ego uses an explicitly selected skill;
all backends connect directly to haiku.rag over HTTP with a native-tool allowlist.
The general user skill catalog and user MCP servers remain disabled.

Native histories and local node associations survive reopening. Portable files
and frozen snapshots exclude those associations. Frozen snapshots embed all
needed assets/runtimes; live document assets load from authenticated bridge fetches
and render through browser object URLs. Static runtimes load from the app's origin.
Unmanaged local document images are the exception: the local frontend serves
`/docs/` from a reader-owned directory. The bridge's `read_image` tool uses
the same paths on vision-capable turns. The images are not stored or exported
as document assets. See [local operation](deploy/local-dev.md#import-a-local-document).

The bridge is the sole document store. Pairing precedes library loading, while
Backend authentication/model readiness gates generation only. Completed saves survive browser
storage clearing and bridge replacement. The application assumes reliable local
requests and one active editor per document; it has no offline document cache,
automatic migration, retry queue, conflict handling or backup system.

The CLI launcher owns bridge process lifetime. Restart Bridge replaces the
HTTP-serving process after acknowledgment and shutdown, loading source afresh.
Port, environment and pairing persist; ephemeral instance IDs let the browser
distinguish a replacement from the old process during reconnection.
