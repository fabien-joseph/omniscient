---
name: kb-doc
description: Write a document for people (functional documentation, user guide, presentation of a project) in the docs/ folder of the knowledge base, as a new version that never replaces an existing one. Use only when the user asks for documentation meant for people, not for a map, a flow sheet or a question about a project.
---

Write the document: $ARGUMENTS

`docs/` is for people. The conventions of MAINTAIN.md for sheets do not apply here (no template, front
matter, code anchors, size limit nor English), except **No secrets**.

## 1. Choose the file

1. `<name>` is the project's id, or a short name the user gives (`shipping`, `shipping-returns`).
2. Pull as MAINTAIN.md says (Writing to the base), then list the names only: `ls <base>/docs`.
3. Write to `docs/<name>-v<N>.md`, `<N>` one above the highest version of that name, 1 if there is
   none. With several files or images: a folder `docs/<name>-v<N>/`.

**Never change, move or delete an existing document**, even to fix or complete it: write a new
version. Only when the user explicitly asks to replace or edit one, change that one and nothing else.

Do not open the earlier versions, unless the user asks to start from one: they may be wrong.

## 2. Write

- For readers who do not read code: what the application does, for whom, its screens or exchanges,
  its business rules, step by step. In the user's language, in full sentences.
- From the code you read in this session, on the project's reference branch, as for a question
  (`AGENTS.md`). Say what you could not confirm.
- Start with the title, then one line: the date, the project's commit, and that it was generated.

## 3. Publish

Directly, even when the Team rules say "Use review branches.": these documents have no review.
From the default branch: `bash <base>/scripts/publish.sh "docs: add <name>-v<N>" docs/<name>-v<N>.md`.
The script refuses to change an existing document. Only when the user explicitly asked for it, add
`--replace-docs` before the message.

Do not touch the maps, the index nor the system map, and do not suggest a review. Tell the user the
file's path and what publish answered.
