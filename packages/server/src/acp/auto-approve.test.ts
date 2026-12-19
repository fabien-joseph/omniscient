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
    ['pwd && git -C /x status --short --branch', ['git status']],
    [
      'git -C /x branch --show-current && git -C "/x y" status --short',
      ['git branch', 'git status'],
    ],
    ['git --no-pager -C /x log --oneline -3 -- src | head -5', ['git log']],
    ['git -C /x branch -a 2>&1; git -C /x remote -v >/dev/null', ['git branch', 'git remote']],
    ["git -C /x grep -n 'a > b; rm'".replace('>', '='), ['git grep']],
    [
      `for d in /x/*; do [ -d "$d" ] || continue; printf '\\n== %s ==\\n' "$(basename "$d")"; git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null || echo not-git; git -C "$d" remote get-url origin 2>/dev/null || true; done`,
      ['continue', 'printf', 'git rev-parse', 'git remote'],
    ],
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
    ["git -C /x status # it's\ngit -C /x push '", ['git status']],
    ["git -C /x status $'\\'; git push '", ['git status']],
    ["git -C /x status 'open", ['git status']],
    // Changes the repository.
    ['git -C /x branch new', ['git branch']],
    ['git -C /x branch -D old', ['git branch']],
    ['git -C /x remote add a b', ['git remote']],
    ['git -C /x push', ['git push']],
    ['git -C /x status && git -C /x push', ['git status']],
    ['git -C /x status; rm a', ['git status', 'rm']],
    ['touch a', ['touch']],
    ['ls > f', []],
  ])('asks for %s', (command, commands) => {
    expect(shell(command, commands)).toBeNull();
  });
});
