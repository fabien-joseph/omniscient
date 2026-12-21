import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProjectMapStatus } from '@omniscient/shared';
import { checkMap, mentionedMaps, readMaps, type MapStatus, type ProjectMap } from './freshness.js';
import { DEFAULT_KIT_DIR } from './kit.js';

const execFileAsync = promisify(execFile);

/** Maximum time spent waiting for map checks before sending a prompt. */
const DEFAULT_WAIT_MS = 4_000;
/** How often the watcher refreshes all maps in the background. */
const DEFAULT_INTERVAL_MS = 30 * 60 * 1000;
/** How long a check is reused while the sheet stays the same, and the of a
 * project, outside explicit refreshes: a huge repository takes ten seconds to compare. */
const FETCH_CACHE_MS = 10 * 60 * 1000;
/** Maximum number of maps checked concurrently during a refresh. */
const REFRESH_CONCURRENCY = 2;
/** Timeout for local git commands in the knowledge base. */
const GIT_TIMEOUT_MS = 15_000;
/** Timeout for publishing (includes fetch, secret scan, rebase and push). */
const PUBLISH_TIMEOUT_MS = 60_000;
/** Minimum prefix length accepted when matching `commit_read` against the target commit. */
const MIN_COMMIT_PREFIX = 7;
/** The generated parts of a base, rebuilt by the kit's scripts/build-index.mjs. */
const GENERATED_FILES = ['AGENTS.md', 'system-map.md'] as const;
/** Length of the commit SHA written into `overview.md` front matter. */
const COMMIT_READ_LENGTH = 12;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const TEAM_RULES_HEADING_RE = /^##[ \t]+Team rules[ \t]*$/im;
const NEXT_H2_RE = /^##[ \t]+/m;
const REVIEW_BRANCHES_RE = /use review branches/i;

const NOTE_HEADER =
  'Written by Omniscient after comparing the maps with the code; the user does not see it.';

/** Describes an in-flight map update so the server can commit or release it once the turn ends. */
export interface MapUpdate {
  project: string;
  target: string;
  commits: boolean;
}

/** Result of checking maps mentioned in a user message. */
export interface MapReport {
  text: string;
  /** Id of the first stale map that may be updated automatically in the background. */
  autoUpdate: string | null;
}

/** Result of preparing a map update note for the update conversation. */
export interface MapNote {
  text: string;
  update: MapUpdate;
}

/** Options for {@link MapWatcher}. */
export interface MapWatcherOptions {
  baseDir: string;
  home: string;
  env?: NodeJS.ProcessEnv;
  log: (line: string) => void;
  onChange: () => void;
  /** Override for {@link checkMap}, used in tests. */
  check?: typeof checkMap;
  /** Clock override, used in tests. */
  now?: () => number;
  /** Maximum time to wait for checks when preparing a prompt note (default 6 s). */
  waitMs?: number;
  /** Background refresh interval (default 30 min). */
  intervalMs?: number;
}

interface CachedMap {
  name: string;
  /** The sheet as it was checked: another content needs another check. */
  fingerprint: string;
  checkedAt: number;
  status: MapStatus;
  /** Last `fetched` value obtained from a fetch (preserved across `fetch: false` checks). */
  lastFetched: boolean;
  /** Epoch ms when the last fetch ran for this project. */
  lastFetchAt?: number;
  /** Set when a stale map's folder has uncommitted changes in the knowledge base. */
  blocked?: string;
}

/**
 * Tracks the freshness of every project map in a knowledge base, prepares hidden notes for the
 * agent when a message names a project, and coordinates at most one map update at a time.
 */
export class MapWatcher {
  private readonly baseDir: string;
  private readonly home: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (line: string) => void;
  private readonly onChange: () => void;
  private readonly checkFn: typeof checkMap;
  private readonly now: () => number;
  private readonly waitMs: number;
  private readonly intervalMs: number;

  private timer: ReturnType<typeof setInterval> | null = null;
  private refreshPromise: Promise<void> | null = null;
  private checkingCount = 0;
  private updatingProject: string | null = null;
  private readonly cache = new Map<string, CachedMap>();
  private readonly inFlight = new Map<string, Promise<MapStatus>>();

  constructor(options: MapWatcherOptions) {
    this.baseDir = options.baseDir;
    this.home = options.home;
    this.env = options.env ?? process.env;
    this.log = options.log;
    this.onChange = options.onChange;
    this.checkFn = options.check ?? checkMap;
    this.now = options.now ?? Date.now;
    this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  get checking(): boolean {
    return this.checkingCount > 0;
  }

  get items(): ProjectMapStatus[] {
    return [...this.cache.values()]
      .sort((a, b) => a.status.project.localeCompare(b.status.project))
      .map((entry) => {
        const s = entry.status;
        return {
          project: s.project,
          name: entry.name,
          state: s.state,
          reasons: s.reasons,
          ...(s.ref !== undefined ? { ref: s.ref } : {}),
          ...(s.commitRead !== undefined ? { commitRead: s.commitRead } : {}),
          changedFiles: s.changedFiles,
          fetched: s.fetched,
          updating: this.updatingProject === s.project,
          ...(entry.blocked !== undefined ? { blocked: entry.blocked } : {}),
        };
      });
  }

  /** Starts checking immediately and schedules periodic background refreshes. */
  start(): void {
    if (this.timer !== null) return;
    void this.refresh();
    this.timer = setInterval(() => {
      void this.refresh();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Checks every map in the base (2 at a time) with fetch; concurrent callers join it. */
  refresh(): Promise<void> {
    if (this.refreshPromise !== null) return this.refreshPromise;
    this.refreshPromise = this.runRefresh().finally(() => {
      this.refreshPromise = null;
    });
    return this.refreshPromise;
  }

  private async runRefresh(): Promise<void> {
    this.checkingCount++;
    this.onChange();
    try {
      const maps = readMaps(this.baseDir);
      const validIds = new Set(maps.map((m) => m.id));
      let pruned = false;
      for (const id of this.cache.keys()) {
        if (!validIds.has(id)) {
          this.cache.delete(id);
          pruned = true;
        }
      }
      if (pruned) this.onChange();

      await runWithConcurrency(maps, REFRESH_CONCURRENCY, async (map) => {
        try {
          await this.checkOne(map, true);
        } catch (error) {
          this.log(`map check failed for ${map.id}: ${errorMessage(error)}`);
        }
      });
    } catch (error) {
      this.log(`map refresh failed: ${errorMessage(error)}`);
    } finally {
      this.checkingCount--;
      this.onChange();
    }
  }

  /**
   * Builds a hidden factual report for the maps mentioned in `text` that have not yet been
   * reported in `seen`. Never takes the update lock or includes update instructions; sets
   * `autoUpdate` to the first stale map eligible for an automatic background update. Waits at most
   * `waitMs` in total; slow checks finish in the background and are cached for the next message.
   * Never throws.
   */
  async prepare(text: string, seen: Set<string>): Promise<MapReport | null> {
    try {
      const maps = readMaps(this.baseDir);
      const mentioned = mentionedMaps(text, maps);
      if (mentioned.length === 0) return null;

      const results = await this.waitForChecks(mentioned, this.waitMs);
      const toReport: { map: ProjectMap; status: MapStatus; blocked?: string }[] = [];

      for (const { map, status } of results) {
        if (status.state === 'unknown') continue;
        const key = seenKey(status);
        if (key !== undefined && seen.has(key)) continue;
        // Looked at now: the user may have committed since the check.
        const dirty = status.state === 'stale' && !(await this.isPathClean(`projects/${map.id}`));
        toReport.push({
          map,
          status,
          ...(dirty ? { blocked: `uncommitted changes in projects/${map.id}` } : {}),
        });
      }

      if (toReport.length === 0) return null;

      const directMode = this.usesDirectMode();
      let eligibleBranch: boolean | undefined;
      let autoUpdate: string | null = null;

      const reportedLines: string[] = [];
      for (const item of toReport) {
        const key = seenKey(item.status);
        if (key !== undefined) seen.add(key);

        let footer: ReportedFooter = 'button';
        if (item.status.state === 'stale' && item.status.target !== undefined) {
          if (this.updatingProject === item.map.id) {
            footer = 'elsewhere';
          } else if (
            this.updatingProject === null &&
            autoUpdate === null &&
            directMode &&
            item.blocked === undefined
          ) {
            eligibleBranch ??= await this.isOnDirectBranch();
            // Another update may have started while git ran.
            if (eligibleBranch && !this.isUpdating()) {
              autoUpdate = item.map.id;
              footer = 'elsewhere';
            }
          }
        }

        const report = formatReported(item.map, item.status, footer, item.blocked);
        const elsewhere = await this.otherCheckout(item.status);
        reportedLines.push(elsewhere === null ? report : `${report}\n${elsewhere}`);
      }

      return { text: [NOTE_HEADER, ...reportedLines].join('\n\n'), autoUpdate };
    } catch (error) {
      this.log(`map note preparation failed: ${errorMessage(error)}`);
      return null;
    }
  }

  /**
   * Prepares an update conversation for `project`, taking the update lock synchronously before the
   * first await so concurrent callers cannot both win. Releases the lock on every failure. Throws
   * a user-facing Error when the map does not exist, is not stale, cannot be checked, is already
   * updating, or has uncommitted changes.
   */
  async prepareUpdate(project: string): Promise<MapNote> {
    const map = readMaps(this.baseDir).find((m) => m.id === project);
    if (!map) {
      throw new Error(`No map found for ${project}.`);
    }
    const name = displayName(map);
    if (this.updatingProject !== null) {
      throw new Error(
        this.updatingProject === project
          ? `The map of ${name} is already being updated.`
          : 'Another map update is already running.',
      );
    }

    // Take the lock synchronously before any await so concurrent calls cannot both acquire it.
    this.updatingProject = map.id;
    this.onChange();

    try {
      const status = this.recentStatus(map) ?? (await this.checkOne(map, false));
      if (status.state === 'current') {
        throw new Error(`The map of ${name} is up to date`);
      }
      if (status.state !== 'stale' || status.target === undefined) {
        const reason = status.reasons.join('; ') || 'unknown status';
        throw new Error(`Cannot check the map of ${name}: ${reason}`);
      }

      const dirty = !(await this.isPathClean(`projects/${map.id}`));
      if (dirty) {
        throw new Error(`Uncommitted changes in projects/${map.id}`);
      }

      const commits = this.usesDirectMode() && (await this.isOnDirectBranch());
      const update: MapUpdate = {
        project: map.id,
        target: status.target,
        commits,
      };

      const text = [
        NOTE_HEADER,
        formatReported(map, status, 'none', undefined),
        formatUpdateInstructions(map, status, commits),
      ].join('\n\n');

      return { text, update };
    } catch (error) {
      if (this.updatingProject === map.id) {
        this.updatingProject = null;
        this.onChange();
      }
      throw error;
    }
  }

  /**
   * Finishes an update after the agent's turn ends (or is aborted). Commits only the pre-checked
   * clean paths when `update.commits` is true and `commit_read` matches `update.target`. Always
   * releases the lock, re-checks the map without fetching, and calls `onChange`. Never throws.
   */
  async settle(update: MapUpdate): Promise<void> {
    try {
      if (update.commits) {
        await this.commitIfUpdated(update);
      }
    } catch (error) {
      this.log(`map settle failed for ${update.project}: ${errorMessage(error)}`);
    } finally {
      if (this.updatingProject === update.project) {
        this.updatingProject = null;
      }
      try {
        const map = readMaps(this.baseDir).find((m) => m.id === update.project);
        if (map) {
          await this.checkOne(map, false, false);
        } else {
          this.cache.delete(update.project);
        }
      } catch (error) {
        this.log(`post-update check failed for ${update.project}: ${errorMessage(error)}`);
      }
      this.onChange();
    }
  }

  private async commitIfUpdated(update: MapUpdate): Promise<void> {
    const map = readMaps(this.baseDir).find((m) => m.id === update.project);
    if (!map) {
      this.log(`map ${update.project} missing after update; skipping commit`);
      return;
    }
    if (!matchesCommit(map.commitRead, update.target)) {
      this.log(
        `map ${update.project} commit_read (${map.commitRead || 'empty'}) does not match ${update.target}; skipping commit`,
      );
      return;
    }

    const folder = `projects/${update.project}`;
    if (await this.isPathClean(folder)) return;

    const shortTarget = update.target.slice(0, COMMIT_READ_LENGTH);
    const message = `docs(${update.project}): update the map to ${shortTarget}`;
    const generated = await this.rebuildIndex(update.project);
    // Always run the kit's own script, never the base's: the base is a shared repository.
    const script = path.join(DEFAULT_KIT_DIR, 'scripts', 'publish.sh');
    try {
      const { stdout, stderr } = await execFileAsync(
        'bash',
        [script, message, folder, ...generated],
        {
          encoding: 'utf8',
          timeout: PUBLISH_TIMEOUT_MS,
          env: {
            ...this.env,
            LC_ALL: 'C',
            GIT_TERMINAL_PROMPT: '0',
            KB_BASE: this.baseDir,
          },
        },
      );
      this.logPublishOutput(update.project, stdout, stderr);
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string };
      const logged = this.logPublishOutput(update.project, err.stdout ?? '', err.stderr ?? '');
      if (!logged) {
        this.log(`map publish refused for ${update.project}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Rebuilds the project index and the system map with the kit's own script, so the map goes out
   * with its index. Returns the generated files to publish with it: none when either one has
   * uncommitted changes (the script is not run then: it would mix them with its own), or when the
   * script fails (logged, never a reason to hold the map back).
   */
  private async rebuildIndex(project: string): Promise<string[]> {
    try {
      for (const file of GENERATED_FILES) {
        if (!(await this.isPathClean(file))) {
          this.log(`index not rebuilt for ${project}: uncommitted changes in ${file}`);
          return [];
        }
      }
      const script = path.join(DEFAULT_KIT_DIR, 'scripts', 'build-index.mjs');
      await execFileAsync(process.execPath, [script], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        env: { ...this.env, KB_BASE: this.baseDir },
      });
      const changed: string[] = [];
      for (const file of GENERATED_FILES) {
        if (!(await this.isPathClean(file))) changed.push(file);
      }
      return changed;
    } catch (error) {
      const err = error as { stderr?: string };
      const stderr = err.stderr?.trim();
      const detail = stderr !== undefined && stderr !== '' ? stderr : errorMessage(error);
      this.log(`index not rebuilt for ${project}: ${detail}`);
      return [];
    }
  }

  private logPublishOutput(project: string, stdout: string, stderr: string): boolean {
    const output = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
    if (output === '') return false;
    this.log(`map publish for ${project}: ${output}`);
    return true;
  }

  private async waitForChecks(
    maps: readonly ProjectMap[],
    waitMs: number,
  ): Promise<{ map: ProjectMap; status: MapStatus }[]> {
    const results: { map: ProjectMap; status: MapStatus }[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, waitMs);
    });

    const checks = maps.map(async (map) => {
      const status = this.recentStatus(map) ?? (await this.checkOne(map, false));
      results.push({ map, status });
    });

    await Promise.race([Promise.allSettled(checks), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    // Too slow: an older check of the same sheet still says something true.
    for (const map of maps) {
      const cached = this.cache.get(map.id);
      if (cached?.fingerprint === JSON.stringify(map) && !results.some((r) => r.map === map)) {
        results.push({ map, status: cached.status });
      }
    }
    return [...results].sort((a, b) => maps.indexOf(a.map) - maps.indexOf(b.map));
  }

  /** The last check, when it is recent and the sheet has not changed since. */
  private recentStatus(map: ProjectMap): MapStatus | undefined {
    const cached = this.cache.get(map.id);
    if (cached?.fingerprint !== JSON.stringify(map)) return undefined;
    return this.now() - cached.checkedAt < FETCH_CACHE_MS ? cached.status : undefined;
  }

  private checkOne(
    map: ProjectMap,
    forceFetch: boolean,
    allowAutoFetch = true,
  ): Promise<MapStatus> {
    const existing = this.inFlight.get(map.id);
    if (existing !== undefined) return existing;

    const cached = this.cache.get(map.id);
    const currentTime = this.now();
    const shouldFetch =
      forceFetch ||
      (allowAutoFetch &&
        (cached?.lastFetchAt === undefined || currentTime - cached.lastFetchAt >= FETCH_CACHE_MS));

    const promise = this.performCheck(map, shouldFetch, cached)
      .then((status) => {
        this.onChange();
        return status;
      })
      .finally(() => {
        this.inFlight.delete(map.id);
      });

    this.inFlight.set(map.id, promise);
    return promise;
  }

  private async performCheck(
    map: ProjectMap,
    shouldFetch: boolean,
    previous: CachedMap | undefined,
  ): Promise<MapStatus> {
    const raw = await this.checkFn(map, {
      baseDir: this.baseDir,
      home: this.home,
      env: this.env,
      fetch: shouldFetch,
    });

    const fetched = shouldFetch ? raw.fetched : (previous?.lastFetched ?? raw.fetched);
    const status: MapStatus = { ...raw, fetched };

    let blocked: string | undefined;
    if (status.state === 'stale') {
      const clean = await this.isPathClean(`projects/${map.id}`);
      if (!clean) blocked = `uncommitted changes in projects/${map.id}`;
    }

    this.cache.set(map.id, {
      name: displayName(map),
      fingerprint: JSON.stringify(map),
      checkedAt: this.now(),
      status,
      lastFetched: fetched,
      ...(shouldFetch
        ? { lastFetchAt: this.now() }
        : previous?.lastFetchAt !== undefined
          ? { lastFetchAt: previous.lastFetchAt }
          : {}),
      ...(blocked !== undefined ? { blocked } : {}),
    });

    return status;
  }

  /**
   * What to say when the clone's files are not the main branch's: answering from them would
   * describe an old or unfinished version without anyone noticing.
   */
  private async otherCheckout(status: MapStatus): Promise<string | null> {
    const { clone, target, ref } = status;
    if (clone === undefined || target === undefined || ref === undefined) return null;
    try {
      const { stdout } = await execFileAsync('git', ['-C', clone, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        env: { ...this.env, LC_ALL: 'C' },
      });
      if (stdout.trim() === target) return null;
    } catch {
      return null;
    }
    const sha = target.slice(0, COMMIT_READ_LENGTH);
    return `The files in the clone are NOT those of ${ref} (another branch, or not pulled). Answer from ${ref}: read with git -C ${clone} grep <text> ${sha} and git -C ${clone} show ${sha}:<file>, not from the files, unless the user asks about the work in progress.`;
  }

  private isUpdating(): boolean {
    return this.updatingProject !== null;
  }

  private usesDirectMode(): boolean {
    return !usesReviewBranches(this.baseDir);
  }

  private async isOnDirectBranch(): Promise<boolean> {
    try {
      const { stdout } = await this.runGit(['branch', '--show-current']);
      const branch = stdout.trim();
      return branch !== '' && !branch.startsWith('kb/');
    } catch {
      return false;
    }
  }

  private async isPathClean(relPath: string): Promise<boolean> {
    try {
      const { stdout } = await this.runGit(['status', '--porcelain', '--', relPath]);
      return stdout.trim() === '';
    } catch {
      return false;
    }
  }

  private async runGit(args: readonly string[]): Promise<{ stdout: string; stderr: string }> {
    return execFileAsync('git', ['-C', this.baseDir, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      env: {
        ...this.env,
        LC_ALL: 'C',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
  }
}

/** True when AGENTS.md's Team rules (outside HTML comments) choose review branches. */
export function usesReviewBranches(baseDir: string): boolean {
  let text: string;
  try {
    text = readFileSync(path.join(baseDir, 'AGENTS.md'), 'utf8');
  } catch {
    return false;
  }
  const heading = TEAM_RULES_HEADING_RE.exec(text);
  if (!heading) return false;
  const after = text.slice(heading.index + heading[0].length);
  const nextHeading = NEXT_H2_RE.exec(after);
  const section = nextHeading ? after.slice(0, nextHeading.index) : after;
  const withoutComments = section.replace(HTML_COMMENT_RE, '');
  return REVIEW_BRANCHES_RE.test(withoutComments);
}

function currentUsername(): string {
  try {
    return userInfo().username || 'unknown';
  } catch {
    return 'unknown';
  }
}

function displayName(map: ProjectMap): string {
  return map.title;
}

function seenKey(status: MapStatus): string | undefined {
  return status.target === undefined ? undefined : `${status.project}@${status.target}`;
}

function matchesCommit(commitRead: string, target: string): boolean {
  const a = commitRead.trim().toLowerCase();
  const b = target.trim().toLowerCase();
  if (a.length < MIN_COMMIT_PREFIX || b.length < MIN_COMMIT_PREFIX) return false;
  return a.startsWith(b) || b.startsWith(a);
}

type ReportedFooter = 'none' | 'elsewhere' | 'button';

/**
 * List the recent non-merge commits since the map was written, reminding the agent that commit
 * titles reflect intent rather than guaranteed behavior.
 */
function formatCommits(status: MapStatus, ref: string): string[] {
  if (status.commitCount === 0) return [];
  const noun = status.commitCount === 1 ? 'commit' : 'commits';
  const order =
    status.commitCount > status.commits.length
      ? `the latest ${String(status.commits.length)}`
      : 'newest first';
  const clone = status.clone ?? '<clone>';
  const rest =
    status.commitCount > status.commits.length
      ? [
          `The others: git -C ${clone} log --oneline --no-merges ${status.commitRead ?? ''}..${(status.target ?? '').slice(0, COMMIT_READ_LENGTH)}`,
        ]
      : [];
  return [
    `${String(status.commitCount)} ${noun} on ${ref} since the map was written, ${order}:`,
    ...status.commits.map((commit) => `- ${commit.sha} (${commit.date}) ${commit.subject}`),
    ...rest,
    `A title says what was intended, not what the code does: when one concerns the question, read it (git -C ${clone} show <sha>) before relying on it.`,
  ];
}

function formatReported(
  map: ProjectMap,
  status: MapStatus,
  footer: ReportedFooter,
  blocked: string | undefined,
): string {
  const ref = status.ref ?? map.branch;
  // Given, not left to guess: a small model looks in the wrong folders, and the user is asked.
  const cloneLine = status.clone !== undefined ? ` Its clone: ${status.clone}` : '';
  const commitLines = formatCommits(status, ref);
  if (status.state === 'current') {
    return [
      `${map.id}: the map is current with ${ref}. Do not check its age yourself.${cloneLine}`,
      ...commitLines,
    ].join('\n');
  }

  const shortTarget = (status.target ?? '').slice(0, COMMIT_READ_LENGTH);
  const lines = [
    `${map.id}: the map is STALE. It describes ${status.commitRead ?? 'unknown'}; ${ref} is now at ${shortTarget} (${String(status.changedFiles)} files changed):`,
    ...status.reasons.map((reason) => `- ${reason}`),
    ...commitLines,
    `Where the map and the code differ, trust the code. Search beyond the zones the map names.${cloneLine}`,
  ];
  if (!status.fetched) {
    lines.push('(origin could not be reached: newer commits may be missing)');
  }
  if (footer === 'elsewhere') {
    lines.push(
      'Only answer the user. Another conversation is updating this map right now: do not update it yourself, and do not tell the user to ask for it.',
    );
  } else if (footer === 'button') {
    const suffix = blocked !== undefined ? ` (${blocked})` : '';
    lines.push(
      `End your answer with one line: this map is out of date, and the user can click "Update" in the sidebar.${suffix}`,
    );
  }
  return lines.join('\n');
}

function formatUpdateInstructions(map: ProjectMap, status: MapStatus, commits: boolean): string {
  const target = status.target ?? '';
  const ref = status.ref ?? map.branch;
  const clone = status.clone ?? '<clone>';
  const shortTarget = target.slice(0, COMMIT_READ_LENGTH);
  const commitGone = status.reasons.some((reason) =>
    reason.includes('is no longer in the repository'),
  );
  const readCommands = commitGone
    ? `git -C ${clone} show ${target}:<file>, git -C ${clone} grep <text> ${target}`
    : `git -C ${clone} show ${target}:<file>, git -C ${clone} diff ${status.commitRead ?? ''} ${target} -- <folder>, git -C ${clone} grep <text> ${target}`;
  const today = new Date().toISOString().slice(0, 10);
  const user = currentUsername();

  const steps = [
    `Bring projects/${map.id} up to date as .github/skills/kb-update/SKILL.md says, for this project only.`,
    `Read the project ONLY at commit ${target} (${ref}): ${readCommands}. Never the working tree, never another branch. Only such plain git commands, at most piped to head, sort or wc (no awk, no script): the user is not there to allow others.`,
    'Correct or remove what is now wrong. Add a line only for the backbone of the project, as the skill says (What deserves a line): a new zone, a new system or project it depends on, a new flow across zones. A folder reported above as new is only a hint: when its subject belongs to a zone or a row the map already has, add nothing. Code that changed is not a reason to write: changing nothing but the front matter is a good result, and the usual one.',
    'Never lengthen a line that still leads to the right place, and never list modules, tables, fields, settings or values. Never write a secret or personal data.',
    commits
      ? `Change only files under projects/${map.id}/. Do not edit AGENTS.md or system-map.md and do not run scripts/build-index.mjs: Omniscient rebuilds the index when it commits.`
      : `Change only files under projects/${map.id}/ and run \`node <base>/scripts/build-index.mjs\` when the summary, the aliases, the terms or the calls to other projects changed; publish AGENTS.md and system-map.md with the map.`,
    `Last, in the front matter of overview.md: commit_read: ${shortTarget}, branch_read: ${map.branch}, read_date: ${today}, last_edit: ${user} (<your model's real name, or unknown>), status: draft. Do it even when nothing else had to change.`,
    commits
      ? 'Do not commit: Omniscient commits and pushes when you are done.'
      : 'Commit as MAINTAIN.md says.',
    'End with one line telling the user what you changed in the map, or that it still holds.',
  ];

  const numbered = steps.map((step, index) => `${String(index + 1)}. ${step}`);
  return ['The user asked for automatic updates of the base. Do this now:', ...numbered].join('\n');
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
