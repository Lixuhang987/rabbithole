# Codex haiku.rag

Codex connects directly to haiku.rag's Streamable HTTP MCP service. Rabbithole
configures the URL and native-tool allowlist at process startup; Codex owns
discovery, schemas, calls, images and cancellation. No forwarding tool process or
haiku-rag skill installation is needed. The [Ego adapter](codex-ego-browser.md)
remains separate; user MCP servers and the general skill catalog remain disabled.
User Codex configuration is unchanged.

## Enable and configure

Run haiku.rag on the bridge's computer. Its default endpoint is
`http://127.0.0.1:8766/mcp`. In Settings → Integrations, enable **haiku.rag knowledge
base**. Saving writes `bridge-config.json` under `RABBITHOLE_DIR` (default
`~/.rabbithole/`) and safely restarts the bridge, retaining pairing. Active
answers reject the change before writing. The authenticated `/bridge/config`
endpoint remains usable when Codex or the knowledge-base service is unavailable.

The saved shape is `{"haiku_rag":{"enabled":true}}`. It overrides the environment's
enable flag. Without a saved switch, an explicit enable flag or service URL opts
in; with neither configured the integration is off. Explicit false always wins
over a URL. An enabled service is required: connection failures are reported by
Codex rather than silently substituting another knowledge source.
Initialization happens before the first model request. If the service cannot
connect, generation returns HTTP 503 with a haiku.rag recovery message even when
model discovery succeeds. Start the configured service, or turn off the
integration explicitly in Settings → Integrations before retrying.

Set these in the **bridge process environment** for service configuration:

| Variable | Purpose |
| --- | --- |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED=false` | Omit the native MCP entry without connecting. |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED=true` | Enable the service, using the default URL when none is supplied. |
| `RABBITHOLE_BRIDGE_HAIKU_RAG_URL` | Set the HTTP MCP endpoint; also enables it unless explicitly disabled. |

Environment and backend-source changes require a bridge restart. Restart Bridge
retains its environment; changed launchd/service environment requires relaunching
through that manager. The GUI switch needs no launchd changes.

## Tools and source material

The native allowlist includes search, document reads, section directories,
revisioned sections, image assets, listing and the document computation sandbox.
Only operations advertised by the service become available; ingestion/deletion
are outside this allowlist. Native tools carry their own argument schemas and
reading instructions. There is no action router or describe operation.

For chapter study, the service's descriptions instruct the model to resolve the
document, select a directory node and read all batches at that revision before
explaining it. Figure reads retain the same revision/source. Uncertain boundaries,
missing structure, stale revisions and quality issues stay explicit. Search rank
does not prove completeness. Image bytes enter model context; asset IDs do not
create stored or portable article images.

Local extraction does not make generation offline: retrieved material enters the
configured Codex provider's context. Connection settings remain outside portable
documents. Create and fork conversations use the same native MCP configuration.

Deterministic integration tests verify startup configuration and native generation.
Installed-Codex acceptance uses a loopback provider to verify native chapter
continuation, image input and tool isolation on create/fork while Ego coexists.
It proves transport/context integration, not real-model adherence to instructions
or the parsing quality of arbitrary documents.
