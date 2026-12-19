---
name: kb-update
description: Bring a project's sheets in the knowledge base up to date with its code, and record what was learned in the current conversation. Use when the user says a project changed or asks to update the base, or when a sheet's commit_read is behind its code.
---

Update the knowledge base for: $ARGUMENTS

With no project given, use the project this conversation is about; if it is about none, update every
project of the index, one after the other.
Follow MAINTAIN.md, above all its conventions and Writing to the base.

When the message ends with an `<omniscient_map_check>` block, it gives the project, the commit to read and
what changed: start from its list, skip the checks it already did, and follow its steps where they differ
from these (often: do not commit).

## 1. What changed in the code

1. Resolve the project's folder (MAINTAIN.md, Project locations) and its reference branch (the sheet's
   `reference_branch`, default `main`).
2. For `overview.md` and every sheet in `projects/<id>/flows/`, take its `commit_read` and run
   `git -C <path> log --oneline --stat <commit_read>..<reference_branch>`.
3. Match the changed files with the sources each sheet cites. Read the diff of the matching files
   only (`git -C <path> diff <commit_read>..<reference_branch> -- <files>`), and decide which
   statements are now wrong or incomplete.

## 2. What this conversation taught

List what the conversation established that the base does not hold yet and that helps the next
agent find its way: a zone, a "Where to look" row, a flow's route, a rule that matters, a pitfall,
an answer to an open question. Only what was checked in the code, with its anchors; never a copy
of what the code says exactly.

## 3. Write

1. In the base, get ready to commit as MAINTAIN.md says (Writing to the base).
2. Apply the changes. In every sheet you change, set `commit_read` to the commit you
   checked, `read_date` to today and `status: draft`.
3. An `overview.md` written before kit v5 is longer than its template (zones, stack, configuration…):
   bring it back to `templates/overview.md`. Keep what leads to the right code as "Where to look"
   rows, rules and traps as "Pitfalls", and move committed secrets to `projects/<id>/secrets.md`.
4. Run `/kb-index` if a summary, alias, dependency or flow changed, or if the index in `AGENTS.md` does
   not give the clones' folder (written before kit v5).
5. Commit (`docs(<id>): update <what>`) and tell the user, in a short list, what changed in the
   base and why (a code change, or knowledge from this conversation), and that the branch is ready
   for a review in a new conversation.
