---
status: accepted
date: 2026-12-11
---

# Learning Atlas uses a three-tier DAG and isolates Continent overviews from canvas history

Learning Atlas replaces unbounded single-parent recursive clustering with a fixed
three-tier DAG: **Continents** (top-level knowledge domains) attach to
reusable **Topic modules** (mid-level clusters carrying a directed causal spine
and no standalone long document), which in turn reference deduplicated **Shared
concepts** linked laterally only by high-signal `causal`, `contrast`, and
`resonance` edges. Both automated clustering and canvas Global Asks produce the
same `Continent` entity (with user Global Ask Continents pinned by default),
allowing shared underlying concepts such as `MCU` or `priority` to bridge
multiple domains without duplicating entities or fragmenting hierarchies.

**Continent overviews** are stored outside canvas `hole.json` documents,
excluded from Atlas source indexing, and never attached to native backend
conversation forks. Highlighting text inside a Continent overview starts an
independent new root tree in the canvas (or a new canvas from the standalone
Atlas) rather than a child branch, leaving the overview unmutated during
exploration; evolving a Continent full-replaces its overview using the prior
version plus fresh source evidence. This prevents self-referential context
pollution and dangling child forks when overviews regenerate.

Canvas Global Asks do not maintain a separate uncompiled hot-delta bypass: they
run normal incremental Atlas compilation through the shared concept and Topic
module graph before retrieval, inheriting the active canvas folder's working
directory and enabled Bridge tools, while explicit batch Atlas compilation
updates affected Continent overviews using a neutral working directory.
