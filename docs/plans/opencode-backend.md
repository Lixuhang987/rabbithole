# OpenCode execution plan

Implements the accepted [scope](../proposals/opencode-backend.md).
Review baseline: `7a4bb723c70420a055f8f7bd95a4e4efc35c2c0c`.

## Use cases and boundaries

Settings → bridge state → backend/model/reasoning selection → semantic
`POST /bridge/generate` → selected adapter → text/search/completed → host saves
article plus `{backend, sessionId, scopeId}`. The request and portable data
contracts stay backend-neutral. Only successful current completions bind nodes.

OpenCode adapter owns a password-protected loopback `opencode serve` child.
Subscribe to native events before submitting a message; forward text deltas
only, and validate the final assistant completion rather than treating idle or
EOF as success. Native create/fork produces a fresh session on every attempt.
Abort cancels only the matching session. Sibling sessions may run concurrently.
Forking requires matching backend/history scope and available native history.
Each backend publishes readiness independently, so a slow or unavailable agent
does not hold back the other backend's setup. Extend the existing
`test/unit/bridge.test.mjs` state scenario to observe that intermediate state.

Reuse provider/model configuration through an isolated config root; keep native
authentication/data paths stable. Parse JSONC with the official JSONC parser,
preserving provider-relative file substitutions. Disable project/home discovery,
external plugins and general skill exposure. Validate effective capabilities
before generation; unsupported policy overrides fail explicitly.

Bridge-owned Ego reuses the existing stdio MCP adapter and skill instructions.
haiku.rag uses native HTTP MCP with the existing tool allowlist. Apply the same
capabilities and permissions to creates and forks. Native model discovery maps
provider/model IDs, image modality and provider-specific variants into the
existing catalog. Explicit default means OpenCode's configured model options.

## Integration tests first

- Add `test/integration/opencode-backend.test.mjs`: browser host/provider → real
  loopback bridge → fake CLI HTTP/event seam. Prove streamed text, model/variant
  selection, image input, independent forks/imports, completion binding, abort,
  retry and restart with persisted history. Inspect external requests/config
  for Ego/haiku allowlisting and provider-only inheritance.
- Extend existing `test/e2e/web-app-setup.test.mjs`: backend switching selects
  the new catalog and persists it; retain Codex pairing/recovery coverage.
- Add `test/isolation-live/opencode-isolation.test.mjs`: installed CLI with an
  isolated home and loopback model provider. Prove actual streaming, native
  fork/restart and model-visible Ego/haiku tools with unchanged user config.
- Reuse bridge HTTP/failure, lifecycle and portability contracts for retained
  boundaries. No standalone tests asserting absence of old implementations.

New independently executed cases planned: 2; cumulative added: 2; maximum: 4.

## Implementation sequence

1. Establish clean baseline and integration-first red.
2. Add isolated OpenCode configuration and native adapter; wire bridge dispatch,
   state, model discovery, cancellation and cleanup.
3. Extend existing settings controls for backend selection and labels.
4. Exercise installed CLI against the loopback model/tool fixtures, correcting
   protocol assumptions at that seam.
5. Update current architecture/operation docs, regenerate dist/generated docs,
   run build/default tests and relevant installed acceptance.
6. Review Standards and Spec in parallel against the pinned baseline, fix
   findings, rerun affected checks and commit on `codex/opencode-backend`.

## Verification

- Baseline `npm test`: 73 passed, 0 failed. Integration-first red: the new
  OpenCode bridge scenario failed because no OpenCode backend was registered.
- Native HTTP integration passes create/fork, imports, real text streaming,
  images, failure/stop retries, persistence and bridge restart.
- Installed OpenCode 1.19.2 passes a loopback-provider acceptance test: native
  credentials, model variant, independent forks after restart, Ego and haiku
  native tool calls and tool images, cancellation and subsequent generation.
  User configuration/authentication bytes remain unchanged.
- Browser setup covers backend switching and reasoning while retaining pairing,
  Codex generation and recovery. The first full suite passed all behavior tests;
  one type declaration failed and was corrected.
- Final committed-source `npm test`: 74 passed, 0 failed, 0 skipped. Build,
  generated-doc and type checks pass. Installed OpenCode acceptance passes.
- Standards review: 0 actionable findings. Spec review: the default-model
  environment-substitution issue was fixed and verified against fake and
  installed CLI seams; 0 unresolved findings.
- The original checkout's unrelated prompt edit is excluded from this worktree.
