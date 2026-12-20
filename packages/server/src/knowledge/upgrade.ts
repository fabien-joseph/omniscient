import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DEFAULT_KIT_DIR } from './kit.js';
import { KIT_VERSION } from './kit-version.js';
import { usesReviewBranches } from './map-watcher.js';

/** The base cannot be upgraded as it is: nothing was changed. */
export class UpgradeError extends Error {}

/** Where a base records the kit files it was given, to spot the ones changed by hand. */
export const MANIFEST = '.omniscient/kit.json';

interface Manifest {
  /** KIT_VERSION of the kit that last wrote the base; missing before versions existed. */
  version?: number;
  /** Path in the base → sha256 of the kit's version written there. */
  files: Record<string, string>;
}

function readManifest(dir: string): Manifest | undefined {
  const file = path.join(dir, MANIFEST);
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Manifest;
  } catch {
    return undefined;
  }
}

/**
 * sha256 of every kit file with its path, in path order: changes whenever the kit does, so a test
 * can insist that KIT_VERSION moves with it.
 */
export function kitHash(kitDir = DEFAULT_KIT_DIR): string {
  const hash = createHash('sha256');
  for (const [rel, full] of [...kitFiles(kitDir)].sort(([a], [b]) => a.localeCompare(b))) {
    hash.update(`${rel}\0${sha256(readFileSync(full))}\n`);
  }
  return hash.digest('hex');
}

/**
 * How a base's kit compares with this Omniscient's: `current`; `outdated` (run upgrade); `newer`
 * (the base was upgraded by a newer Omniscient: update this one); `unknown` (no version recorded,
 * a base made by hand or before versions: upgrade records one).
 */
export type KitStatus = 'current' | 'outdated' | 'newer' | 'unknown';

export function kitStatus(dir: string, version = KIT_VERSION): KitStatus {
  const recorded = readManifest(dir)?.version;
  if (recorded === undefined) return 'unknown';
  if (recorded < version) return 'outdated';
  return recorded > version ? 'newer' : 'current';
}

/**
 * Kit files that belong to the base once copied: its content, which the kit only starts. Never
 * touched by an upgrade.
 */
const CONTENT = new Set([
  'locations.yaml',
  'glossary.md',
  'system-map.md',
  'references/INDEX.md',
  'projects/.gitkeep',
]);

/** Kit files merged rather than replaced. */
const AGENTS = 'AGENTS.md';
const GITIGNORE = '.gitignore';

/** Kit files removed in newer versions; deleted from a base only when unchanged since the manifest. */
const RETIRED_FILES = ['.github/skills/kb-fix/SKILL.md', '.github/agents/kb-reviewer.agent.md'];

const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

/** Removes empty parent directories of `file`, stopping strictly inside `baseDir`. */
function pruneEmptyDirs(baseDir: string, file: string): void {
  const root = path.resolve(baseDir);
  let current = path.dirname(path.resolve(file));
  while (current !== root && current.startsWith(root + path.sep)) {
    if (readdirSync(current).length > 0) break;
    rmdirSync(current);
    current = path.dirname(current);
  }
}

/** Every file of the kit, as its path in a base (the kit's `gitignore` is `.gitignore` there). */
export function kitFiles(kitDir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const rel = path.relative(kitDir, full).split(path.sep).join('/');
        files.set(rel === 'gitignore' ? GITIGNORE : rel, full);
      }
    }
  };
  walk(kitDir);
  return files;
}

/** The manifest of a base just created from the kit. */
export function writeManifest(dir: string, kitDir = DEFAULT_KIT_DIR): void {
  const files: Record<string, string> = {};
  for (const [rel, full] of kitFiles(kitDir)) {
    if (!CONTENT.has(rel) && rel !== AGENTS && rel !== GITIGNORE) {
      files[rel] = sha256(readFileSync(full));
    }
  }
  mkdirSync(path.join(dir, '.omniscient'), { recursive: true });
  writeFileSync(
    path.join(dir, MANIFEST),
    `${JSON.stringify({ version: KIT_VERSION, files }, null, 2)}\n`,
  );
}

/**
 * The kit's AGENTS.md with the base's own parts: the generated project index and the Team rules
 * section. Undefined when the base's file lacks the index markers.
 */
export function mergeAgents(kit: string, base: string): string | undefined {
  const start = '<!-- kb-index:start';
  const end = '<!-- kb-index:end -->';
  const span = (text: string): [number, number] | undefined => {
    const i = text.indexOf(start);
    const j = text.indexOf(end, i);
    return i < 0 || j < 0 ? undefined : [i, j + end.length];
  };
  const k = span(kit);
  const b = span(base);
  if (!k || !b) return undefined;
  let merged = kit.slice(0, k[0]) + base.slice(b[0], b[1]) + kit.slice(k[1]);
  const rules = '## Team rules';
  const baseRules = base.indexOf(rules);
  const kitRules = merged.indexOf(rules);
  if (baseRules >= 0 && kitRules >= 0) {
    merged = merged.slice(0, kitRules) + base.slice(baseRules).trimEnd() + '\n';
  }
  return merged;
}

/** The base's .gitignore with the kit's rules it lacks appended; its own lines stay. */
function mergeGitignore(kit: string, base: string): string {
  const have = new Set(base.split('\n').map((line) => line.trim()));
  const missing = kit
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && !have.has(line));
  if (missing.length === 0) return base;
  return `${base.trimEnd()}\n\n# Added by an Omniscient kit upgrade\n${missing.join('\n')}\n`;
}

export interface UpgradeOptions {
  kitDir?: string;
  env?: NodeJS.ProcessEnv;
  /** The kit's version; tests play other versions with it. */
  version?: number;
}

/**
 * Brings a base's kit files up to date (ADR 0043): skills, agents, templates, scripts and README
 * are replaced, unless changed by hand since the kit wrote them (then kept, and listed); AGENTS.md
 * keeps the base's index and Team rules; .gitignore gets the kit's missing rules. Content (sheets,
 * references, glossary, system map, locations.yaml) is never touched. Refuses a base with
 * uncommitted changes, and commits the upgrade on its own, so `git revert` undoes it.
 */
export function upgradeKnowledgeBase(dir: string, options: UpgradeOptions = {}): string[] {
  const kitDir = options.kitDir ?? DEFAULT_KIT_DIR;
  const version = options.version ?? KIT_VERSION;
  if (!existsSync(path.join(dir, AGENTS))) {
    throw new UpgradeError(`${dir} is not a knowledge base (no AGENTS.md): create one with init`);
  }
  const recorded = readManifest(dir);
  if (recorded?.version !== undefined && recorded.version > version) {
    throw new UpgradeError(
      `the base's kit (v${String(recorded.version)}) is newer than this Omniscient's ` +
        `(v${String(version)}): update Omniscient first (git pull, npm ci, npm run build); nothing was changed`,
    );
  }
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      env: options.env ?? process.env,
      encoding: 'utf8',
      stdio: 'pipe',
    });
  let status: string;
  try {
    status = git('status', '--porcelain');
  } catch {
    throw new UpgradeError(`${dir} is not a git repository: nothing was changed`);
  }
  if (status.trim() !== '') {
    throw new UpgradeError(`${dir} has uncommitted changes: commit or stash them first`);
  }

  const manifestPath = path.join(dir, MANIFEST);
  const updated: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const kept: string[] = [];
  const files: Record<string, string> = {};

  for (const [rel, full] of kitFiles(kitDir)) {
    if (CONTENT.has(rel)) continue;
    const target = path.join(dir, rel);
    const kit = readFileSync(full, 'utf8');
    const current = existsSync(target) ? readFileSync(target, 'utf8') : undefined;

    if (rel === AGENTS || rel === GITIGNORE) {
      const merged =
        current === undefined
          ? kit
          : rel === AGENTS
            ? mergeAgents(kit, current)
            : mergeGitignore(kit, current);
      if (merged === undefined) {
        kept.push(`${rel} (no project index markers: merge it by hand from ${full})`);
      } else if (merged !== current) {
        writeFileSync(target, merged);
        updated.push(rel);
      }
      continue;
    }

    files[rel] = sha256(kit);
    if (current === undefined) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, kit);
      added.push(rel);
    } else if (current !== kit) {
      // Without a record (a base made by hand), the file is taken as the kit's.
      const before = recorded?.files[rel];
      if (before !== undefined && before !== sha256(current)) {
        kept.push(`${rel} (changed by hand; the kit's version: ${full})`);
        files[rel] = before;
      } else {
        writeFileSync(target, kit);
        updated.push(rel);
      }
    }
  }
  // Remove retired kit files when they match the manifest; otherwise keep and report them.
  for (const rel of RETIRED_FILES) {
    const target = path.join(dir, rel);
    if (!existsSync(target)) continue;
    const before = recorded?.files[rel];
    if (before !== undefined && before === sha256(readFileSync(target))) {
      unlinkSync(target);
      pruneEmptyDirs(dir, target);
      removed.push(rel);
    } else {
      kept.push(`${rel} (retired, changed by hand: review and remove it)`);
    }
  }

  mkdirSync(path.dirname(manifestPath), { recursive: true });
  writeFileSync(manifestPath, `${JSON.stringify({ version, files }, null, 2)}\n`);

  const lines: string[] = [];
  if (updated.length === 0 && added.length === 0 && removed.length === 0) {
    lines.push(`The kit files are up to date (v${String(version)}).`);
  } else {
    lines.push(`Kit v${String(version)}:`);
  }
  for (const rel of updated) lines.push(`updated  ${rel}`);
  for (const rel of added) lines.push(`added    ${rel}`);
  for (const rel of removed) lines.push(`removed  ${rel}`);
  for (const note of kept) lines.push(`kept     ${note}`);

  if (
    (recorded?.version === undefined || recorded.version < 8) &&
    version >= 8 &&
    !usesReviewBranches(dir)
  ) {
    lines.push(
      'Sheets are now committed and pushed on the default branch; to keep review branches, add "- Use review branches." under Team rules in AGENTS.md.',
    );
  }

  if (git('status', '--porcelain').trim() !== '') {
    try {
      git('add', '-A');
      git('commit', '-q', '-m', 'Update the Omniscient kit');
      lines.push('Committed: "Update the Omniscient kit" (undo with git revert HEAD).');
    } catch (error) {
      const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
      lines.push(`Not committed (${detail ?? 'git failed'}): review and commit the changes.`);
    }
  }
  lines.push('New conversations use the new rules; open ones keep the old.');
  return lines;
}
