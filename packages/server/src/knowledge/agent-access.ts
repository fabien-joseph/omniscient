import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { addedDirs, expandHome } from '../agent-args.js';
import { isCopilotCommand } from '../copilot/index.js';

/** What the agent needs to use the knowledge base from any conversation (ADR 0043). */
export interface KnowledgeAccess {
  /** Arguments added to the agent command. */
  args: string[];
  /** Variables added to the agent's environment. */
  env: Record<string, string>;
  /** Lines for the start-up message. */
  notes: string[];
}

const NONE: KnowledgeAccess = { args: [], env: {}, notes: [] };

/**
 * For Copilot CLI, when the knowledge base exists:
 * - `--add-dir` on the projects' root (`root` of `locations.local.yaml`, else `locations.yaml`), so
 *   the agent reads the projects' code without a permission request for every file (over ACP,
 *   Copilot CLI 1.0.129 asks anyway: `acp/auto-approve.ts` answers);
 * - `--add-dir` on the base, for conversations opened in another folder;
 * - the base in `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, so those conversations know its AGENTS.md
 *   (Copilot CLI 1.0.129 then gives its path, not its content; in the base itself it does not load
 *   it twice).
 * Directories the command already adds are not added again. Other agents get nothing.
 */
export function knowledgeAccess(
  agent: { command: string; args: readonly string[] },
  knowledgeDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
): KnowledgeAccess {
  if (!isCopilotCommand(agent.command) || !isDirectory(knowledgeDir)) return NONE;

  const already = addedDirs(agent.args, home);
  const args: string[] = [];
  const notes: string[] = [];
  const add = (dir: string) => {
    if (already.includes(dir) || args.includes(dir)) return;
    args.push('--add-dir', dir);
  };

  const root = projectsRoot(knowledgeDir, home);
  if (root === undefined) {
    notes.push('no `root` in locations.yaml: the agent asks before reading the projects');
  } else if (!isDirectory(root)) {
    notes.push(`projects root ${root} not found: the agent asks before reading the projects`);
  } else {
    add(root);
  }
  add(knowledgeDir);

  const dirs = (env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS ?? '')
    .split(',')
    .map((dir) => dir.trim())
    .filter((dir) => dir !== '');
  const instructionDirs = dirs.includes(knowledgeDir) ? dirs : [...dirs, knowledgeDir];

  return {
    args,
    env: { COPILOT_CUSTOM_INSTRUCTIONS_DIRS: instructionDirs.join(',') },
    notes,
  };
}

/** The projects' root: `root` of `locations.local.yaml` when set, else of `locations.yaml`. */
export function projectsRoot(knowledgeDir: string, home: string): string | undefined {
  for (const file of ['locations.local.yaml', 'locations.yaml']) {
    let text: string;
    try {
      text = readFileSync(path.join(knowledgeDir, file), 'utf8');
    } catch {
      continue;
    }
    const value = topLevelValue(text, 'root');
    if (value) return path.resolve(knowledgeDir, expandHome(value, home));
  }
  return undefined;
}

/**
 * A top-level scalar of a YAML file: `key: value`, quotes and a trailing comment removed. Enough
 * for `root`, without a YAML dependency; anything fancier is ignored.
 */
export function topLevelValue(text: string, key: string): string | undefined {
  for (const line of text.split(/\r?\n/)) {
    const match = new RegExp(`^${key}:\\s*(.*)$`).exec(line);
    if (!match) continue;
    let value = (match[1] ?? '').trim();
    const quoted = /^(["'])(.*)\1/.exec(value);
    value = quoted ? (quoted[2] ?? '') : value.replace(/\s+#.*$/, '').trim();
    return value === '' ? undefined : value;
  }
  return undefined;
}

function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}
