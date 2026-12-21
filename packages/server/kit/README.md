# Project knowledge base

Maps of the team's software projects, written by AI agents from the code, so that a Copilot CLI
session goes straight to the right code. Most useful with several projects that work together, and
only while the maps are up to date. Created with the
[Omniscient](https://github.com/fabien-joseph/omniscient) knowledge kit; works with Copilot CLI
alone.

## Use it

1. Clone this repository to `~/omniscient-knowledge` (a new base is created with `omniscient init`), and the projects' repositories under `~/dev`
   (or the `root` of `locations.yaml`). If your clones live elsewhere, copy
   `locations.local.example.yaml` to `locations.local.yaml` and set your paths: it is not committed.
2. Start Copilot CLI in this folder, with access to the projects:

   ```
   cd ~/omniscient-knowledge && copilot --add-dir ~/dev
   ```

   In Omniscient, open the conversation in this folder.

3. Talk to the agent; no command is needed.

## What you can ask

| You say                                                           | The agent                                                                                                                         |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| "In Orders, explain how returns work"                             | Opens the project's map, reads the code and answers from it; says so when the map is out of date, and changes nothing in the base |
| "I just cloned a new project, billing: explore it"                | Maps the project in one short sheet, `overview.md`                                                                                |
| "Document the return flow of Orders"                              | Follows the flow through the code: `projects/orders/flows/returns.md`                                                             |
| "Orders changed a lot, update the base"                           | Compares the sheets with the code since the commit they describe, and updates them                                                |
| "I put the partner API spec in references/api-spec/original"      | Converts it, summarizes it, indexes it                                                                                            |
| "Write a functional documentation of Orders"                      | Writes it for people in `docs/orders-v1.md`, or the next version: never replaces an existing one unless you ask                   |
| "Review the base", or "review the sheets of orders" (new session) | Checks every claim of the draft sheets against the code and fixes them directly; another model than the writer is advised         |
| "Validate the sheets of orders"                                   | Marks them `status: reviewed`, signed with your name: only on your word                                                           |

The same procedures exist as shortcuts: `/kb-explore <project> [flow]`, `/kb-update [project]`,
`/kb-review [branch|project]`, `/kb-ingest <folder>`, `/kb-doc <project>`, `/kb-index` (rebuilds the index and the system map with `scripts/build-index.mjs`, no model needed).

A question never changes the base: the agent writes to it when you ask it to explore, update, review
or add something, and tells you what it wrote. By default it pulls, checks for secrets with
`scripts/publish.sh`, commits on the default branch and pushes. To work through review branches
`kb/<project>-<date>` instead, add `"Use review branches."` under Team rules in `AGENTS.md`: pushing
and merging are then yours. Generated parts (the index in `AGENTS.md`, `system-map.md`) are never
edited by hand: on a merge conflict there, run `node scripts/build-index.mjs` again.

## Layout

```
AGENTS.md                 project index and how to answer, loaded in every session
MAINTAIN.md               rules for writing in the base, read only then
locations.yaml            where the projects' clones are (locations.local.yaml: your overrides)
system-map.md             who calls whom, generated
glossary.md               business terms shared by several projects
projects/<id>/            overview.md (the map); on request flows/<flow>.md, glossary.md;
                          secrets.md (secrets committed in the code: file and key), references/
references/               documents shared by several projects; INDEX.md lists them
docs/                     documents for people (<name>-v<N>): agents neither read nor review them
                          unless asked
templates/                templates of the sheets (front matter includes author and last_edit)
scripts/                  publish.sh (secret scan, commit, push), build-index.mjs (index and system map),
                          convert-reference.sh
.github/skills/           the /kb-* commands
```

## Rules

Every claim cites its source in the code; no secret or configuration value; English in every
committed file except `docs/`; sheets under ~400 lines. The details are in `MAINTAIN.md`.
