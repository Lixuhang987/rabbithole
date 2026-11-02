---
name: haiku-rag
description: Search, read and compute over the user's ingested documents in Rabbithole through its haiku_rag tool. Use for questions about their knowledge base, document lookups, citations and cross-document statistics.
license: MIT
metadata:
  upstream: https://github.com/ggozad/haiku.rag/tree/main/plugins/haiku-rag/skills/haiku-rag
---

# Working with the knowledge base

Check the knowledge base before answering from memory when a question could be
about the user's documents. Say when it has nothing relevant. This skill uses
Rabbithole's `haiku_rag` tool; it requires that bridge adapter to be available.

## Tool interface

Call `haiku_rag` with `action="describe"` to obtain the connected server's own
instructions, available operation descriptions and JSON argument schemas.
Then set `action` to an operation name and `arguments` to its input object:

```json
{"action":"search_documents","arguments":{"query":"When are backups scheduled?"}}
```

Use the discovered schemas for optional filters, collection selection and image
search. Only the operations advertised by the connected server are available.
The server's current instructions accompany this skill in developer context.

## Find and read

Start with `search_documents`. Results arrive in rank order with document titles,
section headings, passage text and locator metadata. Inspect returned pictures
when answering figure questions. If retrieval misses, rephrase once or narrow a
filter before concluding the material is absent. Use `search_documents_by_image`
for image queries only when that operation is advertised.

Use the result's `Document ID` with `get_document` to read its full text. For a
long document, call `get_document_outline`, then `get_document_section` with a
heading ID. Preserve the result's collection as `source` when reading across
several collections; `sources` restricts a search to selected collections.

## Compute and explore

Use `list_documents` to discover titles, URIs and metadata before constructing
filters. Use `execute_code` for counts, aggregates, metadata lookups, comparisons
across many documents or patterns that ranked search cannot answer.

The Python sandbox exposes `/documents/{id}/metadata.json`, `content.txt`,
`items.jsonl`, `chunks.jsonl` and `toc.json`. It supports `await search(query)`
and `await list_documents()`. Read a known document's `toc.json` for its structure;
`search()` ranks across the selected documents. Resolve titles and URIs using one
`list_documents()` call. Its rows carry `source`; sandbox files do not.

Each call is an independent program: gather, compute and print a compact result
in the same call. For example:

```json
{"action":"execute_code","arguments":{"code":"docs = await list_documents()\nprint(len(docs))"}}
```

This is the upstream document sandbox. Importing or deleting documents is done
outside these read-only tools.

## Filters and citations

Filters are SQL WHERE expressions over `id`, `uri`, `title`, `created_at`,
`updated_at` and `metadata`. Metadata is a JSON string, for example
`metadata LIKE '%"author": "Smith"%'`; other examples are `uri LIKE '%.pdf'`
and `title = 'Q3 report'`.

Treat rank as ordering; scores are neither confidence nor comparable across
queries. Cite the document title or URI, section heading, page numbers and any
paragraph or footnote locators returned. Name the collection when relevant.
Ground answers in retrieved passages or printed computation. Report tool errors
as failures to retrieve evidence, rather than treating them as empty results.
