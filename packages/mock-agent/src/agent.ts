import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  agent,
  methods,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ElicitationSchema,
  type PromptRequest,
  type SessionConfigOption,
  type SessionUpdate,
  type StopReason,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
import {
  chunkText,
  markdownAnswer,
  PERMISSION_FILE,
  PERMISSION_NEW_TEXT,
  PERMISSION_OLD_TEXT,
  pickScenario,
} from './scenarios.js';

export interface MockAgentOptions {
  /** Delay between streamed chunks, in milliseconds. */
  chunkDelayMs?: number;
  /** Called by the `crash` scenario. Defaults to exiting the process. */
  onCrash?: () => void;
  /** Advertise image support in prompts (default true). */
  images?: boolean;
  /** `session/list` always returns a next cursor (a misbehaving agent). */
  endlessList?: boolean;
  /**
   * Keeps sessions in this folder, like Copilot CLI keeps them on disk: other
   * mock processes can list and load them. Default: in memory only.
   */
  sessionsDir?: string;
}

/** What is kept of a session on disk ("Always allow" is not, like Copilot). */
type SavedSession = Omit<SessionState, 'turn' | 'alwaysAllowed'>;

/** Sessions in a folder, one JSON file each. */
class SessionFiles {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  save(id: string, session: SessionState): void {
    const { cwd, title, updatedAt, history, usedTokens, settings } = session;
    const saved: SavedSession = { cwd, title, updatedAt, history, usedTokens, settings };
    writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify(saved));
  }

  load(id: string): SessionState | null {
    try {
      const saved = JSON.parse(
        readFileSync(path.join(this.dir, `${path.basename(id)}.json`), 'utf8'),
      ) as SavedSession;
      return { ...saved, turn: null, alwaysAllowed: new Set() };
    } catch {
      return null;
    }
  }

  ids(): string[] {
    return readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length));
  }
}

/** Mirrors the config options of GitHub Copilot CLI, including the unsafe ones. */
const MODES = [
  { value: 'mock-mode#agent', name: 'Agent', description: 'Default conversational mode' },
  { value: 'mock-mode#plan', name: 'Plan', description: 'Plans multi-step work' },
  {
    value: 'mock-mode#autopilot',
    name: 'Autopilot',
    description: 'Autonomous mode that enables allow-all (never offered by Omniscient)',
  },
];
const MODELS = [
  {
    value: 'mock-fast',
    name: 'Mock Fast',
    description: 'A quick model',
    _meta: { copilotUsage: '0.33x' },
  },
  {
    value: 'mock-smart',
    name: 'Mock Smart',
    description: 'A careful model',
    _meta: { copilotUsage: '3x' },
  },
];
/** A few of Copilot CLI's commands, including those the UI must not offer. */
const COMMANDS = [
  { name: 'usage', description: 'Display session usage metrics' },
  {
    name: 'review',
    description: 'Run code review agent',
    input: { hint: 'additional instructions' },
  },
  {
    name: 'compact',
    description: 'Summarize conversation history',
    input: { hint: 'focus instructions' },
  },
  { name: 'model', description: 'Select the AI model', input: { hint: 'model' } },
  { name: 'allow-all', description: 'Enable all permissions', input: { hint: '[on|off|show]' } },
  { name: 'autopilot', description: 'Toggle autopilot mode', input: { hint: '[on|off]' } },
  {
    name: 'permissions',
    description: 'Switch between permission modes',
    input: { hint: '[default|allow-all|show]' },
  },
];

const PERMISSIONS = [
  { value: 'off', name: 'Manual', description: 'Require approval' },
  { value: 'on', name: 'Allow All', description: 'Approve everything automatically' },
];

interface Settings {
  mode: string;
  model: string;
  allow_all: string;
}

/** How long `session/new` takes in a `slow-start-*` folder. */
const SLOW_START_MS = 1500;

/** Context window reported in `usage_update` (tokens). */
const MOCK_CONTEXT_SIZE = 128_000;

interface SessionState {
  turn: AbortController | null;
  cwd: string;
  /** First prompt, for `session/list`. */
  title: string | null;
  updatedAt: string;
  /** Programs allowed with "Always allow" (like Copilot: per session). */
  alwaysAllowed: Set<string>;
  /** Messages, replayed by `session/load`. */
  history: { role: 'user' | 'agent'; text: string }[];
  /** Grows with each prompt, for `usage_update`. */
  usedTokens: number;
  settings: Settings;
}

function configOptions(settings: Settings): SessionConfigOption[] {
  return [
    {
      type: 'select',
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: settings.mode,
      options: MODES,
    },
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: settings.model,
      options: MODELS,
    },
    {
      type: 'select',
      id: 'allow_all',
      name: 'Permissions',
      category: 'permissions',
      currentValue: settings.allow_all,
      options: PERMISSIONS,
    },
  ];
}

function nameOf(choices: readonly { value: string; name: string }[], value: string): string {
  return choices.find((choice) => choice.value === value)?.name ?? value;
}

/** Thrown inside a turn when the client cancels it. */
class TurnCancelled extends Error {}

export function createMockAgent(options: MockAgentOptions = {}): AgentApp {
  const chunkDelayMs = options.chunkDelayMs ?? 0;
  let nextListPage = 1;
  const onCrash =
    options.onCrash ??
    (() => {
      process.exit(1);
    });
  const sessions = new Map<string, SessionState>();
  const files = options.sessionsDir ? new SessionFiles(options.sessionsDir) : null;
  /** A session of this process, or one another process saved. */
  const find = (id: string): SessionState | undefined => {
    const known = sessions.get(id);
    if (known) return known;
    const loaded = files?.load(id);
    if (loaded) sessions.set(id, loaded);
    return loaded ?? undefined;
  };
  const save = (id: string) => {
    const session = sessions.get(id);
    if (session) files?.save(id, session);
  };

  return agent({ name: 'mock-agent' })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: options.images ?? true, embeddedContext: true },
        sessionCapabilities: { list: {}, close: {} },
      },
      agentInfo: { name: 'mock-agent', version: '0.0.0' },
      authMethods: [],
    }))
    .onRequest(methods.agent.session.list, ({ params }) => ({
      sessions: [...new Set([...sessions.keys(), ...(files?.ids() ?? [])])]
        .flatMap((id) => {
          const session = find(id);
          return session ? [[id, session] as const] : [];
        })
        .filter(([, s]) => s.title !== null && (params.cwd == null || s.cwd === params.cwd))
        .map(([sessionId, s]) => ({
          sessionId,
          cwd: s.cwd,
          title: s.title,
          updatedAt: s.updatedAt,
        })),
      ...(options.endlessList ? { nextCursor: `page-${String(nextListPage++)}` } : {}),
    }))
    .onRequest(methods.agent.session.close, ({ params }) => {
      // Like Copilot: the session stays listed and can be loaded again.
      sessions.get(params.sessionId)?.turn?.abort();
      return {};
    })
    .onRequest(methods.agent.session.load, async ({ params, client }) => {
      const session = find(params.sessionId);
      if (!session) {
        throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
      }
      // Like Copilot: the history is replayed before the answer.
      for (const message of session.history) {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
            content: { type: 'text', text: message.text },
          },
        });
      }
      return { configOptions: configOptions(session.settings) };
    })
    .onRequest(methods.agent.session.new, async ({ params, client }) => {
      // Like an agent that refuses a folder (e.g. not trusted).
      if (path.basename(params.cwd).startsWith('refused-')) {
        throw RequestError.invalidParams(undefined, `Folder refused: ${params.cwd}`);
      }
      // Like Copilot CLI, which takes about a second to create a session.
      if (path.basename(params.cwd).startsWith('slow-start-')) {
        await new Promise((resolve) => setTimeout(resolve, SLOW_START_MS));
      }
      // Unique across mock processes that share a sessions folder.
      const sessionId = `mock-session-${randomUUID().slice(0, 8)}`;
      const settings: Settings = { mode: 'mock-mode#agent', model: 'mock-fast', allow_all: 'off' };
      sessions.set(sessionId, {
        turn: null,
        settings,
        usedTokens: 0,
        cwd: params.cwd,
        title: null,
        updatedAt: new Date().toISOString(),
        history: [],
        alwaysAllowed: new Set(),
      });
      save(sessionId);
      // Like Copilot: the command list follows the session creation.
      setTimeout(() => {
        void client
          .notify(methods.client.session.update, {
            sessionId,
            update: { sessionUpdate: 'available_commands_update', availableCommands: COMMANDS },
          })
          .catch(() => undefined);
      }, 0);
      return { sessionId, configOptions: configOptions(settings) };
    })
    .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
      const session = find(params.sessionId);
      if (!session) {
        throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
      }
      const allChoices: Record<string, typeof MODES | undefined> = {
        mode: MODES,
        model: MODELS,
        allow_all: PERMISSIONS,
      };
      const choices = allChoices[params.configId];
      const value = 'type' in params ? undefined : params.value;
      if (!choices || !choices.some((choice) => choice.value === value) || value === undefined) {
        throw RequestError.invalidParams(undefined, `Invalid value for ${params.configId}`);
      }
      session.settings[params.configId as keyof Settings] = value;
      if (params.configId === 'mode' && value === 'mock-mode#autopilot') {
        session.settings.allow_all = 'on';
      }
      save(params.sessionId);
      return { configOptions: configOptions(session.settings) };
    })
    .onNotification(methods.agent.session.cancel, ({ params }) => {
      sessions.get(params.sessionId)?.turn?.abort();
    })
    .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
      const session = find(params.sessionId);
      if (!session) {
        throw RequestError.invalidParams(undefined, `Unknown session: ${params.sessionId}`);
      }
      // Like Copilot: a prompt during a turn cancels it, and takes over.
      session.turn?.abort();
      const turn = new AbortController();
      session.turn = turn;
      try {
        session.usedTokens += 1200 + promptText(params).length;
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: session.usedTokens,
            size: MOCK_CONTEXT_SIZE,
            cost: { amount: session.usedTokens / 1_000_000, currency: 'USD' },
          },
        });
        const asked = promptText(params);
        session.title ??= asked.slice(0, 80);
        session.updatedAt = new Date().toISOString();
        session.history.push({ role: 'user', text: asked });
        const stopReason = await runTurn({
          client,
          params,
          settings: session.settings,
          signal: turn.signal,
          chunkDelayMs,
          onCrash,
          onText: (text) => {
            session.history.push({ role: 'agent', text });
          },
          alwaysAllowed: session.alwaysAllowed,
        });
        return { stopReason };
      } catch (error) {
        if (error instanceof TurnCancelled) {
          return { stopReason: 'cancelled' as const };
        }
        throw error;
      } finally {
        if (session.turn === turn) session.turn = null;
        save(params.sessionId);
      }
    });
}

interface TurnContext {
  client: AgentContext;
  params: PromptRequest;
  settings: Settings;
  signal: AbortSignal;
  chunkDelayMs: number;
  onCrash: () => void;
  /** A whole agent message, for the history. */
  onText: (text: string) => void;
  alwaysAllowed: Set<string>;
}

async function runTurn(turn: TurnContext): Promise<StopReason> {
  const text = promptText(turn.params);
  switch (pickScenario(text)) {
    case 'markdown': {
      const command = /^\/([\w-]+)/.exec(text.trim());
      if (command) {
        await streamText(turn, `Ran command /${command[1] ?? ''}.`);
        return 'end_turn';
      }
      const images = turn.params.prompt.flatMap((block) => (block.type === 'image' ? [block] : []));
      const seen =
        images.length === 0
          ? ''
          : `I received ${String(images.length)} image(s): ${images
              .map((i) => `${i.mimeType}, ${String(Math.floor((i.data.length * 3) / 4))} bytes`)
              .join('; ')}.\n\n`;
      const links = turn.params.prompt.flatMap((block) =>
        block.type === 'resource_link' ? [block] : [],
      );
      const linked =
        links.length === 0
          ? ''
          : `I received ${String(links.length)} file link(s): ${links
              .map((l) => `${l.name} (${l.uri})`)
              .join('; ')}.\n\n`;
      const embedded = turn.params.prompt.flatMap((block) =>
        block.type === 'resource' ? [block.resource] : [],
      );
      const received =
        embedded.length === 0
          ? ''
          : `I received ${String(embedded.length)} embedded file(s): ${embedded
              .map((r) => `${path.basename(r.uri)} (${r.mimeType ?? '?'})`)
              .join('; ')}.\n\n`;
      const texts = turn.params.prompt.flatMap((block) =>
        block.type === 'text' ? (ATTACHED_TEXT.exec(block.text) ?? []).slice(1, 2) : [],
      );
      const read =
        texts.length === 0
          ? ''
          : `I read ${String(texts.length)} attached text file(s): ${texts.join('; ')}.\n\n`;
      await streamText(turn, seen + received + read + linked + markdownAnswer(text));
      return 'end_turn';
    }
    case 'permission':
      return runPermission(turn);
    case 'permissions':
      return runPermissions(turn);
    case 'read-only':
      return runReadOnly(turn);
    case 'question':
      return askQuestion(turn, 'Which color do you prefer?', {
        type: 'object',
        properties: {
          color: { type: 'string', title: 'Preferred color', enum: ['Red', 'Blue'] },
        },
      });
    case 'form':
      return askQuestion(turn, 'Please provide the deployment details.', {
        type: 'object',
        title: 'Deployment',
        properties: {
          summary: { type: 'string', title: 'Summary', description: 'What changes.' },
          priority: { type: 'integer', title: 'Priority', minimum: 1, maximum: 5 },
          urgent: { type: 'boolean', title: 'Urgent' },
          target: {
            type: 'string',
            title: 'Target',
            oneOf: [
              { const: 'eu', title: 'Europe' },
              { const: 'us', title: 'United States' },
            ],
          },
          environments: {
            type: 'array',
            title: 'Environments',
            items: { type: 'string', enum: ['dev', 'staging', 'prod'] },
          },
        },
        required: ['summary', 'priority'],
      });
    case 'error':
      throw RequestError.internalError(undefined, 'Mock agent error (scenario "error")');
    case 'crash':
      turn.onCrash();
      throw new Error('Mock agent crashed');
    case 'slow':
      await streamText(
        turn,
        Array.from({ length: 1000 }, (_, i) => `Slow chunk ${String(i + 1)}. `).join(''),
        Math.max(turn.chunkDelayMs, 50),
      );
      return 'end_turn';
    case 'settings':
      await streamText(
        turn,
        `Mode: ${nameOf(MODES, turn.settings.mode)}. Model: ${nameOf(MODELS, turn.settings.model)}.`,
      );
      return 'end_turn';
    case 'plan':
      turn.settings.mode = 'mock-mode#plan';
      await turn.client.notify(methods.client.session.update, {
        sessionId: turn.params.sessionId,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: configOptions(turn.settings),
        },
      });
      await streamText(turn, 'Switched to Plan mode.');
      return 'end_turn';
    case 'todo':
      return runTodo(turn);
    case 'run':
      return runCommand(turn, /\bfail\b/i.test(promptText(turn.params)));
    case 'subagents':
      return runSubagents(turn);
  }
}

const RUN_LINES = 6;

/**
 * Like Copilot: a command's output arrives as `tool_call_update`s whose text
 * is the whole output so far, then a final one with the exit status.
 */
async function runCommand(turn: TurnContext, fail: boolean): Promise<StopReason> {
  const toolCallId = `mock-run-${String(nextMessageId++)}`;
  const update = (fields: Omit<ToolCallUpdate, 'toolCallId'>) =>
    turn.client.notify(methods.client.session.update, {
      sessionId: turn.params.sessionId,
      update: { sessionUpdate: 'tool_call_update', toolCallId, ...fields },
    });
  const text = (output: string) => [
    { type: 'content' as const, content: { type: 'text' as const, text: output } },
  ];
  await turn.client.notify(methods.client.session.update, {
    sessionId: turn.params.sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'Run npm test',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'npm test' },
    },
  });
  // Like Copilot: asks unless "Always allow" was chosen for `npm` before.
  if (!turn.alwaysAllowed.has('npm')) {
    const response = await turn.client.request(methods.client.session.requestPermission, {
      sessionId: turn.params.sessionId,
      toolCall: {
        toolCallId,
        title: 'npm test',
        kind: 'execute',
        rawInput: { command: 'npm test', commands: ['npm'] },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
      ],
    });
    throwIfCancelled(turn.signal);
    if (response.outcome.outcome === 'cancelled') return 'cancelled';
    if (response.outcome.optionId === 'reject_once') {
      await update({ status: 'failed' });
      await streamText(turn, 'Understood, I did not run the tests.');
      return 'end_turn';
    }
    if (response.outcome.optionId === 'allow_always') turn.alwaysAllowed.add('npm');
  }
  await update({ status: 'in_progress' });
  let output = '';
  for (let i = 1; i <= RUN_LINES; i++) {
    // Slow enough (2.4 s) for the live output to show in the browser, which
    // opens a command after a second; no wait at all when asked for none
    // (MOCK_AGENT_DELAY_MS=0, server tests).
    await sleep(turn.chunkDelayMs === 0 ? 0 : Math.max(turn.chunkDelayMs * 10, 400), turn.signal);
    output += `test ${String(i)} of ${String(RUN_LINES)} ${fail && i === RUN_LINES ? 'FAILED' : 'passed'}\n`;
    await update({ content: text(output) });
  }
  const code = fail ? 1 : 0;
  await update({
    status: fail ? 'failed' : 'completed',
    content: text(`${output}<exited with code ${String(code)}>`),
  });
  await streamText(turn, fail ? 'The tests failed.' : 'All tests passed.');
  return 'end_turn';
}

/** Copilot CLI marks what a sub-agent does with this `_meta`. */
function subagentMeta(agentId: string) {
  return { 'github.com/copilot': { agentId } };
}

/**
 * Like Copilot CLI 1.0.128 with two sub-agents working in parallel: one
 * started by a `task` call that reports its id ("Agent started in background
 * with agent_id: …"), one whose id is the id of the call that runs it
 * (`search_code_subagent`). Their tool calls and message chunks interleave.
 */
async function runSubagents(turn: TurnContext): Promise<StopReason> {
  const n = String(nextMessageId++);
  const taskId = `mock-task-${n}`;
  const explorer = `mock-agent-${n}`;
  const searcher = `mock-search-${n}`;
  const notify = (update: SessionUpdate) =>
    turn.client.notify(methods.client.session.update, {
      sessionId: turn.params.sessionId,
      update,
    });

  await streamText(turn, 'I will ask two sub-agents.');
  await notify({
    sessionUpdate: 'tool_call',
    toolCallId: taskId,
    title: 'Explore the server',
    kind: 'other',
    status: 'pending',
    rawInput: { description: 'Explore the server', agent_type: 'explore', name: 'server' },
  });
  await notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: taskId,
    status: 'completed',
    rawOutput: {
      content: `Agent started in background with agent_id: ${explorer}. You'll be notified when it completes.`,
    },
  });
  await notify({
    sessionUpdate: 'tool_call',
    toolCallId: searcher,
    title: 'search_code_subagent',
    kind: 'search',
    status: 'in_progress',
    rawInput: { query: 'Find the chat state' },
  });

  // Both sub-agents read a file, at the same time.
  for (const [agentId, file] of [
    [explorer, 'packages/server/src/app.ts'],
    [searcher, 'packages/web/src/chat/state.ts'],
  ] as const) {
    await notify({
      sessionUpdate: 'tool_call',
      toolCallId: `${agentId}-read`,
      title: `Viewing ${file}`,
      kind: 'read',
      status: 'in_progress',
      rawInput: { path: file },
      _meta: subagentMeta(agentId),
    });
    await sleep(turn.chunkDelayMs, turn.signal);
  }
  for (const agentId of [explorer, searcher]) {
    await notify({
      sessionUpdate: 'tool_call_update',
      toolCallId: `${agentId}-read`,
      status: 'completed',
      _meta: subagentMeta(agentId),
    });
  }

  // Their answers stream in parallel: chunks alternate between them.
  const answers = [
    {
      agentId: explorer,
      messageId: `${explorer}-answer`,
      text: 'The server keeps conversations in memory.',
    },
    {
      agentId: searcher,
      messageId: `${searcher}-answer`,
      text: 'The chat state lives in a reducer.',
    },
  ];
  const chunks = answers.map((a) => chunkText(a.text));
  for (let i = 0; i < Math.max(...chunks.map((c) => c.length)); i++) {
    for (const [j, answer] of answers.entries()) {
      const chunk = chunks[j]?.[i];
      if (chunk === undefined) continue;
      throwIfCancelled(turn.signal);
      await notify({
        sessionUpdate: 'agent_message_chunk',
        messageId: answer.messageId,
        content: { type: 'text', text: chunk },
        _meta: subagentMeta(answer.agentId),
      });
      await sleep(turn.chunkDelayMs, turn.signal);
    }
  }
  await notify({
    sessionUpdate: 'tool_call_update',
    toolCallId: searcher,
    status: 'completed',
    content: [
      { type: 'content', content: { type: 'text', text: 'Found packages/web/src/chat/state.ts.' } },
    ],
  });
  await streamText(turn, 'Both sub-agents are done.');
  return 'end_turn';
}

const TODO_STEPS = ['Read the project files', 'Write the change', 'Run the tests'];

/** Like Copilot: each `plan` update carries the whole list. */
async function runTodo(turn: TurnContext): Promise<StopReason> {
  for (let done = 0; done <= TODO_STEPS.length; done++) {
    throwIfCancelled(turn.signal);
    await turn.client.notify(methods.client.session.update, {
      sessionId: turn.params.sessionId,
      update: {
        sessionUpdate: 'plan',
        entries: TODO_STEPS.map((content, i) => ({
          content,
          priority: 'medium' as const,
          status:
            i < done
              ? ('completed' as const)
              : i === done
                ? ('in_progress' as const)
                : ('pending' as const),
        })),
      },
    });
    const step = TODO_STEPS[done];
    await streamText(turn, step === undefined ? 'All steps are done.' : `${step}… `);
  }
  return 'end_turn';
}

async function runPermission(turn: TurnContext): Promise<StopReason> {
  await streamText(turn, 'I need to edit a file.\n\n');
  const allowed = await askToEdit(turn, PERMISSION_FILE);
  if (allowed === null) return 'cancelled';
  await streamText(
    turn,
    allowed ? `Done: ${PERMISSION_FILE} updated.` : 'Understood, I did not change the file.',
  );
  return 'end_turn';
}

/** Files the `permissions` scenario edits at the same time. */
const PARALLEL_FILES = ['src/a.ts', 'src/b.ts'];

/** Two requests wait at once, like sub-agents running in parallel. */
async function runPermissions(turn: TurnContext): Promise<StopReason> {
  await streamText(turn, 'I need to edit two files at once.\n\n');
  const answers = await Promise.all(PARALLEL_FILES.map((file) => askToEdit(turn, file)));
  if (answers.includes(null)) return 'cancelled';
  const edited = PARALLEL_FILES.filter((_, i) => answers[i] === true);
  await streamText(
    turn,
    edited.length === 0 ? 'I did not change any file.' : `Done: ${edited.join(', ')} updated.`,
  );
  return 'end_turn';
}

/** Copilot CLI's requests over ACP: the path first, then each command, marked when it only reads. */
async function runReadOnly(turn: TurnContext): Promise<StopReason> {
  const { client, params } = turn;
  const ask = async (title: string, command?: string): Promise<string> => {
    const { outcome } = await client.request(methods.client.session.requestPermission, {
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: `mock-tool-${String(nextMessageId++)}`,
        title,
        kind: command ? 'execute' : 'read',
        rawInput: command ? { command: title, commands: [command] } : { path: '/mock/trusted' },
      },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
      ],
      ...(command === 'ls' ? { _meta: { 'github.com/copilot': { readOnly: true } } } : {}),
    });
    throwIfCancelled(turn.signal);
    return outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome;
  };
  const answers = [
    await ask('Access paths outside trusted directories'),
    await ask('ls /mock/trusted', 'ls'),
    await ask('rm /mock/trusted/a', 'rm'),
  ];
  await streamText(turn, `Answers: ${answers.join(', ')}`);
  return 'end_turn';
}

/**
 * Reports an edit of `file` and asks permission for it, then completes or
 * fails the call. Returns whether it was allowed, or null when cancelled.
 */
async function askToEdit(turn: TurnContext, file: string): Promise<boolean | null> {
  const { client, params } = turn;
  const toolCallId = `mock-tool-${String(nextMessageId++)}`;
  await client.notify(methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: `Edit ${file}`,
      kind: 'edit',
      status: 'pending',
      locations: [{ path: file }],
      content: [
        {
          type: 'diff',
          path: file,
          oldText: PERMISSION_OLD_TEXT,
          newText: PERMISSION_NEW_TEXT,
        },
      ],
    },
  });

  const response = await client.request(methods.client.session.requestPermission, {
    sessionId: params.sessionId,
    toolCall: { toolCallId, title: `Edit ${file}`, kind: 'edit' },
    options: [
      { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  });
  throwIfCancelled(turn.signal);

  const { outcome } = response;
  if (outcome.outcome === 'cancelled') return null;

  const allowed = outcome.optionId.startsWith('allow');
  await client.notify(methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: allowed ? 'completed' : 'failed',
    },
  });
  return allowed;
}

/**
 * Asks a question like Copilot CLI's `ask_user`: a pending tool call, then
 * `elicitation/create` (form mode) tied to it, then the answer as the call's
 * result.
 */
async function askQuestion(
  turn: TurnContext,
  message: string,
  requestedSchema: ElicitationSchema,
): Promise<StopReason> {
  const { client, params } = turn;
  const toolCallId = `mock-tool-${String(nextMessageId++)}`;
  await client.notify(methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'ask_user',
      kind: 'other',
      status: 'pending',
      rawInput: { message, requestedSchema },
    },
  });
  const response = await client.request(methods.client.elicitation.create, {
    sessionId: params.sessionId,
    toolCallId,
    mode: 'form',
    message,
    requestedSchema,
  });
  throwIfCancelled(turn.signal);
  const answered =
    response.action === 'accept'
      ? `User responded: ${JSON.stringify('content' in response ? response.content : {})}`
      : `User ${response.action === 'decline' ? 'declined' : 'cancelled'}`;
  await client.notify(methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: response.action === 'accept' ? 'completed' : 'failed',
      content: [{ type: 'content', content: { type: 'text', text: answered } }],
    },
  });
  if (response.action === 'cancel') return 'cancelled';
  await streamText(turn, `${answered}.`);
  return 'end_turn';
}

let nextMessageId = 1;

/** Streams one message: all its chunks share a messageId, like Copilot CLI. */
async function streamText(turn: TurnContext, text: string, delayMs = turn.chunkDelayMs) {
  const messageId = `mock-message-${String(nextMessageId++)}`;
  turn.onText(text);
  for (const chunk of chunkText(text)) {
    throwIfCancelled(turn.signal);
    await turn.client.notify(methods.client.session.update, {
      sessionId: turn.params.sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId,
        content: { type: 'text', text: chunk },
      },
    });
    await sleep(delayMs, turn.signal);
  }
}

/** An attached text file, as Omniscient puts it in the message (its name is captured). */
const ATTACHED_TEXT = /^<attached_file name="([^"]*)"/;

/** What the user typed: text blocks, without attached text files. */
function promptText(params: PromptRequest): string {
  return params.prompt
    .map((block) => (block.type === 'text' && !ATTACHED_TEXT.test(block.text) ? block.text : ''))
    .join('\n');
}

function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new TurnCancelled();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}
