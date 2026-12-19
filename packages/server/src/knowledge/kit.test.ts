import { execFile } from 'node:child_process';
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
    expect(agents).toContain('read\n`MAINTAIN.md` first');
  });

  it('gives every skill a name matching its folder and a description', async () => {
    const names = await skillNames();
    expect(names.sort()).toEqual([
      'kb-explore',
      'kb-fix',
      'kb-index',
      'kb-ingest',
      'kb-review',
      'kb-update',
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

  it('describes the reviewer agent and points it at the review skill', async () => {
    const agent = await read('.github/agents/kb-reviewer.agent.md');
    expect(frontMatter(agent).get('description')).toBeTruthy();
    expect(agent).toContain('.github/skills/kb-review/SKILL.md');
  });

  it('puts the freshness keys in the front matter of every sheet template', async () => {
    for (const template of ['overview.md', 'flow.md']) {
      const keys = frontMatter(await read(`templates/${template}`));
      for (const key of [
        'project',
        'summary',
        'branch_read',
        'commit_read',
        'read_date',
        'status',
      ]) {
        expect(keys.has(key), `${template}: ${key}`).toBe(true);
      }
    }
    for (const key of ['aliases', 'repo', 'reference_branch']) {
      expect(frontMatter(await read('templates/overview.md')).has(key), key).toBe(true);
    }
    expect(frontMatter(await read('templates/reference-summary.md')).has('shared')).toBe(true);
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
