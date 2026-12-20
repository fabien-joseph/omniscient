import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { autoApproval } from './auto-approve.js';

const base = mkdtempSync(path.join(tmpdir(), 'auto-approve-'));
const dev = path.join(base, 'dev');
mkdirSync(path.join(dev, 'app'), { recursive: true });
mkdirSync(path.join(base, 'dev2'));
symlinkSync(path.join(base, 'dev2'), path.join(dev, 'link'));
const kb = path.join(base, 'kb');
mkdirSync(path.join(kb, 'projects', 'app', 'flows'), { recursive: true });
mkdirSync(path.join(base, 'kb2', 'projects'), { recursive: true });
symlinkSync(path.join(base, 'kb2'), path.join(kb, 'projects', 'link'));

type ToolCall = RequestPermissionRequest['toolCall'];

function request(toolCall: Partial<ToolCall>, readOnly = false): RequestPermissionRequest {
  return {
    sessionId: 's',
    toolCall: { toolCallId: 'c', ...toolCall },
    options: [
      { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'no', name: 'Deny', kind: 'reject_once' },
    ],
    ...(readOnly ? { _meta: { 'github.com/copilot': { readOnly: true } } } : {}),
  };
}

const paths = (list: string, trusted = [dev]) =>
  autoApproval(
    request({
      title: 'Access paths outside trusted directories',
      kind: 'read',
      rawInput: { path: list },
    }),
    trusted,
  );

const shell = (command: string, commands: string[]) =>
  autoApproval(request({ title: command, kind: 'execute', rawInput: { command, commands } }), []);

describe('autoApproval: paths', () => {
  it.each([
    dev,
    `${dev}/app`,
    `${dev}/*`,
    `${dev}/app/not/there`,
    `${dev}/app/../app`,
    `${dev}/app, log, branch`,
  ])('allows %s', (list) => {
    expect(paths(list)).toBe('once');
  });

  it.each([
    base,
    '/etc',
    `${dev}2`,
    `${dev}/../dev2`,
    `${dev}/link`,
    `${dev}/link/file`,
    `${dev}/*/../../dev2`,
    `${dev}/app, /etc`,
    `${dev}/app, ../../x`,
    `${dev}/$X`,
    '~/.ssh',
    '~root/x',
    'log',
    '',
  ])('asks for %s', (list) => {
    expect(paths(list)).toBeNull();
  });

  it('expands ~', () => {
    expect(paths('~/some-project/a', [path.join(homedir(), 'some-project')])).toBe('once');
  });

  it('trusts nothing when no directory was added', () => {
    expect(paths(dev, [])).toBeNull();
  });
});

describe('autoApproval: commands', () => {
  it('allows what Copilot marks read-only, with the "once" option only', () => {
    const ls = request({ title: 'ls', kind: 'execute', rawInput: { command: 'ls' } }, true);
    expect(autoApproval(ls, [])).toBe('once');
    ls.options = ls.options.filter((o) => o.kind !== 'allow_once');
    expect(autoApproval(ls, [])).toBeNull();
  });

  it('asks for a file change, even in an added directory or marked read-only', () => {
    const edit = {
      title: 'Create file',
      kind: 'edit',
      rawInput: { fileName: `${dev}/a` },
    } as const;
    expect(autoApproval(request(edit, true), [dev])).toBeNull();
  });

  it.each([
    ['whoami', ['whoami']],
    ['pwd && git -C /x status --short --branch', ['git status']],
    [
      'git -C /x branch --show-current && git -C "/x y" status --short',
      ['git branch', 'git status'],
    ],
    [
      'git -C /x status --short --branch && git -C /x config user.name && git -C /x config user.email',
      ['git status', 'git config'],
    ],
    ['git -C /x config --global --get user.name', ['git config']],
    ['git -C /x tag; git -C /x stash list; git -C /x worktree list', ['git tag', 'git stash']],
    [
      `printf '%s\\n' '--- candidate paths ---'; for p in /x/smart-home /x/muscu-app; do if test -e "$p"; then printf '\\n%s\\n' "$p"; ls -la "$p" | head -20; if git -C "$p" rev-parse --show-toplevel >/dev/null 2>&1; then git -C "$p" remote get-url origin 2>/dev/null || true; git -C "$p" branch --show-current; git -C "$p" status --short; fi; fi; done; printf '\\n--- clones ---\\n'; find /x -maxdepth 3 -name .git -prune -print 2>/dev/null | head -40`,
      ['printf', 'test', 'git rev-parse', 'git remote', 'git branch', 'git status', 'ls'],
    ],
    [
      'for d in /x/*; do find "$d" -maxdepth 2 -type f -name "*.js" | sort -u | uniq -c; git -C "$d" log -1; done',
      ['find', 'sort', 'uniq', 'git log'],
    ],
    ["git -C /x status; sed -n '1,$p' /x/a; rg -n b /x", ['git status', 'sed', 'rg']],
    [
      `git -C /x ls-files | cut -d/ -f1-3 | sort | uniq -c | sort -rn | head -40; printf '\\n--- root files ---\\n'; git -C /x ls-files | awk 'index($0,"/")==0' | head -60`,
      ['git ls-files', 'printf', 'awk'],
    ],
    [
      `git -C /x ls-files a | awk -F/ 'NF>=5 {print $5}' | sort -u; printf '\\nOther clones:\\n'; find /x -maxdepth 4 -name .git -prune -print | sed 's#/.git##'`,
      ['git ls-files', 'awk', 'printf', 'sed'],
    ],
    [
      `printf '\\nremote-head='; git -C /x symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true; git -C /x rev-parse --short main`,
      ['printf', 'git symbolic-ref', 'git rev-parse'],
    ],
    ["git -C /x grep -n 'a > b; `rm`'", ['git grep']],
    ['git --no-pager -C /x log --oneline -3 -- src | head -5', ['git log']],
    ['git -C /x branch -a 2>&1; git -C /x remote -v >/dev/null', ['git branch', 'git remote']],
    ["git -C /x grep -n 'a > b; rm'".replace('>', '='), ['git grep']],
    [
      `for d in /x/*; do [ -d "$d" ] || continue; printf '\\n== %s ==\\n' "$(basename "$d")"; git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null || echo not-git; git -C "$d" remote get-url origin 2>/dev/null || true; done`,
      ['continue', 'printf', 'git rev-parse', 'git remote'],
    ],
    ['git status --short && git -C /x rev-parse --verify c95071e^{commit}', ['git rev-parse']],
    [
      'for d in /x/*; do if git -C "$d" rev-parse HEAD >/dev/null 2>&1; then git -C "$d" ls-files | head -40; fi; done',
      ['git rev-parse', 'git ls-files'],
    ],
  ])('allows %s', (command, commands) => {
    expect(shell(command, commands)).toBe('once');
  });

  it.each([
    // Writes a file.
    ['git -C /x status --short; echo a > /tmp/f', ['git status']],
    ['git -C /x status >> f', ['git status']],
    ['git -C /x status 2>/dev/nullx', ['git status']],
    ['git -C /x log -1 --output=/tmp/f', ['git log']],
    ['git -C /x log -1 --outp /tmp/f', ['git log']],
    ['git -C /x log -1 "--output=/tmp/f"', ['git log']],
    ['git -C /x log {--output=/tmp/f,-1}', ['git log']],
    // Runs something else.
    ['git -C /x -c alias.status="!id" status', ['git status']],
    ['git --exec-path=/tmp status', ['git status']],
    ['git -C $d status', ['git status']],
    ['git -C /x log $o', ['git log']],
    ['git -C /x log "$o"', ['git log']],
    ['git -C /x diff --ext-diff', ['git diff']],
    ['git -C /x grep -nOless a', ['git grep']],
    ['GIT_EXTERNAL_DIFF=/tmp/a git -C /x diff', ['git diff']],
    ['export GIT_EXTERNAL_DIFF=/tmp/a; git -C /x diff', ['git diff']],
    ['echo status | xargs git -C /x', ['git status']],
    ['echo $(git -C /x push)', ['git status']],
    ['echo `git -C /x push`', ['git status']],
    ['echo ${a@P}; git -C /x status', ['git status']],
    ['git -C /x show HEAD {--output=/x/f,a}', ['git show']],
    ['git -C /x show {a}{--output=/x/f,a}', ['git show']],
    ["git -C /x status # it's\ngit -C /x push '", ['git status']],
    ["git -C /x status $'\\'; git push '", ['git status']],
    ["git -C /x status 'open", ['git status']],
    // Changes the repository.
    ['git -C /x branch new', ['git branch']],
    ['git -C /x branch -D old', ['git branch']],
    ['git -C /x remote add a b', ['git remote']],
    ['git -C /x config user.name Someone', ['git config']],
    ['git -C /x config "user.name Someone"', ['git config']],
    ['git -C /x config --unset user.name', ['git config']],
    ['git -C /x config --edit', ['git config']],
    ['git -C /x config edit', ['git config']],
    ['git -C /x tag v1', ['git tag']],
    ['git -C /x stash', ['git stash']],
    ['git -C /x worktree add ../y', ['git worktree']],
    ['git -C /x cat-file --filters HEAD:a', ['git cat-file']],
    ['git -C /x status; find /x -name a -delete', ['git status', 'find']],
    ['git -C /x status; find /x -exec rm {} +', ['git status', 'find']],
    ['for a in -delete; do find /x "$a"; done', ['find']],
    ['for a in {-delete,-print}; do find /x "$a"; done', ['find']],
    ['printf -v a %s -delete; find /x "$a"', ['printf', 'find']],
    ['find /x $a', ['find']],
    ['sort -uo /x/a /x/b', ['sort']],
    ['sort --output=/x/a /x/b', ['sort']],
    ['uniq /x/a /x/b', ['uniq']],
    ["sed -i 's/a/b/' /x/a", ['sed']],
    ["sed -n '1w /x/b' /x/a", ['sed']],
    ['rg --pre /x/run b', ['rg']],
    ['ls /x | xargs rm', ['ls', 'xargs']],
    ['git -C /x symbolic-ref HEAD refs/heads/a', ['git symbolic-ref']],
    ['git -C /x symbolic-ref -d HEAD', ['git symbolic-ref']],
    [`awk '{print > "/x/b"}' /x/a`, ['awk']],
    [`awk '{print | "sh"}' /x/a`, ['awk']],
    [`awk 'BEGIN {system("rm a")}'`, ['awk']],
    ['awk -f /x/run.awk /x/a', ['awk']],
    ['awk -i inplace 1 /x/a', ['awk']],
    ['awk "{print $x}" /x/a', ['awk']],
    ["sed 's/a/b/w /x/b' /x/a", ['sed']],
    ["sed 's/a/b/e' /x/a", ['sed']],
    ["sed 's/a/b/' -i /x/a", ['sed']],
    ['ls "$(rm a)"', ['ls']],
    ['cat <(rm a)', ['cat']],
    ['git -C /x push', ['git push']],
    ['git -C /x status && git -C /x push', ['git status']],
    ['git -C /x status; rm a', ['git status', 'rm']],
    ['whoami --version', ['whoami']],
    ['bash scripts/publish.sh "docs: update" projects/orders', ['bash']],
    ['touch a', ['touch']],
    ['ls > f', []],
  ])('asks for %s', (command, commands) => {
    expect(shell(command, commands)).toBeNull();
  });
});

describe('autoApproval: knowledge sheets', () => {
  const edit = (
    title: string,
    fileName: unknown,
    {
      locations = typeof fileName === 'string' ? [{ path: fileName }] : undefined,
      trusted = [] as string[],
      configured = true,
    } = {},
  ) =>
    autoApproval(
      request({
        title,
        kind: 'edit',
        rawInput: fileName === undefined ? {} : { fileName },
        ...(locations === undefined ? {} : { locations }),
      }),
      trusted,
      configured ? kb : undefined,
    );

  it.each([
    ['Create file', 'projects/app/overview.md'],
    ['Update file', 'projects/app/overview.md'],
    ['Create file', 'projects/app/flows/x.md'],
    ['Update file', 'projects/app/flows/x.md'],
    ['Create file', 'system-map.md'],
    ['Update file', 'system-map.md'],
    ['Create file', 'glossary.md'],
    ['Update file', 'glossary.md'],
  ])('allows %s %s', (title, relative) => {
    expect(edit(title, path.join(kb, relative))).toBe('once');
  });

  it.each([
    ['Delete file', path.join(kb, 'projects/app/overview.md')],
    ['Move and update file', path.join(kb, 'projects/app/overview.md')],
    ['Update file', path.join(kb, 'AGENTS.md')],
    ['Update file', path.join(kb, 'MAINTAIN.md')],
    ['Update file', path.join(kb, 'projects/app/AGENTS.md')],
    ['Update file', path.join(kb, 'projects/app/agents.md')],
    ['Update file', path.join(kb, 'projects/app/x.instructions.md')],
    ['Update file', path.join(kb, '.github/skills/a/SKILL.md')],
    ['Update file', path.join(kb, 'projects/.hidden/a.md')],
    ['Update file', path.join(kb, 'references/a.md')],
    ['Update file', path.join(kb, 'projects/app/run.sh')],
    ['Update file', `${kb}/projects/../AGENTS.md`],
    ['Update file', path.join(base, 'kb2/projects/a.md')],
    ['Update file', path.join(kb, 'projects/link/a.md')],
    ['Update file', 'projects/app/overview.md'],
    ['Update file', undefined],
  ])('asks for %s %s', (title, fileName) => {
    expect(edit(title, fileName)).toBeNull();
  });

  it('asks for a sheet in another directory, even when trusted', () => {
    expect(edit('Update file', path.join(dev, 'projects/app/a.md'), { trusted: [dev] })).toBeNull();
  });

  it('asks when a location differs from fileName', () => {
    expect(
      edit('Update file', path.join(kb, 'projects/app/overview.md'), {
        locations: [{ path: path.join(kb, 'AGENTS.md') }],
      }),
    ).toBeNull();
  });

  it('asks when no knowledge directory is configured', () => {
    expect(
      edit('Update file', path.join(kb, 'projects/app/overview.md'), {
        configured: false,
      }),
    ).toBeNull();
  });
});
