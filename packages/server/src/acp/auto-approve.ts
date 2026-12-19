import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { expandHome } from '../agent-args.js';
import { isReadOnlyShell } from './read-only-shell.js';

/** Copilot CLI's title for "may I use these paths?", asked before the action's own request. */
const PATH_REQUEST_TITLE = 'Access paths outside trusted directories';

/**
 * The option to answer without asking the user, for requests that only read; null to ask them.
 *
 * Copilot CLI's terminal runs read-only commands without asking and honors `--add-dir`. Over ACP
 * (1.0.129) it does neither: it asks twice for a mere `ls`, with no "Always allow". Only these are
 * answered here: the paths of the `--add-dir` directories, the commands Copilot marks read-only,
 * and lines of
 * known reading programs it does not mark (`git -C <dir> status`). Allowing a path does not
 * allow a change there: Copilot then asks for the edit or the command itself.
 */
export function autoApproval(
  params: RequestPermissionRequest,
  trustedDirs: readonly string[],
): string | null {
  const allow = params.options.find((option) => option.kind === 'allow_once');
  return allow && onlyReads(params, trustedDirs) ? allow.optionId : null;
}

function onlyReads(params: RequestPermissionRequest, trustedDirs: readonly string[]): boolean {
  const { title, kind, rawInput } = params.toolCall;
  if (kind === 'read' && title === PATH_REQUEST_TITLE) {
    const paths = field(rawInput, 'path');
    return typeof paths === 'string' && arePathsTrusted(paths, trustedDirs);
  }
  if (kind !== 'execute') return false;
  if (field(params._meta?.['github.com/copilot'], 'readOnly') === true) return true;
  const command = field(rawInput, 'command');
  const commands = field(rawInput, 'commands');
  return typeof command === 'string' && Array.isArray(commands)
    ? isReadOnlyShell(command, commands)
    : false;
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
