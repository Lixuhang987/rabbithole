# Claude Code backend

Selecting Claude Code in Model settings uses the CLI's existing authentication
and model catalog. Article generation and Ask retain the existing Bridge HTTP
contract, including vision, cancellation, and completion-only session binding.

- Route the `claude` backend from settings and the existing `/bridge/generate`
  request into the Claude CLI's newline-delimited stream protocol. Discover
  `value`, `displayName`, and effort levels using its initialization handshake.
- Creates set a fresh UUID; forks resume the source by UUID with `--fork-session`
  and a fresh destination UUID. The native store retains history across Bridge
  restarts. Reject invalid history scope, missing sessions, and incomplete turns.
- Start in safe mode and attach only the Bridge-owned document image, Ego, and
  haiku.rag servers. Allow native web search and fetch. Pass image attachments
  as native base64 image blocks.
- An operator can opt into native Read, Glob and Grep for new and forked Claude
  answers by setting `claude.allow_local_read` in the private Bridge config and
  restarting. Default off; never enable shell or editing tools. Preserve the
  existing settings HTTP contract. Extend the existing Claude tests to cover
  default isolation, opt-in after restart, and reads outside the CLI workspace.
- Extend `bridge-http.test.mjs` to expect the fourth backend. Add one integration
  case in `claude-backend.test.mjs` covering model discovery, native forks after
  restart, image and tool capabilities, failure, cancellation, and retry.
  Add one installed-CLI acceptance case using loopback model and MCP fixtures.
  Cumulative new-test count: two; no upstream credentials or network required.

## Fork cache affinity

When an Ask forks a Claude Messages session, preserve the independent native
session and forward model traffic through the existing private proxy transport.
The fork's root comes from a Bridge-local mapping scoped to its native history;
record completed forks so nested Asks retain the root after a Bridge restart.
An unmapped source starts a cache family without migrating existing history.
Rewrite only the matching native session identifier in Messages metadata;
leave CLI flags, request session headers, tools, messages and cache markers alone.
No UI, document format or opt-in setting changes.

Extend the existing `claude-backend.test.mjs` HTTP case with a provider fixture
and a nested fork after restart, and the existing `claude-isolation.test.mjs`
case with installed-CLI wire assertions. No new test cases for this change.
