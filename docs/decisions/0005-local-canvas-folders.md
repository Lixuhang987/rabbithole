---
status: accepted
date: 2026-11-26
---

# Local canvas folders own stable working directories

The Bridge stores each canvas folder under `RABBITHOLE_DIR/folders/<folderId>/`.
Canvases reference the folder by ID. A display-name change keeps the working
directory stable because native history can be scoped to its real path. The
Bridge resolves the working directory from the stored canvas on each generation
attempt. Root canvases use the backend's default workspace.

`AGENTS.md` is the editable source. The Bridge synchronizes `CLAUDE.md` and any
other required native file from that source on app save and after detecting an
external edit when opening the editor or starting generation. The backend's
existing discovery and session behavior determine whether the file is used and
when edits take effect.

Portable files and frozen snapshots omit folder membership, paths, and
instructions. The old `folderName` grouping is retired. Existing canvases
appear at the library root with their content and session references preserved.
