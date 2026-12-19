import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AccountUsage,
  AgentEvent,
  ConversationSummary,
  ServerMessage,
  TokenPricing,
} from '@omniscient/shared';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp, type App, type AppOptions } from './app.js';
import type { Config } from './config.js';

const MOCK_AGENT = fileURLToPath(new URL('../../mock-agent/dist/bin.js', import.meta.url));

const apps: App[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function startApp(agentArgs: string[] = [MOCK_AGENT], options: Partial<AppOptions> = {}) {
  const webRoot = mkdtempSync(path.join(tmpdir(), 'omniscient-test-'));
  writeFileSync(path.join(webRoot, 'index.html'), '<h1>test</h1>');
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    agent: { command: process.execPath, args: agentArgs },
    cwd: process.cwd(),
    cwdOrigin: 'option',
    knowledgeDir: path.join(webRoot, 'knowledge'),
    webRoot,
    extraOrigins: [],
    debug: false,
  };
  process.env.MOCK_AGENT_DELAY_MS = '0';
  // Each app's mock agents share their own sessions, like Copilot's on disk.
  process.env.MOCK_AGENT_SESSIONS_DIR = path.join(webRoot, 'mock-sessions');
  const app = createApp(config, {
    log: () => undefined,
    uploadsParent: path.join(webRoot, 'uploads'),
    ...options,
  });
  apps.push(app);
  const port = await app.listen();
  return { app, port };
}

/** Polls until `done` holds (at most 5 s). */
async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Opens a WebSocket and records every server message. */
function connect(
  port: number,
  origin = `http://127.0.0.1:${String(port)}`,
  conversationId?: string,
) {
  const query = conversationId === undefined ? '' : `?conversation=${conversationId}`;
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws${query}`, { origin });
  const messages: ServerMessage[] = [];
  const waiters: {
    predicate: (m: ServerMessage) => boolean;
    resolve: (m: ServerMessage) => void;
  }[] = [];
  ws.on('message', (data: Buffer) => {
    const message = JSON.parse(data.toString('utf8')) as ServerMessage;
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  const next = <T extends ServerMessage['type']>(type: T) =>
    new Promise<Extract<ServerMessage, { type: T }>>((resolve) => {
      const found = messages.find((m) => m.type === type);
      if (found) {
        messages.splice(messages.indexOf(found), 1);
        resolve(found as Extract<ServerMessage, { type: T }>);
        return;
      }
      waiters.push({
        predicate: (m) => m.type === type,
        resolve: (m) => {
          messages.splice(messages.indexOf(m), 1);
          resolve(m as Extract<ServerMessage, { type: T }>);
        },
      });
    });
  const send = (message: unknown) => {
    ws.send(JSON.stringify(message));
  };
  /** The next agent event of this type; other agent events are skipped. */
  const nextEvent = async <T extends AgentEvent['type']>(type: T) => {
    for (;;) {
      const { event } = await next('agent_event');
      if (event.type === type) return event as Extract<AgentEvent, { type: T }>;
    }
  };
  /** The next conversation list matching `ready`; earlier lists are skipped. */
  const nextList = async (ready: (items: ConversationSummary[]) => boolean) => {
    for (;;) {
      const { items } = await next('conversations');
      if (ready(items)) return items;
    }
  };
  return { ws, messages, next, nextEvent, nextList, send };
}

describe('server (with the mock agent)', () => {
  it('opens a session and streams a turn', async () => {
    const { port } = await startApp();
    const client = connect(port);

    const ready = await client.next('session_ready');
    expect(ready.agent).toEqual({ name: 'mock-agent', version: '0.0.0' });
    expect(ready.cwd).toBe(process.cwd());

    client.send({ type: 'prompt', text: 'hello' });
    await expect(client.next('turn_end')).resolves.toEqual({
      type: 'turn_end',
      stopReason: 'end_turn',
    });
    const text = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(text).toContain('You said: **hello**');
    client.ws.close();
  });

  it('sends the settings and changes them on request', async () => {
    const { port } = await startApp();
    const client = connect(port);

    const ready = await client.next('session_ready');
    expect(ready.settings.map((s) => s.id)).toEqual(['mode', 'model']);

    client.send({ type: 'set_setting', settingId: 'model', value: 'mock-smart' });
    await client.nextEvent('settings_update');

    client.send({ type: 'set_setting', settingId: 'allow_all', value: 'on' });
    await expect(client.next('setting_error')).resolves.toMatchObject({
      message: 'Setting "allow_all" cannot be set to "on"',
    });

    client.send({ type: 'prompt', text: 'slow' });
    client.send({ type: 'set_setting', settingId: 'model', value: 'mock-fast' });
    await expect(client.next('setting_error')).resolves.toMatchObject({
      message: 'Settings cannot change during a turn',
    });
    client.ws.close();
  });

  it('adds the model prices to the settings once they are loaded', async () => {
    let loaded!: (prices: Map<string, TokenPricing>) => void;
    const { port } = await startApp([MOCK_AGENT], {
      loadModelPrices: () =>
        new Promise((resolve) => {
          loaded = resolve;
        }),
    });
    const client = connect(port);
    const ready = await client.next('session_ready');
    expect(ready.settings.find((s) => s.id === 'model')?.options[1]).not.toHaveProperty('pricing');

    loaded(new Map([['mock-smart', { input: 200, output: 1000 }]]));
    const update = await client.nextEvent('settings_update');
    const model = update.settings.find((s) => s.id === 'model');
    expect(model?.options.find((o) => o.value === 'mock-smart')?.pricing).toEqual({
      input: 200,
      output: 1000,
    });

    // A tab opened later gets the prices with the first message.
    const second = connect(port);
    const again = await second.next('session_ready');
    expect(
      again.settings.find((s) => s.id === 'model')?.options.find((o) => o.value === 'mock-smart')
        ?.pricing,
    ).toEqual({ input: 200, output: 1000 });
    client.ws.close();
    second.ws.close();
  });

  it('sends the account usage to every tab, and reads it again after a turn', async () => {
    let reads = 0;
    const usage = (used: number): AccountUsage => ({
      login: 'someone',
      quotas: [
        {
          id: 'chat',
          unlimited: false,
          entitlement: 200,
          used,
          remainingPercent: 100 - used / 2,
          overage: 0,
        },
      ],
      updatedAt: 1,
    });
    const { port } = await startApp([MOCK_AGENT], {
      loadAccountUsage: () => Promise.resolve(usage(10 * ++reads)),
      accountAfterTurnMs: 0,
    });
    const client = connect(port);
    await client.next('session_ready');
    const first = await client.next('account_usage');
    expect(first.usage.quotas[0]?.used).toBe(10);

    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    const after = await client.next('account_usage');
    expect(after.usage.quotas[0]?.used).toBe(20);

    // A tab opened later gets the latest at once.
    const second = connect(port);
    await expect(second.next('account_usage')).resolves.toMatchObject({
      usage: { quotas: [{ used: 20 }] },
    });
    client.ws.close();
    second.ws.close();
  });

  it('sends images to the agent and echoes them', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const ready = await client.next('session_ready');
    expect(ready.capabilities).toEqual({ images: true });

    const image = { mimeType: 'image/png' as const, data: 'iVBORw0KGgo=' };
    client.send({ type: 'prompt', text: '', images: [image] });
    await expect(client.next('user_prompt')).resolves.toEqual({
      type: 'user_prompt',
      text: '',
      images: [image],
    });
    await client.next('turn_end');
    const text = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(text).toContain('I received 1 image(s): image/png, 9 bytes.');
    client.ws.close();
  });

  it('refuses images when the agent does not accept them', async () => {
    process.env.MOCK_AGENT_IMAGES = '0';
    try {
      const { port } = await startApp();
      const client = connect(port);
      const ready = await client.next('session_ready');
      expect(ready.capabilities).toEqual({ images: false });
      client.send({
        type: 'prompt',
        text: 'look',
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      });
      await expect(client.next('prompt_refused')).resolves.toMatchObject({
        message: 'This agent does not accept images',
      });
      client.ws.close();
    } finally {
      delete process.env.MOCK_AGENT_IMAGES;
    }
  });

  it('offers only safe commands and refuses the unsafe ones', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    const update = await client.nextEvent('commands_update');
    expect(update.commands.map((c) => c.name)).toEqual(['clear', 'usage', 'review', 'compact']);

    client.send({ type: 'prompt', text: '/allow-all on' });
    await expect(client.next('prompt_refused')).resolves.toMatchObject({
      message: '/allow-all is disabled here: it would let the agent act without asking.',
    });
    expect(client.messages.some((m) => m.type === 'user_prompt')).toBe(false);

    client.send({ type: 'prompt', text: '/usage' });
    await client.next('turn_end');
    client.ws.close();
  });

  it('keeps only the latest plan in the history', async () => {
    const { port } = await startApp();
    const first = connect(port);
    const { conversationId } = await first.next('session_ready');
    first.send({ type: 'prompt', text: 'todo' });
    await first.next('turn_end');
    const live = first.messages.filter((m) => m.type === 'agent_event' && m.event.type === 'plan');
    expect(live).toHaveLength(4);
    first.ws.close();

    const second = connect(port, undefined, conversationId);
    await second.next('turn_end');
    const replayed = second.messages.filter(
      (m) => m.type === 'agent_event' && m.event.type === 'plan',
    );
    expect(replayed).toEqual([live.at(-1)]);
    second.ws.close();
  });

  it('does not take a conversation from a tab that still shows it', async () => {
    const { port } = await startApp();
    const original = connect(port);
    const { conversationId } = await original.next('session_ready');
    // A duplicated tab asks for the same conversation.
    const duplicate = connect(port, undefined, conversationId);
    const shown = await duplicate.next('session_ready');
    expect(shown.conversationId).not.toBe(conversationId);
    expect(original.messages.some((m) => m.type === 'conversation_closed')).toBe(false);
    original.ws.close();
    duplicate.ws.close();
  });

  it('resumes a conversation with its history after a reconnection', async () => {
    const { port } = await startApp();
    const first = connect(port);
    const { conversationId } = await first.next('session_ready');
    first.send({ type: 'prompt', text: 'hello' });
    await first.next('turn_end');
    first.ws.close();

    const second = connect(port, undefined, conversationId);
    await expect(second.next('session_ready')).resolves.toMatchObject({ conversationId });
    await expect(second.next('user_prompt')).resolves.toEqual({
      type: 'user_prompt',
      text: 'hello',
    });
    await second.next('turn_end');
    const chunks = second.messages.filter(
      (m) => m.type === 'agent_event' && m.event.type === 'message_chunk',
    );
    expect(
      second.messages.filter((m) => m.type === 'agent_event' && m.event.type === 'usage_update'),
    ).toHaveLength(1);
    // Chunks of one message are merged in the history.
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({
      event: {
        type: 'message_chunk',
        text: expect.stringContaining('You said: **hello**') as string,
      },
    });
    second.ws.close();
  });

  it('passes on which sub-agent did what, and keeps them apart in the history', async () => {
    const { port } = await startApp();
    const first = connect(port);
    const { conversationId } = await first.next('session_ready');
    first.send({ type: 'prompt', text: 'subagents' });
    await first.next('turn_end');
    first.ws.close();

    const second = connect(port, undefined, conversationId);
    await second.next('session_ready');
    await second.next('turn_end');
    const events = second.messages.flatMap((m) => (m.type === 'agent_event' ? [m.event] : []));
    const answers = events.filter((e) => e.type === 'message_chunk' && e.agentId !== undefined);
    // Their chunks arrived interleaved; each answer is still whole.
    expect(answers).toHaveLength(2);
    expect(answers.map((e) => (e.type === 'message_chunk' ? e.text : ''))).toEqual(
      expect.arrayContaining([
        'The server keeps conversations in memory.',
        'The chat state lives in a reducer.',
      ]),
    );
    expect(
      events.find((e) => e.type === 'tool_call_update' && e.toolCall.startedAgentId !== undefined),
    ).toMatchObject({
      toolCall: { startedAgentId: expect.stringMatching(/^mock-agent-/) as string },
    });
    expect(
      events.filter((e) => e.type === 'tool_call' && e.toolCall.agentId !== undefined),
    ).toHaveLength(2);
    second.ws.close();
  });

  it('attaches uploaded files of any type to a message', async () => {
    const uploadsParent = mkdtempSync(path.join(tmpdir(), 'uploads-'));
    const { port } = await startApp([MOCK_AGENT], { uploadsParent });
    const client = connect(port);
    await client.next('session_ready');
    const ids = {
      md: '0b6b1a3e-7d5f-4e3a-9c1d-2f4e6a8b0c11',
      pdf: '1c7c2b4f-8e6a-4f4b-8d2e-3a5f7b9c1d22',
      zip: '2d8d3c5a-9f7b-4a5c-9e3f-4b6a8c0d2e33',
    };
    const upload = (uploadId: string, name: string, data: Buffer, mimeType = '') => {
      client.send({ type: 'upload_file', uploadId, name, mimeType, data: data.toString('base64') });
      return client.next('file_uploaded');
    };
    await expect(
      upload(ids.md, 'notes.md', Buffer.from('# Notes\n'), 'text/markdown'),
    ).resolves.toMatchObject({ attachment: { name: 'notes.md', kind: 'text', size: 8 } });
    await expect(upload(ids.pdf, 'doc.pdf', Buffer.from('%PDF-1.4\n'))).resolves.toMatchObject({
      attachment: { kind: 'pdf', mimeType: 'application/pdf' },
    });
    await expect(
      upload(ids.zip, '../x.zip', Buffer.from([0x50, 0x4b, 0, 0])),
    ).resolves.toMatchObject({ attachment: { name: 'x.zip', kind: 'file' } });

    client.send({ type: 'prompt', text: 'read these', attachments: Object.values(ids) });
    await expect(client.next('user_prompt')).resolves.toMatchObject({
      text: 'read these',
      attachments: [{ name: 'notes.md' }, { name: 'doc.pdf' }, { name: 'x.zip' }],
    });
    await client.next('turn_end');
    const answer = client.messages
      .flatMap((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? [m.event.text] : [],
      )
      .join('');
    expect(answer).toContain('I received 1 embedded file(s): doc.pdf (application/pdf).');
    expect(answer).toContain('I read 1 attached text file(s): notes.md.');
    expect(answer).toMatch(/I received 1 file link\(s\): x\.zip \(file:\/\/.*\/x\.zip\)/);
    // Not what the user typed: the file contents.
    expect(answer).toContain('You said: **read these**');

    // An upload not sent goes away with its tab; sent ones stay with the conversation.
    const unsent = '3e9e4d6b-0a8c-4b6d-8f4a-5c7b9d1e3f44';
    await upload(unsent, 'later.txt', Buffer.from('later'));
    const kept = readdirSync(uploadsParent).map((dir) => path.join(uploadsParent, dir))[0] ?? '';
    expect(readdirSync(kept).sort()).toEqual([...Object.values(ids), unsent].sort());
    client.ws.close();
    await waitFor(() => !readdirSync(kept).includes(unsent));
    expect(readdirSync(kept)).toHaveLength(3);
  });

  it('refuses a message whose attached file is unknown, and discards an upload', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    const id = '4f0f5e7c-1b9d-4c7e-9a5b-6d8c0e2f4a55';
    client.send({ type: 'prompt', text: 'hi', attachments: [id] });
    await expect(client.next('prompt_refused')).resolves.toMatchObject({
      message: expect.stringContaining('no longer available') as string,
    });
    client.send({ type: 'upload_file', uploadId: id, name: 'a.txt', mimeType: '', data: 'YQ==' });
    await client.next('file_uploaded');
    client.send({ type: 'discard_upload', uploadId: id });
    client.send({ type: 'prompt', text: 'hi', attachments: [id] });
    await expect(client.next('prompt_refused')).resolves.toMatchObject({
      message: expect.stringContaining('no longer available') as string,
    });
    client.send({ type: 'upload_file', uploadId: 'not-a-uuid', name: 'a', mimeType: '', data: '' });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'Invalid message',
    });
    client.ws.close();
  });

  it('runs each conversation in its own agent process: a crash ends only its own', async () => {
    const { app, port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'new_conversation' });
    await client.next('session_ready');
    expect(app.agents.count).toBe(2);

    client.send({ type: 'prompt', text: 'crash' });
    await expect(client.next('conversation_closed')).resolves.toMatchObject({
      reason: expect.stringContaining('The agent exited') as string,
    });
    // The first conversation still works, in its own process.
    client.send({ type: 'open_conversation', conversationId: first.conversationId });
    await expect(client.next('session_ready')).resolves.toMatchObject({
      conversationId: first.conversationId,
    });
    client.send({ type: 'prompt', text: 'still there' });
    await client.next('turn_end');
    expect(app.agents.count).toBe(1);
    client.ws.close();
  });

  it('puts an idle conversation no tab shows to sleep, and wakes it when shown', async () => {
    const { app, port } = await startApp([MOCK_AGENT], { sleepAfterMs: 30, sleepCheckMs: 10 });
    const client = connect(port);
    const sleepy = await client.next('session_ready');
    client.send({ type: 'set_setting', settingId: 'model', value: 'mock-smart' });
    await client.nextEvent('settings_update');
    client.send({ type: 'prompt', text: 'run' });
    const asked = await client.next('permission_request');
    client.send({
      type: 'permission_response',
      requestId: asked.requestId,
      optionId: 'allow_always',
    });
    await client.next('grants');
    await client.next('turn_end');

    // Shown elsewhere: the first conversation is idle and hidden, so it sleeps.
    client.send({ type: 'new_conversation' });
    await client.next('session_ready');
    await waitFor(() => app.agents.count === 1);

    // Shown again: its history comes at once, and its agent comes back.
    client.messages.length = 0;
    client.send({ type: 'open_conversation', conversationId: sleepy.conversationId });
    await expect(client.next('session_ready')).resolves.toMatchObject({
      conversationId: sleepy.conversationId,
      sessionId: sleepy.sessionId,
    });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'run' });
    await client.next('turn_end'); // the end of the replayed turn
    client.messages.length = 0;
    client.send({ type: 'prompt', text: 'settings' });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'settings' });
    await client.next('turn_end');
    const said = client.messages
      .flatMap((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? [m.event.text] : [],
      )
      .join('');
    // Same session and model; nothing replayed twice.
    expect(said).toContain('Model: Mock Smart.');
    expect(client.messages.filter((m) => m.type === 'user_prompt')).toHaveLength(0);
    // The agent forgot what was always allowed: so does the list.
    expect(client.messages.filter((m) => m.type === 'grants').at(-1)).toEqual({
      type: 'grants',
      items: [],
    });
    // Its own process runs; the other conversation, hidden now, sleeps in turn.
    await waitFor(() => app.agents.count === 1);
    client.ws.close();
  });

  it('lists past sessions even when no agent process runs', async () => {
    const { app, port } = await startApp([MOCK_AGENT], { sleepAfterMs: 30, sleepCheckMs: 10 });
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'close_conversation', conversationId: first.conversationId });
    await client.next('session_ready');
    client.ws.close();
    // Nobody shows the new one: it sleeps, and no agent runs.
    await waitFor(() => app.agents.count === 0);
    const other = connect(port);
    await other.next('session_ready');
    other.send({ type: 'list_past_sessions' });
    await expect(other.next('past_sessions')).resolves.toMatchObject({
      supported: true,
      items: [{ sessionId: first.sessionId }],
    });
    other.ws.close();
  });

  it('starts a new conversation for an unknown id', async () => {
    const { port } = await startApp();
    const client = connect(port, undefined, 'unknown');
    const ready = await client.next('session_ready');
    expect(ready.conversationId).not.toBe('unknown');
    client.ws.close();
  });

  it('keeps a permission request waiting while no tab is connected', async () => {
    const { port } = await startApp();
    const first = connect(port);
    const { conversationId } = await first.next('session_ready');
    first.send({ type: 'prompt', text: 'permission' });
    await first.next('permission_request');
    first.ws.close();

    const second = connect(port, undefined, conversationId);
    await second.next('session_ready');
    const request = await second.next('permission_request');
    second.send({
      type: 'permission_response',
      requestId: request.requestId,
      optionId: 'allow-once',
    });
    await expect(second.next('permission_answered')).resolves.toMatchObject({
      requestId: request.requestId,
      optionId: 'allow-once',
    });
    await expect(second.next('turn_end')).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(second.messages.some((m) => m.type === 'permission_dismissed')).toBe(false);
    second.ws.close();
  });

  it('moves a conversation opened in a second tab', async () => {
    const { port } = await startApp();
    const first = connect(port);
    const { conversationId } = await first.next('session_ready');
    const second = connect(port);
    await second.next('session_ready');
    second.send({ type: 'open_conversation', conversationId });
    await expect(second.next('session_ready')).resolves.toMatchObject({ conversationId });
    await expect(first.next('conversation_closed')).resolves.toEqual({
      type: 'conversation_closed',
      conversationId,
      reason: 'This conversation was opened in another tab.',
    });
    // The first tab stays connected and can open another conversation.
    first.send({ type: 'new_conversation' });
    await expect(first.next('session_ready')).resolves.not.toMatchObject({ conversationId });
    first.ws.close();
    second.ws.close();
  });

  it('keeps the current conversation on new_conversation, and lists both', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello there' });
    await client.next('turn_end');
    client.send({ type: 'new_conversation' });
    const second = await client.next('session_ready');
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(second.sessionId).not.toBe(first.sessionId);

    // Most recent activity first: the new, empty conversation.
    const list = await client.nextList((items) => items.length === 2);
    expect(list.map((c) => c.id)).toEqual([second.conversationId, first.conversationId]);
    expect(list[0]).toMatchObject({ title: null });
    expect(list[1]).toMatchObject({ title: 'hello there', state: 'idle' });

    // Back to the first one: its history is replayed.
    client.send({ type: 'open_conversation', conversationId: first.conversationId });
    await expect(client.next('session_ready')).resolves.toMatchObject({
      conversationId: first.conversationId,
    });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'hello there' });
    client.ws.close();
  });

  it('closes a conversation and opens the latest other one', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'new_conversation' });
    const second = await client.next('session_ready');
    client.send({ type: 'close_conversation', conversationId: second.conversationId });
    await expect(client.next('session_ready')).resolves.toMatchObject({
      conversationId: first.conversationId,
    });
    const list = await client.nextList((items) => items.length === 1);
    expect(list.map((c) => c.id)).toEqual([first.conversationId]);

    // A closed conversation cannot be resumed.
    client.send({ type: 'open_conversation', conversationId: second.conversationId });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'This conversation no longer exists',
    });
    client.ws.close();
  });

  it('starts a conversation in another directory, and lists directories', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omniscient-cwd-')));
    mkdirSync(path.join(dir, 'sub'));
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');

    client.send({ type: 'list_directories', path: dir });
    await expect(client.next('directories')).resolves.toEqual({
      type: 'directories',
      request: dir,
      path: dir,
      entries: ['sub'],
    });
    client.send({ type: 'list_directories', path: path.join(dir, 'missing') });
    await expect(client.next('directories')).resolves.toMatchObject({
      entries: [],
      error: expect.stringContaining('No such directory') as unknown,
    });

    client.send({ type: 'new_conversation', cwd: path.join(dir, 'sub') });
    const second = await client.next('session_ready');
    expect(second.cwd).toBe(path.join(dir, 'sub'));
    expect(second.conversationId).not.toBe(first.conversationId);
    // The first conversation was empty: it is not kept.
    const sub = path.join(dir, 'sub');
    const list = await client.nextList((items) => items.some((c) => c.cwd === sub));
    expect(list.map((c) => c.cwd)).toEqual([sub]);

    client.send({ type: 'new_conversation', cwd: path.join(dir, 'missing') });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: expect.stringContaining('No such directory') as unknown,
    });
    client.ws.close();
  });

  it('lists past sessions and resumes one with its history', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');

    // An open session is not listed.
    client.send({ type: 'list_past_sessions' });
    await expect(client.next('past_sessions')).resolves.toEqual({
      type: 'past_sessions',
      supported: true,
      items: [],
    });

    client.send({ type: 'close_conversation', conversationId: first.conversationId });
    await client.next('session_ready');
    client.send({ type: 'list_past_sessions' });
    const past = await client.next('past_sessions');
    expect(past.items).toEqual([
      expect.objectContaining({ sessionId: first.sessionId, title: 'hello' }),
    ]);

    client.messages.length = 0;
    client.send({ type: 'resume_session', sessionId: first.sessionId });
    const resumed = await client.next('session_ready');
    expect(resumed.sessionId).toBe(first.sessionId);
    expect(resumed.conversationId).not.toBe(first.conversationId);
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'hello' });
    const list = await client.nextList((items) => items.some((c) => c.title === 'hello'));
    expect(list.find((c) => c.title === 'hello')?.id).toBe(resumed.conversationId);

    client.send({ type: 'resume_session', sessionId: 'unknown' });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'This session no longer exists',
    });
    client.ws.close();
  });

  it('searches files and sends mentioned files to the agent as links', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omniscient-at-')));
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src/main.ts'), '');
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'new_conversation', cwd: dir });
    await client.next('session_ready');

    client.send({ type: 'search_files', query: 'main' });
    await expect(client.next('files')).resolves.toEqual({
      type: 'files',
      query: 'main',
      entries: ['src/main.ts'],
    });

    client.send({ type: 'prompt', text: 'look at @src/main.ts', files: ['../outside.ts'] });
    await expect(client.next('prompt_refused')).resolves.toMatchObject({
      message: 'File not found: ../outside.ts',
    });

    client.send({ type: 'prompt', text: 'look at @src/main.ts', files: ['src/main.ts'] });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ files: ['src/main.ts'] });
    await client.next('turn_end');
    const answer = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(answer).toContain(`src/main.ts (file://${path.join(dir, 'src/main.ts')})`);
    client.ws.close();
  });

  it('redirects the agent with a prompt sent during a turn', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'prompt', text: 'permission' });
    await client.next('user_prompt');
    const asked = await client.next('permission_request');
    client.send({ type: 'prompt', text: 'hello' });
    await expect(client.next('permission_dismissed')).resolves.toMatchObject({
      requestId: asked.requestId,
    });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'hello' });
    // Only the last prompt ends the turn: no second turn_end follows.
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'end_turn' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(client.messages.filter((m) => m.type === 'turn_end')).toHaveLength(0);
    const answer = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(answer).toContain('You said: **hello**');
    client.ws.close();
  });

  it('lists what was always allowed in the conversation', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const ready = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'run' });
    const asked = await client.next('permission_request');
    expect(asked.request.commands).toEqual(['npm']);
    client.send({
      type: 'permission_response',
      requestId: asked.requestId,
      optionId: 'allow_always',
    });
    await expect(client.next('grants')).resolves.toMatchObject({
      items: [{ label: 'npm', kind: 'execute' }],
    });
    await client.next('turn_end');

    // Allowed for the session: not asked again.
    client.send({ type: 'prompt', text: 'run' });
    await client.next('turn_end');
    expect(client.messages.some((m) => m.type === 'permission_request')).toBe(false);

    // A reloaded tab gets the list with the history.
    client.ws.close();
    const again = connect(port, undefined, ready.conversationId);
    await expect(again.next('session_ready')).resolves.toMatchObject({
      conversationId: ready.conversationId,
    });
    await expect(again.next('grants')).resolves.toMatchObject({ items: [{ label: 'npm' }] });
    again.ws.close();
  });

  it('never ends a busy conversation to make room', async () => {
    const { port } = await startApp([MOCK_AGENT], { maxConversations: 2 });
    const client = connect(port);
    const busy = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'slow' });
    await client.next('user_prompt');
    client.send({ type: 'new_conversation' });
    const idle = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'new_conversation' });
    await client.next('session_ready');
    // The idle one made room; the one still working was kept.
    const list = await client.nextList(
      (items) => items.length === 2 && !items.some((c) => c.id === idle.conversationId),
    );
    expect(list.map((c) => c.id)).toContain(busy.conversationId);
    client.ws.close();
  });

  it('resumes a session once when two tabs ask, and stays put if it cannot', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'close_conversation', conversationId: first.conversationId });
    const other = await client.next('session_ready');

    client.send({ type: 'resume_session', sessionId: 'unknown' });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'This session no longer exists',
    });
    // Still on the same conversation.
    await expect(client.next('session_ready')).resolves.toMatchObject({
      conversationId: other.conversationId,
    });

    const second = connect(port);
    await second.next('session_ready');
    client.send({ type: 'resume_session', sessionId: first.sessionId });
    second.send({ type: 'resume_session', sessionId: first.sessionId });
    const [a, b] = await Promise.all([client.next('session_ready'), second.next('session_ready')]);
    // One conversation: shown by the tab that got it last, taken from the other.
    expect(a.conversationId).toBe(b.conversationId);
    const list = await client.nextList((items) => items.some((c) => c.title === 'hello'));
    expect(list.filter((c) => c.title === 'hello')).toHaveLength(1);
    client.ws.close();
    second.ws.close();
  });

  it('renames a conversation, and goes back to the automatic title', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const ready = await client.next('session_ready');
    const titleIs = (title: string | null) =>
      client.nextList((items) =>
        items.some((c) => c.id === ready.conversationId && c.title === title),
      );
    client.send({
      type: 'rename_conversation',
      conversationId: ready.conversationId,
      title: '  My   task ',
    });
    await titleIs('My task');
    // A message no longer changes a chosen title.
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({
      type: 'rename_conversation',
      conversationId: ready.conversationId,
      title: 'x'.repeat(300),
    });
    await titleIs('x'.repeat(100));
    client.send({ type: 'rename_conversation', conversationId: ready.conversationId, title: '' });
    await titleIs('hello');
    client.ws.close();
  });

  it('sends prompts in the order received, and drops those stopped before sending', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omniscient-order-')));
    writeFileSync(path.join(dir, 'a.ts'), '');
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'new_conversation', cwd: dir });
    await client.next('session_ready');

    // The first one waits for its file check: it must still go first.
    client.send({ type: 'prompt', text: 'first @a.ts', files: ['a.ts'] });
    client.send({ type: 'prompt', text: 'second' });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'first @a.ts' });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'second' });
    await client.next('turn_end');

    // Stop right after sending: the prompt is not sent at all.
    client.send({ type: 'prompt', text: 'third @a.ts', files: ['a.ts'] });
    client.send({ type: 'cancel' });
    // Answered (silently), so the browser can give the draft back.
    await expect(client.next('prompt_refused')).resolves.toEqual({ type: 'prompt_refused' });
    expect(client.messages.some((m) => m.type === 'user_prompt')).toBe(false);
    // Not left busy either.
    await client.nextList((items) => items.length > 0 && items.every((c) => c.state === 'idle'));
    client.ws.close();
  });

  it('ends the replayed turn of a resumed session, which is not taken for an empty one', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'close_conversation', conversationId: first.conversationId });
    await client.next('session_ready');
    client.send({ type: 'resume_session', sessionId: first.sessionId });
    const resumed = await client.next('session_ready');
    await client.next('user_prompt');
    // The browser must not stay on "Agent is working".
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'end_turn' });
    client.send({ type: 'new_conversation' });
    const fresh = await client.next('session_ready');
    expect(fresh.conversationId).not.toBe(resumed.conversationId);
    client.ws.close();
  });

  it('reuses an empty conversation instead of piling them up', async () => {
    const { port } = await startApp();
    const a = connect(port);
    const empty = await a.next('session_ready');
    a.ws.close();
    await new Promise((resolve) => a.ws.once('close', resolve));
    // A new tab gets the empty conversation nobody shows.
    const b = connect(port);
    await expect(b.next('session_ready')).resolves.toMatchObject({
      conversationId: empty.conversationId,
    });
    // "New conversation" on an empty one shows it again (the browser gets an answer).
    b.send({ type: 'new_conversation' });
    await expect(b.next('session_ready')).resolves.toMatchObject({
      conversationId: empty.conversationId,
    });
    b.ws.close();
  });

  it('stays on the conversation when the agent refuses to start in a folder', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'refused-')));
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello' });
    await client.next('turn_end');
    client.send({ type: 'new_conversation', cwd: dir });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: expect.stringContaining('Folder refused') as unknown,
    });
    expect(client.messages.some((m) => m.type === 'fatal_error')).toBe(false);
    // Still on the first conversation: it takes prompts.
    client.send({ type: 'prompt', text: 'again' });
    await client.next('turn_end');
    const list = await client.nextList((items) => items.length > 0);
    expect(list.map((c) => c.id)).toEqual([first.conversationId]);
    client.ws.close();
  });

  it('does not throw away an empty conversation the user has named', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omniscient-named-')));
    const { port } = await startApp();
    const client = connect(port);
    const named = await client.next('session_ready');
    client.send({
      type: 'rename_conversation',
      conversationId: named.conversationId,
      title: 'Refactor auth',
    });
    await client.nextList((items) => items.some((c) => c.title === 'Refactor auth'));
    client.send({ type: 'new_conversation', cwd: dir });
    await client.next('session_ready');
    const list = await client.nextList((items) => items.length === 2);
    expect(list.map((c) => c.id)).toContain(named.conversationId);
    client.ws.close();
  });

  it('never takes a conversation shown in another tab when closing one', async () => {
    const { port } = await startApp();
    const a = connect(port);
    const shownByA = await a.next('session_ready');
    const b = connect(port);
    const shownByB = await b.next('session_ready');
    b.send({ type: 'close_conversation', conversationId: shownByB.conversationId });
    const next = await b.next('session_ready');
    expect(next.conversationId).not.toBe(shownByA.conversationId);
    expect(a.messages.some((m) => m.type === 'conversation_closed')).toBe(false);
    a.ws.close();
    b.ws.close();
  });

  it('tells another tab when its conversation is closed', async () => {
    const { port } = await startApp();
    const a = connect(port);
    const shown = await a.next('session_ready');
    const b = connect(port);
    await b.next('session_ready');
    b.send({ type: 'close_conversation', conversationId: shown.conversationId });
    await expect(a.next('conversation_closed')).resolves.toMatchObject({
      conversationId: shown.conversationId,
      reason: 'This conversation was closed.',
    });
    a.send({ type: 'prompt', text: 'hello' });
    await expect(a.next('prompt_refused')).resolves.toMatchObject({
      message: 'No conversation is open',
    });
    a.ws.close();
    b.ws.close();
  });

  it('shows a working state while a turn runs', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'prompt', text: 'slow' });
    await client.nextList((items) => items[0]?.state === 'working');
    client.send({ type: 'cancel' });
    await client.nextList((items) => items[0]?.state === 'idle');
    client.ws.close();
  });

  it('relays a permission request and the answer', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');

    client.send({ type: 'prompt', text: 'permission' });
    const request = await client.next('permission_request');
    expect(request.request.options.map((o) => o.label)).toEqual([
      'Allow',
      'Always allow',
      'Reject',
    ]);

    // An option the agent did not offer is refused.
    client.send({
      type: 'permission_response',
      requestId: request.requestId,
      optionId: 'anything',
    });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'Unknown permission option',
    });
    client.send({
      type: 'permission_response',
      requestId: request.requestId,
      optionId: 'reject-once',
    });
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(client.messages).toContainEqual({
      type: 'agent_event',
      event: {
        type: 'tool_call_update',
        toolCall: { id: request.request.toolCall.id, status: 'failed' },
      },
    });
    client.ws.close();
  });

  it('dismisses a pending permission request when the turn is cancelled', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');

    client.send({ type: 'prompt', text: 'permission' });
    const request = await client.next('permission_request');
    client.send({ type: 'cancel' });

    await expect(client.next('permission_dismissed')).resolves.toEqual({
      type: 'permission_dismissed',
      requestId: request.requestId,
    });
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'cancelled' });
    client.ws.close();
  });

  it('reports a failed turn and keeps the session usable', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');

    client.send({ type: 'prompt', text: 'error' });
    await expect(client.next('turn_error')).resolves.toMatchObject({
      message: expect.stringContaining('scenario "error"') as unknown,
    });
    client.send({ type: 'prompt', text: 'again' });
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'end_turn' });
    client.ws.close();
  });

  it('rejects invalid messages', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    // An invalid prompt is answered as a refused prompt.
    client.send({ type: 'prompt', text: 'x', images: 'nope' });
    await expect(client.next('prompt_refused')).resolves.toEqual({
      type: 'prompt_refused',
      message: 'Invalid message',
    });
    client.send({ type: 'shutdown' });
    await expect(client.next('request_error')).resolves.toEqual({
      type: 'request_error',
      message: 'Invalid message',
    });
    client.ws.close();
  });

  it('closes the conversation when the agent crashes', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'prompt', text: 'crash' });
    await expect(client.next('conversation_closed')).resolves.toMatchObject({
      reason: expect.stringContaining('The agent exited') as unknown,
    });
  });

  it('sends a fatal error when the agent cannot start', async () => {
    const { port } = await startApp(['-e', 'process.exit(2)']);
    const client = connect(port);
    await expect(client.next('fatal_error')).resolves.toMatchObject({ type: 'fatal_error' });
  });

  it('rejects WebSocket upgrades from a foreign origin', async () => {
    const { port } = await startApp();
    const client = connect(port, 'https://evil.example');
    const status = await new Promise<number | undefined>((resolve) => {
      client.ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode);
      });
      client.ws.on('error', () => {
        resolve(undefined);
      });
    });
    expect(status).toBe(403);
  });

  it('rejects HTTP requests with a foreign Host header', async () => {
    const { port } = await startApp();
    const statusFor = (host: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: '/', headers: { host } }, (res) => {
            res.resume();
            resolve(res.statusCode);
          })
          .on('error', reject);
      });
    expect(await statusFor(`127.0.0.1:${String(port)}`)).toBe(200);
    expect(await statusFor(`localhost:${String(port)}`)).toBe(200);
    expect(await statusFor(`evil.example:${String(port)}`)).toBe(403);
  });

  it('serves the page with a strict Content-Security-Policy', async () => {
    const { port } = await startApp();
    const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/' }, (res) => {
          res.resume();
          resolve(res.headers);
        })
        .on('error', reject);
    });
    const csp = headers['content-security-policy'] ?? '';
    // No remote images or connections: a reply cannot leak data to another site.
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-eval');
    expect(headers['referrer-policy']).toBe('no-referrer');
  });
});

describe('conversation templates', () => {
  const templateOptions = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omniscient-templates-'));
    return {
      templatesFile: path.join(dir, 'config', 'templates.json'),
      notesDir: path.join(dir, 'notes'),
    };
  };

  it('saves templates and starts a conversation from one', async () => {
    const options = templateOptions();
    const { port } = await startApp([MOCK_AGENT], options);
    const client = connect(port);
    const first = await client.next('session_ready');

    client.send({ type: 'list_templates' });
    await expect(client.next('templates')).resolves.toEqual({ type: 'templates', items: [] });

    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'omniscient-tpl-cwd-')));
    client.send({
      type: 'save_template',
      template: {
        name: ' Bug fix ',
        title: 'Bug fix — {{issue}}',
        cwd: folder,
        prompt: 'Issue {{issue}} ({{env}}). Notes: {{notes}}',
      },
    });
    const saved = await client.next('templates');
    expect(saved.error).toBeUndefined();
    expect(saved.items).toEqual([
      {
        id: saved.saved,
        name: 'Bug fix',
        title: 'Bug fix — {{issue}}',
        cwd: folder,
        prompt: 'Issue {{issue}} ({{env}}). Notes: {{notes}}',
      },
    ]);
    const id = saved.items[0]?.id ?? '';

    // Every variable is needed.
    client.send({ type: 'new_from_template', templateId: id, values: { issue: 'BUG-42' } });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'Fill in env',
    });

    client.send({
      type: 'new_from_template',
      templateId: id,
      values: { issue: ' BUG-42 ', env: 'prod' },
    });
    const ready = await client.next('session_ready');
    expect(ready.conversationId).not.toBe(first.conversationId);
    expect(ready.cwd).toBe(folder);
    const list = await client.nextList((items) =>
      items.some((c) => c.id === ready.conversationId && c.title !== null),
    );
    expect(list.find((c) => c.id === ready.conversationId)).toMatchObject({
      title: 'Bug fix — BUG-42',
      template: 'Bug fix',
    });
    // The empty conversation left behind is not kept.
    expect(list.some((c) => c.id === first.conversationId)).toBe(false);

    // Its notes file exists, named after the title.
    const notes = path.join(options.notesDir, 'bug-fix', 'bug-fix-bug-42.md');
    expect(readdirSync(path.dirname(notes))).toEqual(['bug-fix-bug-42.md']);

    // The pre-prompt goes in front of the first message only.
    client.send({ type: 'prompt', text: 'look at it' });
    const echo = await client.next('user_prompt');
    expect(echo.text).toBe(
      `<conversation_template name="Bug fix">\nIssue BUG-42 (prod). Notes: ${notes}\n</conversation_template>\n\nlook at it`,
    );
    await client.next('turn_end');
    client.send({ type: 'prompt', text: 'and then' });
    await expect(client.next('user_prompt')).resolves.toMatchObject({ text: 'and then' });
    await client.next('turn_end');

    // A second conversation for the same issue gets its own notes file.
    client.send({
      type: 'new_from_template',
      templateId: id,
      values: { issue: 'BUG-42', env: 'prod' },
    });
    await client.next('session_ready');
    expect(readdirSync(path.dirname(notes)).sort()).toEqual([
      'bug-fix-bug-42-2.md',
      'bug-fix-bug-42.md',
    ]);
    client.ws.close();
  });

  it('finds the template of a resumed conversation in its first message', async () => {
    const options = templateOptions();
    const { port } = await startApp([MOCK_AGENT], options);
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'save_template', template: { name: 'Review', prompt: 'Review it.' } });
    const { saved } = await client.next('templates');
    client.send({ type: 'new_from_template', templateId: saved, values: {} });
    const started = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'the diff' });
    await client.next('turn_end');

    client.send({ type: 'close_conversation', conversationId: started.conversationId });
    await client.next('session_ready');
    client.send({ type: 'resume_session', sessionId: started.sessionId });
    const resumed = await client.next('session_ready');
    const list = await client.nextList((items) =>
      items.some((c) => c.id === resumed.conversationId && c.template !== undefined),
    );
    expect(list.find((c) => c.id === resumed.conversationId)).toMatchObject({
      template: 'Review',
    });
    client.ws.close();
  });

  it('changes and deletes templates, and never overwrites a broken file', async () => {
    const options = templateOptions();
    const { port } = await startApp([MOCK_AGENT], options);
    const client = connect(port);
    await client.next('session_ready');

    client.send({ type: 'save_template', template: { name: 'A', prompt: 'a' } });
    const { saved } = await client.next('templates');
    client.send({
      type: 'save_template',
      template: { id: saved, name: 'B', prompt: 'b', cwd: '/no/such/folder' },
    });
    await expect(client.next('templates')).resolves.toMatchObject({
      error: expect.stringContaining('No such directory') as string,
      items: [{ name: 'A' }],
    });
    client.send({ type: 'save_template', template: { id: saved, name: 'B', prompt: 'b' } });
    await expect(client.next('templates')).resolves.toMatchObject({ items: [{ name: 'B' }] });
    client.send({ type: 'delete_template', templateId: saved ?? '' });
    await expect(client.next('templates')).resolves.toMatchObject({ items: [] });

    writeFileSync(options.templatesFile, '{ broken');
    client.send({ type: 'save_template', template: { name: 'C', prompt: 'c' } });
    await expect(client.next('templates')).resolves.toMatchObject({
      items: [],
      error: expect.stringContaining('is not valid JSON') as string,
    });
    client.ws.close();
  });
});

describe('questions of the agent', () => {
  it('waits for an answer, checks it, and passes it on', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const ready = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'question' });
    const asked = await client.next('question_request');
    expect(asked.request).toMatchObject({
      message: 'Which color do you prefer?',
      fields: [{ name: 'color', kind: 'choice', options: [{ value: 'Red' }, { value: 'Blue' }] }],
    });
    expect(asked.request.toolCallId).toMatch(/^mock-tool-/);
    const list = await client.nextList((items) =>
      items.some((c) => c.state === 'waiting_permission'),
    );
    expect(list[0]?.state).toBe('waiting_permission');

    // Not text (a free "Other" answer would be fine): refused, still waiting.
    client.send({
      type: 'question_response',
      requestId: asked.requestId,
      answer: { action: 'accept', values: { color: 3 } },
    });
    await expect(client.next('request_error')).resolves.toMatchObject({
      message: 'Preferred color: choose one of the options',
    });

    client.send({
      type: 'question_response',
      requestId: asked.requestId,
      answer: { action: 'accept', values: { color: 'Blue' } },
    });
    await expect(client.next('question_answered')).resolves.toEqual({
      type: 'question_answered',
      requestId: asked.requestId,
      answer: { action: 'accept', values: { color: 'Blue' } },
    });
    await client.next('turn_end');
    const text = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(text).toContain('User responded: {"color":"Blue"}');

    // A reloaded tab gets the question and its answer back.
    client.ws.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = connect(port, undefined, ready.conversationId);
    await again.next('session_ready');
    await expect(again.next('question_request')).resolves.toMatchObject({
      requestId: asked.requestId,
    });
    await expect(again.next('question_answered')).resolves.toMatchObject({
      requestId: asked.requestId,
    });
    again.ws.close();
  });

  it('dismisses a waiting question when the turn is stopped', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'prompt', text: 'question' });
    const asked = await client.next('question_request');
    client.send({ type: 'cancel' });
    await expect(client.next('question_dismissed')).resolves.toEqual({
      type: 'question_dismissed',
      requestId: asked.requestId,
    });
    await expect(client.next('turn_end')).resolves.toMatchObject({ stopReason: 'cancelled' });
    client.ws.close();
  });
});

describe('/clear', () => {
  it('starts a fresh session in the conversation and drops its history', async () => {
    const { port } = await startApp();
    const client = connect(port);
    const first = await client.next('session_ready');
    client.send({ type: 'prompt', text: 'hello before' });
    await client.next('turn_end');

    client.messages.length = 0;
    client.send({ type: 'prompt', text: '/clear' });
    const fresh = await client.next('session_ready');
    expect(fresh.conversationId).toBe(first.conversationId);
    expect(fresh.sessionId).not.toBe(first.sessionId);
    await expect(client.next('context_cleared')).resolves.toMatchObject({
      at: expect.any(Number) as number,
    });
    // Not sent to the agent.
    expect(client.messages.some((m) => m.type === 'user_prompt')).toBe(false);

    // The conversation stays in the list, and the old session is a past one.
    const list = await client.nextList((items) => items.length === 1);
    expect(list[0]?.id).toBe(first.conversationId);
    client.send({ type: 'list_past_sessions' });
    const past = await client.next('past_sessions');
    expect(past.items.map((p) => p.sessionId)).toEqual([first.sessionId]);

    // A reloaded tab gets only the cleared line, then what follows.
    client.send({ type: 'prompt', text: 'hello after' });
    await client.next('turn_end');
    client.ws.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const again = connect(port, undefined, first.conversationId);
    await again.next('session_ready');
    await again.next('context_cleared');
    const prompts = [];
    for (;;) {
      const m = await again.next('user_prompt');
      prompts.push(m.text);
      if (m.text === 'hello after') break;
    }
    expect(prompts).toEqual(['hello after']);
    again.ws.close();
  });

  it('is refused while the agent works', async () => {
    const { port } = await startApp();
    const client = connect(port);
    await client.next('session_ready');
    client.send({ type: 'prompt', text: 'slow' });
    await client.next('user_prompt');
    client.send({ type: 'prompt', text: '/clear' });
    await expect(client.next('prompt_refused')).resolves.toMatchObject({
      message: 'The agent is working: stop it before /clear',
    });
    client.send({ type: 'cancel' });
    await client.next('turn_end');
    client.ws.close();
  });
});

describe('project maps', () => {
  it('sends the map note to the mock agent but not the browser, and update_map starts a named conversation', async () => {
    const webRoot = mkdtempSync(path.join(tmpdir(), 'omniscient-maps-test-'));
    writeFileSync(path.join(webRoot, 'index.html'), '<h1>test</h1>');
    const kbDir = path.join(webRoot, 'kb');
    mkdirSync(path.join(kbDir, 'projects', 'orders'), { recursive: true });
    writeFileSync(
      path.join(kbDir, 'projects', 'orders', 'overview.md'),
      '---\naliases: [Orders API]\ncommit_read: 111111111111\nreference_branch: main\n---\n\nSee `src/orders.ts`.\n',
    );
    writeFileSync(path.join(kbDir, 'AGENTS.md'), '# Base\n\n## Team rules\nUse pull requests.\n');
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['add', '.'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: kbDir, env: gitEnv });

    const config: Config = {
      host: '127.0.0.1',
      port: 0,
      agent: { command: process.execPath, args: [MOCK_AGENT] },
      cwd: kbDir,
      cwdOrigin: 'option',
      knowledgeDir: kbDir,
      webRoot,
      extraOrigins: [],
      debug: false,
    };
    process.env.MOCK_AGENT_DELAY_MS = '0';
    process.env.MOCK_AGENT_SESSIONS_DIR = path.join(webRoot, 'mock-sessions');

    const app = createApp(config, {
      log: () => undefined,
      uploadsParent: path.join(webRoot, 'uploads'),
      mapWatcher: {
        home: webRoot,
        env: gitEnv,
        check: (map) =>
          Promise.resolve({
            project: map.id,
            state: 'stale',
            reasons: ['cited path gone: src/orders.ts'],
            clone: path.join(webRoot, 'orders'),
            ref: 'origin/main',
            target: '2222222222222222222222222222222222222222',
            commitRead: map.commitRead,
            changedFiles: 3,
            commitCount: 0,
            commits: [],
            fetched: true,
          }),
      },
    });
    apps.push(app);
    const port = await app.listen();

    const client = connect(port);
    await client.next('session_ready');
    for (;;) {
      const mapsMsg = await client.next('project_maps');
      if (mapsMsg.items.some((item) => item.project === 'orders')) break;
    }

    // Mentioning the stale project adds the note for the agent, not the browser.
    client.send({ type: 'prompt', text: 'Explain orders' });
    const echoed = await client.next('user_prompt');
    expect(echoed.text).toBe('Explain orders');
    await client.next('turn_end');
    const reply = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(reply).toContain('<omniscient_map_check>');
    expect(reply).toContain('orders: the map is STALE.');

    // update_map starts and shows a named conversation with the clean visible prompt.
    client.send({ type: 'update_map', project: 'orders' });
    const updatePrompt = await client.next('user_prompt');
    expect(updatePrompt.text).toBe(
      'Update the knowledge base map of Orders API from its main branch.',
    );
    const list = await client.nextList((items) =>
      items.some((item) => item.title === 'Update the map of Orders API'),
    );
    expect(list.some((item) => item.title === 'Update the map of Orders API')).toBe(true);
    await client.next('turn_end');
    client.ws.close();
  });

  it('starts a background update conversation without switching tabs when a message names a stale project', async () => {
    const webRoot = mkdtempSync(path.join(tmpdir(), 'omniscient-maps-auto-'));
    writeFileSync(path.join(webRoot, 'index.html'), '<h1>test</h1>');
    const kbDir = path.join(webRoot, 'kb');
    mkdirSync(path.join(kbDir, 'projects', 'orders'), { recursive: true });
    writeFileSync(
      path.join(kbDir, 'projects', 'orders', 'overview.md'),
      '---\naliases: [Orders API]\ncommit_read: 111111111111\nreference_branch: main\n---\n\nSee `src/orders.ts`.\n',
    );
    writeFileSync(
      path.join(kbDir, 'AGENTS.md'),
      '# Base\n\n## Team rules\nCommit on the default branch directly.\n',
    );
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['add', '.'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: kbDir, env: gitEnv });

    const config: Config = {
      host: '127.0.0.1',
      port: 0,
      agent: { command: process.execPath, args: [MOCK_AGENT] },
      cwd: kbDir,
      cwdOrigin: 'option',
      knowledgeDir: kbDir,
      webRoot,
      extraOrigins: [],
      debug: false,
    };
    process.env.MOCK_AGENT_DELAY_MS = '0';
    process.env.MOCK_AGENT_SESSIONS_DIR = path.join(webRoot, 'mock-sessions');

    const app = createApp(config, {
      log: () => undefined,
      uploadsParent: path.join(webRoot, 'uploads'),
      mapWatcher: {
        home: webRoot,
        env: gitEnv,
        check: (map) =>
          Promise.resolve({
            project: map.id,
            state: 'stale',
            reasons: ['cited path gone: src/orders.ts'],
            clone: path.join(webRoot, 'orders'),
            ref: 'origin/main',
            target: '2222222222222222222222222222222222222222',
            commitRead: map.commitRead,
            changedFiles: 3,
            commitCount: 0,
            commits: [],
            fetched: true,
          }),
      },
    });
    apps.push(app);
    const port = await app.listen();

    const client = connect(port);
    const first = await client.next('session_ready');
    for (;;) {
      const mapsMsg = await client.next('project_maps');
      if (mapsMsg.items.some((item) => item.project === 'orders')) break;
    }

    client.send({ type: 'prompt', text: 'Explain orders' });
    await expect(client.next('user_prompt')).resolves.toEqual({
      type: 'user_prompt',
      text: 'Explain orders',
    });
    await client.next('turn_end');
    const firstReply = client.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(firstReply).toContain('orders: the map is STALE.');
    expect(firstReply).toContain(
      'Only answer the user. Another conversation is updating this map right now',
    );
    expect(firstReply).not.toContain('The user asked for automatic updates of the base.');

    // A second conversation appears in the list, while the tab stays on the first.
    const list = await client.nextList((items) =>
      items.some((item) => item.title === 'Update the map of Orders API'),
    );
    const updateConv = list.find((item) => item.title === 'Update the map of Orders API');
    expect(updateConv).toBeDefined();
    expect(updateConv?.id).not.toBe(first.conversationId);
    expect(client.messages.some((m) => m.type === 'session_ready')).toBe(false);

    // Opening the background conversation shows the clean prompt and the update instructions.
    const watcher = connect(port, undefined, updateConv?.id);
    await expect(watcher.next('session_ready')).resolves.toMatchObject({
      conversationId: updateConv?.id,
    });
    await expect(watcher.next('user_prompt')).resolves.toMatchObject({
      text: 'Update the knowledge base map of Orders API from its main branch.',
    });
    await watcher.next('turn_end');
    const updateReply = watcher.messages
      .map((m) =>
        m.type === 'agent_event' && m.event.type === 'message_chunk' ? m.event.text : '',
      )
      .join('');
    expect(updateReply).toContain('The user asked for automatic updates of the base. Do this now:');
    expect(updateReply).toContain('Change only files under projects/orders/.');

    client.ws.close();
    watcher.ws.close();
  });

  it('releases the map update lock when the agent cannot start', async () => {
    const webRoot = mkdtempSync(path.join(tmpdir(), 'omniscient-maps-fail-'));
    writeFileSync(path.join(webRoot, 'index.html'), '<h1>test</h1>');
    const kbDir = path.join(webRoot, 'kb');
    mkdirSync(path.join(kbDir, 'projects', 'orders'), { recursive: true });
    writeFileSync(
      path.join(kbDir, 'projects', 'orders', 'overview.md'),
      '---\naliases: [Orders API]\ncommit_read: 111111111111\nreference_branch: main\n---\n\nSee `src/orders.ts`.\n',
    );
    writeFileSync(
      path.join(kbDir, 'AGENTS.md'),
      '# Base\n\n## Team rules\nCommit on the default branch directly.\n',
    );
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['add', '.'], { cwd: kbDir, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: kbDir, env: gitEnv });

    const config: Config = {
      host: '127.0.0.1',
      port: 0,
      agent: { command: process.execPath, args: ['-e', 'process.exit(2)'] },
      cwd: kbDir,
      cwdOrigin: 'option',
      knowledgeDir: kbDir,
      webRoot,
      extraOrigins: [],
      debug: false,
    };

    const app = createApp(config, {
      log: () => undefined,
      uploadsParent: path.join(webRoot, 'uploads'),
      mapWatcher: {
        home: webRoot,
        env: gitEnv,
        check: (map) =>
          Promise.resolve({
            project: map.id,
            state: 'stale',
            reasons: ['cited path gone: src/orders.ts'],
            clone: path.join(webRoot, 'orders'),
            ref: 'origin/main',
            target: '2222222222222222222222222222222222222222',
            commitRead: map.commitRead,
            changedFiles: 3,
            commitCount: 0,
            commits: [],
            fetched: true,
          }),
      },
    });
    apps.push(app);
    const port = await app.listen();

    const client = connect(port);
    await client.next('fatal_error');
    for (;;) {
      const mapsMsg = await client.next('project_maps');
      if (mapsMsg.items.some((item) => item.project === 'orders')) break;
    }

    client.messages.length = 0;
    client.send({ type: 'update_map', project: 'orders' });
    await client.next('request_error');
    for (;;) {
      const mapsMsg = await client.next('project_maps');
      const orders = mapsMsg.items.find((item) => item.project === 'orders');
      if (orders?.updating === false) break;
    }
    client.ws.close();
  });
});
