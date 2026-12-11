# Rabbithole

Rabbithole is a branching reading canvas. Questions on documents produce child
documents that readers can explore independently.

## Learning Atlas

Opening Learning Atlas takes the reader to a three-tier DAG of their saved Rabbithole history alongside synthesized overview reading. Derivation runs one way, from saved Rabbithole canvases (source of truth) to the Atlas. **Continent overviews** live outside canvas documents: they are excluded from Atlas source indexing and never serve as conversation fork history, remaining unmutated during highlight-ask exploration while evolving by full replacement when the Continent updates.

- **Continents** are the top-level knowledge domains, created automatically during Atlas compilation, steered by reader instructions, or created directly from a canvas **Global Ask** (pinned by default against automated re-clustering unless explicitly deleted or merged). Each Continent carries a **Continent overview** organized by knowledge hierarchy with source links back to original canvas nodes.
- **Topic modules** sit beneath Continents as lightweight, reusable cognitive bridges carrying a directed causal spine and no standalone long document; one Topic module can belong to multiple Continents.
- **Shared concepts** are deduplicated canonical entities referenced across Topic modules and Continents, surfacing where separate explorations converge. High-signal lateral relationships connect concepts directly via `causal`, `contrast`, and `resonance` links.
- **Canvas Global Ask** runs a normal incremental Atlas compilation through the shared concept and Topic module graph (without regenerating unrelated stale Continent overviews), performs one-step automatic retrieval over the up-to-date Atlas graph, and generates a pinned Continent overview using the active canvas folder's working directory, configured Bridge backend/model/reasoning effort, and all enabled Bridge tools with live staged progress and cancellation. Unvisited Frontier topics requested in a Global Ask receive a concise 1–2 paragraph architectural skeleton explicitly labeled as an unvisited boundary.
- **Explicit Atlas compilation** remains strictly user-triggered (no background auto-compilation), automatically updating affected Continent overviews using a neutral working directory (no unrelated repo-specific directory).
- Highlighting text inside a Continent overview in a canvas starts an independent new root tree on that canvas rather than a child fork; initiating exploration from the standalone Atlas defaults to creating a new canvas (with an option to append as a new root tree to an existing canvas).
- **Dual-focus Atlas UI** pairs the Continent overview reader (vertical hierarchical reading and steering) with a three-tier Convergence Bridge Map (highlighting multi-Continent shared concepts and lateral mechanism links).

## Canvas and generation

Answers retain the complete quoted content and question at their beginning.
Folded cards show a truncated title. Hovering a folded card reveals an enlarged,
display-only document preview centered in the browser viewport. Only hovering
the source tab keeps it open. Long content is clipped with a bottom fade;
pressing Tab while previewing opens the document for reading.

Canvas organization makes each document's direct children recognizable as a
cluster, with larger gaps between clusters than within them. Organized layouts
show successive relationship depths in successive independently centered
columns. Connections fan out from shared side-center parent ports to side-center
child ports using cubic Bezier curves. Readers can freely drag cards; organizing
the canvas repairs card overlaps, without guaranteeing that connectors never
cross or pass through unrelated cards. See
[Branch organization](docs/proposals/branch-layout.md).

Readers import PDF and Word into the existing pasted-document composer. They
export presentations to PDF first. Extracted text and images form an editable
document; plain text is acceptable, and reproducing the source layout is not required. See
[Local document import](docs/proposals/local-document-import.md) for the accepted
workflow. This import workflow is for personal use on one computer: the browser
parses documents, and the paired Bridge saves extracted images in a fixed local directory.
Models inspect images on demand through a tool using the same image paths shown
in the document. Answers can reuse those paths; image files remain under the
reader's control rather than following article deletion or automatic cleanup.

Generation goes through a local bridge to a configured coding-agent backend.
Direct model endpoints and MCP-driven answering are outside the product's
intended usage.

Readers can create empty folders and edit their names and shared instructions.
A folder's **+** action opens the standard new-canvas composer with that folder
selected. Each folder has a local working directory used by generation in its
canvases. Readers can edit the instructions in the app or in the directory's
`AGENTS.md`. Rabbithole synchronizes the corresponding instruction files, and
each backend applies its own discovery and reload behavior.

Canvases without a folder appear at the library root. Exported canvases are
portable across libraries. On import, readers can pick a local folder or keep
the default of the library root.

Readers can give generation original files as input without importing them as
articles. A backend that cannot use the attached files must report that rather
than generate without them.

Every answer uses a new backend conversation. Questions on generated articles
fork the source conversation; questions on imported Markdown or PDF articles
start fresh conversations. Native conversation history cannot cross backends.

Readers choose a backend, model, and reasoning effort. Connection pairing is
separate from model choice. Backend choices include Codex, OpenCode, GitHub
Copilot CLI, and Claude Code. Claude Code uses the reader's local CLI setup
and supports the same article generation and reading workflows as Codex.

Quick Ask creates a child article from the selection composer, alongside Ask
and Note. Readers can choose a separate model and reasoning effort for Quick Ask
within each backend. Each Quick Ask requests a brief answer with focused research
for the current question.

Readers can stop generation of a new article or an answer to an article Ask,
ending that attempt and retrying later. Failed attempts expose an explicit Retry
action; the reader decides when to retry. The interaction rules are described in [Generation interruption and retry](docs/proposals/generation-interruption-retry.md).
