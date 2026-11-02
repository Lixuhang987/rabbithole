---
status: accepted
date: 2026-11-02
---

# Inspect imported images on demand

File import supplies editable text and managed images to the existing pasted-
document composer. Article image placeholders expose stable image IDs, and a
bridge-owned tool lets the model request those images when needed. Readers do
not have to select model attachments for every Ask, and the application does not
send every article image up front: model-directed retrieval keeps large imported
documents usable without requiring all their visual content in every question.

The image access scope, lifetime, and tool protocol are separate open decisions
in [Local document import](../proposals/local-document-import.md).
