import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MapStatus, ProjectMap } from './freshness.js';
import { MapWatcher } from './map-watcher.js';

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_TERMINAL_PROMPT: '0',
  LC_ALL: 'C',
};

const DEFAULT_AGENTS = `# Base

## Team rules
`;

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

function setupBase(agents = DEFAULT_AGENTS) {
  const home = makeTempDir('omniscient-watcher-');
  const base = path.join(home, 'kb');
  const dev = path.join(home, 'dev');
  mkdirSync(dev, { recursive: true });
  initRepo(base, {
    'locations.yaml': 'root: ~/dev\n',
    'AGENTS.md': agents,
    'system-map.md': '# System map\n',
  });
  return { home, base, dev };
}

function addProjectAndMap(
  base: string,
  dev: string,
  id: string,
  options: { aliases?: string; stale?: boolean; missingCommit?: boolean } = {},
) {
  const repo = path.join(dev, id);
  const initialSha = initRepo(repo, {
    'src/main.ts': 'export const ok = true;\n',
  });
  let targetSha = initialSha;
  if (options.stale) {
    rmSync(path.join(repo, 'src/main.ts'));
    writeFiles(repo, { 'src/v2.ts': 'export const v2 = true;\n' });
    targetSha = commitAll(repo, 'replace main');
  }
  const commitRead = options.missingCommit ? 'deadbeef1234' : initialSha;
  const aliasLine = options.aliases ? `aliases: [${options.aliases}]\n` : '';
  writeFiles(base, {
    [`projects/${id}/overview.md`]: `---\n${aliasLine}commit_read: ${commitRead}\nreference_branch: main\n---\n\nSee \`src/main.ts\`.\n`,
  });
  commitAll(base, `add map for ${id}`);
  return { repo, initialSha, targetSha, commitRead };
}

describe('MapWatcher', () => {
  it('reports an eligible stale map without locking, and prepareUpdate locks with scoped instructions', async () => {
    const { home, base, dev } = setupBase();
    const { repo, initialSha, targetSha } = addProjectAndMap(base, dev, 'orders', {
      aliases: 'Orders API',
      stale: true,
    });
    const onChange = vi.fn();
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange,
    });

    const seen = new Set<string>();
    const report = await watcher.prepare('Check orders please', seen);
    expect(report).not.toBeNull();
    expect(report?.autoUpdate).toBe('orders');
    expect(report?.text).toContain(
      'Written by Omniscient after comparing the maps with the code; the user does not see it.',
    );
    expect(report?.text).toContain(
      `orders: the map is STALE. It describes ${initialSha}; main is now at ${targetSha.slice(0, 12)} (2 files changed):`,
    );
    expect(report?.text).toContain('- cited path gone: src/main.ts');
    expect(report?.text).toContain(
      'Only answer the user. Another conversation is updating this map right now',
    );
    expect(report?.text).not.toContain('The user asked for automatic updates of the base.');
    expect(seen.has(`orders@${targetSha}`)).toBe(true);
    expect(watcher.items[0]).toMatchObject({
      project: 'orders',
      name: 'Orders API',
      state: 'stale',
      updating: false,
    });

    // Mentioning the same project at the same target again yields nothing.
    expect(await watcher.prepare('Check orders again', seen)).toBeNull();

    const note = await watcher.prepareUpdate('orders');
    expect(note.update).toEqual({
      project: 'orders',
      target: targetSha,
      commits: true,
    });
    expect(note.text).toContain('The user asked for automatic updates of the base. Do this now:');
    expect(note.text).not.toContain('First answer the user completely.');
    expect(note.text).not.toContain('Only answer the user: do not update the map yourself');
    expect(note.text).toContain(`git -C ${repo} diff ${initialSha} ${targetSha}`);
    expect(note.text).toContain(
      'Change only files under projects/orders/. Do not edit AGENTS.md or system-map.md and do not run scripts/build-index.mjs: Omniscient rebuilds the index when it commits.',
    );
    expect(note.text).toContain('Never write a secret or personal data.');
    expect(note.text).toContain('last_edit:');
    expect(note.text).toContain('Do not commit: Omniscient commits and pushes when you are done.');
    expect(watcher.items[0]?.updating).toBe(true);

    await watcher.settle(note.update);
    expect(watcher.items[0]?.updating).toBe(false);
  });

  it('tells to answer from main when the clone is on another branch', async () => {
    const { home, base, dev } = setupBase();
    const { repo, targetSha } = addProjectAndMap(base, dev, 'orders', { stale: false });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });
    const onMain = await watcher.prepare('orders?', new Set());
    expect(onMain?.text).toContain(`Its clone: ${repo}`);
    expect(onMain?.text).not.toContain('NOT those of main');

    git(repo, 'checkout', '-q', '-b', 'feature/x');
    writeFiles(repo, { 'src/wip.ts': 'export {};\n' });
    commitAll(repo, 'wip');
    const onFeature = await watcher.prepare('orders?', new Set());
    expect(onFeature?.text).toContain('The files in the clone are NOT those of main');
    expect(onFeature?.text).toContain(`show ${targetSha.slice(0, 12)}:<file>`);
  });

  it('refuses automatic update when Team rules choose review branches', async () => {
    const { home, base, dev } = setupBase('# Base\n\n## Team rules\n- Use review branches.\n');
    addProjectAndMap(base, dev, 'orders', { stale: true });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const report = await watcher.prepare('orders status?', new Set());
    expect(report?.autoUpdate).toBeNull();
    expect(report?.text).toContain(
      'End your answer with one line: this map is out of date, and the user can click "Update" in the sidebar.',
    );

    // Click still succeeds with commits: false.
    const clickNote = await watcher.prepareUpdate('orders');
    expect(clickNote.update.commits).toBe(false);
    expect(clickNote.text).not.toContain('First answer the user completely.');
    expect(clickNote.text).toContain('Commit as MAINTAIN.md says.');
    // An update is not a reason to write: most leave the map as it is.
    expect(clickNote.text).toContain('changing nothing but the front matter is a good result');
    await watcher.settle(clickNote.update);
  });

  it('keeps direct mode when review branches rule is commented out or AGENTS.md has no Team rules', async () => {
    const commented = setupBase('# Base\n\n## Team rules\n<!-- Use review branches. -->\n');
    addProjectAndMap(commented.base, commented.dev, 'orders', { stale: true });
    const watcher1 = new MapWatcher({
      baseDir: commented.base,
      home: commented.home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });
    expect((await watcher1.prepare('orders', new Set()))?.autoUpdate).toBe('orders');

    const minimal = setupBase('# Base\n');
    addProjectAndMap(minimal.base, minimal.dev, 'orders', { stale: true });
    const watcher2 = new MapWatcher({
      baseDir: minimal.base,
      home: minimal.home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });
    expect((await watcher2.prepare('orders', new Set()))?.autoUpdate).toBe('orders');
  });

  it('refuses automatic update and marks blocked when sheets have uncommitted changes', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'orders', { stale: true });
    appendFileSync(path.join(base, 'projects/orders/overview.md'), 'dirty edit\n');
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const report = await watcher.prepare('Check orders', new Set());
    expect(report?.autoUpdate).toBeNull();
    expect(report?.text).toContain('uncommitted changes in projects/orders');
    expect(watcher.items[0]?.blocked).toBe('uncommitted changes in projects/orders');

    await expect(watcher.prepareUpdate('orders')).rejects.toThrow(
      'Uncommitted changes in projects/orders',
    );
    expect(watcher.items[0]?.updating).toBe(false);
  });

  it('refuses automatic update on kb/ branch and detached HEAD', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'orders', { stale: true });
    git(base, 'checkout', '-b', 'kb/update-orders');

    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const onKbBranch = await watcher.prepare('Check orders', new Set());
    expect(onKbBranch?.autoUpdate).toBeNull();

    git(base, 'checkout', '--detach', 'HEAD');
    const detached = await watcher.prepare('Check orders', new Set());
    expect(detached?.autoUpdate).toBeNull();
  });

  it('allows only one update at a time across multiple stale maps', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'alpha', { stale: true });
    addProjectAndMap(base, dev, 'beta', { stale: true });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const first = await watcher.prepare('Compare alpha and beta', new Set());
    expect(first?.autoUpdate).toBe('alpha');
    expect(first?.text).toContain('alpha: the map is STALE');
    expect(first?.text).toContain('beta: the map is STALE');
    expect(first?.text).toContain(
      'Only answer the user. Another conversation is updating this map right now',
    );
    expect(first?.text).toContain(
      'End your answer with one line: this map is out of date, and the user can click "Update" in the sidebar.',
    );

    const alphaUpdate = await watcher.prepareUpdate('alpha');
    const second = await watcher.prepare('Also check alpha and beta', new Set());
    expect(second?.autoUpdate).toBeNull();
    expect(second?.text).toContain(
      'Only answer the user. Another conversation is updating this map right now',
    );

    await expect(watcher.prepareUpdate('beta')).rejects.toThrow(
      'Another map update is already running.',
    );

    await watcher.settle(alphaUpdate.update);
  });

  it('lets only one of two concurrent prepareUpdate calls win', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'orders', { stale: true });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const [a, b] = await Promise.allSettled([
      watcher.prepareUpdate('orders'),
      watcher.prepareUpdate('orders'),
    ]);
    const fulfilled = [a, b].filter((r) => r.status === 'fulfilled');
    const rejected = [a, b].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(Error);
    if (fulfilled[0]?.status === 'fulfilled') {
      await watcher.settle(fulfilled[0].value.update);
    }
    expect(watcher.items[0]?.updating).toBe(false);
  });

  it('omits git diff when commit_read is no longer in the repository', async () => {
    const { home, base, dev } = setupBase();
    const { repo, targetSha } = addProjectAndMap(base, dev, 'orders', {
      missingCommit: true,
    });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const note = await watcher.prepareUpdate('orders');
    expect(note.text).not.toContain(`git -C ${repo} diff`);
    expect(note.text).toContain(`git -C ${repo} show ${targetSha}:<file>`);
    await watcher.settle(note.update);
  });

  it('throws user-facing errors from prepareUpdate for missing or current maps', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'fresh', { aliases: 'Fresh App', stale: false });
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    await expect(watcher.prepareUpdate('ghost')).rejects.toThrow('No map found for ghost.');
    await expect(watcher.prepareUpdate('fresh')).rejects.toThrow(
      'The map of Fresh App is up to date',
    );
  });

  it('drops slow checks past waitMs and caches them for the next message', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'huge', { stale: false });
    let resolveSlow: (() => void) | undefined;
    const check = vi.fn(
      (map: ProjectMap) =>
        new Promise<MapStatus>((resolve) => {
          resolveSlow = () => {
            resolve({
              project: map.id,
              state: 'current',
              reasons: [],
              ref: 'main',
              target: 'abcdef1234567890',
              commitRead: 'abcdef1234567890',
              changedFiles: 0,
              commitCount: 0,
              commits: [],
              fetched: true,
            });
          };
        }),
    );

    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
      check,
      waitMs: 30,
    });

    expect(await watcher.prepare('Check huge', new Set())).toBeNull();
    expect(check).toHaveBeenCalledTimes(1);

    resolveSlow?.();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const note = await watcher.prepare('Check huge again', new Set());
    expect(note?.text).toContain('huge: the map is current with main.');
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('caches fetch for 10 minutes and forces fetch on explicit refresh', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'orders', { stale: false });
    let nowMs = 1_000_000;
    const fetchFlags: boolean[] = [];
    const check = vi.fn((map: ProjectMap, opts: { fetch?: boolean }): Promise<MapStatus> => {
      fetchFlags.push(opts.fetch ?? true);
      return Promise.resolve({
        project: map.id,
        state: 'current',
        reasons: [],
        ref: 'origin/main',
        target: '1234567890abcdef',
        commitRead: '1234567890abcdef',
        changedFiles: 0,
        commitCount: 0,
        commits: [],
        fetched: !opts.fetch,
      });
    });

    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
      check,
      now: () => nowMs,
    });

    await watcher.prepare('orders 1', new Set());
    nowMs += 60_000;
    await watcher.prepare('orders 2', new Set());
    expect(fetchFlags).toEqual([true]);
    // Another content of the sheet is compared again, without a new fetch.
    appendFileSync(path.join(base, 'projects/orders/overview.md'), '\n`src/other.ts`\n');
    await watcher.prepare('orders 3', new Set());
    expect(fetchFlags).toEqual([true, false]);
    // Keeps the last fetch result (false) across fetch:false checks.
    expect(watcher.items[0]?.fetched).toBe(false);

    await watcher.refresh();
    expect(fetchFlags).toEqual([true, false, true]);
  });

  it('settle commits only projects/<id>, pushes to origin, and leaves shared and staged files alone', async () => {
    const { home, base, dev } = setupBase();
    const origin = path.join(home, 'origin.git');
    mkdirSync(origin, { recursive: true });
    git(origin, 'init', '--bare', '-b', 'main');
    git(base, 'remote', 'add', 'origin', origin);
    git(base, 'push', '-q', '-u', 'origin', 'main');
    const { targetSha } = addProjectAndMap(base, dev, 'orders', { stale: true });
    git(base, 'push', '-q', 'origin', 'main');
    // User already has a staged change in unrelated file and dirty AGENTS.md.
    writeFiles(base, {
      'notes.txt': 'user note\n',
      'AGENTS.md': `${DEFAULT_AGENTS}\n# user edit\n`,
    });
    git(base, 'add', 'notes.txt');

    const logs: string[] = [];
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: (line) => {
        logs.push(line);
      },
      onChange: () => undefined,
    });

    const note = await watcher.prepareUpdate('orders');

    // Agent updates overview.md and also touches system-map.md (which must not be committed).
    const shortTarget = targetSha.slice(0, 12);
    writeFiles(base, {
      'projects/orders/overview.md': `---\ncommit_read: ${shortTarget}\nreference_branch: main\nstatus: draft\n---\n\nUpdated.\n`,
      'system-map.md': '# Updated system map\n',
    });

    await watcher.settle(note.update);

    const headMsg = git(base, 'log', '-1', '--pretty=%s');
    expect(headMsg).toBe(`docs(orders): update the map to ${shortTarget}`);
    expect(git(origin, 'log', '-1', '--pretty=%s')).toBe(
      `docs(orders): update the map to ${shortTarget}`,
    );
    expect(logs.some((line) => line.includes('Committed and pushed to main.'))).toBe(true);
    const committed = git(base, 'show', '--name-only', '--pretty=')
      .split('\n')
      .filter(Boolean)
      .sort();
    expect(committed).toEqual(['projects/orders/overview.md']);

    // User's staged notes.txt stays staged and shared files stay unstaged.
    const status = git(base, 'status', '--porcelain');
    expect(status).toContain('A  notes.txt');
    expect(status).toContain('M AGENTS.md');
    expect(status).toContain('M system-map.md');
    expect(watcher.items[0]?.updating).toBe(false);
  });

  describe('index rebuilt with the map', () => {
    const INDEXED_AGENTS = `# Base\n\n<!-- kb-index:start — old text -->\n\n<!-- kb-index:end -->\n\n## Team rules\n`;
    const MAP_WITH_MARKERS =
      '# System map\n\n<!-- kb-system-map:start -->\n\n<!-- kb-system-map:end -->\n';

    async function setup(agents: string) {
      const { home, base, dev } = setupBase(agents);
      writeFiles(base, { 'system-map.md': MAP_WITH_MARKERS });
      commitAll(base, 'markers');
      const origin = path.join(home, 'origin.git');
      mkdirSync(origin, { recursive: true });
      git(origin, 'init', '--bare', '-b', 'main');
      git(base, 'remote', 'add', 'origin', origin);
      const { targetSha } = addProjectAndMap(base, dev, 'orders', { stale: true });
      git(base, 'push', '-q', '-u', 'origin', 'main');
      const logs: string[] = [];
      const watcher = new MapWatcher({
        baseDir: base,
        home,
        env: GIT_ENV,
        log: (line) => {
          logs.push(line);
        },
        onChange: () => undefined,
      });
      const note = await watcher.prepareUpdate('orders');
      writeFiles(base, {
        'projects/orders/overview.md': `---\nproject: orders\naliases: [Orders]\nsummary: Order intake.\ncommit_read: ${targetSha.slice(0, 12)}\nreference_branch: main\n---\n\nUpdated.\n`,
      });
      return { base, origin, watcher, note, logs };
    }

    it('publishes the rebuilt index and system map along with the map', async () => {
      const { base, origin, watcher, note } = await setup(INDEXED_AGENTS);
      await watcher.settle(note.update);

      const committed = git(origin, 'show', '--name-only', '--pretty=').split('\n').sort();
      expect(committed).toEqual(['AGENTS.md', 'projects/orders/overview.md', 'system-map.md']);
      expect(git(origin, 'show', 'main:AGENTS.md')).toContain(
        '| orders | Orders |  | Order intake. |',
      );
      expect(git(base, 'status', '--porcelain')).toBe('');
    });

    it('does not run the script when AGENTS.md has uncommitted changes, and leaves it alone', async () => {
      const { base, origin, watcher, note, logs } = await setup(INDEXED_AGENTS);
      const edited = `${INDEXED_AGENTS}\n- Use my rule.\n`;
      writeFiles(base, { 'AGENTS.md': edited });
      await watcher.settle(note.update);

      expect(git(origin, 'show', '--name-only', '--pretty=')).toBe('projects/orders/overview.md');
      expect(readFileSync(path.join(base, 'AGENTS.md'), 'utf8')).toBe(edited);
      expect(git(base, 'status', '--porcelain')).not.toContain('system-map.md');
      expect(logs.some((line) => line.includes('uncommitted changes in AGENTS.md'))).toBe(true);
    });

    it('still publishes the map when the script fails', async () => {
      // No markers in AGENTS.md: the script refuses and writes nothing.
      const { base, origin, watcher, note, logs } = await setup(DEFAULT_AGENTS);
      await watcher.settle(note.update);

      expect(git(origin, 'show', '--name-only', '--pretty=')).toBe('projects/orders/overview.md');
      expect(git(base, 'status', '--porcelain')).toBe('');
      expect(logs.some((line) => line.includes('index not rebuilt for orders'))).toBe(true);
      expect(logs.some((line) => line.includes('Committed and pushed to main.'))).toBe(true);
    });
  });

  it('settle commits nothing when commit_read does not match target, and logs', async () => {
    const { home, base, dev } = setupBase();
    addProjectAndMap(base, dev, 'orders', { stale: true });
    const logs: string[] = [];
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: (line) => {
        logs.push(line);
      },
      onChange: () => undefined,
    });

    const note = await watcher.prepareUpdate('orders');
    const beforeHead = git(base, 'rev-parse', 'HEAD');
    writeFiles(base, {
      'projects/orders/overview.md': '---\ncommit_read: 000000000000\n---\n\nWrong sha.\n',
    });

    await watcher.settle(note.update);

    expect(git(base, 'rev-parse', 'HEAD')).toBe(beforeHead);
    expect(logs.some((line) => line.includes('does not match'))).toBe(true);
    expect(watcher.items[0]?.updating).toBe(false);
  });

  it('settle releases lock even when git fails', async () => {
    const { home, base, dev } = setupBase();
    const { targetSha } = addProjectAndMap(base, dev, 'orders', { stale: true });
    const logs: string[] = [];
    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: (line) => {
        logs.push(line);
      },
      onChange: () => undefined,
    });

    const note = await watcher.prepareUpdate('orders');
    const shortTarget = targetSha.slice(0, 12);
    writeFiles(base, {
      'projects/orders/overview.md': `---\ncommit_read: ${shortTarget}\n---\n\nUpdated.\n`,
    });
    // Force git commit to fail by placing a stale lock file.
    writeFileSync(path.join(base, '.git', 'index.lock'), 'locked');

    await watcher.settle(note.update);

    expect(watcher.items[0]?.updating).toBe(false);
    expect(logs.some((line) => line.includes('map publish'))).toBe(true);
  });

  it('lists recent commits on a current map (singular and latest 10)', async () => {
    const { home, base, dev } = setupBase();
    const { repo } = addProjectAndMap(base, dev, 'orders', { stale: false });

    const singleCheck = vi.fn((map: ProjectMap): Promise<MapStatus> => {
      return Promise.resolve({
        project: map.id,
        state: 'current',
        reasons: [],
        clone: repo,
        ref: 'main',
        target: '1111111111111111',
        commitRead: '0000000000000000',
        changedFiles: 1,
        commitCount: 1,
        commits: [{ sha: 'abc1234', date: '2026-12-19', subject: 'fix typo' }],
        fetched: true,
      });
    });

    const singleWatcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
      check: singleCheck,
    });

    const single = await singleWatcher.prepare('orders please', new Set());
    expect(single?.text).toContain(
      [
        `orders: the map is current with main. Do not check its age yourself. Its clone: ${repo}`,
        '1 commit on main since the map was written, newest first:',
        '- abc1234 (2026-12-19) fix typo',
        `A title says what was intended, not what the code does: when one concerns the question, read it (git -C ${repo} show <sha>) before relying on it.`,
      ].join('\n'),
    );

    const manyCommits = Array.from({ length: 10 }, (_, idx) => ({
      sha: `sha${String(12 - idx)}`,
      date: '2026-12-19',
      subject: `change ${String(12 - idx)}`,
    }));
    const manyCheck = vi.fn((map: ProjectMap): Promise<MapStatus> => {
      return Promise.resolve({
        project: map.id,
        state: 'current',
        reasons: [],
        clone: repo,
        ref: 'main',
        target: '2222222222222222',
        commitRead: '0000000000000000',
        changedFiles: 12,
        commitCount: 12,
        commits: manyCommits,
        fetched: true,
      });
    });

    const manyWatcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
      check: manyCheck,
    });

    const many = await manyWatcher.prepare('orders again', new Set());
    expect(many?.text).toContain('12 commits on main since the map was written, the latest 10:');
    expect(many?.text).toContain('- sha12 (2026-12-19) change 12');
    expect(many?.text).toContain('- sha3 (2026-12-19) change 3');
    expect(many?.text).toContain(
      `The others: git -C ${repo} log --oneline --no-merges 0000000000000000..222222222222`,
    );
  });

  it('lists recent commits after the reasons on a stale map and keeps existing line order', async () => {
    const { home, base, dev } = setupBase();
    const { repo, initialSha, targetSha } = addProjectAndMap(base, dev, 'orders', {
      stale: true,
    });
    writeFiles(repo, { 'src/v2.ts': 'export const v2 = 2;\n' });
    const latestSha = commitAll(repo, 'second change on main');

    const watcher = new MapWatcher({
      baseDir: base,
      home,
      env: GIT_ENV,
      log: () => undefined,
      onChange: () => undefined,
    });

    const report = await watcher.prepare('Check orders', new Set());
    const text = report?.text ?? '';
    const shortTarget = latestSha.slice(0, 12);
    const shortFirst = git(repo, 'rev-parse', '--short', targetSha);
    const shortLatest = git(repo, 'rev-parse', '--short', latestSha);

    const reasonIdx = text.indexOf('- cited path gone: src/main.ts');
    const commitsIdx = text.indexOf('2 commits on main since the map was written, newest first:');
    const firstCommitIdx = text.indexOf(`- ${shortLatest} (`);
    const secondCommitIdx = text.indexOf(`- ${shortFirst} (`);
    const warningIdx = text.indexOf(
      `A title says what was intended, not what the code does: when one concerns the question, read it (git -C ${repo} show <sha>) before relying on it.`,
    );
    const trustIdx = text.indexOf(
      `Where the map and the code differ, trust the code. Search beyond the zones the map names. Its clone: ${repo}`,
    );
    const footerIdx = text.indexOf(
      'Only answer the user. Another conversation is updating this map right now',
    );

    expect(text).toContain(
      `orders: the map is STALE. It describes ${initialSha}; main is now at ${shortTarget} (2 files changed):`,
    );
    expect(reasonIdx).toBeGreaterThan(-1);
    expect(commitsIdx).toBeGreaterThan(reasonIdx);
    expect(firstCommitIdx).toBeGreaterThan(commitsIdx);
    expect(secondCommitIdx).toBeGreaterThan(firstCommitIdx);
    expect(warningIdx).toBeGreaterThan(secondCommitIdx);
    expect(trustIdx).toBeGreaterThan(warningIdx);
    expect(footerIdx).toBeGreaterThan(trustIdx);
  });
});
