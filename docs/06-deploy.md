# Local operation and backend setup

The browser app runs on loopback. The local bridge connects it to the document
store and the installed backend CLIs.

For local development, run `npm run dev` and open `http://localhost:3000`.
Frontend edits trigger a temporary build and a full page reload; failed builds
keep the last successful page available. The bridge runs separately. See
[local operation](deploy/local-dev.md).

After updating code that changes generation or storage, use the frontend and
bridge from the same checkout. Wait for active answers, then restart the bridge
to load backend source changes. Ordinary restarts retain pairing.

Codex inherits its normal provider, credentials and search configuration. The bridge
does not rewrite user configuration and exposes native local command execution.
Commands run as the bridge's OS user without Codex sandboxing or approval prompts.
Pair only trusted browser origins and use trusted inputs and providers. The bridge
still limits MCP integrations, with
[ego-browser](deploy/codex-ego-browser.md) and
[haiku-rag](deploy/codex-haiku-rag.md) as explicitly selected capabilities. Restart Bridge
in Model settings replaces the HTTP-serving bridge process, loading updated bridge
source and backend configuration. It retains pairing and refuses active generation.
The CLI launcher keeps foreground and service-manager ownership across restarts.
[OpenCode](deploy/opencode.md) reuses provider/authentication settings with the
same bridge-owned capabilities. [GitHub Copilot CLI](deploy/copilot.md) reuses
local login through native JSON-RPC sessions. [Claude Code](deploy/claude-code.md)
uses the reader's local CLI authentication and native session store.
[Antigravity](deploy/antigravity.md) uses the official CLI and account history,
with bridge-mediated interactive `/fork` plus headless text generation.

Background services need explicit CLI paths, provider credential variables and
network/proxy environment. They do not inherit terminal exports. Exclude loopback
from proxies. Verify an actual answer from the managed bridge: ping and model
listing alone do not prove generation or search access.

Pairing links/logs contain private tokens; keep them out of static output and
shared logs. Browser-origin changes require pairing again; the same bridge data
directory exposes the same documents across allowed origins. Documents live under
`documents/` and import assets under `staging/` in `RABBITHOLE_DIR` (default
`~/.rabbithole/`); keep that directory persistent across service restarts.
Each backend's native history must remain reachable for saved articles to fork.

See [generated commands](generated/commands.md) for executable checks.
