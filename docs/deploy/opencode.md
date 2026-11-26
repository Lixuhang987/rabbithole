# OpenCode

Install OpenCode 1.19.2 or newer in the 1.x series and connect a provider with
`opencode auth login`, or configure a local provider. In Model settings select
**OpenCode**, a model and its reasoning variant. Only connected providers appear;
variants and image support come from the native catalog. Models without variants
use **Default**, retaining their configured options. The configured default model
appears first. Pairing remains separate from provider authentication.

The bridge starts its own password-protected `opencode serve` process on a random
loopback port. Browser generation continues through the existing authenticated
bridge endpoint. Native text events stream into the article; only a successful
final assistant response binds the new session. Stop cancels that session, and
Retry creates or forks again from the original source. Restart Bridge reloads
configuration while keeping pairing, documents and native history.

## Configuration ownership

The adapter reads provider/model settings from the normal global OpenCode JSON
or JSONC files, optional `OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG`, and
`OPENCODE_CONFIG_CONTENT`. Provider configuration includes model options and
enabled/disabled provider lists. Relative `{file:...}` references retain their
original directory. Provider credentials continue to come from OpenCode's native
authentication store or the bridge environment; Rabbithole has no API-key form.

Execution uses a private temporary configuration and home-discovery root. The
user's configuration files stay unchanged. External plugins, user agents, rules,
skills, project configuration and user MCP servers are excluded. The bridge owns
the answering agent and task instructions. Organization or managed configuration
that overrides this capability policy causes a clear setup error.

The actual home and native data store are retained. OpenCode histories normally
live under `~/.local/share/opencode`; `XDG_DATA_HOME` and `OPENCODE_DB` select their
native alternatives. Saved article references belong to that local history
scope. Preserve the store and its scope marker across restarts. History cannot
cross backends or be reconstructed when missing; portable exports omit references.

## Tools and service operation

Ego uses the existing [browser adapter](codex-ego-browser.md), with its explicitly
selected skill. haiku.rag uses the same [enablement and allowlist](codex-haiku-rag.md)
through OpenCode's native HTTP MCP client. Creates and forks get the same allowed
tools. Native file reads, file search, and web search/fetch are available. Reads
can reach any local path readable by the bridge's OS user, including paths outside
the workspace; use absolute paths to locate them. Tool results go to the selected
provider even if the answer does not quote them. Native shell, editing, general skills and
delegation tools remain outside the answering agent. Required MCP integrations
must connect before generation becomes available.

Services need the OpenCode executable on their PATH, or an explicit
`RABBITHOLE_BRIDGE_OPENCODE_BIN`. Supply the same provider credentials, proxy and
data-path environment used in the terminal. Exclude loopback from proxies and
restart the bridge after changing configuration. Codex can be absent when
OpenCode is selected, and vice versa.

Deterministic integration tests use a fake CLI behind the real bridge. The
opt-in installed-OpenCode acceptance test uses a loopback provider and real native
create/fork, event and MCP transport, including tool images. This verifies the
installed protocol and isolation, without contacting a paid model provider.

Protocol references: [CLI](https://opencode.ai/docs/cli/),
[server](https://opencode.ai/docs/server/),
[configuration](https://opencode.ai/docs/config/).
