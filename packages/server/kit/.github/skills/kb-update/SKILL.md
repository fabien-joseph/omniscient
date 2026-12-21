---
name: kb-update
description: Bring a project's sheets in the knowledge base up to date with its code, and record what was learned in the current conversation. Use when the user says a project changed or asks to update the base. Not for a question about a project, even when its sheet is behind the code.
---

Update the knowledge base for: $ARGUMENTS

With no project given, use the project this conversation is about; if it is about none, update every
project of the index, one after the other.
Follow MAINTAIN.md, above all its conventions and Writing to the base.

When the message ends with an `<omniscient_map_check>` block, it gives the project, the commit to read and
what changed: start from its list, skip the checks it already did, and follow its steps where they differ
from these (often: do not commit).

## What deserves a line

The map holds the backbone of the project: what stays true while the code moves. Most changes do not
touch it, so **changing nothing but `commit_read` is a good result, and the usual one**. Before you add or
lengthen a line, all three must be true:

1. Without it, an agent would look in the wrong place, or miss that the place exists. A search for the
   words of the question would not find it.
2. It will still be true in six months of ordinary work on the project.
3. It says where or why, never what the code says: no value, threshold, default, setting, field, route, screen
   detail, nor list of modules, tables or classes.

Worth a line: a new zone with its own logic (one row), a new system or project it calls or is called by, a
new flow across zones, a trap that misleads. Not worth one: a feature inside a zone the map already
names, a new table, endpoint, option or screen. Correcting and removing always come first; when the map
grows past about 60 lines, merge rows or drop the least useful.

## 1. What changed in the code

1. Resolve the project's folder (MAINTAIN.md, Project locations) and its reference branch (the sheet's
   `reference_branch`, default `main`).
2. For `overview.md` and every sheet in `projects/<id>/flows/`, take its `commit_read` and run
   `git -C <path> log --oneline --stat <commit_read>..<reference_branch>`.
3. Match the changed files with the sources each sheet cites. Read the diff of the matching files
   only (`git -C <path> diff <commit_read>..<reference_branch> -- <files>`), and decide which
   statements are now wrong, and whether something new deserves a line.

## 2. What this conversation taught

List what the conversation established that the base does not hold yet and that helps the next
agent find its way: a zone, a "Where to look" row, a flow's route, a rule that matters, a pitfall,
an answer to an open question. Only what deserves a line (above) and what was checked in the code, with its anchors; never a copy
of what the code says exactly.

## 3. Write

1. In the base, get ready as MAINTAIN.md says (Writing to the base): pull when direct and the base
   has an origin, or use the project's `kb/` branch when review branches are configured.
2. Apply the changes. In every sheet you change, set `commit_read` to the commit you checked,
   `read_date` to today, `last_edit` to `<whoami> (<model>)`, and `status: draft`.
3. An `overview.md` written before kit v5 is longer than its template (zones, stack, configuration…):
   bring it back to `templates/overview.md`. Keep what leads to the right code as "Where to look"
   rows, rules and traps as "Pitfalls", and move committed secrets to `projects/<id>/secrets.md`.
4. Run `node <base>/scripts/build-index.mjs` (`/kb-index`) if a summary, alias, term, dependency or
   flow changed, or if the index in `AGENTS.md` lacks the Terms column or the clones' folder. Fill
   `terms` in the front matter when it is missing.
5. Publish as MAINTAIN.md says (Writing to the base):
   `bash <base>/scripts/publish.sh "docs(<id>): update <what>" <changed paths> AGENTS.md system-map.md` (or commit on the
   `kb/` branch when review branches are configured). Tell the user, in a short list, what changed
   in the base and why (a code change, or knowledge from this conversation), what publish answered,
   and that the sheets are usable at once; they can ask for a review if they want one.
