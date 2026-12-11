# Notes for agents developing Rabbithole

Rabbithole is a browser document canvas with a paired local agent bridge. The
browser owns the active document graph; the bridge persists documents and assets
on disk, and each backend owns its native answer history. Read
[Architecture](docs/02-architecture.md) before changing those boundaries and
[Data contracts](docs/compatibility.md) before changing stored or portable data.

- `src/core/`: host-independent document engine, rendering, artifacts, contracts.
- `src/ui/`: browser runtime shared by live documents and frozen snapshots.
- `src/web/`: browser host, native bridge provider, ingestion and HTTP store.
- `src/node/bridge/`: authenticated loopback transport, document store and native backend sessions.
- `src/node/shared/`: Node helpers needed by the bridge and artifact tools.
- `src/atlas/`: isolated TypeScript Learning Atlas subsystem (core graph/query, Node compiler/CLI, and standalone Vite + React 19 + Tailwind CSS v4 + Radix + Motion UI under `src/atlas/ui/`; see [Atlas UI](src/atlas/ui/AGENTS.md)).
- `dist/`: committed browser bundles; regenerate after UI changes.

## Development

```bash
npm install
npm run dev
```

Open `http://localhost:3000`; frontend edits rebuild and reload the page. In a
second terminal, start the bridge unless its background service is already running:

```bash
node bin/rabbithole.js bridge --no-open
```

Before handing off source changes:

```bash
npm run build
npm test
```

Local setup is documented in [Local operation](docs/deploy/local-dev.md).
Bridge pairing data lives under `~/.rabbithole/`
(`RABBITHOLE_DIR` overrides); Codex retains native history in its configured home.

## Conventions

- Spell **Rabbithole** as one word. Use ES modules and support Node ≥18.
- Keep frozen snapshots self-contained and the shared core independent of Node
  and the DOM.
- All generation uses the semantic `/bridge/generate` contract. Creates and
  forks each own a new session; only completed current attempts bind articles.
- Codex, OpenCode, GitHub Copilot CLI, and Claude Code implement native create/fork.
- 本项目未上线，每次修改都可以直接破坏性修改，不需要考虑兼容性。
- Keep only the current data and settings formats; update producers, consumers
  and fixtures together when those formats change.
- Keep credentials, pairing tokens and native session references out of portable
  documents. Application diagnostics use stderr; CLI stdout carries its banner.
- Put product-owned SVG icons/brand marks in `src/core/html/icons.js` and render
  them with `iconSvg()`. Structural/user-authored SVG stays at its trust boundary.

[Testing](docs/testing.md) owns verification guidance. Regenerate `dist/` and
[generated docs](docs/generated/module-map.md) with source changes.
