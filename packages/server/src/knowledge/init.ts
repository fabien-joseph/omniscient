import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { projectsRoot } from './agent-access.js';
import { DEFAULT_KIT_DIR } from './kit.js';
import { writeManifest } from './upgrade.js';

export { DEFAULT_KIT_DIR };

/** The base cannot be created where asked: nothing was changed. */
export class InitError extends Error {}

export interface InitOptions {
  kitDir?: string;
  env?: NodeJS.ProcessEnv;
  home: string;
}

/**
 * Creates a knowledge base in `dir` from the kit (ADR 0043): copies it, names its `gitignore`
 * `.gitignore` (npm drops files named .gitignore, so the kit cannot ship one), and makes a git
 * repository with a first commit. Refuses a folder that has files: an existing base is never
 * overwritten. Returns the lines to show the user. A failing git step (no git, no identity) leaves
 * the files in place and says what to run.
 */
export function initKnowledgeBase(dir: string, options: InitOptions): string[] {
  const kitDir = options.kitDir ?? DEFAULT_KIT_DIR;
  if (existsSync(dir)) {
    if (!statSync(dir).isDirectory()) throw new InitError(`${dir} exists and is not a folder`);
    if (readdirSync(dir).length > 0) {
      throw new InitError(`${dir} already has files: nothing was changed`);
    }
  }
  if (!existsSync(path.join(kitDir, 'AGENTS.md'))) {
    throw new InitError(`The knowledge kit was not found in ${kitDir}`);
  }

  mkdirSync(dir, { recursive: true });
  cpSync(kitDir, dir, { recursive: true });
  renameSync(path.join(dir, 'gitignore'), path.join(dir, '.gitignore'));
  // What the kit wrote, so an upgrade can tell the files changed by hand.
  writeManifest(dir, kitDir);
  const lines = [`Knowledge base created in ${dir}`];

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: dir, env: options.env ?? process.env, stdio: 'pipe' });
  try {
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'Knowledge base from the Omniscient kit');
    lines.push('Git repository with a first commit, on main.');
  } catch (error) {
    const detail = error instanceof Error ? error.message.split('\n')[0] : String(error);
    lines.push(
      `Git step failed (${detail ?? 'unknown error'}). The files are there; finish with:`,
      `  cd ${dir} && git init -b main && git add -A && git commit -m "Knowledge base from the Omniscient kit"`,
    );
  }

  const root = projectsRoot(dir, options.home);
  lines.push(
    '',
    'Next:',
    root !== undefined && existsSync(root)
      ? `- Projects are read from ${root} (root in locations.yaml).`
      : `- ${root ?? 'The projects root'} does not exist: set root in locations.yaml (for the team) or in a new locations.local.yaml (for you).`,
    '- To use review branches instead of committing directly, add "- Use review branches." under "## Team rules" in AGENTS.md.',
    '- To share it: git remote add origin <your team repository> && git push -u origin main',
    '- Start Omniscient with `omniscient`, then say "Explore the project <name>".',
  );
  return lines;
}
