/** Git subcommands that only read, with the arguments `areGitArgumentsSafe` accepts. */
const GIT_READS = new Set([
  ...['status', 'log', 'show', 'diff', 'rev-parse', 'ls-files', 'ls-tree', 'show-ref'],
  ...['merge-base', 'rev-list', 'describe', 'blame', 'grep', 'branch', 'remote'],
  ...['config', 'tag', 'stash', 'worktree', 'for-each-ref', 'cat-file', 'shortlog'],
  'symbolic-ref',
]);

/**
 * Programs that only read whatever their arguments: Copilot CLI lists them too when one command of
 * the line is not read-only for it. Redirections are checked apart.
 */
const READERS = new Set([
  ...['[', 'test', 'true', 'false', 'echo', 'printf', 'cd', 'pwd', 'continue', 'break'],
  ...['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'stat', 'du', 'cut', 'tr', 'nl', 'jq'],
  ...['basename', 'dirname', 'realpath', 'readlink', 'which'],
]);

/** Programs that can also write or run others: whether these arguments only read. */
const READING_ARGUMENTS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  find: (args) => !args.some((arg) => /^-(delete|exec|ok|fls|fprint)/.test(arg)),
  sort: (args) => !args.some((arg) => /^(-[^-]*[oT]|--(o|co|t))/.test(arg)),
  // A second file is written.
  uniq: (args) => args.every((arg) => arg.startsWith('-')),
  rg: (args) => !args.some((arg) => /^--(pre|hostname-bin)/.test(arg)),
  whoami: (args) => args.length === 0,
  sed: isSedRead,
  awk: isAwkRead,
};

/** `sed` with a range to print or one substitution: no `-i`, no `w` or `e` command. */
function isSedRead(args: readonly string[]): boolean {
  const [script = '', ...files] = args.filter((arg) => !/^-[nEr]$/.test(arg));
  return (
    /^(\d+(,(\d+|\$))?p|s([#|/,:])(?:(?!\4)[^\\\n]|\\.)*\4(?:(?!\4)[^\\\n]|\\.)*\4[gpI\d]*)$/.test(
      script,
    ) && !files.some((file) => file.startsWith('-'))
  );
}

/** `awk` whose program has no redirection, pipe, `system`, `getline` or indirect call. */
function isAwkRead(args: readonly string[]): boolean {
  let rest = args;
  while (rest[0]?.startsWith('-F')) rest = rest.slice(rest[0] === '-F' ? 2 : 1);
  const [program = '', ...files] = rest;
  return (
    !program.startsWith('-') &&
    !/>(?!=)|@|system|getline/.test(program) &&
    !program.replaceAll('||', '').includes('|') &&
    !files.some((file) => file.startsWith('-'))
  );
}

/** Redirections that write no file. */
const HARMLESS_REDIRECTION = /(?:[12&]?>\s?\/dev\/null|[12]?>&[12])(?=$|[\s;|&)])/y;
/** The one substitution agents use all the time: `$(basename "$dir")`. */
const NAME_SUBSTITUTION = /\$\((?:basename|dirname) (?:"\$\w+"|\$\w+|[\w./~-]+)\)/y;
/** Commands inside others, and expansions that do more than give a value. */
const UNSAFE_EXPANSION = /`|\$\(|\$\{(?!\w+\})/y;

/** Git options that write a file or run a program; git also accepts them abbreviated. */
const UNSAFE_GIT_OPTIONS = [
  '--output',
  '--ext-diff',
  '--textconv',
  '--filters',
  '--open-files-in-pager',
];

/** Subcommands that also write: the only arguments (joined with spaces) that read. */
const READING_FORMS: Readonly<Record<string, RegExp>> = {
  remote: /^(|-v|get-url [^-]\S*|show -n [^-]\S*)$/,
  // One key and no value; a key has a dot, unlike `edit`.
  config: /^((--global|--local|--system) )?((--get|--get-all|get) )?[a-z][\w-]*\.[^\s=]+$/i,
  tag: /^(|-l|--list)$/,
  stash: /^list$/,
  // A second argument would be the new target.
  'symbolic-ref': /^((--short|--quiet|-q) )*[^-]\S*$/,
  worktree: /^list( --porcelain)?$/,
};

const BRANCH_LISTING = /^(--show-current|--all|--remotes|--list|--no-color|-a|-r|-v|-vv)$/;

/** Words after which a command starts. */
/** Braces bash leaves as written, without `,` or `..`: `HEAD^{commit}`, `stash@{0}`. */
const LITERAL_BRACES = /\{\w*\}/y;
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time']);

interface Word {
  text: string;
  /** Holds something the shell replaces (variable, glob, braces), even in double quotes. */
  expands: boolean;
  /** The same, outside quotes: it may become several words. */
  splits: boolean;
}

/**
 * Whether a shell command only reads, when all Copilot CLI has against it is programs known here to
 * read (it does not recognize `git -C <dir> status`, nor `ls "$dir"` in a loop with it). `flagged`:
 * the programs it did not judge read-only; it leaves redirections out, so the text is checked too. Not a shell parser: whatever
 * is unusual is refused, and the user is asked as before.
 */
export function isReadOnlyShell(command: string, flagged: readonly unknown[]): boolean {
  const known = flagged.every(
    (name) =>
      typeof name === 'string' &&
      (READERS.has(name) ||
        Object.hasOwn(READING_ARGUMENTS, name) ||
        (name.startsWith('git ') && GIT_READS.has(name.slice(4)))),
  );
  if (flagged.length === 0 || !known) return false;

  return splitCommands(command)?.every(isSegmentSafe) ?? false;
}

function isSegmentSafe(segment: readonly Word[]): boolean {
  const start = segment.findIndex((word) => !KEYWORDS.has(word.text));
  const [program, ...args] = start === -1 ? [] : segment.slice(start);
  if (!program) return true;
  if (program.text === 'git') return isGitRead(args);
  if (Object.hasOwn(READING_ARGUMENTS, program.text)) {
    return (
      args.every(isArgumentKnown) &&
      (READING_ARGUMENTS[program.text]?.(args.map((word) => word.text)) ?? false)
    );
  }
  // The values of a loop become arguments: never options (see `isArgumentKnown`).
  if (program.text === 'for') return args.every((word) => /^[\w/.~]/.test(word.text));
  // `printf -v` sets a variable.
  if (program.text === 'printf' && args[0]?.text.startsWith('-v')) return false;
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

/** Whether an argument cannot turn into an option: plain, a path with a glob, or a loop's "$dir". */
function isArgumentKnown(word: Word): boolean {
  if (!word.expands) return true;
  if (word.text.includes('$')) return !word.splits && /^\$\w+(\/[\w./-]*)?$/.test(word.text);
  return /^[\w/.~]/.test(word.text);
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
  const readingForm = READING_FORMS[subcommand];
  if (readingForm) return readingForm.test(args.join(' '));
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
    const at = (pattern: RegExp): number => {
      pattern.lastIndex = i;
      return pattern.exec(text)?.[0].length ?? 0;
    };
    if (quote === null) {
      const skipped = at(HARMLESS_REDIRECTION);
      if (skipped > 0) {
        endWord();
        i += skipped - 1;
        continue;
      }
      // Files written, here-documents, process substitutions.
      if (char === '>' || char === '\r' || /^<[(<]/.test(text.slice(i, i + 2))) return null;
    }
    if (quote !== "'") {
      const name = at(NAME_SUBSTITUTION);
      if (name > 0) {
        word ??= { text: '', expands: false, splits: false };
        word.text += 'X';
        i += name - 1;
        continue;
      }
      if (at(UNSAFE_EXPANSION) > 0) return null;
    }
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
      const literal = char === '{' && at(LITERAL_BRACES) > 0;
      if (quote === null && !literal && /[$*?[{]/.test(char) && text.charAt(i + 1).trim() !== '') {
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
