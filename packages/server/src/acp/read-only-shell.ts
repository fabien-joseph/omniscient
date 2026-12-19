/** Git subcommands that only read, with any argument `areGitArgumentsSafe` accepts. */
const GIT_READS = new Set([
  ...['status', 'log', 'show', 'diff', 'rev-parse', 'ls-files', 'ls-tree', 'show-ref'],
  ...['merge-base', 'rev-list', 'describe', 'blame', 'grep', 'branch', 'remote'],
]);

/** Shell builtins Copilot CLI may list next to them; redirections are checked apart. */
const HARMLESS_BUILTINS = new Set([
  ...['[', 'test', 'true', 'false', 'echo', 'printf', 'cd', 'pwd', 'continue', 'break'],
]);

/** Git options that write a file or run a program; git also accepts them abbreviated. */
const UNSAFE_GIT_OPTIONS = ['--output', '--ext-diff', '--textconv', '--open-files-in-pager'];

const BRANCH_LISTING = /^(--show-current|--all|--remotes|--list|--no-color|-a|-r|-v|-vv)$/;

/** Words after which a command starts. */
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time']);

interface Word {
  text: string;
  /** Holds something the shell replaces (variable, glob, braces), even in double quotes. */
  expands: boolean;
  /** The same, outside quotes: it may become several words. */
  splits: boolean;
}

/**
 * Whether a shell command only reads, when all Copilot CLI has against it is read-only git commands
 * (it does not recognize `git -C <dir> status`). `flagged`: the programs it did not judge
 * read-only; it leaves redirections out, so the text is checked too. Not a shell parser: whatever
 * is unusual is refused, and the user is asked as before.
 */
export function isReadOnlyShell(command: string, flagged: readonly unknown[]): boolean {
  const known = flagged.every(
    (name) =>
      typeof name === 'string' &&
      (HARMLESS_BUILTINS.has(name) || (name.startsWith('git ') && GIT_READS.has(name.slice(4)))),
  );
  if (flagged.length === 0 || !known) return false;

  const text = command
    // Redirections that write no file.
    .replace(/(?:[12&]?>\s?\/dev\/null|[12]?>&[12])(?=$|[\s;|&)])/g, ' ')
    // The one substitution agents use all the time: `$(basename "$dir")`.
    .replace(/\$\((?:basename|dirname) (?:"\$\w+"|\$\w+|[\w./~-]+)\)/g, 'X');
  // Files written, commands inside others, expansions that do more than give a value.
  if (/[>`\r]|\$\(|<[(<]|\$\{(?!\w+\})/.test(text)) return false;

  const segments = splitCommands(text);
  return segments?.every(isSegmentSafe) ?? false;
}

function isSegmentSafe(segment: readonly Word[]): boolean {
  const start = segment.findIndex((word) => !KEYWORDS.has(word.text));
  const [program, ...args] = start === -1 ? [] : segment.slice(start);
  if (!program) return true;
  if (program.text === 'git') return isGitRead(args);
  // A variable can change what git runs (GIT_EXTERNAL_DIFF, PATH); another program can run git.
  return (
    !/^\w+\+?=/.test(program.text) &&
    !/^(export|declare|typeset|local|readonly|read|set|alias|eval|source|\.|function)$/.test(
      program.text,
    ) &&
    !program.expands &&
    !args.some((word) => /(^|\/)git$/.test(word.text))
  );
}

/** `git [-C <dir>] [--no-pager] <subcommand> …`, without its first word. */
function isGitRead(words: readonly Word[]): boolean {
  let rest = words;
  for (;;) {
    if (rest[0]?.text === '-C') {
      if (!rest[1] || rest[1].splits) return false;
      rest = rest.slice(2);
    } else if (rest[0]?.text === '--no-pager') {
      rest = rest.slice(1);
    } else {
      break;
    }
  }
  const [subcommand, ...args] = rest;
  if (!subcommand || !GIT_READS.has(subcommand.text)) return false;
  // `git remote get-url "$name"`: the value of a variable could be an option.
  if (args.some((word) => word.expands)) return false;
  return areGitArgumentsSafe(
    subcommand.text,
    args.map((word) => word.text),
  );
}

function areGitArgumentsSafe(subcommand: string, args: readonly string[]): boolean {
  if (subcommand === 'branch') {
    return args.every(
      (arg) => BRANCH_LISTING.test(arg) || (args.includes('--list') && !arg.startsWith('-')),
    );
  }
  if (subcommand === 'remote') {
    return /^(|-v|get-url [^-]\S*|show -n [^-]\S*)$/.test(args.join(' '));
  }
  return args.every((arg) => {
    // `git grep -O<pager>`, alone or among other letters.
    if (/^-[^-]*O/.test(arg)) return false;
    const name = arg.split('=', 1)[0] ?? arg;
    return !(name.length > 2 && UNSAFE_GIT_OPTIONS.some((option) => option.startsWith(name)));
  });
}

/** The words of each simple command; null when the text holds something not handled here. */
function splitCommands(text: string): Word[][] | null {
  const segments: Word[][] = [[]];
  let word: Word | null = null;
  let quote: '"' | "'" | null = null;
  const endWord = () => {
    if (word) segments.at(-1)?.push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);
    if (quote === null && /\s/.test(char) && char !== '\n') {
      endWord();
      continue;
    }
    if (quote === null && /[;|&\n()]/.test(char)) {
      endWord();
      segments.push([]);
      continue;
    }
    // A comment could hide a quote; a backslash or `$'…'` changes what is quoted.
    if (quote === null && (char === '\\' || (char === '#' && word === null))) return null;
    if (quote === null && char === '$' && /["']/.test(text.charAt(i + 1))) return null;

    const current: Word = (word ??= { text: '', expands: false, splits: false });
    if (quote === null && (char === '"' || char === "'")) {
      quote = char;
    } else if (char === quote) {
      quote = null;
    } else if (quote === '"' && char === '\\') {
      current.text += char + text.charAt(++i);
    } else {
      if (quote === null && /[$*?[{]/.test(char) && text.charAt(i + 1).trim() !== '') {
        current.expands = current.splits = true;
      } else if (quote === '"' && char === '$') {
        current.expands = true;
      }
      current.text += char;
    }
  }
  if (quote !== null) return null;
  endWord();
  return segments;
}
