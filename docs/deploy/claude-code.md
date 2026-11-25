# Claude Code backend

Install the [official Claude Code CLI](https://code.claude.com/docs/en/setup),
run `claude auth login`, and choose **Claude Code** in Model settings. The
Bridge uses your CLI's own credentials or provider environment, and discovers
models and reasoning choices from the CLI. There is no separate Rabbithole
login or API key field. The adapter is verified with Claude Code 2.1.331;
update the CLI with `claude update` if model discovery fails.

A managed Bridge service must see `claude` on its PATH (or set
`RABBITHOLE_BRIDGE_CLAUDE_BIN` to its executable). The Bridge reuses the
gateway URL, API key or bearer token, and model overrides from the `env` block
in Claude Code's user `settings.json` without loading other customizations.
If the service already supplies a provider or credentials, configure its
complete connection there; the Bridge does not mix credentials across sources.
Restart the service after changing its environment. Keep the native history under `CLAUDE_CONFIG_DIR`
(default `~/.claude`) and the Bridge data directory in place for saved Asks to
keep working after a restart. Claude Code owns native session retention.

## Tools

Claude Code can accept Ask images and use native web search and fetch, read
document images, use the [selected Ego skill](codex-ego-browser.md), and use the
[haiku.rag integration](codex-haiku-rag.md). The Bridge attaches only those
servers and tools; it does not load personal skills, hooks, or other MCP servers.
It uses safe mode to preserve local CLI login; bare mode would disable it.
Safe mode skips static MCP configuration, so the Bridge attaches its servers
after the CLI initializes.
If an enabled tool server cannot connect, generation fails before sending the
question. Model discovery does not verify that upstream service is reachable.

## Local file access

General file reads are off by default. To opt in, add
`"claude": { "allow_local_read": true }` alongside the existing settings in
`~/.rabbithole/bridge-config.json` (or under `RABBITHOLE_DIR`) and restart the
Bridge. Only the local configuration file can enable this setting. Set it to
`false` and restart to disable it.

This enables Claude Code's native Read, Glob and Grep for new answers and Asks,
not its shell or edit tools. Operating-system permissions still apply. File
contents can be sent to the selected model provider: enable this only on a
trusted local installation and avoid asking Claude to inspect secrets.

## Fork cache reuse

For Claude Messages endpoints, the Bridge automatically shares the root
session's upstream metadata identifier across native forks. Native session
IDs, request headers, conversation history and cache breakpoints stay unchanged.
Keep `claude-cache-roots/` in the Bridge data directory to preserve that grouping
after restart. A pre-existing session without a mapping starts its own cache
family when first forked. This needs no AxonHub change and does not guarantee a
cache hit. Native cloud transports such as Bedrock keep their own request path.

Independent Asks on imported Markdown share an upstream identity for the same
article body. The first normal Ask marks the article prefix for caching when
there is room for another breakpoint; it does not change the CLI's existing
breakpoints. No model request runs merely to open an import.

## Verification

```bash
node test/run.mjs isolation-live --files claude-isolation.test.mjs
```

This runs the installed CLI against loopback model and MCP fixtures without
using an account. To verify your actual credentials and provider, generate an
article and Ask a follow-up from its answer in the paired browser.
