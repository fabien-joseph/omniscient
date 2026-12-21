import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkMap,
  findClone,
  MAX_LISTED_COMMITS,
  mentionedMaps,
  MIN_CHANGED_SOURCE_FILES,
  readMaps,
} from './freshness.js';
import type { ProjectMap } from './freshness.js';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function removeFiles(root: string, paths: readonly string[]): void {
  for (const rel of paths) {
    rmSync(path.join(root, rel), { recursive: true, force: true });
  }
}

function initRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  writeFiles(dir, files);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitAll(dir: string, message: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

function setupWorkspace(locations = 'root: ~/dev\n') {
  const home = makeTempDir('omniscient-freshness-');
  const base = path.join(home, 'kb');
  const dev = path.join(home, 'dev');
  mkdirSync(path.join(base, 'projects'), { recursive: true });
  mkdirSync(dev, { recursive: true });
  writeFileSync(path.join(base, 'locations.yaml'), locations);
  return { home, base, dev };
}

function writeMap(
  base: string,
  id: string,
  front: Record<string, string>,
  body: string,
  flows: Record<string, string> = {},
): ProjectMap {
  const lines = ['---'];
  for (const [key, value] of Object.entries(front)) {
    lines.push(`${key}: ${value}`);
  }
  lines.push('---', '', body);
  const projectDir = path.join(base, 'projects', id);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, 'overview.md'), lines.join('\n'));
  for (const [name, content] of Object.entries(flows)) {
    writeFiles(projectDir, { [`flows/${name}`]: content });
  }
  const map = readMaps(base).find((entry) => entry.id === id);
  if (!map) throw new Error(`failed to read map ${id}`);
  return map;
}

describe('readMaps', () => {
  it('reads sorted maps, strips comments and quotes, and collects anchors without comments', () => {
    const { base } = setupWorkspace();
    writeMap(
      base,
      'zeta',
      {
        aliases: '[Zeta App, "Zeta Service"] # display names',
        reference_branch: 'develop # non-default',
        commit_read: '"abc1234" # last read',
        repo: "'git@github.com:org/zeta.git' # origin",
      },
      [
        '<!-- ignore `commentedAnchor` -->',
        'See `src/index.ts` and `computeTotal()` and `src/index.ts`.',
      ].join('\n'),
      {
        'checkout.md': '---\ntitle: Checkout\n---\n<!-- `hiddenFlow` -->\nCalls `chargeCard()`.',
      },
    );
    writeMap(base, 'alpha', { commit_read: 'deadbeef' }, 'Uses `alpha/main.ts`.');

    // Folders without overview.md or front matter are skipped.
    mkdirSync(path.join(base, 'projects', 'empty'), { recursive: true });
    writeFiles(base, { 'projects/no-front/overview.md': '# Just a title\nNo front matter.\n' });

    const maps = readMaps(base);
    expect(maps.map((m) => m.id)).toEqual(['alpha', 'zeta']);
    expect(maps[0]).toMatchObject({
      id: 'alpha',
      title: 'alpha',
      names: ['alpha'],
      branch: 'main',
      commitRead: 'deadbeef',
      repo: '',
      anchors: ['alpha/main.ts'],
    });
    expect(maps[1]).toMatchObject({
      id: 'zeta',
      title: 'Zeta App',
      names: ['zeta', 'Zeta App', 'Zeta Service'],
      branch: 'develop',
      commitRead: 'abc1234',
      repo: 'git@github.com:org/zeta.git',
      anchors: ['src/index.ts', 'computeTotal()', 'chargeCard()'],
    });
    expect(maps[1]?.sheet).toBe(path.join(base, 'projects', 'zeta', 'overview.md'));
  });
});

describe('aliases that are common words', () => {
  it('ignores one word of the id when another map uses it, and keeps a distinctive one', () => {
    const { base } = setupWorkspace();
    writeMap(base, 'ecom-payment', { aliases: '[Payment, Checkout]' }, 'Takes the money.');
    writeMap(base, 'muscu-app', { aliases: '[Muscu]' }, 'Workouts.');
    writeMap(base, 'orders', {}, 'Waits for the payment, see `muscu-app`.');
    const maps = readMaps(base);
    expect(mentionedMaps('a customer payment is missing', maps)).toEqual([]);
    expect(mentionedMaps('the checkout fails', maps).map((m) => m.id)).toEqual(['ecom-payment']);
    expect(mentionedMaps('in ecom-payment', maps).map((m) => m.id)).toEqual(['ecom-payment']);
    expect(mentionedMaps('what is new in muscu?', maps).map((m) => m.id)).toEqual(['muscu-app']);
  });
});

describe('mentionedMaps', () => {
  const { base } = setupWorkspace();
  const maps: ProjectMap[] = [
    {
      id: 'muscu-app',
      title: 'muscu-app',
      names: ['muscu-app', 'Muscu_App'],
      sheet: path.join(base, 'muscu.md'),
      branch: 'main',
      commitRead: '',
      repo: '',
      anchors: [],
    },
    {
      id: 'orders',
      title: 'orders',
      names: ['orders', 'x'],
      sheet: path.join(base, 'orders.md'),
      branch: 'main',
      commitRead: '',
      repo: '',
      anchors: [],
    },
    {
      id: 'café',
      title: 'café',
      names: ['café', 'c++'],
      sheet: path.join(base, 'cafe.md'),
      branch: 'main',
      commitRead: '',
      repo: '',
      anchors: [],
    },
  ];

  it('matches hyphen, space and underscore separators case-insensitively', () => {
    expect(mentionedMaps('check muscu-app', maps).map((m) => m.id)).toEqual(['muscu-app']);
    expect(mentionedMaps('check muscu app', maps).map((m) => m.id)).toEqual(['muscu-app']);
    expect(mentionedMaps('check Muscu_App!', maps).map((m) => m.id)).toEqual(['muscu-app']);
    expect(mentionedMaps('check muscuapp', maps).map((m) => m.id)).toEqual(['muscu-app']);
  });

  it('respects word boundaries including hyphens, underscores and Unicode letters', () => {
    expect(mentionedMaps('look at orders-api', maps)).toEqual([]);
    expect(mentionedMaps('look at my_orders', maps)).toEqual([]);
    expect(mentionedMaps('look at orders.', maps).map((m) => m.id)).toEqual(['orders']);
    expect(mentionedMaps('le café est prêt', maps).map((m) => m.id)).toEqual(['café']);
    expect(mentionedMaps('les cafés sont prêts', maps)).toEqual([]);
    expect(mentionedMaps('décafé', maps)).toEqual([]);
  });

  it('ignores names shorter than 2 characters and escapes regex characters', () => {
    expect(mentionedMaps('a single x here', maps)).toEqual([]);
    expect(mentionedMaps('written in c++ today', maps).map((m) => m.id)).toEqual(['café']);
  });
});

describe('findClone', () => {
  it('prefers locations.local.yaml, then locations.yaml, then <root>/<id>, then repo path', () => {
    const { home, base, dev } = setupWorkspace(
      'root: ~/dev\nprojects:\n  app:\n    path: "${root}/from-yaml"\n',
    );
    const fromLocal = path.join(home, 'local-app');
    const fromYaml = path.join(dev, 'from-yaml');
    const fromId = path.join(dev, 'app');
    const fromRepo = path.join(dev, 'org', 'app-repo');

    initRepo(fromLocal, { 'a.ts': '1' });
    initRepo(fromYaml, { 'a.ts': '1' });
    initRepo(fromId, { 'a.ts': '1' });
    initRepo(fromRepo, { 'a.ts': '1' });

    const map: ProjectMap = {
      id: 'app',
      title: 'app',
      names: ['app'],
      sheet: path.join(base, 'projects', 'app', 'overview.md'),
      branch: 'main',
      commitRead: '',
      repo: 'https://github.com/org/app-repo.git',
      anchors: [],
    };

    // Without locations.local.yaml, locations.yaml wins.
    expect(findClone(map, base, home)).toBe(fromYaml);

    // locations.local.yaml overrides locations.yaml (and expands ${HOME}).
    writeFileSync(
      path.join(base, 'locations.local.yaml'),
      'projects:\n  # comment\n  app:\n    path: "${HOME}/local-app" # override\n',
    );
    expect(findClone(map, base, home)).toBe(fromLocal);

    // A non-git directory in locations.local.yaml is skipped.
    const notGit = path.join(home, 'not-a-git-repo');
    mkdirSync(notGit, { recursive: true });
    writeFileSync(
      path.join(base, 'locations.local.yaml'),
      `projects:\n  app:\n    path: ${notGit}\n`,
    );
    expect(findClone(map, base, home)).toBe(fromYaml);

    // Remove locations.yaml override -> <root>/<id> wins.
    writeFileSync(path.join(base, 'locations.yaml'), 'root: ~/dev\n');
    writeFileSync(path.join(base, 'locations.local.yaml'), '# empty\n');
    expect(findClone(map, base, home)).toBe(fromId);

    // Remove <root>/<id> -> <root>/<repo path> wins for both HTTPS and SSH URLs.
    rmSync(fromId, { recursive: true, force: true });
    expect(findClone(map, base, home)).toBe(fromRepo);
    expect(findClone({ ...map, repo: 'git@github.com:org/app-repo.git' }, base, home)).toBe(
      fromRepo,
    );
  });

  it('rejects repo paths containing .. segments', () => {
    const { home, base } = setupWorkspace('root: ~/dev\n');
    const escaped = path.join(home, 'evil');
    initRepo(escaped, { 'a.ts': '1' });

    const map: ProjectMap = {
      id: 'missing',
      title: 'missing',
      names: ['missing'],
      sheet: path.join(base, 'projects', 'missing', 'overview.md'),
      branch: 'main',
      commitRead: '',
      repo: 'https://github.com/org/../../evil.git',
      anchors: [],
    };
    expect(findClone(map, base, home)).toBeUndefined();
    expect(findClone({ ...map, repo: 'git@host:../evil.git' }, base, home)).toBeUndefined();
  });
});

describe('checkMap', () => {
  it('sees unpulled origin commits without touching HEAD, branch or tree', async () => {
    const { home, base, dev } = setupWorkspace();
    const originDir = path.join(home, 'origin.git');
    mkdirSync(originDir, { recursive: true });
    git(originDir, 'init', '--bare', '-b', 'main');

    const userClone = path.join(dev, 'orders');
    git(home, 'clone', originDir, userClone);
    writeFiles(userClone, {
      'src/orders.ts': 'export function createOrder() { return 1; }\n',
    });
    git(userClone, 'add', '.');
    git(userClone, 'commit', '-m', 'init');
    git(userClone, 'push', '-u', 'origin', 'main');
    const initialSha = git(userClone, 'rev-parse', 'HEAD');

    // User switches to a feature branch with uncommitted changes and deletes cited file there.
    git(userClone, 'checkout', '-b', 'feat/wip');
    removeFiles(userClone, ['src/orders.ts']);
    writeFiles(userClone, { 'src/wip.ts': 'export const wip = true;\n' });
    const featureHead = git(userClone, 'rev-parse', 'HEAD');
    const featureStatusBefore = git(userClone, 'status', '--short');

    // Another clone pushes a commit removing src/orders.ts on origin/main.
    const otherClone = path.join(home, 'other');
    git(home, 'clone', originDir, otherClone);
    removeFiles(otherClone, ['src/orders.ts']);
    writeFiles(otherClone, { 'src/new-orders.ts': 'export const v2 = true;\n' });
    const pushedSha = commitAll(otherClone, 'rename orders');
    git(otherClone, 'push', 'origin', 'main');

    const map = writeMap(
      base,
      'orders',
      { commit_read: initialSha },
      'Orders live in `src/orders.ts`.',
    );

    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.fetched).toBe(true);
    expect(status.ref).toBe('origin/main');
    expect(status.target).toBe(pushedSha);
    expect(status.changedFiles).toBe(2);
    expect(status.reasons).toEqual(['cited path gone: src/orders.ts']);

    // User's branch, HEAD, local main, and working tree are untouched.
    expect(git(userClone, 'branch', '--show-current')).toBe('feat/wip');
    expect(git(userClone, 'rev-parse', 'HEAD')).toBe(featureHead);
    expect(git(userClone, 'rev-parse', 'refs/heads/main')).toBe(initialSha);
    expect(git(userClone, 'status', '--short')).toBe(featureStatusBefore);
    expect(readFileSync(path.join(userClone, 'src/wip.ts'), 'utf8')).toContain('wip = true');
  });

  it('stays current when a feature branch changes and main does not', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'orders');
    const initialSha = initRepo(repo, { 'src/orders.ts': 'export const ok = true;\n' });
    git(repo, 'checkout', '-b', 'feat/big-refactor');
    removeFiles(repo, ['src/orders.ts']);
    commitAll(repo, 'break feature branch');

    const map = writeMap(base, 'orders', { commit_read: initialSha }, 'See `src/orders.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status).toMatchObject({
      state: 'current',
      reasons: [],
      ref: 'main',
      target: initialSha,
      changedFiles: 0,
      fetched: true,
    });
  });

  it('reports current for small, docs-only and test-only changes', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'app');
    const initialSha = initRepo(repo, {
      'src/app.ts': 'export function runApp() { return 1; }\n',
      'README.md': '# App\n',
    });

    writeFiles(repo, {
      'src/app.ts': 'export function runApp() { return 2; }\n',
      'README.md': '# App v2\n',
      'docs/guide.md': 'Guide\n',
      'src/app.test.ts': 'test("ok", () => {});\n',
      'tests/integration.ts': 'export const t = 1;\n',
      '__tests__/unit.ts': 'export const u = 1;\n',
      'e2e/smoke.ts': 'export const e = 1;\n',
      'package-lock.json': '{}',
      '.github/workflows/ci.yml': 'name: ci\n',
      'assets/logo.png': 'png',
    });
    const nextSha = commitAll(repo, 'small change plus docs and tests');

    const map = writeMap(
      base,
      'app',
      { commit_read: initialSha },
      'See `src/app.ts` and `runApp()`.',
    );
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status).toMatchObject({
      state: 'current',
      reasons: [],
      target: nextSha,
      changedFiles: 10,
      fetched: true,
    });
  });

  it('detects gone cited paths with ./, /, :line, #anchor and summarizes past 5', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'paths');
    const files: Record<string, string> = {};
    for (let i = 1; i <= 7; i += 1)
      files[`src/f${String(i)}.ts`] = `export const v${String(i)} = ${String(i)};\n`;
    files['root.ts'] = 'export const r = 1;\n';
    const initialSha = initRepo(repo, files);

    removeFiles(repo, Object.keys(files));
    writeFiles(repo, { 'src/other.ts': 'export const x = 1;\n' });
    commitAll(repo, 'remove cited files');

    const map = writeMap(
      base,
      'paths',
      { commit_read: initialSha },
      [
        '`./src/f1.ts:12`',
        '`src/f2.ts#top`',
        '`src/f3.ts/`',
        '`src/f4.ts`',
        '`src/f5.ts`',
        '`src/f6.ts`',
        '`root.ts`',
      ].join(' '),
    );

    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.reasons).toEqual([
      'cited path gone: src/f1.ts, src/f2.ts, src/f3.ts, src/f4.ts, src/f5.ts and 2 more',
    ]);
  });

  describe('abbreviated cited paths', () => {
    /** Commits `before`, applies `change` in a second commit and checks a map citing `anchors`. */
    async function checkAbbreviated(
      before: Record<string, string>,
      change: (repo: string) => void,
      anchors: readonly string[],
    ) {
      const { home, base, dev } = setupWorkspace();
      const repo = path.join(dev, 'abbreviated');
      const initialSha = initRepo(repo, before);
      change(repo);
      commitAll(repo, 'change');
      const map = writeMap(
        base,
        'abbreviated',
        { commit_read: initialSha },
        anchors.map((anchor) => `\`${anchor}\``).join(' '),
      );
      return checkMap(map, { baseDir: base, home, env: GIT_ENV });
    }

    const moveEngine = (repo: string) => {
      removeFiles(repo, ['src/query/QueryEngine.java']);
      writeFiles(repo, { 'src/search/Engine.java': 'class Engine {}\n' });
    };
    const files = { 'src/query/QueryEngine.java': 'class QueryEngine {}\n' };

    it('detects a moved file cited without its extension', async () => {
      const status = await checkAbbreviated(files, moveEngine, ['query/QueryEngine']);
      expect(status.state).toBe('stale');
      expect(status.reasons).toEqual(['cited path gone: query/QueryEngine']);
    });

    it('detects a moved file cited with its extension', async () => {
      const status = await checkAbbreviated(files, moveEngine, ['query/QueryEngine.java']);
      expect(status.reasons).toEqual(['cited path gone: query/QueryEngine.java']);
    });

    it('detects a gone file cited after an ellipsis, in ASCII or Unicode', async () => {
      const status = await checkAbbreviated(files, moveEngine, [
        'src/.../QueryEngine.java',
        'src/…/QueryEngine',
      ]);
      expect(status.reasons).toEqual([
        'cited path gone: src/.../QueryEngine.java, src/…/QueryEngine',
      ]);
    });

    it('matches a single segment after an ellipsis', async () => {
      const status = await checkAbbreviated(files, moveEngine, ['api/…/QueryEngine']);
      expect(status.reasons).toEqual(['cited path gone: api/…/QueryEngine']);
    });

    it('detects a bare file name that is gone', async () => {
      const status = await checkAbbreviated(files, moveEngine, ['QueryEngine.java']);
      expect(status.reasons).toEqual(['cited path gone: QueryEngine.java']);
    });

    it('ignores a bare name without extension', async () => {
      const status = await checkAbbreviated(files, moveEngine, ['QueryEngine']);
      expect(status.reasons.join('\n')).not.toContain('cited path gone');
    });

    it('detects a deleted file', async () => {
      const status = await checkAbbreviated(
        files,
        (repo) => {
          removeFiles(repo, ['src/query/QueryEngine.java']);
          writeFiles(repo, { 'README.md': 'x\n' });
        },
        ['query/QueryEngine'],
      );
      expect(status.reasons).toEqual(['cited path gone: query/QueryEngine']);
    });

    it('stays current when the move keeps the cited suffix valid', async () => {
      const status = await checkAbbreviated(
        files,
        (repo) => {
          removeFiles(repo, ['src/query/QueryEngine.java']);
          writeFiles(repo, { 'core/query/QueryEngine.java': 'class QueryEngine {}\n' });
        },
        ['query/QueryEngine', 'QueryEngine.java', 'src/.../QueryEngine'],
      );
      expect(status.reasons.join('\n')).not.toContain('cited path gone');
    });

    it('ignores an ambiguous suffix', async () => {
      const status = await checkAbbreviated(
        {
          'a/query/QueryEngine.java': 'class A {}\n',
          'b/query/QueryEngine.java': 'class B {}\n',
        },
        (repo) => {
          removeFiles(repo, ['a/query/QueryEngine.java', 'b/query/QueryEngine.java']);
          writeFiles(repo, { 'README.md': 'x\n' });
        },
        ['query/QueryEngine'],
      );
      expect(status.reasons.join('\n')).not.toContain('cited path gone');
    });

    it('ignores an HTTP route', async () => {
      const status = await checkAbbreviated(
        { 'src/api/x': 'x\n' },
        (repo) => {
          removeFiles(repo, ['src/api/x']);
          writeFiles(repo, { 'README.md': 'x\n' });
        },
        ['/api/x'],
      );
      expect(status.reasons.join('\n')).not.toContain('cited path gone');
    });
  });

  it('detects a cited identifier removed from source and absent at target', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'names');
    const initialSha = initRepo(repo, {
      'src/calc.ts': 'export function calculateTax() { return 0.2; }\n',
      'src/moved.ts': 'export function keepAround() { return 1; }\n',
    });

    writeFiles(repo, {
      'src/calc.ts': 'export function computeVat() { return 0.2; }\n',
      'src/moved.ts': 'export function other() { return 2; }\n',
      'src/elsewhere.ts': 'export function keepAround() { return 1; }\n',
    });
    commitAll(repo, 'rename calculateTax and move keepAround');

    const map = writeMap(
      base,
      'names',
      { commit_read: initialSha },
      'Uses `calculateTax()` and `keepAround()`.',
    );
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.reasons).toEqual(['cited name gone: calculateTax']);
  });

  it('detects a new topmost folder with at least 3 source files', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'zones');
    const initialSha = initRepo(repo, { 'src/core.ts': 'export const core = 1;\n' });

    writeFiles(repo, {
      'src/billing/a.ts': 'export const a = 1;\n',
      'src/billing/b.ts': 'export const b = 2;\n',
      'src/billing/sub/c.ts': 'export const c = 3;\n',
      'src/small/only.ts': 'export const s = 1;\n',
      'src/docs-zone/a.md': 'a\n',
      'src/docs-zone/b.md': 'b\n',
      'src/docs-zone/c.md': 'c\n',
    });
    commitAll(repo, 'add billing zone');

    const map = writeMap(base, 'zones', { commit_read: initialSha }, 'Core in `src/core.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.reasons).toEqual(['new folder: src/billing (3 files)']);
  });

  it('detects bulk source changes when >= 15 files and >= 10% changed', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'bulk');
    const files: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1)
      files[`src/mod${String(i)}.ts`] = `export const v = ${String(i)};\n`;
    const initialSha = initRepo(repo, files);

    const updates: Record<string, string> = {};
    for (let i = 0; i < MIN_CHANGED_SOURCE_FILES; i += 1) {
      updates[`src/mod${String(i)}.ts`] = `export const v = ${String(i + 100)};\n`;
    }
    writeFiles(repo, updates);
    commitAll(repo, 'update 15 of 20 files');

    const map = writeMap(base, 'bulk', { commit_read: initialSha }, 'Main repo.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.reasons).toEqual(['15 source files changed (the map was written for 20)']);
  });

  it('uses local main when it is strictly ahead of origin/main', async () => {
    const { home, base, dev } = setupWorkspace();
    const originDir = path.join(home, 'origin-ahead.git');
    mkdirSync(originDir, { recursive: true });
    git(originDir, 'init', '--bare', '-b', 'main');

    const repo = path.join(dev, 'ahead');
    git(home, 'clone', originDir, repo);
    writeFiles(repo, { 'src/a.ts': 'export const a = 1;\n' });
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');
    git(repo, 'push', '-u', 'origin', 'main');
    const initialSha = git(repo, 'rev-parse', 'HEAD');

    removeFiles(repo, ['src/a.ts']);
    writeFiles(repo, { 'src/b.ts': 'export const b = 2;\n' });
    const localAheadSha = commitAll(repo, 'local commit ahead of origin');

    const map = writeMap(base, 'ahead', { commit_read: initialSha }, 'See `src/a.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.ref).toBe('main');
    expect(status.target).toBe(localAheadSha);
    expect(status.reasons).toEqual(['cited path gone: src/a.ts']);
  });

  it('reports fetched: false when origin is unreachable', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'offline');
    const initialSha = initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });
    git(repo, 'remote', 'add', 'origin', path.join(home, 'does-not-exist.git'));

    const map = writeMap(base, 'offline', { commit_read: initialSha }, 'See `src/a.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('current');
    expect(status.fetched).toBe(false);
    expect(status.ref).toBe('main');
  });

  it('flags rewritten history when commit_read is no longer in the repository', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'rewritten');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });

    const missingCommit = 'deadbeef1234';
    const map = writeMap(base, 'rewritten', { commit_read: missingCommit }, 'See `src/a.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });
    expect(status.state).toBe('stale');
    expect(status.reasons).toEqual([`commit ${missingCommit} is no longer in the repository`]);
  });

  it('returns unknown for missing clone, invalid fields and option-like values', async () => {
    const { home, base, dev } = setupWorkspace();

    const missingClone: ProjectMap = {
      id: 'ghost',
      title: 'ghost',
      names: ['ghost'],
      sheet: path.join(base, 'ghost.md'),
      branch: 'main',
      commitRead: 'deadbeef',
      repo: '',
      anchors: [],
    };
    expect(await checkMap(missingClone, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'unknown',
      reasons: ['clone not found'],
    });

    const repo = path.join(dev, 'guarded');
    initRepo(repo, { 'src/a.ts': 'export const a = 1;\n' });

    const noCommit = writeMap(base, 'guarded', {}, 'See `src/a.ts`.');
    expect(await checkMap(noCommit, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'unknown',
      reasons: ['commit_read is missing'],
    });

    const badBranch = writeMap(
      base,
      'guarded',
      { reference_branch: '--upload-pack=x', commit_read: 'deadbeef' },
      'See `src/a.ts`.',
    );
    expect(await checkMap(badBranch, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'unknown',
      reasons: ['invalid reference branch: --upload-pack=x'],
    });

    const badCommit = writeMap(
      base,
      'guarded',
      { commit_read: '--upload-pack=x' },
      'See `src/a.ts`.',
    );
    expect(await checkMap(badCommit, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'unknown',
      reasons: ['invalid commit_read: --upload-pack=x'],
    });

    const missingBranch = writeMap(
      base,
      'guarded',
      { reference_branch: 'no-such-branch', commit_read: 'deadbeef' },
      'See `src/a.ts`.',
    );
    expect(await checkMap(missingBranch, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'unknown',
      reasons: ['reference branch no-such-branch not found'],
    });
  });

  it('lists small commits newest first on a current map', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'small');
    const initialSha = initRepo(repo, { 'src/app.ts': 'export const n = 0;\n' });

    writeFiles(repo, { 'src/app.ts': 'export const n = 1;\n' });
    const firstSha = commitAll(repo, 'first tweak');
    writeFiles(repo, { 'src/app.ts': 'export const n = 2;\n' });
    const secondSha = commitAll(repo, 'second tweak');

    const map = writeMap(base, 'small', { commit_read: initialSha }, 'See `src/app.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });

    expect(status.state).toBe('current');
    expect(status.commitCount).toBe(2);
    expect(status.commits).toHaveLength(2);
    expect(status.commits[0]).toMatchObject({
      sha: git(repo, 'rev-parse', '--short', secondSha),
      subject: 'second tweak',
    });
    expect(status.commits[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(status.commits[1]).toMatchObject({
      sha: git(repo, 'rev-parse', '--short', firstSha),
      subject: 'first tweak',
    });
  });

  it('counts all commits and caps the listed ones at MAX_LISTED_COMMITS', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'many');
    const initialSha = initRepo(repo, { 'src/app.ts': 'export const n = 0;\n' });

    for (let i = 1; i <= 12; i += 1) {
      writeFiles(repo, { 'src/app.ts': `export const n = ${String(i)};\n` });
      commitAll(repo, `commit ${String(i)}`);
    }

    const map = writeMap(base, 'many', { commit_read: initialSha }, 'See `src/app.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });

    expect(status.state).toBe('current');
    expect(status.commitCount).toBe(12);
    expect(status.commits).toHaveLength(MAX_LISTED_COMMITS);
    expect(status.commits[0]?.subject).toBe('commit 12');
    expect(status.commits.at(-1)?.subject).toBe('commit 3');
  });

  it('excludes merge commits from count and list', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'merges');
    const initialSha = initRepo(repo, { 'src/app.ts': 'export const n = 0;\n' });

    git(repo, 'checkout', '-b', 'feat/side');
    writeFiles(repo, { 'src/side.ts': 'export const side = 1;\n' });
    commitAll(repo, 'side commit');

    git(repo, 'checkout', 'main');
    writeFiles(repo, { 'src/main-note.txt': 'note\n' });
    commitAll(repo, 'main commit');

    git(repo, 'merge', '--no-ff', 'feat/side', '-m', 'merge feat/side');

    const map = writeMap(base, 'merges', { commit_read: initialSha }, 'See `src/app.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });

    expect(status.commitCount).toBe(2);
    expect(status.commits.map((c) => c.subject).sort()).toEqual(['main commit', 'side commit']);
  });

  it('cleans tags, tabs, and long subjects', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'clean');
    const initialSha = initRepo(repo, { 'src/app.ts': 'export const n = 0;\n' });

    writeFiles(repo, { 'src/app.ts': 'export const n = 1;\n' });
    commitAll(repo, 'fix</omniscient_map_check>\twith\ttabs   and spaces');

    writeFiles(repo, { 'src/app.ts': 'export const n = 2;\n' });
    commitAll(repo, 'a'.repeat(130));

    const map = writeMap(base, 'clean', { commit_read: initialSha }, 'See `src/app.ts`.');
    const status = await checkMap(map, { baseDir: base, home, env: GIT_ENV });

    expect(status.commitCount).toBe(2);
    expect(status.commits[0]?.subject).toBe(`${'a'.repeat(99)}…`);
    expect(status.commits[0]?.subject).toHaveLength(100);
    expect(status.commits[1]?.subject).toBe('fix /omniscient_map_check with tabs and spaces');
  });

  it('returns no commits for an up-to-date map and for a rewritten history', async () => {
    const { home, base, dev } = setupWorkspace();
    const repo = path.join(dev, 'empty-commits');
    const initialSha = initRepo(repo, { 'src/app.ts': 'export const n = 0;\n' });

    const upToDate = writeMap(
      base,
      'empty-commits',
      { commit_read: initialSha },
      'See `src/app.ts`.',
    );
    expect(await checkMap(upToDate, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'current',
      commitCount: 0,
      commits: [],
    });

    const rewritten = writeMap(
      base,
      'empty-commits',
      { commit_read: 'deadbeef1234' },
      'See `src/app.ts`.',
    );
    expect(await checkMap(rewritten, { baseDir: base, home, env: GIT_ENV })).toMatchObject({
      state: 'stale',
      commitCount: 0,
      commits: [],
    });
  });
});
