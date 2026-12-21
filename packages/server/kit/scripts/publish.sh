#!/usr/bin/env bash
# Stages, secret-scans, commits and pushes knowledge base changes on the default branch.
#
#   bash scripts/publish.sh [--replace-docs] "<commit message>" <path>...
#
# Paths are relative to the base (${KB_BASE:-<folder of the script>/..}).
# Only the given paths are staged and committed; other staged or modified files stay untouched.
# Added lines in *.md files outside any references/ folder are scanned for high-confidence
# secrets and personal data before committing and again across all unpushed commits before pushing.
# Documents for people (docs/) are only added, never changed nor deleted, without --replace-docs.
set -euo pipefail

usage() {
  echo 'Usage: bash scripts/publish.sh [--replace-docs] "<commit message>" <path>...' >&2
  exit 2
}

replace_docs=0
if [[ "${1:-}" == "--replace-docs" ]]; then
  replace_docs=1
  shift
fi

if [[ $# -lt 2 ]] || [[ -z "$1" ]]; then
  usage
fi

msg="$1"
shift

script_dir="$(cd "$(dirname "$0")" && pwd)"
base="${KB_BASE:-$script_dir/..}"
cd "$base"

# Nobody is there to answer a prompt.
export GIT_TERMINAL_PROMPT=0
if [[ -z "${GIT_SSH_COMMAND:-}" ]] && [[ -z "$(git config --get core.sshCommand 2>/dev/null || true)" ]]; then
  export GIT_SSH_COMMAND="ssh -o BatchMode=yes"
fi

# The added lines of a diff, as "file:line<TAB>text", for *.md files outside references/ (documents
# quote examples). The user's diff settings must not change the format, or nothing would be found.
added_lines() {
  git -c core.quotePath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false "$@" | awk '
    /^diff --git / { header = 1; file = ""; next }
    header && /^\+\+\+ / { file = substr($0, 5); sub(/^"?b\//, "", file); sub(/"?\t?$/, "", file); next }
    /^@@ / { header = 0; match($0, /\+[0-9]+/); line = substr($0, RSTART + 1, RLENGTH - 1) + 0; next }
    !header && /^\+/ {
      if (file ~ /\.md$/ && file !~ /(^|\/)references\//) print file ":" line "\t" substr($0, 2)
      line++
    }'
}

# High confidence only: a map legitimately talks about tokens, passwords and secrets.
tokens='-----BEGIN [A-Z ]*PRIVATE KEY'
tokens="$tokens|gh[posu]_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{10}|glpat-[A-Za-z0-9_-]{10}|xox[abpr]-[A-Za-z0-9]"
tokens="$tokens|(^|[^A-Za-z0-9])AKIA[A-Z0-9]{16}|(^|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20}|eyJ[A-Za-z0-9_-]+\.eyJ"
# scheme://user:password@, unless the password is a placeholder
tokens="$tokens|://[^[:space:]/:@]+:[^][:space:]/@<\${*][^[:space:]/@]*@"
# IBAN, then card number
tokens="$tokens|(^|[^A-Za-z0-9])[A-Z]{2}[0-9]{2}( ?[A-Z0-9]{4}){3,7}( ?[A-Z0-9]{1,4})?([^A-Za-z0-9]|$)"
tokens="$tokens|(^|[^A-Za-z0-9])[0-9]{4}([ -]?[0-9]{4}){3}([^A-Za-z0-9]|$)"

# A key followed by a literal value of 8 characters or more, one of them a digit ("token: JwtFilter" is fine).
key="(password|passwd|pwd|secret|token|api[_-]?key)[\"']?[[:space:]]*[:=][[:space:]]*[\"']?"
first="[^][:space:]\"'\`<>,;|(){}\$*:=]"
char="[^][:space:]\"'\`<>,;|(){}]"
keys="bearer[[:space:]]+[a-z0-9._~+/-]{0,40}[0-9][a-z0-9._~+/-]{12}|$key[0-9]$char{7}"
for n in 0 1 2 3 4 5 6; do
  keys="$keys|$key$first$char{$n,}[0-9]$char{$((6 - n)),}"
done

email='[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,}'

# grep, where finding nothing is fine but failing is not: a broken check must never let a push through.
find_lines() {
  LC_ALL=C grep -a "$@" || [[ $? -eq 1 ]]
}

# bash ignores `set -e` in $(...): each failure is passed on by hand.
# Prints file:line for what looks like a secret or personal data, never the text itself.
scan() {
  local lines
  lines="$(added_lines "$@")" || return 1
  {
    printf '%s\n' "$lines" | find_lines -E -e "$tokens" || exit 1
    printf '%s\n' "$lines" | find_lines -iE -e "$keys" || exit 1
    # Clone URLs (git@host) and documentation domains are not people.
    printf '%s\n' "$lines" |
      LC_ALL=C sed -E -e 's/(^|[^A-Za-z0-9._%+-])git@/\1/g' -e 's/@([A-Za-z0-9-]+\.)*example\.(com|org|net)//g' |
      find_lines -iE -e "$email" || exit 1
  } | cut -f1 | sort -u
}

git add -A -- "$@"

if [[ "$replace_docs" -eq 0 ]]; then
  changed="$(git -c core.quotePath=false diff --cached --name-only --no-renames --diff-filter=a -- "$@" |
    awk '/^docs\// && $0 != "docs/README.md"')" || exit 1
  if [[ -n "$changed" ]]; then
    git reset -q -- "$@"
    echo "Nothing committed: these documents exist already. Restore them (git restore <file>) and write a new version (<name>-v<N>), unless the user explicitly asked to replace them (--replace-docs):" >&2
    echo "$changed" >&2
    exit 1
  fi
fi

# Scan 1: staged additions for the given paths only.
hits="$(scan diff --cached -U0 --no-color --no-ext-diff --no-textconv -- "$@")"
if [[ -n "$hits" ]]; then
  git reset -q -- "$@"
  echo "Nothing committed: possible secret or personal data. Replace it with a placeholder, or write only the file and the key:" >&2
  echo "$hits" >&2
  exit 1
fi

committed=0
if ! git diff --cached --quiet -- "$@"; then
  git commit -q -m "$msg" -- "$@"
  committed=1
fi

if ! git remote get-url origin >/dev/null 2>&1; then
  if [[ "$committed" -eq 0 ]]; then
    echo "Nothing to publish."
  else
    echo "Committed. Not pushed: the base has no remote 'origin'."
  fi
  exit 0
fi

default_ref="$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
if [[ -n "$default_ref" ]]; then
  default="${default_ref#origin/}"
else
  default="main"
fi

branch="$(git branch --show-current 2>/dev/null || true)"
if [[ "$branch" != "$default" ]]; then
  echo "Committed, not pushed: the base is on '${branch:-detached HEAD}', not on '$default'." >&2
  exit 1
fi

if ! git fetch -q origin "$default" >/dev/null 2>&1; then
  echo "Committed, not pushed: origin cannot be reached, or has no '$default' branch yet." >&2
  exit 1
fi

ahead="$(git rev-list --count "origin/$default..HEAD" 2>/dev/null || echo 0)"
if [[ "$committed" -eq 0 ]] && [[ "$ahead" -eq 0 ]]; then
  echo "Nothing to publish."
  exit 0
fi

# Scan 2: all commits about to be pushed (catches hand-made commits too).
hits="$(scan log -p -U0 --no-color --no-ext-diff --no-textconv --format= "origin/$default..HEAD")"
if [[ -n "$hits" ]]; then
  echo "Committed, not pushed: possible secret or personal data in the commits to push:" >&2
  echo "$hits" >&2
  exit 1
fi

if ! git rebase -q --autostash "origin/$default" >/dev/null 2>&1; then
  git rebase --abort >/dev/null 2>&1 || true
  echo "Committed, not pushed: the same lines changed on origin. Run git pull --rebase, resolve (rebuild generated parts with node scripts/build-index.mjs), then run this again." >&2
  exit 1
fi

if ! git push -q origin "HEAD:$default" >/dev/null 2>&1; then
  echo "Committed, not pushed: origin refused (protected branch?)." >&2
  exit 1
fi

echo "Committed and pushed to $default."
