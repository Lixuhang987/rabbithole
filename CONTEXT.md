# Rabbithole

Rabbithole organizes documents and questions into a branching reading canvas.

## Language

**Canvas folder**:
A named library entity that groups canvases under one local working directory.
_Avoid_: Folder label

**Folder instructions**:
Reader-authored guidance available to backends in a canvas folder's working
directory.

**Article node**:
A document on the reading canvas, used as the source of a selection Ask or a
whole-article follow-up, or produced as the answer to an Ask.

**Branch**:
A document on the reading canvas together with all of its descendant documents.

**Imported article**:
An article created from reader-supplied content, including pasted text or text
and images extracted from a source file.

**Image placeholder**:
A reference to an imported image at its position in an article, carrying the
image path used for both reading and model inspection.

**Import draft**:
The reader-editable text and images prepared for creating an imported article.

**File attachment**:
An original file supplied as input to generation, distinct from an imported
article created from the file's contents.

**Source lineage**:
The chain of ancestor article nodes from which an article descends through
document relationships.

**Child cluster**:
The direct child documents of one parent document, treated as a visual group
on the reading canvas. A child's descendants belong to their own child clusters.

**Node conversation**:
The backend conversation associated with an article node. An Ask on that article
branches from this conversation, and its answer owns the resulting conversation.
These conversations are used exclusively by Rabbithole.
_Avoid_: Current thread, latest thread

**Quoted content**:
The source passage selected from an article node when making an Ask. It is
distinct from the question the reader asks about that passage.

**Quick Ask**:
A selection Ask that uses the reader's Quick Ask model and reasoning effort
and requests a brief answer to the current question.

**Answer attempt**:
One generation of a new article or an answer to an article Ask. Stopping ends
that attempt; retrying begins another attempt rather than resuming it.

### Learning Atlas

**Continent**:
A top-level knowledge domain in Learning Atlas, created automatically, steered by reader instructions, or created from a Global Ask, owning a Continent overview.
_Avoid_: Territory, Global Synthesis Doc, Root Island

**Continent overview**:
A living, knowledge-hierarchy overview owned by one Continent that is replaced in full when the Continent evolves, remaining unmutated and unforked during highlight-ask exploration and excluded from Atlas source indexing.
_Avoid_: Synthesis document, Summary, Overview note, Read-only doc

**Topic module**:
A reusable mid-level thematic cluster with a directed causal spine and no standalone long document, attachable to multiple Continents.
_Avoid_: Sub-territory, Recursive cluster

**Shared concept**:
A deduplicated canonical technical entity that may be referenced by multiple Topic modules and Continents as a convergence bridge.
_Avoid_: Fragment, Tag

**Lateral link**:
A high-signal direct relationship between two Shared concepts of kind `causal`, `contrast`, or `resonance`.
_Avoid_: Co-occurrence edge, Shared-tag edge
