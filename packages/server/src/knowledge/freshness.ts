import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../agent-args.js';
import { projectsRoot, topLevelValue } from './agent-access.js';

const execFileAsync = promisify(execFile);

/** Minimum number of source files in a new folder before it flags a map as stale. */
export const MIN_NEW_FOLDER_FILES = 3;
/** Minimum number of changed source files for the bulk-change staleness rule. */
export const MIN_CHANGED_SOURCE_FILES = 15;
/** Minimum fraction of source files changed (relative to `commit_read`) for the bulk-change rule. */
export const MIN_CHANGED_SOURCE_RATIO = 0.1;
/** A new folder this large counts wherever it is. */
export const LARGE_NEW_FOLDER_FILES = 10;
/** Maximum number of names listed per staleness reason before summarizing the rest. */
export const MAX_LISTED_ITEMS = 5;
/** Maximum number of recent commits listed in a map status. */
export const MAX_LISTED_COMMITS = 10;
/** Maximum length of a cleaned commit subject placed in a prompt. */
const MAX_COMMIT_SUBJECT_LENGTH = 100;
/** Names shorter than this are ignored by `mentionedMaps` to avoid noisy matches. */
export const MIN_MENTION_LENGTH = 2;
/** Minimum identifier length checked against removed diff lines. */
export const MIN_IDENTIFIER_LENGTH = 4;
/** Maximum number of file paths passed to a single `git diff` command. */
export const DIFF_PATH_CHUNK_SIZE = 200;
/** Maximum number of concurrent `git grep` processes. */
export const MAX_GREP_CONCURRENCY = 8;
/** Timeout for local git commands. */
export const GIT_TIMEOUT_MS = 15_000;
/** Timeout for `git fetch origin`. */
export const GIT_FETCH_TIMEOUT_MS = 8_000;
/** Output buffer limit for git commands that inspect whole trees or diffs. */
export const GIT_MAX_BUFFER = 64 * 1024 * 1024;
/** SSH connect timeout used during non-interactive fetches. */
export const SSH_CONNECT_TIMEOUT_S = 5;

const BRANCH_RE = /^[A-Za-z0-9][\w./-]*$/;
const COMMIT_RE = /^[0-9a-f]{4,64}$/i;
const IDENTIFIER_RE = /^[@.#/]?[\w$][\w$.:#/-]*(\(\))?$/;
const GLOB_RE = /[*?[\]{}]/;
const FRONT_MATTER_RE = /^---[ \t]*\r?\n([\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const BACKTICK_RE = /(?<!`)`(?!`)([^`\r\n]+)(?<!`)`(?!`)/g;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

const DOC_EXTENSIONS = ['.md', '.mdx', '.adoc', '.txt'];
const DOC_DIRS = new Set(['docs']);
const LOCK_FILES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'go.sum']);
const TEST_DIRS = new Set(['test', 'tests', '__tests__', 'e2e']);
const ASSET_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.ico',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
];
const TEST_FILE_PATTERNS = [
  /\.(test|spec)\.[^.]+$/i,
  /(Test|Tests|IT)\.java$/,
  /_test\.go$/i,
  /^test_.*\.py$/i,
];

/** A parsed project map from `<base>/projects/<id>/overview.md`. */
export interface ProjectMap {
  /** Folder name under `projects/`. */
  id: string;
  /** `id` plus front matter aliases, without duplicates nor words common to other maps. */
  names: string[];
  /** What people call it: the first alias, else the id. */
  title: string;
  /** Absolute path to `overview.md`. */
  sheet: string;
  /** `reference_branch` from front matter, defaulting to `'main'`. */
  branch: string;
  /** `commit_read` from front matter, or `''` when missing. */
  commitRead: string;
  /** `repo` from front matter, or `''` when missing. */
  repo: string;
  /** Deduplicated backticked tokens from `overview.md` and `flows/*.md` bodies. */
  anchors: string[];
}

/** Freshness verdict for a project map. */
export type MapState = 'current' | 'stale' | 'unknown';

/** A commit on the reference branch since `commit_read`. */
export interface MapCommit {
  sha: string;
  date: string;
  subject: string;
}

/** Result of checking a project map against its repository. */
export interface MapStatus {
  project: string;
  state: MapState;
  /** Short English lines explaining why the map is stale or could not be checked. */
  reasons: string[];
  /** Absolute path to the local clone when found. */
  clone?: string;
  /** Ref compared against, such as `'origin/main'` or `'main'`. */
  ref?: string;
  /** Full SHA of `ref`. */
  target?: string;
  commitRead?: string;
  /** Number of changed files (including non-source files) between `commitRead` and `target`. */
  changedFiles: number;
  /** Number of non-merge commits between `commitRead` and `target`. */
  commitCount: number;
  /** Latest non-merge commits between `commitRead` and `target`, newest first. */
  commits: MapCommit[];
  /** `false` when `origin` could not be reached or fetching was disabled. */
  fetched: boolean;
}

/** Options for {@link checkMap}. */
export interface CheckMapOptions {
  baseDir: string;
  home: string;
  /** Fetch the reference branch from `origin` before comparing. Defaults to `true`. */
  fetch?: boolean;
  /** Environment passed to git commands. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Read every project map in `<baseDir>/projects/`, sorted by project id. Folders without a
 * readable `overview.md` or valid front matter are skipped.
 */
export function readMaps(baseDir: string): ProjectMap[] {
  const projectsDir = path.join(baseDir, 'projects');
  let entries;
  try {
    entries = readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const maps: ProjectMap[] = [];
  const texts = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const projectDir = path.join(projectsDir, id);
    const sheet = path.resolve(projectDir, 'overview.md');
    let text: string;
    try {
      text = readFileSync(sheet, 'utf8');
    } catch {
      continue;
    }

    const parsed = parseFrontMatter(text);
    if (!parsed) continue;

    const aliases = parseInlineList(topLevelValue(parsed.front, 'aliases'));
    const names = deduplicateNames([id, ...aliases]);
    const branch = topLevelValue(parsed.front, 'reference_branch') ?? 'main';
    const commitRead = topLevelValue(parsed.front, 'commit_read') ?? '';
    const repo = topLevelValue(parsed.front, 'repo') ?? '';

    texts.set(id, `${topLevelValue(parsed.front, 'summary') ?? ''}\n${parsed.body}`);

    const anchorSet = new Set<string>();
    collectAnchors(parsed.body, anchorSet);
    collectFlowAnchors(path.join(projectDir, 'flows'), anchorSet);

    maps.push({
      id,
      names,
      title: aliases[0] ?? id,
      sheet,
      branch,
      commitRead,
      repo,
      anchors: [...anchorSet],
    });
  }

  for (const map of maps) {
    map.names = map.names.filter((name) => !isCommonWord(name, map.id, texts));
  }
  return maps.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * True for an alias that is one word of its project's id and that another map uses too: "payment"
 * for `ecom-payment` says nothing of the project, unlike "muscu" for `muscu-app`.
 */
function isCommonWord(name: string, id: string, texts: ReadonlyMap<string, string>): boolean {
  const words = id.toLowerCase().split(/[-_]/);
  if (words.length < 2 || !words.includes(name.toLowerCase())) return false;
  return [...texts].some(([other, text]) => other !== id && matchesName(text, name));
}

/**
 * Return the maps whose id or alias appears as a whole word in `text`. Spaces, hyphens and
 * underscores in a name are treated as equivalent optional-run separators, and Unicode
 * letters/digits, hyphens and underscores directly adjacent to a match prevent matching.
 */
export function mentionedMaps(text: string, maps: readonly ProjectMap[]): ProjectMap[] {
  return maps.filter((map) => map.names.some((name) => matchesName(text, name)));
}

/**
 * Locate the first existing git clone for `map`, checking `locations.local.yaml`,
 * `locations.yaml`, `<root>/<id>`, and `<root>/<repo path>` in that order.
 */
export function findClone(map: ProjectMap, baseDir: string, home: string): string | undefined {
  const root = projectsRoot(baseDir, home);
  const candidates: string[] = [];

  for (const file of ['locations.local.yaml', 'locations.yaml']) {
    let text: string;
    try {
      text = readFileSync(path.join(baseDir, file), 'utf8');
    } catch {
      continue;
    }
    const raw = readProjectLocationPath(text, map.id);
    if (raw === undefined) continue;
    const expanded = expandLocation(raw, home, root);
    if (expanded !== undefined) candidates.push(path.resolve(baseDir, expanded));
  }

  if (root !== undefined) {
    candidates.push(path.join(root, map.id));
    const relativeRepo = repoPath(map.repo);
    if (relativeRepo !== undefined) candidates.push(path.join(root, relativeRepo));
  }

  for (const candidate of candidates) {
    if (isGitClone(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Check whether a project map is still aligned with its reference branch using git alone.
 * Never touches the user's checked-out branch or working tree, and never throws.
 */
export async function checkMap(map: ProjectMap, options: CheckMapOptions): Promise<MapStatus> {
  const clone = findClone(map, options.baseDir, options.home);
  if (clone === undefined) {
    return {
      project: map.id,
      state: 'unknown',
      reasons: ['clone not found'],
      changedFiles: 0,
      ...emptyCommits(),
      fetched: false,
    };
  }

  if (!BRANCH_RE.test(map.branch) || map.branch.includes('..')) {
    return {
      project: map.id,
      state: 'unknown',
      reasons: [`invalid reference branch: ${map.branch}`],
      clone,
      commitRead: map.commitRead,
      changedFiles: 0,
      ...emptyCommits(),
      fetched: false,
    };
  }

  if (map.commitRead === '') {
    return {
      project: map.id,
      state: 'unknown',
      reasons: ['commit_read is missing'],
      clone,
      changedFiles: 0,
      ...emptyCommits(),
      fetched: false,
    };
  }

  if (!COMMIT_RE.test(map.commitRead)) {
    return {
      project: map.id,
      state: 'unknown',
      reasons: [`invalid commit_read: ${map.commitRead}`],
      clone,
      commitRead: map.commitRead,
      changedFiles: 0,
      ...emptyCommits(),
      fetched: false,
    };
  }

  const baseEnv = options.env ?? process.env;
  const shouldFetch = options.fetch ?? true;
  let fetched = false;
  let ref: string | undefined;
  let target: string | undefined;

  try {
    fetched = shouldFetch ? await fetchOriginBranch(clone, map.branch, baseEnv) : false;

    const chosen = await chooseRef(clone, map.branch, baseEnv);
    if (!chosen) {
      return {
        project: map.id,
        state: 'unknown',
        reasons: [`reference branch ${map.branch} not found`],
        clone,
        commitRead: map.commitRead,
        changedFiles: 0,
        ...emptyCommits(),
        fetched,
      };
    }
    ref = chosen.ref;
    target = chosen.target;

    const readFull = await resolveCommit(clone, map.commitRead, baseEnv);
    if (readFull === undefined) {
      return {
        project: map.id,
        state: 'stale',
        reasons: [`commit ${map.commitRead} is no longer in the repository`],
        clone,
        ref,
        target,
        commitRead: map.commitRead,
        changedFiles: 0,
        ...emptyCommits(),
        fetched,
      };
    }

    if (readFull === target || (await isAncestor(clone, target, readFull, baseEnv))) {
      return {
        project: map.id,
        state: 'current',
        reasons: [],
        clone,
        ref,
        target,
        commitRead: map.commitRead,
        changedFiles: 0,
        ...emptyCommits(),
        fetched,
      };
    }

    const [changes, oldTree, newTree, recentCommits] = await Promise.all([
      diffNameStatus(clone, readFull, target, baseEnv),
      listTree(clone, readFull, baseEnv),
      listTree(clone, target, baseEnv),
      listCommits(clone, readFull, target, baseEnv),
    ]);

    const oldFiles = new Set(oldTree);
    const newFiles = new Set(newTree);
    const oldDirs = collectParentDirs(oldTree);
    const newDirs = collectParentDirs(newTree);

    const reasons: string[] = [];

    const { pathAnchors, citedPaths, gonePaths } = findGonePaths(
      map.anchors,
      oldFiles,
      oldDirs,
      newFiles,
      newDirs,
    );
    if (gonePaths.length > 0) {
      reasons.push(`cited path gone: ${formatList(gonePaths)}`);
    }

    const goneNames = await findGoneNames(
      clone,
      readFull,
      target,
      map.anchors,
      pathAnchors,
      changes,
      baseEnv,
    );
    if (goneNames.length > 0) {
      reasons.push(`cited name gone: ${formatList(goneNames)}`);
    }

    const newFolders = findNewFolders(oldDirs, newDirs, newTree, citedPaths);
    if (newFolders.length > 0) {
      const formatted = formatList(newFolders.map((f) => `${f.path} (${String(f.count)} files)`));
      reasons.push(`new folder: ${formatted}`);
    }

    const oldSourceCount = oldTree.filter(isSourceFile).length;
    const changedSourceCount = changes.filter((change) => isSourceFile(change.path)).length;
    if (
      oldSourceCount > 0 &&
      changedSourceCount >= MIN_CHANGED_SOURCE_FILES &&
      changedSourceCount / oldSourceCount >= MIN_CHANGED_SOURCE_RATIO
    ) {
      reasons.push(
        `${String(changedSourceCount)} source files changed (the map was written for ${String(oldSourceCount)})`,
      );
    }

    return {
      project: map.id,
      state: reasons.length > 0 ? 'stale' : 'current',
      reasons,
      clone,
      ref,
      target,
      commitRead: map.commitRead,
      changedFiles: changes.length,
      ...recentCommits,
      fetched,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const firstLine = (message.split(/\r?\n/, 1)[0] ?? message).trim();
    return {
      project: map.id,
      state: 'unknown',
      reasons: [firstLine === '' ? 'git command failed' : firstLine],
      clone,
      ...(ref !== undefined ? { ref } : {}),
      ...(target !== undefined ? { target } : {}),
      commitRead: map.commitRead,
      changedFiles: 0,
      ...emptyCommits(),
      fetched,
    };
  }
}

function parseFrontMatter(text: string): { front: string; body: string } | undefined {
  const match = FRONT_MATTER_RE.exec(text);
  if (!match) return undefined;
  return {
    front: match[1] ?? '',
    body: text.slice(match[0].length),
  };
}

function parseInlineList(value: string | undefined): string[] {
  if (value === undefined) return [];
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (inner === '') return [];
  return inner
    .split(',')
    .map((item) => stripQuotes(item.trim()))
    .filter((item) => item !== '');
}

function stripQuotes(value: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(value);
  return quoted ? (quoted[2] ?? '') : value;
}

function deduplicateNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed === '') continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function collectAnchors(body: string, out: Set<string>): void {
  const withoutComments = body.replace(HTML_COMMENT_RE, '');
  BACKTICK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BACKTICK_RE.exec(withoutComments)) !== null) {
    const token = (match[1] ?? '').trim();
    if (token !== '') out.add(token);
  }
}

function collectFlowAnchors(flowsDir: string, out: Set<string>): void {
  let entries;
  try {
    entries = readdirSync(flowsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(path.join(flowsDir, file), 'utf8');
    } catch {
      continue;
    }
    const body = parseFrontMatter(text)?.body ?? text;
    collectAnchors(body, out);
  }
}

function matchesName(text: string, name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length < MIN_MENTION_LENGTH) return false;
  const parts = trimmed.split(/[\s_-]+/).filter((part) => part !== '');
  if (parts.length === 0) return false;
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = `(?<![\\p{L}\\p{N}_-])${escaped.join('[\\s_-]*')}(?![\\p{L}\\p{N}_-])`;
  return new RegExp(pattern, 'iu').test(text);
}

/**
 * Tiny indentation-based reader for `projects.<id>.path` in `locations*.yaml`, avoiding a YAML
 * dependency. Comments and blank lines are ignored.
 */
function readProjectLocationPath(text: string, projectId: string): string | undefined {
  let inProjects = false;
  let projectIndent: number | undefined;
  let fieldIndent: number | undefined;
  let inProject = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const indent = rawLine.length - rawLine.trimStart().length;

    if (indent === 0) {
      inProjects = /^projects:\s*(?:#.*)?$/.test(trimmed);
      projectIndent = undefined;
      fieldIndent = undefined;
      inProject = false;
      continue;
    }

    if (!inProjects) continue;

    if (inProject && projectIndent !== undefined && indent <= projectIndent) {
      inProject = false;
      fieldIndent = undefined;
    }

    if (!inProject) {
      projectIndent ??= indent;
      if (indent !== projectIndent) continue;
      const keyMatch = /^([^:]+):\s*(?:#.*)?$/.exec(trimmed);
      if (keyMatch && stripQuotes((keyMatch[1] ?? '').trim()) === projectId) {
        inProject = true;
      }
      continue;
    }

    fieldIndent ??= indent;
    if (indent !== fieldIndent) continue;

    const pathMatch = /^path:\s*(.*)$/.exec(trimmed);
    if (!pathMatch) continue;
    let value = (pathMatch[1] ?? '').trim();
    const quoted = /^(["'])(.*)\1/.exec(value);
    value = quoted ? (quoted[2] ?? '') : value.replace(/\s+#.*$/, '').trim();
    return value === '' ? undefined : value;
  }

  return undefined;
}

function expandLocation(value: string, home: string, root: string | undefined): string | undefined {
  let expanded = value;
  if (expanded.includes('${root}')) {
    if (root === undefined) return undefined;
    expanded = expanded.replaceAll('${root}', root);
  }
  return expandHome(expanded, home);
}

function repoPath(repo: string): string | undefined {
  const trimmed = repo.trim();
  if (trimmed === '') return undefined;

  let rawPath: string | undefined;
  const schemeMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+\/(.*)$/.exec(trimmed);
  if (schemeMatch) {
    rawPath = schemeMatch[1] ?? '';
  } else {
    const scpMatch = /^(?:[^@/\s]+@)?[^:/\s]+:(.*)$/.exec(trimmed);
    if (scpMatch) rawPath = scpMatch[1] ?? '';
  }

  if (rawPath === undefined) return undefined;
  rawPath = rawPath.replace(/\.git\/?$/, '').replace(/^\/+|\/+$/g, '');
  if (rawPath === '') return undefined;

  const segments = rawPath.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    return undefined;
  }
  return segments.join(path.sep);
}

function isGitClone(dir: string): boolean {
  try {
    return statSync(dir).isDirectory() && existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

async function runGit(
  clone: string,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  options?: { timeout?: number; extraEnv?: Record<string, string> },
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('git', ['-C', clone, '--no-optional-locks', ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    timeout: options?.timeout ?? GIT_TIMEOUT_MS,
    env: {
      ...baseEnv,
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      ...options?.extraEnv,
    },
  });
}

async function gitSucceeds(
  clone: string,
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await runGit(clone, args, baseEnv);
    return true;
  } catch (error) {
    if (exitCode(error) === 1) return false;
    throw error;
  }
}

function exitCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    if (typeof error.code === 'number') return error.code;
  }
  return undefined;
}

async function fetchOriginBranch(
  clone: string,
  branch: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<boolean> {
  const { stdout } = await runGit(clone, ['remote'], baseEnv);
  const remotes = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (!remotes.includes('origin')) return true;

  let sshCommand = baseEnv.GIT_SSH_COMMAND?.trim();
  if (!sshCommand) {
    try {
      const configured = (
        await runGit(clone, ['config', '--get', 'core.sshCommand'], baseEnv)
      ).stdout.trim();
      if (configured !== '') sshCommand = configured;
    } catch {
      // No core.sshCommand configured; fall back to plain ssh.
    }
  }
  sshCommand = `${sshCommand ?? 'ssh'} -o BatchMode=yes -o ConnectTimeout=${String(SSH_CONNECT_TIMEOUT_S)}`;

  try {
    await runGit(
      clone,
      [
        'fetch',
        '--quiet',
        '--no-tags',
        '--no-recurse-submodules',
        '--no-write-fetch-head',
        'origin',
        `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
      ],
      baseEnv,
      {
        timeout: GIT_FETCH_TIMEOUT_MS,
        extraEnv: {
          GIT_ASKPASS: '',
          SSH_ASKPASS_REQUIRE: 'never',
          GIT_SSH_COMMAND: sshCommand,
        },
      },
    );
    return true;
  } catch {
    return false;
  }
}

async function resolveCommit(
  clone: string,
  rev: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(
      clone,
      ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`],
      baseEnv,
    );
    const sha = stdout.trim();
    return sha === '' ? undefined : sha;
  } catch (error) {
    if (exitCode(error) === 1) return undefined;
    throw error;
  }
}

async function isAncestor(
  clone: string,
  ancestor: string,
  descendant: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<boolean> {
  return gitSucceeds(clone, ['merge-base', '--is-ancestor', ancestor, descendant], baseEnv);
}

async function chooseRef(
  clone: string,
  branch: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<{ ref: string; target: string } | undefined> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  const localRef = `refs/heads/${branch}`;
  const [remoteFull, localFull] = await Promise.all([
    resolveCommit(clone, remoteRef, baseEnv),
    resolveCommit(clone, localRef, baseEnv),
  ]);

  if (remoteFull === undefined && localFull === undefined) return undefined;
  if (remoteFull === undefined && localFull !== undefined) {
    return { ref: branch, target: localFull };
  }
  if (remoteFull !== undefined && localFull === undefined) {
    return { ref: `origin/${branch}`, target: remoteFull };
  }

  // Both exist: prefer local only when it strictly contains origin.
  const local = localFull ?? '';
  const remote = remoteFull ?? '';
  if (local !== remote && (await isAncestor(clone, remote, local, baseEnv))) {
    return { ref: branch, target: local };
  }
  return { ref: `origin/${branch}`, target: remote };
}

interface FileChange {
  status: string;
  path: string;
}

async function diffNameStatus(
  clone: string,
  from: string,
  to: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<FileChange[]> {
  const { stdout } = await runGit(
    clone,
    ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', from, to],
    baseEnv,
  );
  const parts = stdout.split('\0');
  const changes: FileChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const filePath = parts[i + 1];
    if (status === undefined || status === '' || filePath === undefined || filePath === '') {
      continue;
    }
    changes.push({ status, path: filePath });
  }
  return changes;
}

async function listTree(
  clone: string,
  commit: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<string[]> {
  const { stdout } = await runGit(clone, ['ls-tree', '-r', '-z', '--name-only', commit], baseEnv);
  return stdout.split('\0').filter((filePath) => filePath !== '');
}

/**
 * Filter out documentation, lockfiles, tests, media/fonts, and dot-folders so bulk-change and
 * new-folder signals only count code that a map describes.
 */
function isSourceFile(filePath: string): boolean {
  const segments = filePath.split('/');
  const baseName = segments.at(-1) ?? '';
  const lowerBase = baseName.toLowerCase();
  const dirs = segments.slice(0, -1);

  if (dirs.some((dir) => dir.startsWith('.'))) return false;
  if (dirs.some((dir) => DOC_DIRS.has(dir.toLowerCase()))) return false;
  if (dirs.some((dir) => TEST_DIRS.has(dir.toLowerCase()))) return false;
  if (LOCK_FILES.has(lowerBase) || lowerBase.endsWith('.lock')) return false;
  if (DOC_EXTENSIONS.some((ext) => lowerBase.endsWith(ext))) return false;
  if (ASSET_EXTENSIONS.some((ext) => lowerBase.endsWith(ext))) return false;
  if (TEST_FILE_PATTERNS.some((pattern) => pattern.test(baseName))) return false;

  return true;
}

function collectParentDirs(files: readonly string[]): Set<string> {
  const dirs = new Set<string>();
  for (const file of files) {
    let slash = file.indexOf('/');
    while (slash !== -1) {
      dirs.add(file.slice(0, slash));
      slash = file.indexOf('/', slash + 1);
    }
  }
  return dirs;
}

function normalizePathAnchor(anchor: string): string | undefined {
  const trimmed = anchor.trim();
  if (trimmed === '' || GLOB_RE.test(trimmed)) return undefined;
  const normalized = trimmed
    .replace(/(?:#.*|:\d+(?::\d+)?)$/, '')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  return normalized === '' ? undefined : normalized;
}

/** Paths of a tree indexed by their last segment, to resolve abbreviated anchors without scanning. */
type SuffixIndex = Map<string, { path: string; form: string; stripped: boolean }[]>;

/**
 * Indexes every file and folder by its last segment, and files also by their name without the last
 * extension (`query/QueryEngine` for `query/QueryEngine.java`).
 */
function buildSuffixIndex(files: ReadonlySet<string>, dirs: ReadonlySet<string>): SuffixIndex {
  const index: SuffixIndex = new Map();
  const add = (path: string, form: string, stripped: boolean): void => {
    const key = form.slice(form.lastIndexOf('/') + 1);
    const entries = index.get(key);
    if (entries) entries.push({ path, form, stripped });
    else index.set(key, [{ path, form, stripped }]);
  };
  for (const dir of dirs) add(dir, dir, false);
  for (const file of files) {
    add(file, file, false);
    const dot = file.lastIndexOf('.');
    if (dot > file.lastIndexOf('/') + 1) add(file, file.slice(0, dot), true);
  }
  return index;
}

/**
 * The part of an abbreviated anchor that can be matched as a path suffix, or undefined when the
 * anchor is not a path: routes, URLs, text with spaces, `..` segments, a bare name without an
 * extension, or nothing after an ellipsis. `fullName` is set when only a file's full name may match.
 */
function abbreviatedSuffix(candidate: string): { suffix: string; fullName: boolean } | undefined {
  if (candidate.startsWith('/') || /\s|:\/\//.test(candidate)) return undefined;
  const segments = candidate.split('/');
  if (segments.includes('..')) return undefined;
  const lastEllipsis = segments.findLastIndex((segment) => segment === '...' || segment === '…');
  const suffix = segments.slice(lastEllipsis + 1).join('/');
  if (suffix === '') return undefined;
  if (segments.length === 1) {
    return /.\.[^.]+$/.test(suffix) ? { suffix, fullName: true } : undefined;
  }
  return { suffix, fullName: false };
}

/** Paths of the tree that end with `suffix` on segment boundaries. */
function matchSuffix(index: SuffixIndex, suffix: string, fullName: boolean): Set<string> {
  const matches = new Set<string>();
  const entries = index.get(suffix.slice(suffix.lastIndexOf('/') + 1)) ?? [];
  for (const { path, form, stripped } of entries) {
    if (fullName && stripped) continue;
    if (form === suffix || form.endsWith(`/${suffix}`)) matches.add(path);
  }
  return matches;
}

function findGonePaths(
  anchors: readonly string[],
  oldFiles: ReadonlySet<string>,
  oldDirs: ReadonlySet<string>,
  newFiles: ReadonlySet<string>,
  newDirs: ReadonlySet<string>,
): { pathAnchors: Set<string>; citedPaths: Set<string>; gonePaths: string[] } {
  const pathAnchors = new Set<string>();
  const citedPaths = new Set<string>();
  const goneSet = new Set<string>();
  let oldIndex: SuffixIndex | undefined;
  let newIndex: SuffixIndex | undefined;

  for (const anchor of anchors) {
    const candidate = normalizePathAnchor(anchor);
    if (candidate === undefined) continue;
    if (oldFiles.has(candidate) || oldDirs.has(candidate)) {
      pathAnchors.add(anchor);
      citedPaths.add(candidate);
      if (!newFiles.has(candidate) && !newDirs.has(candidate)) {
        goneSet.add(candidate);
      }
      continue;
    }

    // Maps often abbreviate paths: a single match in the old tree means the anchor cites it.
    const abbreviated = abbreviatedSuffix(candidate);
    if (abbreviated === undefined) continue;
    const { suffix, fullName } = abbreviated;
    oldIndex ??= buildSuffixIndex(oldFiles, oldDirs);
    const oldMatches = matchSuffix(oldIndex, suffix, fullName);
    if (oldMatches.size !== 1) continue;
    pathAnchors.add(anchor);
    for (const cited of oldMatches) citedPaths.add(cited);
    newIndex ??= buildSuffixIndex(newFiles, newDirs);
    if (matchSuffix(newIndex, suffix, fullName).size === 0) goneSet.add(candidate);
  }

  return { pathAnchors, citedPaths, gonePaths: [...goneSet] };
}

async function findGoneNames(
  clone: string,
  from: string,
  to: string,
  anchors: readonly string[],
  pathAnchors: ReadonlySet<string>,
  changes: readonly FileChange[],
  baseEnv: NodeJS.ProcessEnv,
): Promise<string[]> {
  const tokenSet = new Set<string>();
  for (const anchor of anchors) {
    if (pathAnchors.has(anchor)) continue;
    const trimmed = anchor.trim();
    if (!IDENTIFIER_RE.test(trimmed)) continue;
    const token = trimmed.endsWith('()') ? trimmed.slice(0, -2) : trimmed;
    if (token.length >= MIN_IDENTIFIER_LENGTH) tokenSet.add(token);
  }
  if (tokenSet.size === 0) return [];

  const modifiedOrDeleted = changes
    .filter((change) => change.status !== 'A' && isSourceFile(change.path))
    .map((change) => change.path);
  if (modifiedOrDeleted.length === 0) return [];

  const removedLines: string[] = [];
  for (let i = 0; i < modifiedOrDeleted.length; i += DIFF_PATH_CHUNK_SIZE) {
    const chunk = modifiedOrDeleted.slice(i, i + DIFF_PATH_CHUNK_SIZE);
    const { stdout } = await runGit(
      clone,
      [
        'diff',
        '-U0',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--no-renames',
        from,
        to,
        '--',
        ...chunk.map((file) => `:(literal)${file}`),
      ],
      baseEnv,
    );
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('-') && !line.startsWith('--- ')) {
        removedLines.push(line.slice(1));
      }
    }
  }
  if (removedLines.length === 0) return [];

  const removedCandidates = [...tokenSet].filter((token) =>
    removedLines.some((line) => line.includes(token)),
  );
  if (removedCandidates.length === 0) return [];

  const gone: string[] = [];
  await runWithConcurrency(removedCandidates, MAX_GREP_CONCURRENCY, async (token) => {
    const found = await gitSucceeds(clone, ['grep', '-q', '-F', '-e', token, to], baseEnv);
    if (!found) gone.push(token);
  });

  // Preserve the original anchor order regardless of grep completion order.
  const goneSet = new Set(gone);
  return removedCandidates.filter((token) => goneSet.has(token));
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const count = Math.min(limit, items.length);
  const runners = Array.from({ length: count }, async () => {
    while (index < items.length) {
      const current = index++;
      const item = items[current];
      if (item !== undefined) await worker(item);
    }
  });
  await Promise.all(runners);
}

/**
 * New folders a map should know: near the root, inside or next to a place it cites, or large. A
 * small folder deep in a zone the map only names as a whole changes nothing in it.
 */
function findNewFolders(
  oldDirs: ReadonlySet<string>,
  newDirs: ReadonlySet<string>,
  newTree: readonly string[],
  citedPaths: ReadonlySet<string>,
): { path: string; count: number }[] {
  const parentOf = (dir: string) => dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
  const citedParents = new Set([...citedPaths].map(parentOf));
  const topmost = new Set<string>();
  for (const dir of newDirs) {
    if (oldDirs.has(dir)) continue;
    const slash = dir.lastIndexOf('/');
    const parent = slash === -1 ? undefined : dir.slice(0, slash);
    if (parent === undefined || oldDirs.has(parent)) topmost.add(dir);
  }
  if (topmost.size === 0) return [];

  const newSourceFiles = newTree.filter(isSourceFile);
  const results: { path: string; count: number }[] = [];
  for (const dir of [...topmost].sort((a, b) => a.localeCompare(b))) {
    const prefix = `${dir}/`;
    const count = newSourceFiles.filter((file) => file.startsWith(prefix)).length;
    const parent = parentOf(dir);
    const noticed =
      count >= LARGE_NEW_FOLDER_FILES ||
      dir.split('/').length <= 2 ||
      citedPaths.has(parent) ||
      citedParents.has(parent);
    if (noticed && count >= MIN_NEW_FOLDER_FILES) results.push({ path: dir, count });
  }
  return results;
}

function emptyCommits(): Pick<MapStatus, 'commitCount' | 'commits'> {
  return { commitCount: 0, commits: [] };
}

/**
 * Strip control characters and angle brackets from untrusted commit subjects before they enter a
 * prompt, so a subject cannot inject tags or break note formatting.
 */
function cleanCommitSubject(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}<>]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= MAX_COMMIT_SUBJECT_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_COMMIT_SUBJECT_LENGTH - 1)}…`;
}

async function listCommits(
  clone: string,
  from: string,
  to: string,
  baseEnv: NodeJS.ProcessEnv,
): Promise<Pick<MapStatus, 'commitCount' | 'commits'>> {
  const range = `${from}..${to}`;
  const [countRes, logRes] = await Promise.all([
    runGit(clone, ['rev-list', '--count', '--no-merges', range], baseEnv),
    runGit(
      clone,
      [
        'log',
        '--no-merges',
        '--no-show-signature',
        '--no-color',
        '-n',
        String(MAX_LISTED_COMMITS),
        '--format=%h%x09%cs%x09%s',
        range,
      ],
      baseEnv,
    ),
  ]);

  const parsedCount = Number.parseInt(countRes.stdout.trim(), 10);
  const commitCount = Number.isNaN(parsedCount) ? 0 : parsedCount;

  const commits: MapCommit[] = [];
  for (const line of logRes.stdout.split(/\r?\n/)) {
    if (line === '') continue;
    const firstTab = line.indexOf('\t');
    if (firstTab === -1) continue;
    const secondTab = line.indexOf('\t', firstTab + 1);
    if (secondTab === -1) continue;
    commits.push({
      sha: line.slice(0, firstTab),
      date: line.slice(firstTab + 1, secondTab),
      subject: cleanCommitSubject(line.slice(secondTab + 1)),
    });
  }

  return { commitCount, commits };
}

function formatList(items: readonly string[]): string {
  if (items.length <= MAX_LISTED_ITEMS) return items.join(', ');
  const rest = items.length - MAX_LISTED_ITEMS;
  return `${items.slice(0, MAX_LISTED_ITEMS).join(', ')} and ${String(rest)} more`;
}
