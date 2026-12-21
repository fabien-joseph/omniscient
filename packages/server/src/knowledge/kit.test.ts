import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { KIT_HASH, KIT_VERSION } from './kit-version.js';
import { kitHash } from './upgrade.js';

const run = promisify(execFile);
const kitDir = fileURLToPath(new URL('../../kit/', import.meta.url));

const read = (file: string) => readFile(path.join(kitDir, file), 'utf8');

/** The keys of a Markdown file's front matter (only what the kit needs: one key per line). */
function frontMatter(text: string): Map<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match?.[1]) throw new Error('No front matter');
  const keys = new Map<string, string>();
  for (const line of match[1].split('\n')) {
    const key = /^([a-z_-]+):\s*(.*)$/.exec(line);
    if (key?.[1] !== undefined) keys.set(key[1], (key[2] ?? '').replace(/\s+#.*$/, ''));
  }
  return keys;
}

async function skillNames(): Promise<string[]> {
  const entries = await readdir(path.join(kitDir, '.github/skills'), { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

describe('knowledge kit', () => {
  it('moves KIT_VERSION with every change to the kit', () => {
    const hash = kitHash(kitDir);
    // On failure the kit changed: bump KIT_VERSION, and set KIT_HASH to the hash in the message.
    expect(KIT_HASH, `kit changed: bump KIT_VERSION and set KIT_HASH to ${hash}`).toBe(hash);
    expect(KIT_VERSION).toBeGreaterThan(0);
  });

  it('keeps AGENTS.md very short, with the generated index between its markers', async () => {
    const agents = await read('AGENTS.md');
    // Loaded in every conversation: what only serves writing in the base goes to MAINTAIN.md.
    expect(agents.length).toBeLessThan(4000);
    expect(agents).toMatch(/<!-- kb-index:start[^>]*-->[\s\S]*<!-- kb-index:end -->/);
    expect(agents).toContain('## Team rules');
  });

  it('answers questions without changing the base, and checks the age of the map', async () => {
    const agents = await read('AGENTS.md');
    expect(agents).toContain('**Do not change the base**');
    expect(agents).toContain('diff --dirstat=files,5 <commit_read> <reference_branch>');
    expect(agents).toContain('read `MAINTAIN.md` first');
  });

  it('gives every skill a name matching its folder and a description', async () => {
    const names = await skillNames();
    expect(names.sort()).toEqual([
      ...['kb-doc', 'kb-explore', 'kb-index', 'kb-ingest', 'kb-review', 'kb-update'],
    ]);
    for (const name of names) {
      const keys = frontMatter(await read(`.github/skills/${name}/SKILL.md`));
      expect(keys.get('name')).toBe(name);
      expect(keys.get('description')?.length).toBeGreaterThan(40);
    }
  });

  it('names only existing skills in MAINTAIN.md and the README, and all of them', async () => {
    const names = await skillNames();
    for (const file of ['MAINTAIN.md', 'README.md']) {
      const mentioned = new Set((await read(file)).match(/\/kb-[a-z]+/g)?.map((m) => m.slice(1)));
      expect([...mentioned].sort(), file).toEqual(names.sort());
    }
  });

  it('lets the agent start every procedure from what the user says, without a command', async () => {
    const rules = await read('MAINTAIN.md');
    for (const name of await skillNames()) {
      expect(rules, name).toContain(`.github/skills/${name}/SKILL.md`);
      // A skill the model may not invoke only runs from a typed command.
      const keys = frontMatter(await read(`.github/skills/${name}/SKILL.md`));
      expect(keys.has('disable-model-invocation'), name).toBe(false);
    }
  });

  it('puts the freshness and last_edit keys in the front matter of every sheet template', async () => {
    for (const template of ['overview.md', 'flow.md']) {
      const keys = frontMatter(await read(`templates/${template}`));
      for (const key of [
        'project',
        'summary',
        'branch_read',
        'commit_read',
        'read_date',
        'author',
        'last_edit',
        'status',
      ]) {
        expect(keys.has(key), `${template}: ${key}`).toBe(true);
      }
    }
    for (const key of ['aliases', 'terms', 'repo', 'reference_branch']) {
      expect(frontMatter(await read('templates/overview.md')).has(key), key).toBe(true);
    }
    const refKeys = frontMatter(await read('templates/reference-summary.md'));
    expect(refKeys.has('shared')).toBe(true);
    expect(refKeys.has('last_edit')).toBe(true);
  });

  it('has the sections of a project map, Dependencies included for the system map', async () => {
    const headings = (await read('templates/overview.md')).match(/^## .+$/gm);
    expect(headings).toEqual([
      '## Purpose',
      '## Where to look',
      '## Dependencies',
      '## Business flows',
      '## Pitfalls',
      '## Open questions',
    ]);
  });

  it('makes the sheets a map of the code, not a copy of it', async () => {
    expect(await read('MAINTAIN.md')).toContain('**A map, not a copy.**');
    expect(await read('.github/skills/kb-explore/SKILL.md')).toContain(
      '## What you write: a map, not a copy',
    );
    expect(await read('.github/skills/kb-review/SKILL.md')).toContain('- **Copy**:');
    expect(await read('templates/flow.md')).not.toContain('stateDiagram');
  });

  it('lets an update leave the map as it is: only the backbone deserves a line', async () => {
    const update = await read('.github/skills/kb-update/SKILL.md');
    expect(update).toContain('## What deserves a line');
    expect(update).toContain('**changing nothing but `commit_read` is a good result');
  });

  it('keeps personal locations and original documents out of git', async () => {
    // Shipped as `gitignore`: npm never publishes a file named .gitignore.
    const ignore = (await read('gitignore')).split('\n');
    expect(ignore).toContain('locations.local.yaml');
    expect(ignore).toContain('references/*/original/');
    expect(ignore).toContain('projects/*/references/*/original/');
  });

  it('leaves the documents for people out of answers, searches and reviews', async () => {
    expect(await read('AGENTS.md')).toMatch(/`docs\/`[^.]*never open, search or cite it unless/);
    expect(await read('MAINTAIN.md')).toContain('## Documents for people');
    expect(await read('.github/skills/kb-review/SKILL.md')).toContain('Never `docs/`');
    expect((await read('.ignore')).split('\n')).toContain('/docs/');
  });

  it('writes in English only: no French left in the kit', async () => {
    const files = [
      'AGENTS.md',
      'MAINTAIN.md',
      'README.md',
      'templates/overview.md',
      'templates/flow.md',
      'templates/reference-summary.md',
      ...(await skillNames()).map((name) => `.github/skills/${name}/SKILL.md`),
    ];
    for (const file of files) {
      expect(await read(file), file).not.toMatch(/[àâçéèêëîïôûùüÿœ]/i);
    }
  });
});

describe('convert-reference.sh', () => {
  let base: string | undefined;

  afterEach(async () => {
    if (base) await rm(base, { recursive: true, force: true });
    base = undefined;
  });

  const script = path.join(kitDir, 'scripts/convert-reference.sh');

  async function referenceFolder(files: Record<string, string>): Promise<string> {
    base = await mkdtemp(path.join(tmpdir(), 'kb-ref-'));
    const folder = path.join(base, 'references', 'spec');
    await mkdir(path.join(folder, 'original'), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(folder, 'original', name), content);
    }
    return folder;
  }

  it('copies a text document next to its original, with a header saying how', async () => {
    const folder = await referenceFolder({ 'spec-v2.txt': 'Section 1\nHello\n' });
    const { stdout } = await run('bash', [script, folder]);
    expect(stdout).toContain('spec.md');
    const converted = await readFile(path.join(folder, 'spec.md'), 'utf8');
    expect(converted).toMatch(/^<!-- Converted from original\/spec-v2\.txt with copy on /);
    expect(converted).toContain('Section 1\nHello\n');
  });

  it('refuses a folder with more than one original', async () => {
    const folder = await referenceFolder({ 'a.txt': 'a', 'b.txt': 'b' });
    await expect(run('bash', [script, folder])).rejects.toMatchObject({
      stderr: expect.stringContaining('Expected exactly one file') as unknown,
    });
  });

  it('refuses a file type it cannot convert', async () => {
    const folder = await referenceFolder({ 'drawing.svg': '<svg/>' });
    await expect(run('bash', [script, folder])).rejects.toMatchObject({
      stderr: expect.stringContaining('Unsupported file type: .svg') as unknown,
    });
  });
});

describe('publish.sh', () => {
  const publishScript = path.join(kitDir, 'scripts/publish.sh');
  const roots: string[] = [];

  afterEach(async () => {
    while (roots.length > 0) {
      const dir = roots.pop();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  });

  function gitEnv(home: string): NodeJS.ProcessEnv {
    return {
      ...process.env,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
  }

  function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]): string {
    return execFileSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  }

  async function setupOriginAndClones() {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-publish-'));
    roots.push(root);
    const env = gitEnv(root);
    const origin = path.join(root, 'origin.git');
    const c1 = path.join(root, 'clone1');
    const c2 = path.join(root, 'clone2');
    await mkdir(origin, { recursive: true });
    git(origin, env, 'init', '--bare', '-b', 'main');
    git(root, env, 'clone', '-q', origin, c1);
    git(c1, env, 'checkout', '-q', '-b', 'main');
    await writeFile(path.join(c1, 'AGENTS.md'), '# Base\n');
    await mkdir(path.join(c1, 'projects/orders'), { recursive: true });
    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'line 1\nline 2\n');
    git(c1, env, 'add', '-A');
    git(c1, env, 'commit', '-q', '-m', 'init');
    git(c1, env, 'push', '-q', '-u', 'origin', 'main');
    git(root, env, 'clone', '-q', origin, c2);
    return { root, origin, c1, c2, env };
  }

  async function runPublish(
    baseDir: string,
    env: NodeJS.ProcessEnv,
    message: string,
    paths: string[],
  ) {
    return run('bash', [publishScript, message, ...paths], {
      env: { ...env, KB_BASE: baseDir },
    });
  }

  it('commits only the given paths and pushes to origin', async () => {
    const { origin, c1, env } = await setupOriginAndClones();
    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'updated\n');
    await writeFile(path.join(c1, 'other.md'), 'unrelated\n');
    await writeFile(path.join(c1, 'staged.md'), 'already staged\n');
    git(c1, env, 'add', 'staged.md');

    const { stdout } = await runPublish(c1, env, 'docs(orders): update', ['projects/orders']);
    expect(stdout).toContain('Committed and pushed to main.');
    expect(git(origin, env, 'log', '-1', '--pretty=%s')).toBe('docs(orders): update');
    expect(git(origin, env, 'show', '--name-only', '--pretty=')).toBe(
      'projects/orders/overview.md',
    );
    const status = git(c1, env, 'status', '--porcelain');
    expect(status).toContain('A  staged.md');
    expect(status).toContain('?? other.md');
  });

  it('rebases when behind origin and pushes', async () => {
    const { origin, c1, c2, env } = await setupOriginAndClones();
    await writeFile(path.join(c2, 'AGENTS.md'), '# Base from clone2\n');
    git(c2, env, 'add', 'AGENTS.md');
    git(c2, env, 'commit', '-q', '-m', 'clone2 edit');
    git(c2, env, 'push', '-q', 'origin', 'main');

    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'clone1 edit\n');
    const { stdout } = await runPublish(c1, env, 'docs(orders): clone1', ['projects/orders']);
    expect(stdout).toContain('Committed and pushed to main.');
    expect(git(origin, env, 'show', 'main:AGENTS.md')).toBe('# Base from clone2');
    expect(git(origin, env, 'show', 'main:projects/orders/overview.md')).toBe('clone1 edit');
  });

  it('commits locally and exits 0 when there is no remote origin', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kb-publish-no-origin-'));
    roots.push(root);
    const env = gitEnv(root);
    git(root, env, 'init', '-q', '-b', 'main');
    await writeFile(path.join(root, 'a.md'), 'hello\n');
    const { stdout } = await runPublish(root, env, 'docs: local', ['a.md']);
    expect(stdout).toContain("Committed. Not pushed: the base has no remote 'origin'.");
    expect(git(root, env, 'log', '-1', '--pretty=%s')).toBe('docs: local');
  });

  it('commits locally and refuses to push from another branch', async () => {
    const { c1, env } = await setupOriginAndClones();
    git(c1, env, 'checkout', '-q', '-b', 'kb/orders-2026-12-20');
    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'branch edit\n');
    await expect(
      runPublish(c1, env, 'docs(orders): branch', ['projects/orders']),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Committed, not pushed: the base is on 'kb/orders-2026-12-20', not on 'main'.",
      ) as unknown,
    });
    expect(git(c1, env, 'log', '-1', '--pretty=%s')).toBe('docs(orders): branch');
  });

  it('aborts rebase on conflict leaving the tree clean', async () => {
    const { c1, c2, env } = await setupOriginAndClones();
    await writeFile(path.join(c2, 'projects/orders/overview.md'), 'remote line\n');
    git(c2, env, 'add', 'projects/orders/overview.md');
    git(c2, env, 'commit', '-q', '-m', 'remote edit');
    git(c2, env, 'push', '-q', 'origin', 'main');

    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'local line\n');
    await expect(
      runPublish(c1, env, 'docs(orders): conflict', ['projects/orders']),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('the same lines changed on origin') as unknown,
    });
    expect(git(c1, env, 'status', '--porcelain')).toBe('');
    await expect(readFile(path.join(c1, '.git/rebase-merge/head-name'), 'utf8')).rejects.toThrow();
  });

  // Token shapes are cut in two: GitHub refuses a push that holds what looks like a real one.
  it.each([
    ['private key', '-----BEGIN RSA PRIVATE KEY-----'],
    ['ghp token', 'ghp' + '_1234567890abcdefghij'],
    ['github_pat token', 'github' + '_pat_1234567890abcd'],
    ['glpat token', 'glpat' + '-abcdefghij12345'],
    ['slack token', 'xoxb' + '-1234567890-abcdef'],
    ['aws key', 'AKIA' + 'IOSFODNN7EXAMPLE'],
    ['sk token', 'sk' + '-1234567890abcdefghij'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig'],
    ['bearer', 'Authorization: Bearer 1234567890abcdefghij'],
    ['url creds', 'https://admin:supersecret@internal.host/repo.git'],
    ['kv password', 'password: mypassword1'],
    ['environment variable', 'DB_PASSWORD=Abcd12345'],
    ['JSON', '"password": "Abcd12345"'],
    ['camel case key', 'the clientSecret: abcdefg1 is used'],
    ['inline code', '`spring.datasource.password=1abcdefgh`'],
    ['added line that looks like a header', '++ b/alice@company.com'],
    ['kv api_key', 'api_key="abcd1234efgh"'],
    ['email', 'alice@company.com'],
    ['iban', 'FR76 3000 6000 0112 3456 7890 189'],
    ['card', '4111-1111-1111-1111'],
  ])('refuses %s without printing the matched value', async (_label, secret) => {
    const { c1, env } = await setupOriginAndClones();
    await writeFile(path.join(c1, 'projects/orders/overview.md'), `line\n${secret}\n`);
    let err: { code?: number; stderr?: string } | undefined;
    try {
      await runPublish(c1, env, 'docs(orders): bad', ['projects/orders']);
    } catch (error) {
      err = error as { code?: number; stderr?: string };
    }
    expect(err?.code).toBe(1);
    expect(err?.stderr).toContain('Nothing committed: possible secret or personal data');
    expect(err?.stderr).toContain('projects/orders/overview.md:2');
    expect(err?.stderr).not.toContain(secret);
    expect(git(c1, env, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('accepts legitimate lines and ignores references/', async () => {
    const { c1, env } = await setupOriginAndClones();
    const okLines = [
      'commit_read: 0123456789abcdef',
      'commit_read: 1234567890123456789012345678901234567890',
      'migration: 20261219123456',
      'longer: 12345678901234567',
      'repo: git@host:team/x.git',
      'repo: https://host/x.git',
      'repo: https://user:<password>@host/x.git',
      'secrets: `jwt.secret` in application.yml',
      'token: JwtTokenFilter',
      'Authorization: Bearer JwtAuthenticationFilterChain',
      'password: ${DB_PASSWORD_V2}',
      'password=<password_of_2026>',
      '| token expiry | `auth/` | `TokenService2` |',
      'id: 0f8fad5b-d9cb-469f-a165-70867728950e',
      'contact: dev@example.com',
    ];
    await writeFile(path.join(c1, 'projects/orders/overview.md'), okLines.join('\n') + '\n');
    await mkdir(path.join(c1, 'references/spec'), { recursive: true });
    await writeFile(path.join(c1, 'references/spec/spec.md'), 'alice@company.com\n');
    const { stdout } = await runPublish(c1, env, 'docs(orders): ok', [
      'projects/orders',
      'references/spec',
    ]);
    expect(stdout).toContain('Committed and pushed to main.');
  });

  it('adds documents for people, and replaces one only when told to', async () => {
    const { origin, c1, env } = await setupOriginAndClones();
    const v1 = path.join(c1, 'docs/app-v1.md');
    await mkdir(path.dirname(v1));
    await writeFile(v1, 'one\n');
    await runPublish(c1, env, 'docs: add app-v1', ['docs/app-v1.md']);

    await writeFile(v1, 'changed\n');
    await writeFile(path.join(c1, 'docs/app-v2.md'), 'two\n');
    const refused = { code: 1, stderr: expect.stringContaining('docs/app-v1.md') as unknown };
    await expect(runPublish(c1, env, 'docs: both', ['docs'])).rejects.toMatchObject(refused);
    expect(git(c1, env, 'diff', '--cached', '--name-only')).toBe('');
    // A new version does not need the old one untouched on disk.
    await runPublish(c1, env, 'docs: add app-v2', ['docs/app-v2.md']);
    expect(git(origin, env, 'show', 'main:docs/app-v1.md')).toBe('one');
    expect(git(origin, env, 'show', 'main:docs/app-v2.md')).toBe('two');

    await rm(v1);
    await expect(runPublish(c1, env, 'docs: drop', ['docs'])).rejects.toMatchObject(refused);

    await writeFile(v1, 'changed\n');
    await run('bash', [publishScript, '--replace-docs', 'docs: replace', 'docs'], {
      env: { ...env, KB_BASE: c1 },
    });
    expect(git(origin, env, 'show', 'main:docs/app-v1.md')).toBe('changed');
  });

  it('finds secrets whatever the file name and the diff settings of the user', async () => {
    const { c1, env } = await setupOriginAndClones();
    git(c1, env, 'config', 'diff.noprefix', 'true');
    git(c1, env, 'config', 'diff.mnemonicPrefix', 'true');
    await writeFile(path.join(c1, 'projects/orders/r\u00e9sum\u00e9 1.md'), 'alice@company.com\n');
    await expect(runPublish(c1, env, 'docs: bad', ['projects/orders'])).rejects.toMatchObject({
      stderr: expect.stringContaining('projects/orders/r\u00e9sum\u00e9 1.md:1') as unknown,
    });
  });

  it.each(['grep', 'awk', 'sed'])(
    'commits nothing when the check itself fails (%s)',
    async (tool) => {
      const { root, c1, env } = await setupOriginAndClones();
      await mkdir(path.join(root, 'bin'));
      await writeFile(path.join(root, 'bin', tool), '#!/bin/sh\nexit 2\n', { mode: 0o755 });
      await writeFile(path.join(c1, 'projects/orders/overview.md'), 'fine\n');
      const broken = { ...env, PATH: `${path.join(root, 'bin')}:${process.env.PATH ?? ''}` };
      await expect(
        runPublish(c1, broken, 'docs: unchecked', ['projects/orders']),
      ).rejects.toMatchObject({ code: 1 });
      expect(git(c1, env, 'log', '-1', '--pretty=%s')).toBe('init');
    },
  );

  it('refuses a secret in an earlier unpushed commit', async () => {
    const { c1, env } = await setupOriginAndClones();
    await writeFile(path.join(c1, 'projects/orders/overview.md'), 'alice@company.com\n');
    git(c1, env, 'add', 'projects/orders/overview.md');
    git(c1, env, 'commit', '-q', '-m', 'hand commit');

    await writeFile(path.join(c1, 'AGENTS.md'), '# Updated base\n');
    let err: { code?: number; stderr?: string } | undefined;
    try {
      await runPublish(c1, env, 'docs: agents', ['AGENTS.md']);
    } catch (error) {
      err = error as { code?: number; stderr?: string };
    }
    expect(err?.code).toBe(1);
    expect(err?.stderr).toContain('possible secret or personal data in the commits to push');
    expect(err?.stderr).toContain('projects/orders/overview.md:1');
    expect(err?.stderr).not.toContain('alice@company.com');
  });
});
