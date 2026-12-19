import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { expandHome } from '../agent-args.js';
import { isReadOnlyShell } from './read-only-shell.js';

/** Copilot CLI's title for "may I use these paths?", asked before the action's own request. */
const PATH_REQUEST_TITLE = 'Access paths outside trusted directories';
/** Edit titles allowed for knowledge-base sheets (moves, deletions and others still ask). */
const SHEET_EDIT_TITLES = new Set(['Create file', 'Update file']);
/** Agent instruction files (lowercase): even nested under projects/, they steer the agent. */
const INSTRUCTION_FILES = new Set([
  'agents.md',
  'claude.md',
  'gemini.md',
  'copilot-instructions.md',
]);

/**
 * The option to answer without asking the user, or null to ask them.
 *
 * Copilot CLI's terminal runs read-only commands without asking and honors `--add-dir`. Over ACP
 * (1.0.129) it does neither: it asks twice for a mere `ls`, with no "Always allow". These are
 * answered here: the paths of the `--add-dir` directories, the commands Copilot marks read-only,
 * lines of known reading programs it does not mark (`git -C <dir> status`), and creating or
 * updating Markdown sheets in the knowledge base (`system-map.md`, `glossary.md`, and files under
 * `projects/` except hidden paths and agent instruction files). Allowing a path does not allow a
 * change there: Copilot then asks for the edit or the command itself.
 */
export function autoApproval(
  params: RequestPermissionRequest,
  trustedDirs: readonly string[],
  knowledgeDir?: string,
): string | null {
  const allow = params.options.find((option) => option.kind === 'allow_once');
  return allow && isAutoApproved(params, trustedDirs, knowledgeDir) ? allow.optionId : null;
}

function isAutoApproved(
  params: RequestPermissionRequest,
  trustedDirs: readonly string[],
  knowledgeDir?: string,
): boolean {
  const { title, kind, rawInput } = params.toolCall;
  if (kind === 'read' && title === PATH_REQUEST_TITLE) {
    const paths = field(rawInput, 'path');
    return typeof paths === 'string' && arePathsTrusted(paths, trustedDirs);
  }
  if (kind === 'edit') return isKnowledgeSheet(params, knowledgeDir);
  if (kind !== 'execute') return false;
  if (field(params._meta?.['github.com/copilot'], 'readOnly') === true) return true;
  const command = field(rawInput, 'command');
  const commands = field(rawInput, 'commands');
  return typeof command === 'string' && Array.isArray(commands)
    ? isReadOnlyShell(command, commands)
    : false;
}

function isKnowledgeSheet(
  params: RequestPermissionRequest,
  knowledgeDir: string | undefined,
): boolean {
  const { title, kind, rawInput, locations } = params.toolCall;
  if (!knowledgeDir || kind !== 'edit' || !title || !SHEET_EDIT_TITLES.has(title)) return false;
  const fileName = field(rawInput, 'fileName');
  if (typeof fileName !== 'string' || !path.isAbsolute(fileName)) return false;
  if (locations?.some((location) => location.path !== fileName)) return false;
  const root = realPath(knowledgeDir);
  const real = realPath(fileName);
  if (!isInside(real, root)) return false;
  const relative = path.relative(root, real);
  const isSheet =
    relative === 'system-map.md' ||
    relative === 'glossary.md' ||
    (relative.startsWith('projects/') && relative.endsWith('.md'));
  if (!isSheet) return false;
  if (relative.split('/').some((segment) => segment.startsWith('.'))) return false;
  return !isInstructionFile(path.basename(relative));
}

function isInstructionFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return INSTRUCTION_FILES.has(lower) || lower.endsWith('.instructions.md');
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/**
 * `list`: paths joined with ", ", some of them mere words of the command that Copilot took for
 * paths (`/home/me/dev/app, log, branch`). Those stay below a directory checked on its own.
 */
function arePathsTrusted(list: string, trustedDirs: readonly string[]): boolean {
  const home = homedir();
  const roots = trustedDirs.map(realPath);
  let absolute = 0;
  for (const item of list.split(', ')) {
    const target = item.replace(/^~(?=$|\/)/, () => expandHome('~', home));
    if (target.trim() === '' || /[$`]/.test(target)) return false;
    const climbs = target.split('/').includes('..');
    if (!path.isAbsolute(target)) {
      if (climbs || target.startsWith('~')) return false;
      continue;
    }
    // Where `*/..` leads depends on the files.
    if (climbs && /[*?[{]/.test(target)) return false;
    absolute += 1;
    const real = realPath(target);
    if (!roots.some((root) => isInside(real, root))) return false;
  }
  return absolute > 0;
}

/** The path with its symbolic links resolved, as far as it exists. */
function realPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
  }
}

function isInside(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
}
