---
name: kb-review
description: Review knowledge-base sheets (a kb/ branch, a project's sheets, or every draft sheet), checking every claim against the code and fixing what is wrong directly. Use when the user asks to review or check the base, a project's sheets, a kb/ branch or a merge request.
---

Review: $ARGUMENTS

What to review:

- **A `kb/` branch** named by the user: what it changes from the default branch.
- **A project** (or sheets) named by the user: its sheets, whole.
- **Nothing named**: every sheet whose front matter says `status: draft`, whole.

Never `docs/`: those documents are for people and are not reviewed.

Do not trust the sheets: check them against the code. Another model than the one in `author` is
advised: if it is the same, or either is `unknown`, say so in one line and go on. If this
conversation wrote or changed the sheets, suggest a new conversation for the review.

## 1. Read the change

1. Check that the base has no uncommitted changes (`git status --short`); stop if it has.
2. For a branch, find the default branch and list the change: `git diff --stat <default>...<branch>`,
   then read `git diff <default>...<branch>` file by file. Otherwise read the sheets to review,
   one at a time.
3. For each project concerned, resolve its folder (MAINTAIN.md, Project locations) and check that the
   `commit_read` of the reviewed sheets exists there.

## 2. Check every claim

For each technical statement (in a branch, the added or changed lines), open the cited source at
`commit_read` (`git -C <path> show <commit_read>:<file>`) and classify any problem:

- **Wrong**: the code says otherwise.
- **No source**: no citation, or the cited file, class or method does not exist.
- **Unsupported**: the source exists but does not show what is claimed; an inference not marked as
  one; a claim resting only on a comment, a README or a name. Comments state intent: check what the
  code does. Test every claim of safety (idempotent, thread-safe, safe across instances, rollback)
  against the scenario it rules out, such as two instances or a retry, and look for its mechanism.
- **Missing**: something important in the code that the sheet leaves out (a zone, an entry point,
  where errors are handled, a dependency, a secret committed in the project's code and not listed in
  `projects/<id>/secrets.md`), or a project of `<root>` described as an external or unknown system.
- **Copy**: the sheet copies what the code says exactly (a list of states or transitions, values,
  counts, parameters, the order of calls) instead of pointing to where it is: it will go stale
  without anyone noticing.
- **Sensitive**: a secret, a configuration value, customer data, a sensitive internal URL.

Also check the form: front matter complete (`last_edit` included), template sections present (an
overview may leave out a section with nothing to say, except Purpose, Where to look and
Dependencies), English, relative links that resolve, files under ~400 lines, index and system map in
line with the sheets.

## 3. Fix directly

1. Fix each finding directly in the sheets:
   - A finding must be shown by the code before anything is changed.
   - Add a **Missing** item only if it deserves a line (`.github/skills/kb-update/SKILL.md`, What
     deserves a line). Do not lengthen a sheet for nothing.
   - For a **Sensitive** finding: remove the value (replace with a placeholder, or move to
     `projects/<id>/secrets.md` with file and key only) and tell the user that it stays in git
     history, so the secret must be changed.
   - Keep `status: draft` on every sheet. In each sheet you change, update `last_edit` to
     `<whoami> (<model>)`.
2. If you changed a summary, alias, term, dependency or flow, run
   `node <base>/scripts/build-index.mjs` (`/kb-index`).
3. If you changed any file, publish as MAINTAIN.md says (Writing to the base):
   `bash <base>/scripts/publish.sh "docs(<id>): review" <changed paths> AGENTS.md system-map.md` (or, for a `kb/` branch
   or when review branches are configured, commit on that branch and switch back).
4. Tell the user: what was wrong and fixed, how many claims were checked, what remains doubtful,
   and what publish answered. Remind them that "validate the sheets of `<project>`" marks them
   `status: reviewed`.
