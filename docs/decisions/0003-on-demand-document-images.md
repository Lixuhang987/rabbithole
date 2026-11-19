---
status: superseded
date: 2026-11-02
---

# Inspect imported images on demand

Superseded by [Fixed-directory image reading](0004-fixed-directory-document-images.md).
The earlier scope and lifetime design below is retained as decision history.

File import supplies editable text and managed images to the existing composer
for pasted documents. Article image placeholders expose stable image IDs, and a
bridge-owned tool lets the model request those images when needed. Readers do
not have to select model attachments for every Ask, and the application does not
send every article image up front: model-directed retrieval keeps large imported
documents usable without requiring all their visual content in every question.

Each Ask can inspect images referenced by its source article and that article's
ancestors. Access is bound afresh to the individual answer attempt; concurrent
attempts cannot share a mutable current-document scope. Reading an image does
not retain it permanently: article references own its lifetime, including when
an answer reuses the original image after the source reference is removed.

See [Local document import](../proposals/local-document-import.md) for the accepted
workflow, failure behavior, portability boundaries, and verification scope.
