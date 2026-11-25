---
status: accepted
date: 2026-11-19
---

# Fixed-directory image reading

For the personal document-import feature, the browser parses files and displays
images from a fixed static directory maintained by the reader. The model passes
the same image path to read_image; the bridge resolves it inside the corresponding
fixed local root and returns actual image content. Paths must remain within that
root, including after resolving symbolic links.

This replaces the per-article asset ownership, separate image identity, and
per-attempt access manifests in [0003](0003-on-demand-document-images.md).
It favors a small single-user feature over managed image lifetimes and portable
image bundles. The paired Bridge saves browser-extracted images under a fresh
import directory, never an arbitrary path. Files remain until the reader
removes them. The original document and parsing stay in the browser.

The [import spec](../proposals/local-document-import.md) owns the workflow and
acceptance boundaries. This decision does not alter existing managed-asset
storage or native generation-history ownership.
