---
name: kb-explore
description: Explore a project's code and document it in the knowledge base, or one of its business flows. Use when the user says they cloned or pulled a new project, asks to explore, discover, document or map a project or a flow. Not for a question about a project, even one the base has no sheet for.
---

Explore and document: $ARGUMENTS

The project is the one the user named (the first word, when called as `/kb-explore`); a business
flow, if they named one, comes after it. Its id is its folder name in `<root>`.

- **A project only**: the map pass, and nothing else. No flow sheet and no glossary unless the user
  asks.
- **A flow**: that flow's route pass only.

## What you write: a map, not a copy

The sheets are read by agents, almost never by people. Their only purpose is to let a later agent
go straight to the right code instead of searching blindly. The code is the truth and keeps
changing: a sheet that copies it goes stale without anyone noticing, and a later agent believes it.

- **Write** what the code does not say, or not quickly: the business purpose, the vocabulary, what
  each zone owns, which project calls which, the rules that matter, the traps.
- **Point to**, never copy, what the code says exactly: lists of states and transitions, event or
  message types, fields, endpoint parameters, retry counts and delays, default values, the order of
  method calls. Write where it is and what to search: `states: OrderStatus; transitions:
OrderStateMachine#apply`.
- **Anchor on what lasts**: a package or folder, then a key type (an enum, an interface, a central
  class), then a search term. Not line numbers; a method only when it is the place.
- **Terse**: fragments, tables, one fact per line, no introduction or conclusion, nothing a file or
  type name already says.

Follow MAINTAIN.md and its conventions. Read what you need, not everything: the user's credits are
limited. A project of thousands of files is mapped from its tree and its central types, not read.

## 1. Prepare

1. Find the project's clone (MAINTAIN.md, Project locations). Stop and tell the user if you cannot
   read it.
2. Note its clone URL (`git -C <path> remote get-url origin`, empty if none) for `repo`, and its
   reference branch: the sheet's `reference_branch` if it exists, else the remote's default branch
   (`git -C <path> symbolic-ref --short refs/remotes/origin/HEAD`), else `main`. Run
   `git -C <path> rev-parse --short <reference_branch>`: this is `commit_read`. If the clone is on
   another branch or has local changes, tell the user: the sheet must describe the reference branch.
   Read files from that branch (`git -C <path> show <reference_branch>:<file>`) when they differ.
3. In the base, get ready as MAINTAIN.md says (Writing to the base): pull with
   `git -C <base> pull -q --rebase --autostash` when direct and the base has an origin; or use the
   project's `kb/` branch when the Team rules say "Use review branches.".

## 2a. Map pass (project only)

1. Size it up: `git -C <path> ls-files | cut -d/ -f1-3 | sort | uniq -c | sort -rn | head -40`
   shows where the code is. Then the README, the build files (`pom.xml`, `build.gradle`,
   `package.json`, `go.mod`…), the tree of the heavy folders.
2. For each zone holding logic, open its central types (the largest files, the enums, the
   interfaces, what the entry points call) just enough to say what it owns and name its anchors.
3. Find the entry points by kind (controllers, consumers, jobs, `main`) and their naming pattern.
4. For every service the project calls or is called by, look for its clone under `<root>`
   (MAINTAIN.md, Project locations): if there is one, it is a project of the base, named by its id even if it has
   no sheet yet. Read no further than its README and the entry point the project uses. A client, publisher or
   listener makes a link only if some code that runs calls it: a class nothing uses is a trap, not a link.
5. Look for traps along the main flows. They are what later agents miss most. One search each, then
   the code that settles it:
   - **What gives up**: after the last retry of a call, an outbox or a job, does anything take it up again?
   - **What has one end only**: an event nobody publishes or nobody consumes, a service, listener or job
     that nothing calls, a feature off by default, a stub.
   - **What is left half done**: a remote call or a message sent before or after the commit, when the
     other half fails, or when the same request comes twice.
   - **What misleads**: a comment, README or name the code contradicts; twins (two classes with the same
     name, two ways of doing the same thing, one of them unused).

   Keep those that would lead to a wrong answer, one line each in "Pitfalls", with its anchor;
   "probably" when you did not follow the code to the end.

6. Look for secrets committed in the project (configuration files, profiles, SQL scripts, test data,
   logs): list each one by file and key, never its value, in `projects/<id>/secrets.md`. Never copy
   values met there or in a database. None: no file.
7. Write `projects/<id>/overview.md` from `templates/overview.md`. Fill "Where to look" with the
   questions a developer new to the project would ask first, 8 to 15, so that
   every zone holding logic is reached. Keep the front matter complete: `summary` and `aliases` feed
   the index. About 60 lines at most: it is read whole at each question. Leave out a section with nothing to say, except Purpose, Where to look and
   Dependencies.
8. List the business flows you saw in "Business flows", most important first: what the project
   exists for before housekeeping. Fill Trigger and Route for each.

## 2b. Route pass (only for a flow the user named)

1. Read `projects/<id>/overview.md` first; if it does not exist, do the map pass first.
2. Find the flow's trigger and follow it through the zones and projects to its outputs. Open what
   you need to locate each step, its states and its failure handling, not to transcribe them.
3. Write `projects/<id>/flows/<flow>.md` from `templates/flow.md` (about 40 lines at most), and link
   it from the overview's "Business flows" table.

## 2c. Glossary (only if the user asks)

If the project uses business terms of its own that an agent would not know (at least three), write
`projects/<id>/glossary.md` in the format of the root `glossary.md`, each term with where it appears
in the code. A term shared with other projects goes in the root `glossary.md` instead.

## 3. Finish

1. Fill `terms` in the front matter, then run `node <base>/scripts/build-index.mjs` to refresh the index
   in AGENTS.md and `system-map.md` (`/kb-index`), and deal with the links it says to check.
2. Check your own files: every line has an anchor in the code (paths in full from the clone, with
   the extension); nothing copied that the code says exactly (lists of states, values, counts,
   parameters); every claim of safety names its mechanism; no secret, configuration value or path of this computer;
   `status: draft`; `author` gives your model's real name, or `unknown`;
   `last_edit` is `<whoami> (<model>)`; `repo` and `reference_branch` filled in.
3. Publish as MAINTAIN.md says (Writing to the base):
   `bash <base>/scripts/publish.sh "docs(<id>): explore <project or flow>" <changed paths> AGENTS.md system-map.md` (or
   commit on the `kb/` branch when review branches are configured). Tell the user what you wrote
   (each file in one line), what publish answered, what stays open, and that the sheet is usable at
   once; they can ask for a review if they want one.
