# Project knowledge base

Maps of the team's software projects, written by AI agents from the code and reviewed by people, so
that a Copilot CLI session goes straight to the right code. Most useful with several projects that
work together, and only while the maps are up to date. Created with the [Omniscient](https://github.com/fabien-joseph/omniscient) knowledge
kit; works with Copilot CLI alone.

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

| You say                                                           | The agent                                                                                                                              |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| "In Orders, explain how returns work"                             | Opens the project's map, reads the code and answers from it; says so when the map is out of date, and changes nothing in the base      |
| "I just cloned a new project, billing: explore it"                | Maps the project in one short sheet, `overview.md`                                                                                     |
| "Document the return flow of Orders"                              | Follows the flow through the code: `projects/orders/flows/returns.md`                                                                  |
| "Orders changed a lot, update the base"                           | Compares the sheets with the code since the commit they describe, and updates them                                                     |
| "I put the partner API spec in references/api-spec/original"      | Converts it, summarizes it, indexes it                                                                                                 |
| "Review the base", or "review the sheets of orders" (new session) | Checks every claim of the draft sheets against the code and writes a report in `reviews/`; use another model than the writer, not Auto |
| "Fix the sheets according to reviews/orders-2026-12-19.md"        | Checks each finding in the code, fixes the sheet or disputes the finding, and notes it in the report                                   |
| "Validate the sheets of orders"                                   | Marks them `status: reviewed`, signed with your name: only on your word                                                                |

The same procedures exist as shortcuts: `/kb-explore <project> [flow]`, `/kb-update [project]`,
`/kb-review [branch|project]`, `/kb-fix <report>`, `/kb-ingest <folder>`, `/kb-index` (rebuilds the index and the system map).

A question never changes the base: the agent writes to it when you ask it to explore, update, fix or
add something, and tells you what it wrote. By default it commits on a
branch `kb/<project>-<date>` (one open branch per project) that a person reviews and merges. While
one person writes the base, add "Commit on the default branch." under Team rules in `AGENTS.md`: the
agent then commits there directly. Generated parts (the index in `AGENTS.md`, `system-map.md`) are never
edited by hand: on a merge conflict there, ask the agent to rebuild them.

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
templates/                templates of the sheets
reviews/                  review reports
scripts/                  convert-reference.sh (PDF/Word to Markdown)
.github/skills/, agents/  the /kb-* commands and the kb-reviewer agent
```

## Rules

Every claim cites its source in the code; no secret or configuration value; English in every
committed file; sheets under ~400 lines. The details are in `MAINTAIN.md`.
