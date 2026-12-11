# Learning Atlas UI (`src/atlas/ui/`)

Standalone browser application for Rabbithole Learning Atlas (`npm run atlas:dev` for HMR, `npm run atlas:build` to bundle `.atlas-dist/`).

## Stack

- **Vite + React 19 + TypeScript + Tailwind CSS v4 + Radix UI + Motion + Lucide**.
- Do not revert to hand-written standalone CSS stylesheets or React-reconciled SVG graph rendering.

## Theme & Design Tokens (Enforced by `npm run check:design`)

- `src/atlas/ui/styles.css` **must** import `../../design/tokens.css` as the single source of truth and map Tailwind v4 `@theme inline` tokens to its CSS variables (`--bg`, `--fg`, `--fg-bold`, `--fg-dim`, `--card-bg`, `--bar-bg`, `--border`, `--accent`, `--edge`, `--warn`, `--success`, `--danger`, `--font-ui`, `--font-doc`, `--font-mono`).
- **Zero raw `#hex` or `rgba(...)` color literals** in `src/atlas/ui/styles.css` or graph renderers. Canvas colors must be read at runtime from computed CSS variables via `readGraphThemePalette()` in `src/atlas/ui/theme.ts`.
- Default theme follows Rabbithole canvas (`localStorage["rh-theme"]`, defaulting to `"system"` via `prefers-color-scheme`, optionally overridden by `?theme=light|dark`, applied on `<html data-theme="light|dark">`).

## Graph Architecture (`src/atlas/ui/graph/`)

Keep these three layers strictly decoupled:

1. **Data projection (`graph-model.ts`)**: Projects `AtlasIndex` into `GraphNode[]` and `GraphEdge[]`. **Continents are logical filters only** (`isolate` or `highlight` mode) and are never rendered as graph nodes. `SharedConcept`, `TopicModule`, and active `FrontierItem` nodes all render by default.
2. **Simulation & interaction (`graph-engine.ts`)**: Owns `d3-force`, `d3-zoom`, `d3-quadtree`, elastic node dragging, 180ms spotlight animation interpolation, and camera fly-to/zoom-to-fit.
3. **Pure renderer (`types.ts` + `canvas2d-renderer.ts`)**: Stateless `GraphRenderer` contract (`resize`, `render(frame)`, `destroy`) with pure `renderGraphCanvas2D(ctx, frame)`. Zero imports from `d3-*` or `react`, so swapping to PixiJS at 5,000+ nodes requires replacing only the renderer implementation.
