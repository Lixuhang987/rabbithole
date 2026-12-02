# Antigravity setup

Install Google's Antigravity CLI and sign in once:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy
```

Select **Antigravity** in Model settings after pairing the bridge. The bridge
discovers model and reasoning choices from `agy models`. Prompts support text
input.

If an OAuth refresh fails due to a network error, the bridge retries model
discovery once. A persistent failure points to the network or proxy. Bridge
stderr records the retry under `[antigravity]`.

The bridge finds `agy` on its PATH. Set `RABBITHOLE_BRIDGE_ANTIGRAVITY_BIN` if
the bridge service needs an explicit executable path. Credentials and native
conversation history remain in Antigravity's normal Gemini home (`GEMINI_HOME`,
default `~/.gemini`). A background bridge service must receive the same PATH,
Gemini home, and credential access as the shell where Antigravity is signed in.

## Native conversations

Generation uses `agy acp --process-per-session` with a shared front process for
each runtime profile. Each new answer has its own worker. Stop cancels the turn
and closes its worker before the same native session can be retried.

The Bridge buffers one native turn before publishing its text. If an upstream
response has already emitted visible text and then aborts or ends with an
incomplete stream frame, the buffered turn is discarded and the Bridge forks one
retry. The fork keeps the session's project and tool history, while the successful
retry replaces the pending article output as one result. Proxy parsing is
diagnostic only. Unexpected request or response shapes are logged and forwarded.

ACP lacks native fork in the supported CLI. For an article Ask, the bridge runs
interactive `/fork`, obtains the exact child ID from that PTY's private log, and
waits for the PTY to exit and the child database to settle before ACP resumes it.
PTY forks serialize. Session creation and generation in other workers can
overlap. Forks require the interactive CLI to open the same conversation store
as ACP. agy 1.5.19's interactive mode ignores `GEMINI_HOME`; if it opens a
different store, the bridge stops before sending `/fork`. The private log
format is a CLI integration seam. Keep the Antigravity conversation store to
reopen saved Rabbithole articles.

## Fork cache reuse

The Bridge removes `Conversation ID` and `Artifact Directory Path` only from
agy's built-in system context. Answers belong on the canvas rather than in agy's
artifact workflow. Native histories, directories and request session IDs stay
independent. Prefix reuse still depends on matching input and upstream policy.

The ACP front and its workers share an authenticated loopback HTTPS proxy
trusted through their process environment. It rewrites only Google Code Assist
generation requests and collects their per-turn token counts by native session.
Existing HTTP(S) proxy and `NO_PROXY` settings and `AGY_CA_CERT` trust are retained
upstream. The bridge removes the temporary certificate when the ACP front exits.

Antigravity can read local files accessible to the Bridge's system account,
including outside the canvas folder. Provide an absolute path for files outside
the canvas. The Bridge approves Antigravity's native shell commands. They run
under the Bridge's system account and use executables on its PATH. Install
`tree` if it is missing (`brew install tree` on macOS).

ACP also attaches `read_image` for `/docs/` images, configured haiku.rag tools,
and the explicitly configured Ego browser skill. The Bridge uses a private
Gemini profile for ACP permissions and shares native conversation and artifact
directories. ACP approves native shell calls and configured MCP tools for active
sessions. Restart Bridge after changing the executable, authentication, MCP setup,
or Gemini home.
See [Local operation](local-dev.md).
