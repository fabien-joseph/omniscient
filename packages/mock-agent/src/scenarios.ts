/**
 * Deterministic scenarios, selected by the first word of the prompt.
 * Any other prompt falls back to `markdown`.
 */
export const SCENARIOS = {
  markdown: 'Streams a Markdown answer with a code block and a diff (default)',
  permission: 'Asks permission to edit a file, then reports the outcome',
  permissions: 'Asks permission to edit two files at once, then reports the outcome',
  'read-only':
    'Asks to read /mock/trusted, then to run ls and rm there, like Copilot CLI; reports the answers',
  error: 'Fails the prompt with a JSON-RPC error',
  crash: 'Exits the agent process abruptly',
  slow: 'Streams slowly for a long time, until cancelled',
  settings: 'Reports the current mode and model',
  plan: 'Switches itself to Plan mode, like a /plan command',
  todo: 'Works through a three-step plan, updating it as it goes',
  run: 'Asks to run npm (unless always allowed), then streams its output ("run fail": exits 1)',
  subagents: 'Two sub-agents work in parallel, like Copilot CLI: their updates interleave',
  question: "Asks one question with two choices (Red, Blue), like Copilot CLI's ask_user",
  form: 'Asks one question as a form with several fields (text, number, yes/no, choices)',
} as const;

export type Scenario = keyof typeof SCENARIOS;

export function pickScenario(promptText: string): Scenario {
  const firstWord = promptText.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? '';
  return isScenario(firstWord) ? firstWord : 'markdown';
}

function isScenario(word: string): word is Scenario {
  return Object.hasOwn(SCENARIOS, word);
}

export function describeScenarios(): string {
  return Object.entries(SCENARIOS)
    .map(([name, description]) => `${name}: ${description}`)
    .join('\n');
}

export function markdownAnswer(promptText: string): string {
  return [
    `You said: **${promptText.trim() || '(empty prompt)'}**`,
    '',
    'Here is some TypeScript:',
    '',
    '```ts',
    'export function greet(name: string): string {',
    '  return `Hello, ${name}!`;',
    '}',
    '```',
    '',
    'And a diff:',
    '',
    '```diff',
    '-const answer = 41;',
    '+const answer = 42;',
    '```',
    '',
  ].join('\n');
}

/** Splits text into small chunks to simulate token streaming. */
export function chunkText(text: string, size = 12): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

export const PERMISSION_FILE = 'src/example.ts';
export const PERMISSION_OLD_TEXT = 'const answer = 41;\n';
export const PERMISSION_NEW_TEXT = 'const answer = 42;\n';
