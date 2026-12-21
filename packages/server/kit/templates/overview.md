---
project: <id> # stable lowercase id, also the folder name and the key in locations.yaml
aliases: [<Name>, <Other name>] # what people call it; used to find it in the index
terms: [<word>, <word>] # up to 8 words a ticket or question would use that the name and summary do not say
summary: <One sentence: what the project does, for whom.>
repo: <clone URL> # `git remote get-url origin`; empty when there is none
reference_branch: main # the branch the sheets describe
branch_read: main # the branch read for this sheet
commit_read: <short sha> # last commit read
read_date: <yyyy-mm-dd>
author: agent (<model's real name, or unknown>)
last_edit: <computer user> (<model's real name, or unknown>) # who changed the sheet last: whoami, and the model
reviewed_by: # a person who validated the sheet
status: draft # draft | reviewed
---

<!-- A map of the code for agents: where things are and why, never a copy of what the code says.
     Terse lines, no prose. Each line names an anchor: a path, a key type, a search term.
     `terms`: business objects, topics, job names; used to find the project when it is not named.
     Read whole at each question about the project: about 60 lines at most, nothing that a search
     in the code finds at once. Paths in full from the clone's root, with the extension, never
     shortened (`query/QueryEngine`, `service/.../Foo.java`): Omniscient uses them to detect a stale
     map. A type already located by its zone's path may be cited by its bare name. -->

# <Name>

## Purpose

2–4 lines: the business it serves, its users, its place among the other projects.

## Where to look

| Question | Go to | Search |
| -------- | ----- | ------ |

8 to 15 rows, so that every zone holding logic is reached: the questions a developer will ask ("when
does an order change state?", "where are prices computed?", "what is sent to shipping?"), each with
the zone or file and what to search there. The answer itself stays in the code.

## Dependencies

- Calls: `<project id>`, `<project id>` — why, through which client (`path/Client.java`).
- Called by: `<project id>` — why.
- Library: `<library id>` — shared code used, not a call.
- Calls: `[(<system name>)]` — a system outside the base (carrier, SaaS, broker).

One bullet per label: ids in backticks, then `—` and the reason (a few words). Ids are project ids
from the index. Anything else (a class nothing calls, a doubt) goes to Pitfalls. State both sides: the
script that builds `system-map.md` (`scripts/build-index.mjs`) compares this section with the one of
the other project, and reports the links that only one of them states.

## Business flows

| Flow | Trigger | Route |
| ---- | ------- | ----- |

"Route": the zones and projects it goes through (`web → orders → events → shipping`). Link the flow's
name to its sheet when there is one.

## Pitfalls

Traps the code does not show at first sight: surprising behavior, debt, a zone being replaced, a
misleading name. Secrets committed in the code go to `projects/<id>/secrets.md` (file and key, never the
value), not here.

## Open questions

What could not be established from the code. Leave out when empty.
