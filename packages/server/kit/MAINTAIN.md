# Maintaining the knowledge base

Read this before you write anything in the base. Questions about a project are answered with
`AGENTS.md` alone.

## What the user asks, and what you do

The user talks to you freely: never wait for a command. The `/kb-*` commands are only shortcuts
to the same procedures. Recognize the intent and follow the matching procedure:

| When the user…                                                     | Follow                               |
| ------------------------------------------------------------------ | ------------------------------------ |
| cloned or pulled a new project, or asks to explore or document one | `.github/skills/kb-explore/SKILL.md` |
| says a project changed, or asks to bring the base up to date       | `.github/skills/kb-update/SKILL.md`  |
| put a document in a `references/<doc>/original/` folder            | `.github/skills/kb-ingest/SKILL.md`  |
| asks for a functional documentation, or any document for people    | `.github/skills/kb-doc/SKILL.md`     |
| asks to review the base, a project's sheets or a `kb/` branch      | `.github/skills/kb-review/SKILL.md`  |
| says sheets are validated, approved or good to go                  | Validating, below                    |

If the intent is unclear, ask one short question.

## Documents for people

`docs/` holds documents for people, not sheets. Exploring, updating, reviewing, validating and indexing
leave it alone: do not read it, check it, fix it, nor take it as a source. Never change an existing
document there unless the user explicitly asks: a new one is a new version beside it
(`.github/skills/kb-doc/SKILL.md`).

## Validating

Only a person validates sheets, and only when they say so in this conversation ("validate the sheets
of shipping"). Then, in each sheet they named (or every sheet of the project they named): set
`status: reviewed`, `reviewed_by: <their name>` (the base's `git config user.name` unless they give
another), and `last_edit`. Publish (`docs(<id>): validate sheets`). Never set `status: reviewed` on
your own.

## Project locations

- Read `locations.yaml`, then `locations.local.yaml` if it exists: local values win, key by key.
- `root` is the folder that holds the projects' clones. Find a project's clone, in this order:
  1. its `path` in `locations.local.yaml` or `locations.yaml`;
  2. `<root>/<id>`;
  3. `<root>/<repo path>`, the sheet's `repo` without its host and `.git`
     (`https://gitlab.example.com/team/orders/shipping.git` → `<root>/team/orders/shipping`);
  4. a search under `<root>` for a git clone whose `origin` is the sheet's `repo`, or whose folder
     is named `<id>` (`find <root> -maxdepth 6 -name .git -prune`).

  Found by 3 or 4: add its `path` to `locations.local.yaml` (personal, not committed), so the next
  session finds it at once, and tell the user. Expand `${root}` and `~`.

- In commands and tool calls, always write absolute paths (`/home/<user>/dev/<id>`), never `~`:
  Copilot checks permissions on the path as written.
- Where to clone a project from, and its reference branch, are in its sheet's front matter (`repo`,
  `reference_branch`, default `main`), not in `locations.yaml`.
- A git clone under `<root>` that is not in the index is a known project, not documented yet: name
  it by its folder name (its id), never as an external system.
- If the folder is missing or you may not read it, tell the user: clone the project there, set its
  `path` in `locations.local.yaml`, or start Copilot with `--add-dir <root>`.

## Freshness

Every sheet's front matter has `branch_read` and `commit_read`: the code it describes. When you work
on a documented project:

- Check the clone first: `git -C <path> branch --show-current` and `git -C <path> status --short`.
  A clone is often on a feature branch, with local changes. To check or update the base, read the
  reference branch, not the working tree: `git -C <path> show <reference_branch>:<file>`. Answer
  from the working tree only when the question is about what the user is working on, and say which
  branch.
- Compare with the reference branch:
  `git -C <path> log --oneline --stat <commit_read>..<reference_branch>`. If files behind a sheet
  changed, tell the user which parts may be stale.
- `--dirstat` in `AGENTS.md` is the quick form of this check, for questions.
- Omniscient does it without you: when the user names a project, it compares the map with the main
  branch of `origin` and ends the message with an `<omniscient_map_check>` block. Trust its result.
  When it asks for an update, read the commit it gives, and leave the commit of the base to it when
  it says so.

## Writing to the base

- You write on your own, as part of the procedures above. How you commit depends on the Team rules
  of `AGENTS.md`:
  - **Direct** (the default): before writing, get the others' work with
    `git -C <base> pull -q --rebase --autostash` when the base has an origin (failure: say so in one
    line, go on). Write the files, then publish only the paths you changed:
    `bash <base>/scripts/publish.sh "docs(<id>): <what>" projects/<id> AGENTS.md system-map.md`.
    The script checks for secrets, commits only those paths, and pushes to the default branch. Never
    run `git add -A`, `git commit` or `git push` by hand. Tell the user what it answered; if it
    refuses, fix the cause (replace a secret with a placeholder), never work around it.
  - **Review branches**, only when the Team rules say "Use review branches.": never on the default
    branch. Use the project's open branch `kb/<id>-<yyyy-mm-dd>` if there is one, else create it
    from the default branch (a reference document: `kb/ref-<doc>-<yyyy-mm-dd>`). Before switching
    branch, `git status --short` must be empty; otherwise ask the user. Commit with plain `git`
    (`docs(<id>): <what>`). When done, switch back to the branch you started on. Pushing, merge
    requests and merging are the user's.
- Use `status: draft` in sheets you write or change (see Validating).
- When a sheet's `summary`, `aliases`, `terms`, dependencies or flows change, rebuild the generated
  parts with `node <base>/scripts/build-index.mjs` (`.github/skills/kb-index/SKILL.md`), and publish
  `AGENTS.md system-map.md` with the sheet.
- Shortcuts: `/kb-explore <project> [flow]`, `/kb-update [project]`, `/kb-review [branch|project]`,
  `/kb-ingest <reference folder>`, `/kb-doc <project>`, `/kb-index`.

## Conventions for everything you write here

- **A map, not a copy.** Write what the code does not say quickly (purpose, what a zone owns, who
  calls whom, rules that matter, traps) and point to what it says exactly (states, transitions,
  values, fields, parameters, counts): `path/`, key type, search term. A copy goes stale without
  anyone noticing.
- **For agents.** Terse lines, tables, fragments; no introduction, no prose for people.
- **Cite sources.** Every technical claim points to the code: a path, a type, a search term, a
  config key. A claim you cannot source goes to "Open questions".
- **Observed or inferred.** Mark what you deduce ("probably", "to confirm").
- **Names come from the code.** Class, method, job, property and topic names, in a sheet or an
  answer, are copied from the code you read in this session, never from a sheet: names change.
- **Comments are not evidence.** A comment, a README or a name states an intent. Before you claim
  what the code does, find the code that does it. A claim of safety (idempotent, thread-safe, safe
  across instances, transactional) names its mechanism: a lock, a version column, a unique
  constraint, a transaction boundary. Without one, it goes to "Pitfalls" or "Open questions".
- **No secrets.** For anything met in the code, configuration, SQL scripts, test data, logs or a
  database: never write a password, token, key, credentials in a URL, sensitive internal URL, real
  customer data or production configuration value in a sheet, a commit message or an answer, not
  even shortened or masked. Variable and key names are
  fine; their values are not. A secret committed in a project's code is listed in
  `projects/<id>/secrets.md`: the file and the key, never the value.
- **Last edit.** Each time you write or change a sheet, set `last_edit: <computer user> (<model>)`
  in its front matter: the user is the output of `whoami`, the model as for `author`. `author`
  stays the first writer.
- **Your model.** `author` and `last_edit` give the model's real name ("claude-opus-4.5") when you
  know it, never "auto"; otherwise write `unknown`. Do not ask the user.
- **Small files.** A sheet stays under ~400 lines; beyond that, split it by flow or module.
- **English** for every committed file, except in `docs/`: content, file and folder names, YAML keys, commit messages,
  branch names. Class names and terms from the code stay as they are, and so do the business terms
  `glossary.md` says to keep.
- **Relative links** between sheets (`../orders/overview.md`).
- **Templates** in `templates/`. Every sheet starts with their front matter.
- A sheet describes the project's reference branch, never a feature branch nor the local state of
  a clone (its current branch, its uncommitted changes).
