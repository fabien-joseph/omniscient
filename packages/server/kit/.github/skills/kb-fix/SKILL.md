---
name: kb-fix
description: Fix knowledge-base sheets according to a review report in reviews/, checking each finding against the code first. Use when the user asks to fix, correct or apply a review, or to handle its findings.
---

Fix the sheets according to: $ARGUMENTS

The argument is a report in `reviews/`; with none, take the most recent one whose findings have an
empty Resolution, and say which. Follow MAINTAIN.md, above all its conventions.

A reviewer can be wrong too. Do not apply a finding blindly, and do not dismiss one either: the code
decides.

## 1. Check each finding

For each finding of the report, in order:

1. Open the sheet at the line given, and the code it concerns, at the sheet's `commit_read`
   (`git -C <path> show <commit_read>:<file>`).
2. Decide:
   - **The finding is right**: fix the sheet. Wrong → correct it with its source. No source or
     Unsupported → find the source in the code, or move the claim to "Open questions" or "Pitfalls".
     Missing → add it, with its source. Copy → replace the copied detail with where it is (path,
     key type, search term). Sensitive → remove the value, keep the name at most.
   - **The finding is wrong**: leave the sheet, and note why, with the code that shows it.

## 2. Record

1. Fill the Resolution column of each finding: `fixed`, or `disputed: <why, with the source>`.
2. If you re-read a sheet's code at a newer commit to fix it, update its `commit_read` and
   `read_date`; the sheet stays `status: draft`.
3. Rebuild the generated parts if a summary, alias, dependency or flow changed
   (`.github/skills/kb-index/SKILL.md`).
4. Commit as MAINTAIN.md says (Writing to the base: on the reviewed `kb/` branch when the report is
   about one), `docs(<id>): fix review findings`.

Tell the user, in a few lines: what you fixed, what you disputed and why, and that the next step is
theirs: read the fixes, then say "validate the sheets of <project>", or ask for another review.
