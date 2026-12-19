---
name: kb-review
description: Review knowledge-base sheets written by another agent (a kb/ branch, a project's sheets, or every draft sheet), checking every claim against the code, and write a review report. Use when the user asks to review or check the base, a project's sheets, a kb/ branch or a merge request.
---

Review: $ARGUMENTS

What to review:

- **A `kb/` branch** named by the user: what it changes from the default branch.
- **A project** (or sheets) named by the user: its sheets, whole.
- **Nothing named**: every sheet whose front matter says `status: draft`, whole.

You did not write these sheets and must not trust them. Check it against the code. This session should
run on another model than the one in the sheets' `author`: if it is the same, or either is "auto"
or unknown, tell the user before you start. If this conversation wrote or changed them, do not
review them: ask the user to open a new conversation for the review.

## 1. Read the change

1. Check that the base has no uncommitted changes (`git status --short`); stop if it has.
2. For a branch, find the default branch and list the change: `git diff --stat <default>...<branch>`,
   then read `git diff <default>...<branch>` file by file. Otherwise read the sheets to review,
   one at a time.
3. For each project concerned, resolve its folder (MAINTAIN.md, Project locations) and check that the
   `commit_read` of the changed sheets exists there.

## 2. Check every claim

For each technical statement (in a branch, the added or changed lines), open the cited source at `commit_read`
(`git -C <path> show <commit_read>:<file>`) and classify it:

- **Wrong**: the code says otherwise.
- **No source**: no citation, or the cited file, class or method does not exist.
- **Unsupported**: the source exists but does not show what is claimed; an inference not marked as
  one; a claim resting only on a comment, a README or a name. Comments state intent: check what the
  code does. Test every claim of safety (idempotent, thread-safe, safe across instances, rollback)
  against the scenario it rules out, such as two instances or a retry, and look for its mechanism.
- **Missing**: something important in the code that the sheet leaves out (a zone, an entry point,
  where errors are handled, a dependency, a secret committed in the project's code and not listed in
  `projects/<id>/secrets.md`), or a project of
  `<root>` described as an external or unknown system.
- **Copy**: the sheet copies what the code says exactly (a list of states or transitions, values,
  counts, parameters, the order of calls) instead of pointing to where it is: it will go stale
  without anyone noticing.
- **Sensitive**: a secret, a configuration value, customer data, a sensitive internal URL.

Also check the form: front matter complete, template sections present (an overview may leave out
a section with nothing to say, except Purpose, Where to look and Dependencies), English,
relative links that resolve, files under ~400 lines, index and system map in line with the sheets.

## 3. Report

1. Write `reviews/<name>.md`, where `<name>` is the branch with `/` replaced by `-`, or
   `<project or "drafts">-<yyyy-mm-dd>`:

   ```markdown
   ---
   scope: <branch, project or drafts>
   reviewed_commit: <short sha of the base>
   reviewer: agent (<your model's real name, or unknown>)
   date: <yyyy-mm-dd>
   verdict: to fix | acceptable
   ---

   # Review of <scope>

   ## Findings

   | #   | File:line | Kind | Finding | Evidence | Resolution |
   | --- | --------- | ---- | ------- | -------- | ---------- |

   ## Checked and correct

   Number of claims checked, and anything notable.
   ```

   `to fix` as soon as there is a Wrong or Sensitive finding. Leave Resolution empty: the writer
   fills it in when fixing.

2. Change nothing else. Commit the report (`docs: review <scope>`): on the reviewed branch for a
   branch (`git switch <branch>`, commit, then switch back), otherwise as MAINTAIN.md says (Writing
   to the base). Tell the user the verdict, the main findings, and the next steps: to have the
   findings fixed, say "fix the sheets according to reviews/<name>.md" in a new conversation;
   then, once satisfied, "validate the sheets of <project>".
