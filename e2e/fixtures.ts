import { test as base } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A free local port (briefly bound, then released). */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => {
        resolve(port);
      });
    });
  });
}

async function waitUntilServing(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`Server did not start at ${url}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function runServer(
  args: string[],
  extraEnv: NodeJS.ProcessEnv,
  use: (url: string) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const cache = mkdtempSync(path.join(tmpdir(), 'omniscient-e2e-'));
  const child = spawn(
    'node',
    [
      path.resolve('packages/server/dist/bin.js'),
      ...args,
      '--',
      'node',
      // Absolute: the agent starts in the conversation's folder.
      path.resolve('packages/mock-agent/dist/bin.js'),
    ],
    {
      // Uploaded files, templates and notes go to temporary folders, not the user's.
      env: {
        ...process.env,
        PORT: String(port),
        MOCK_AGENT_DELAY_MS: '5',
        XDG_CACHE_HOME: cache,
        XDG_CONFIG_HOME: path.join(cache, 'config'),
        XDG_DATA_HOME: path.join(cache, 'data'),
        ...extraEnv,
      },
      stdio: 'ignore',
    },
  );
  const url = `http://127.0.0.1:${String(port)}`;
  try {
    await waitUntilServing(url);
    await use(url);
  } finally {
    child.kill();
  }
}

/**
 * Every test gets its own server: conversations live in the server and are
 * shared by all its clients, so tests running in parallel would otherwise see
 * (and, when closing one, take over) each other's conversations.
 */
export const test = base.extend<{ server: string }>({
  // eslint-disable-next-line no-empty-pattern
  server: async ({}, use) => {
    // --here: the repository, never the knowledge base of the machine running the tests.
    await runServer(['--here'], {}, use);
  },
  baseURL: async ({ server }, use) => {
    await use(server);
  },
});

const GIT_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...GIT_ENV },
    encoding: 'utf8',
  }).trim();
}

/**
 * Fixture with a temporary HOME, knowledge base (`omniscient-knowledge`), and
 * stale `orders` project repo (`dev/orders`), running the server without `--here`.
 */
export const mapsTest = base.extend<{ server: string }>({
  // eslint-disable-next-line no-empty-pattern
  server: async ({}, use) => {
    const home = mkdtempSync(path.join(tmpdir(), 'omniscient-maps-e2e-'));
    const knowledge = path.join(home, 'omniscient-knowledge');
    const orders = path.join(home, 'dev', 'orders');
    try {
      mkdirSync(path.join(orders, 'src'), { recursive: true });
      git(orders, ['init', '-b', 'main']);
      writeFileSync(path.join(orders, 'src', 'orders.ts'), 'export const orders = [];\n');
      git(orders, ['add', '.']);
      git(orders, ['commit', '-m', 'Initial commit']);
      const firstCommit = git(orders, ['rev-parse', 'HEAD']);

      rmSync(path.join(orders, 'src', 'orders.ts'));
      writeFileSync(path.join(orders, 'src', 'intake.ts'), 'export const intake = [];\n');
      git(orders, ['add', '-A']);
      git(orders, ['commit', '-m', 'Replace orders with intake']);

      mkdirSync(path.join(knowledge, 'projects', 'orders'), { recursive: true });
      git(knowledge, ['init', '-b', 'main']);
      writeFileSync(
        path.join(knowledge, 'AGENTS.md'),
        '# Knowledge base\n\n## Team rules\n\n- Commit on the default branch.\n',
      );
      writeFileSync(path.join(knowledge, 'locations.yaml'), 'root: ~/dev\n');
      writeFileSync(
        path.join(knowledge, 'projects', 'orders', 'overview.md'),
        [
          '---',
          'project: orders',
          'aliases: [Orders]',
          'reference_branch: main',
          `commit_read: ${firstCommit}`,
          '---',
          '',
          '# Orders',
          '',
          'Main entry point: `src/orders.ts`.',
          '',
        ].join('\n'),
      );
      git(knowledge, ['add', '.']);
      git(knowledge, ['commit', '-m', 'Initial knowledge base']);

      await runServer([], { HOME: home, OMNISCIENT_KNOWLEDGE: knowledge, ...GIT_ENV }, use);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  },
  baseURL: async ({ server }, use) => {
    await use(server);
  },
});

export { expect } from '@playwright/test';
