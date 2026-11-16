# Copilot execution plan

Implements the accepted [scope](../proposals/copilot-backend.md).
Review baseline: `2b98967012aa93a5b7fd688c4b0137c51e06a0ec`.

## Use cases and contracts

Settings selects Copilot → bridge readiness/catalog → semantic generation →
native session create or fork/resume → streamed text/search → explicit native
completion → article binds `{backend: "copilot", sessionId, scopeId}`. Imports
start independently. Existing failure, stop/retry and portable contracts apply.
Backend switching uses current catalog defaults, including native Auto where no
named models are available. Reasoning and images follow advertised metadata.

The bridge owns a `copilot --headless --stdio --no-auto-update` child speaking
Content-Length framed JSON-RPC v3. Native `session.create`, `sessions.fork`,
`session.resume`, `session.send`, `session.abort` and `session.event` carry the
flow. Never append an Ask to its source. Register event ownership before send;
ignore reasoning and subagent events. Explicit successful
turn completion plus the final assistant message is required, not EOF or idle
alone. Cancellation affects only its new session; siblings can run concurrently.

Keep native auth/provider configuration and history in Copilot's original home;
scope identity follows that store. Session configuration disables discovery,
skills, hooks, plugins, memory and general user MCP. Only native search/fetch
and bridge-owned Ego/haiku tools are model-visible. Reapply instructions,
capability filters and permissions on forks. Verify effective tools/config
before sending a prompt; unsupported isolation or protocol fails explicitly.
Do not inherit broad auto-approval environment settings or change user files.

The headless session wire does not apply prompt-mode BYOK environment settings
automatically. Map the existing COPILOT_PROVIDER_* connection overlay explicitly
when configured; resolve its catalog through a temporary native session without
generation, then remove that discovery session. This also permits installed
acceptance against an offline loopback model.

## Integration-first verification

- Add one `test/integration/copilot-backend.test.mjs` case: real browser host,
  HTTP bridge and provider against a fake external CLI using native framing.
  Cover catalog (Auto and named reasoning/image models), stream-before-binding,
  sibling/descendant forks, imports, images, failure/stop retries and restart
  persistence/portability. Inspect native session requests and tool policy.
- Extend `test/e2e/web-app-setup.test.mjs` backend switching/persistence scenario
  with Copilot and retain Codex/OpenCode coverage. Update the existing
  `test/integration/bridge-http.test.mjs` bridge-state expectation.
- Add one `test/isolation-live/copilot-isolation.test.mjs` installed-CLI case
  against a loopback provider and native MCP fixtures. Prove actual streaming,
  fork/restart, image and selected Ego/haiku tool round trips, no private
  capabilities/instructions, cancellation and unchanged user config bytes.
- Reuse existing history/backend mismatch and portability contracts. No new
  standalone negative-path tests are planned.

Cumulative new independently executed cases: 2; spec ceiling 4. Test fixtures mock only the external CLI/model/MCP boundary.

## Verification

- Isolated baseline: 74 passed, 0 failed, 0 skipped. Integration-first red failed
  because no Copilot backend was registered.
- Full deterministic suite: 75 passed, 0 failed, 0 skipped. Build and generated
  documentation pass; committed dist is regenerated with identical bytes.
- Installed Copilot 1.0.112 passes the offline native transport, persisted forks,
  selected MCP tools, prompt/tool images and cancellation acceptance case.
- The current logged-in account advertises Auto only. A real Auto generation
  returned the requested text and an explicit completed session.
- Standards review found and fixed fixture environment inheritance. Spec review
  found and fixed phase filtering and omitted Fusion routing. Both axes were
  re-reviewed with zero unresolved findings. Native acceptance also verifies
  provider deployment aliases and custom request headers.
