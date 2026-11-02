---
status: draft
date: 2026-11-02
---

# Local document import

## Confirmed direction

Readers bring PDF, Word, and PowerPoint content into the existing pasted-document
composer. Extraction supplies text and images to that path rather than opening
a separate native document reader. Plain text is acceptable; producing rich
Markdown or reproducing the source layout is not required.

The initial formats are `.pdf`, `.docx`, and `.pptx`. Legacy `.doc` and `.ppt`
files require conversion outside this import workflow.

Extraction fills an editable composer with text, inline image references and
previews, and page or slide provenance. Readers can revise the result before
creating an article. Embedded bitmap images are retained; page or slide rendering
can preserve charts, vector diagrams, and other composed visuals when needed.

The result retains extracted text and images, without retaining the original
file. The initial scope has no OCR: scanned pages can still be imported as images
with an explicit indication that no text was extracted.

Image placeholders expose stable image IDs. The model autonomously requests an
image by ID through a bridge-owned tool when it needs visual context. Article
images are not all attached to each question up front, and the reader is not
required to select which images the model should inspect.

A bridge-owned parser adapter invokes local tools and reports missing
dependencies. Import does not depend on skills inherited by generation sessions.

This direction replaces the earlier [native PDF design](native-pdf.md). It
describes intended behavior, not an assertion of current implementation.

## Open decisions

- Image access scope across source articles, ancestors, and other documents.
- Image lifetime when placeholders or source articles are deleted.
- Visible image-reading progress and reuse of source images in answers.
- Text-only models and missing-image failures.
- Word and PowerPoint content boundaries, including notes and hidden content.
- Plain-text escaping and paragraph preservation in the Markdown renderer.
- Interaction with existing composer content and draft cancellation.
- Partial extraction failures and how incomplete results are presented.

The autonomous image-tool policy is confirmed. Its protocol and authorization
boundary, parser implementation, and any new stored-data contract remain open.

Knowledge-base chapter extraction is a separate source of imported content; its
original files and indexes remain owned by the knowledge base. This workflow
does not replace its [section-reading contract](structured-pdf-section-extraction.md).
