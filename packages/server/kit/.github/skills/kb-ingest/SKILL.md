---
name: kb-ingest
description: Add a reference document (specification, standard, manual) to the knowledge base, converting it to text, summarizing it and indexing it. Use when the user says they added a document, or put one in a references/<doc>/original/ folder.
---

Add the reference document in: $ARGUMENTS

The argument is the document's folder: `references/<doc>` for a document shared by several
projects, `projects/<id>/references/<doc>` for one project. The person put the file as provided in
its `original/` folder. Never modify, move or delete anything in `original/`.

## 1. Convert

1. If `<folder>/<doc>.md` is missing or older than the original, run
   `scripts/convert-reference.sh <folder>`. If no converter is installed, tell the user what the
   script printed and stop.
2. Check the conversion against the original's table of contents: missing sections, broken tables,
   lost figures. Note them for the summary; do not rewrite the document.

## 2. Licence

Ask the user whether the document's licence allows sharing it with everyone who can read this base.
The original is never committed (`.gitignore`). If the answer is no, add `<folder>/<doc>.md` to
`.gitignore` too: only the summary and the index line are committed, and `shared: false`.

## 3. Summarize and index

1. Write `<folder>/summary.md` from `templates/reference-summary.md`, in English whatever the
   document's language: what it is, the map of its sections with their numbers, key terms,
   conversion notes. Set `last_edit` to `<whoami> (<model>)`. Read the document section by section,
   not all at once.
2. Add or update its line in the matching `INDEX.md` (`references/INDEX.md`, or
   `projects/<id>/references/INDEX.md`, created from the root one if missing). A new version
   replaces the old one in the same folder; git keeps the history.
3. If a business term matters across projects, propose adding it to `glossary.md`.

## 4. Publish

As MAINTAIN.md says (Writing to the base): run
`bash <base>/scripts/publish.sh "docs(ref): add <doc> <version>" <changed paths>` (or commit on
`kb/ref-<doc>-<yyyy-mm-dd>` when review branches are configured). Tell the user what publish
answered and that the reference is usable at once; they can ask for `/kb-review` to compare the
summary with the conversion.
