# Codex haiku-rag

Rabbithole exposes haiku.rag through a selected skill and one bridge-owned
`haiku_rag` MCP tool. This follows the [Ego adapter](codex-ego-browser.md)
boundary: other user MCP servers and the general skill catalog remain disabled.
Both article creation and forks receive the skill and the connected server's
initialization instructions. User Codex configuration stays unchanged.

## Install and enable

Run haiku.rag's Streamable HTTP MCP service on the bridge's computer. The default
endpoint is `http://127.0.0.1:8766/mcp`. Install the bundled skill from the
Rabbithole checkout, substituting its absolute path:

```bash
mkdir -p ~/.agents/skills
ln -s /absolute/path/to/rabbithole/src/node/bridge/agents/skills/haiku-rag ~/.agents/skills/haiku-rag
```

Discovery checks `~/.agents/skills/haiku-rag/SKILL.md`, then
`~/.codex/skills/haiku-rag/SKILL.md`, resolving symlinks. Without an installation,
ordinary generation continues without this capability. An installed skill with
an unreachable or incorrect server fails clearly when Codex starts.

In Settings → Integrations, toggle **haiku.rag knowledge base**. Saving writes
`bridge-config.json` under `RABBITHOLE_DIR` (default `~/.rabbithole/`) and restarts
the bridge, retaining pairing. Active answers reject the change before writing;
finish them and try again. The authenticated `/bridge/config` endpoint exposes
only this switch. It remains accessible when Codex or the MCP is unavailable.

The saved shape is `{"haiku_rag":{"enabled":true}}`. This value overrides the
enabled environment flag; without it, automatic discovery and the environment
retain their existing behavior. Manual file edits require a bridge restart.

Set these in the **bridge process environment** when overrides are needed:

| Variable | Purpose |
| --- | --- |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED=false` | Omit both the skill and tool without contacting the server. |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED=true` | Require an installed skill and working server. |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_URL` | Override the HTTP MCP endpoint. |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_SKILL` | Override the absolute `SKILL.md` path. |

Restart the bridge after changing installation, skill text or environment.
Restart Bridge retains its existing environment; a changed launchd/service
environment requires relaunching through that manager. Wait for active answers.
The GUI switch needs no launchd changes. Keep the pairing token.

## Tool and data boundary

The tool accepts `{action, arguments?}`. `action=describe` retrieves current
upstream instructions and operation schemas. The adapter exposes document
search, reading, revisioned section directories and continuation, section image
assets, listing and the upstream Python computation sandbox. Asset reads and
image search are available only when advertised upstream. Ingestion is a separate
haiku.rag operation. Text, images, structured results and upstream errors retain
their MCP representation. Cancellation reaches the upstream request.

For chapter study, the selected skill resolves the document, selects a directory
node and reads all batches at that directory's revision before explaining it.
Figure reads carry the same revision/source. A stale revision restarts the read;
uncertain boundaries, unavailable structure and extraction quality issues remain
visible. Search rank does not establish chapter completeness. Image bytes enter
the model's context; asset IDs do not create stored or portable article images.

Local indexing does not make model generation offline: retrieved documents and
computed output enter the configured Codex provider's context. Connection
configuration belongs to the bridge, outside portable documents and snapshots.

The bundled skill adapts the upstream
[haiku-rag skill](https://github.com/ggozad/haiku.rag/tree/main/plugins/haiku-rag/skills/haiku-rag)
and initialization instructions, with attribution in
[third-party notices](../../THIRD_PARTY_NOTICES.md). Runtime schema discovery
keeps argument guidance aligned with the connected version.

Deterministic integration tests cover the stdio-to-HTTP boundary. Installed-Codex
acceptance uses a loopback provider to exercise tool calls on creation and a
legacy-source fork while Ego remains available. A real haiku.rag service needs
separate local acceptance; fixtures do not prove document indexing quality.
