---
project: <id>
flow: <flow-id> # lowercase, also the file name: projects/<id>/flows/<flow-id>.md
summary: <One sentence: what the flow does.>
branch_read: main
commit_read: <short sha>
read_date: <yyyy-mm-dd>
author: agent (<model's real name, or unknown>)
last_edit: <computer user> (<model's real name, or unknown>) # who changed the sheet last: whoami, and the model
reviewed_by: # a person who validated the sheet
status: draft # draft | reviewed
---

<!-- A route through the code for agents, not a description of every step. Terse lines.
     ~40 lines at most: past that, you are copying the code. -->

# <Flow name> — <Project name>

## Trigger

What starts it, and where (`path/` + key type or search term).

## Route

1. <Zone or project> — what it is responsible for in this flow — anchor
2. …

One line per zone or project crossed, not per method.

## State

Where the states are defined and where transitions are decided (anchors). Do not list the states or
transitions: read them in the code.

## Failures

Where errors are handled, retried, parked or dropped (anchors). Not the counts and delays.

## Rules

Business rules of this flow that matter and rarely change, each with where it is enforced.

## Projects involved

Other projects it goes through, with links to their sheets (`../../<id>/overview.md`).

## References

Reference documents it follows, with the section (`../../../references/<doc>/<doc>.md §4.2`).

## Open questions
