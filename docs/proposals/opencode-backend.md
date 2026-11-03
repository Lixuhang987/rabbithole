# OpenCode backend

Status: accepted

## Confirmed intent

Readers can select OpenCode in model settings. The local bridge invokes the
installed OpenCode CLI through the existing semantic generation contract.
Provider credentials and native histories remain local to the backend.

Existing [native conversation decisions](../decisions/0002-native-backend-conversations.md)
continue to apply: each answer owns a new conversation; Asks on generated
articles fork their source, while Asks on imported articles start independently.
History cannot cross backends. Cancellation, retry, successful-session binding,
and portable-document boundaries retain their existing meanings.

## Accepted choices

- A bridge-owned `opencode serve` process preserves incremental text through
  native events. The bridge owns its authenticated loopback transport and lifecycle.
- Reuse provider/model settings and authentication. The bridge owns answer
  instructions and capabilities; user agents, plugins, skills and MCP servers
  are outside this execution context. User configuration files remain unchanged.
- Include Ego and haiku.rag under their existing enablement and tool allowlists.
  Only advertised model image capabilities permit attached images.
- Discover connected providers, models and their reasoning variants. A native
  default remains available where a model has no variants. Backend switching
  selects that backend's current model defaults without preference snapshots.

## Protocol evidence

The official [CLI reference](https://opencode.ai/docs/cli/) documents
`run --format json`, `--model provider/model`, `--variant`, and
`--session ID --fork`. Model variants are provider-specific; the bridge should
discover them rather than assume Codex effort names.

The versioned [run implementation](https://github.com/anomalyco/opencode/blob/v1.19.2/packages/opencode/src/cli/cmd/run.ts)
emits completed text parts rather than forwarding individual text deltas.
The official [server API](https://opencode.ai/docs/server/) exposes native
event streams, provider discovery, session creation/forking, and cancellation.
It can be started through the CLI and owned by the bridge lifecycle.

OpenCode [configuration sources](https://opencode.ai/docs/config/) merge;
specifying a custom file alone does not isolate user capabilities. The adapter
must verify its effective configuration against the chosen ownership policy.
See the [execution plan](../plans/opencode-backend.md) for verification seams.
