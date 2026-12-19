import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { initKnowledgeBase } from './init.js';
import { DEFAULT_KIT_DIR } from './kit.js';
import { KIT_VERSION } from './kit-version.js';
import { kitStatus, MANIFEST, mergeAgents, upgradeKnowledgeBase, UpgradeError } from './upgrade.js';

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

/** A base made by init from a copy of the kit, and that copy, to play a newer kit. */
function setup() {
  const home = mkdtempSync(path.join(tmpdir(), 'omniscient-upgrade-'));
  const kitDir = path.join(home, 'kit');
  cpSync(DEFAULT_KIT_DIR, kitDir, { recursive: true });
  const dir = path.join(home, 'kb');
  initKnowledgeBase(dir, { kitDir, env, home });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' });
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  const read = (rel: string) => readFileSync(path.join(dir, rel), 'utf8');
  const write = (rel: string, text: string) => {
    writeFileSync(path.join(dir, rel), text);
  };
  const writeKit = (rel: string, text: string) => {
    writeFileSync(path.join(kitDir, rel), text);
  };
  return { dir, kitDir, git, commit, read, write, writeKit };
}

const SKILL = '.github/skills/kb-explore/SKILL.md';

describe('upgradeKnowledgeBase', () => {
  it('says so when the kit files are up to date, and commits nothing', () => {
    const { dir, kitDir, git } = setup();
    expect(upgradeKnowledgeBase(dir, { kitDir, env })[0]).toBe(
      `The kit files are up to date (v${String(KIT_VERSION)}).`,
    );
    expect(git('log', '--format=%s').trim().split('\n')).toHaveLength(1);
  });

  it('replaces kit files, adds new ones, and commits', () => {
    const { dir, kitDir, git, read, writeKit } = setup();
    writeKit(SKILL, 'new explore');
    writeKit('templates/new.md', 'new template');
    const lines = upgradeKnowledgeBase(dir, { kitDir, env });
    expect(read(SKILL)).toBe('new explore');
    expect(read('templates/new.md')).toBe('new template');
    expect(lines).toContain(`updated  ${SKILL}`);
    expect(lines).toContain('added    templates/new.md');
    expect(git('log', '-1', '--format=%s').trim()).toBe('Update the Omniscient kit');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('keeps a kit file changed by hand, and keeps noticing it', () => {
    const { dir, kitDir, commit, read, write, writeKit } = setup();
    write(SKILL, 'my own explore');
    commit('mine');
    writeKit(SKILL, 'new explore');
    const lines = upgradeKnowledgeBase(dir, { kitDir, env });
    expect(read(SKILL)).toBe('my own explore');
    expect(lines.join('\n')).toContain(`kept     ${SKILL} (changed by hand`);
    writeKit(SKILL, 'newer explore');
    expect(upgradeKnowledgeBase(dir, { kitDir, env }).join('\n')).toContain('changed by hand');
  });

  it('never touches the content', () => {
    const { dir, kitDir, commit, read, write, writeKit } = setup();
    write('locations.yaml', 'root: /work\n');
    write('glossary.md', 'my terms');
    commit('content');
    writeKit('locations.yaml', 'root: ~/elsewhere\n');
    writeKit('glossary.md', 'kit terms');
    upgradeKnowledgeBase(dir, { kitDir, env });
    expect(read('locations.yaml')).toBe('root: /work\n');
    expect(read('glossary.md')).toBe('my terms');
  });

  it("merges AGENTS.md and .gitignore, keeping the base's own parts", () => {
    const { dir, kitDir, commit, read, write, writeKit } = setup();
    const index =
      '| Project | Aliases | Summary | Sheet |\n| ------- | ------- | ------- | ----- |\n| shipping | Shipping | Orders | projects/shipping/overview.md |';
    write(
      'AGENTS.md',
      read('AGENTS.md')
        .replace(/\| Project \| Aliases[^\n]*\n\| -+[^\n]*/, index)
        .trimEnd() + '\n\n- Commit on the default branch.\n',
    );
    write('.gitignore', `${read('.gitignore')}secrets/\n`);
    commit('base');
    const kitAgents = readFileSync(path.join(kitDir, 'AGENTS.md'), 'utf8');
    writeKit('AGENTS.md', kitAgents.replace('## Anything else', '## New rule\n\n## Anything else'));
    writeKit('gitignore', `${readFileSync(path.join(kitDir, 'gitignore'), 'utf8')}*.tmp\n`);
    upgradeKnowledgeBase(dir, { kitDir, env });
    const agents = read('AGENTS.md');
    expect(agents).toContain('## New rule');
    expect(agents).toContain('| shipping | Shipping | Orders |');
    expect(agents.trimEnd().endsWith('- Commit on the default branch.')).toBe(true);
    expect(read('.gitignore')).toContain('secrets/');
    expect(read('.gitignore')).toMatch(/# Added by an Omniscient kit upgrade\n\*\.tmp\n$/);
  });

  it('upgrades a base made by hand, without a manifest, taking its files as the kit', () => {
    const { dir, kitDir, commit, read, writeKit } = setup();
    rmSync(path.join(dir, '.omniscient'), { recursive: true });
    commit('no manifest');
    writeKit(SKILL, 'new explore');
    upgradeKnowledgeBase(dir, { kitDir, env });
    expect(read(SKILL)).toBe('new explore');
    expect(existsSync(path.join(dir, MANIFEST))).toBe(true);
  });

  it('never rolls a base back to an older kit', () => {
    const { dir, kitDir, git, read, writeKit } = setup();
    writeKit(SKILL, 'newer explore');
    upgradeKnowledgeBase(dir, { kitDir, env, version: KIT_VERSION + 1 });
    writeKit(SKILL, 'older explore');
    expect(() => upgradeKnowledgeBase(dir, { kitDir, env })).toThrow(
      `the base's kit (v${String(KIT_VERSION + 1)}) is newer than this Omniscient's`,
    );
    expect(read(SKILL)).toBe('newer explore');
    expect(git('status', '--porcelain')).toBe('');
  });

  it('tells how the base compares with this kit', () => {
    const { dir, kitDir } = setup();
    expect(kitStatus(dir)).toBe('current');
    expect(kitStatus(dir, KIT_VERSION + 1)).toBe('outdated');
    upgradeKnowledgeBase(dir, { kitDir, env, version: KIT_VERSION + 2 });
    expect(kitStatus(dir, KIT_VERSION + 1)).toBe('newer');
    rmSync(path.join(dir, '.omniscient'), { recursive: true });
    expect(kitStatus(dir)).toBe('unknown');
  });

  it('refuses a base with uncommitted changes, or a folder that is not a base', () => {
    const { dir, kitDir, write } = setup();
    write('projects/draft.md', 'wip');
    expect(() => upgradeKnowledgeBase(dir, { kitDir, env })).toThrow('uncommitted changes');
    const empty = mkdtempSync(path.join(tmpdir(), 'omniscient-upgrade-'));
    expect(() => upgradeKnowledgeBase(empty, { kitDir, env })).toThrow(UpgradeError);
  });
});

describe('mergeAgents', () => {
  it('needs the index markers in the base', () => {
    expect(mergeAgents('<!-- kb-index:start -->\n<!-- kb-index:end -->', 'no markers')).toBe(
      undefined,
    );
  });
});
