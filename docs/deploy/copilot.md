# GitHub Copilot CLI setup

Install the CLI and authenticate outside Rabbithole:

```bash
npm install -g @github/copilot
copilot login
```

Select **GitHub Copilot CLI** in Model settings after pairing the bridge. The
bridge requires CLI 1.0.112 or newer in the 1.x series with native protocol v3.
Use `copilot update` when setup reports missing native capabilities. The bridge
does not update the CLI automatically. Models and reasoning come from the native
catalog; an account offering only Auto is usable. Images are accepted only when
the selected model advertises them; Auto has no advertised image capability.

The bridge finds `copilot` on its PATH. Set `RABBITHOLE_BRIDGE_COPILOT_BIN` when
the service needs an explicit executable path. Local login and histories remain
in `COPILOT_HOME` (default `~/.copilot`). Keep that directory when restarting or
moving the bridge; native history is required for generated-article Asks.
Changing backends cannot transfer an existing article's native history.

## Execution ownership

The bridge owns a headless stdio child and scopes each answer to an independent
native session. It reapplies product instructions and tool policy after fork.
Stop aborts that answer's session; retry creates or forks another session.
Only a completed current answer binds an article to its session.

Rabbithole does not load general user/project skills, instructions, hooks,
plugins, or MCP servers. Native web search/fetch and configured bridge-owned Ego
and haiku.rag tools are the available capabilities. Required integrations must
connect and expose their allowlisted tools before generation. A policy override
or unavailable capability fails explicitly. User settings and MCP configuration
files are not rewritten, and cloud session syncing is disabled for this child.

An existing `COPILOT_PROVIDER_BASE_URL` environment overlay can supply a BYOK
endpoint with `COPILOT_MODEL`, provider type/wire API/authentication variables,
and `COPILOT_PROVIDER_VISION=true` when supported. Its model catalog is resolved
in a temporary native session without generation. Provider configuration and
credentials stay private to the bridge. No provider editor is added to settings.

Restart Bridge after changing executable, authentication or integration setup.
A background service must receive the same PATH, proxy and credential variables
as the shell where Copilot works. See [Local operation](local-dev.md).

## Verification boundary

The deterministic integration case exercises the real HTTP bridge and browser
host against a fake external CLI. Installed acceptance uses a real CLI with an
offline loopback model and MCP fixtures:

```bash
node test/run.mjs isolation-live --files copilot-isolation.test.mjs
```

It verifies streaming, image input/tool output, native independent forks after
restart, cancellation, selected capabilities and unchanged configuration bytes.
This does not prove the account's upstream Copilot service or proxy is reachable;
an actual answer through the paired browser verifies those separately.
