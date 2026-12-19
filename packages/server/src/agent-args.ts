import path from 'node:path';

/** `~`, `~/…`, `$HOME` and `${HOME}` at the start of a path. */
export function expandHome(value: string, home: string): string {
  return value.replace(/^(~|\$\{HOME\}|\$HOME)(?=$|\/)/, () => home);
}

/** Directories given to the agent with `--add-dir <dir>` or `--add-dir=<dir>`, as absolute paths. */
export function addedDirs(args: readonly string[], home: string, cwd = process.cwd()): string[] {
  const dirs: string[] = [];
  args.forEach((arg, i) => {
    const next = args[i + 1];
    if (arg === '--add-dir' && next !== undefined) dirs.push(next);
    else if (arg.startsWith('--add-dir=')) dirs.push(arg.slice('--add-dir='.length));
  });
  return dirs.map((dir) => path.resolve(cwd, expandHome(dir, home)));
}
