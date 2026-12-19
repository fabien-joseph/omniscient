import type { PlanEntry, ServerMessage, SessionSetting, ToolCall } from '@omniscient/shared';
import { describe, expect, it } from 'vitest';
import { chatReducer, initialChatState } from './state.ts';
import type { ChatAction, ChatState } from './state.ts';

const run = (actions: ChatAction[], start: ChatState = initialChatState): ChatState =>
  actions.reduce(chatReducer, start);
const server = (message: ServerMessage): ChatAction => ({ type: 'server', message });
const chunk = (text: string): ChatAction =>
  server({ type: 'agent_event', event: { type: 'message_chunk', text } });
const thought = (text: string): ChatAction =>
  server({ type: 'agent_event', event: { type: 'thought_chunk', text } });

const tool: ToolCall = {
  id: 't1',
  title: 'Edit file',
  kind: 'edit',
  status: 'pending',
  content: [],
  locations: ['a.ts'],
};
const toolCall = (): ChatAction =>
  server({ type: 'agent_event', event: { type: 'tool_call', toolCall: tool } });

const permission = (requestId = 'r1'): ChatAction =>
  server({
    type: 'permission_request',
    requestId,
    request: {
      toolCall: { id: 't1' },
      options: [
        { id: 'a', label: 'Allow', kind: 'allow_once' },
        { id: 'r', label: 'Reject', kind: 'reject_once' },
      ],
    },
  });

describe('chatReducer', () => {
  it('stores grants and resets them with the conversation', () => {
    const items = [{ label: 'npm', kind: 'execute' as const, at: 1 }];
    const s = run([server({ type: 'grants', items })]);
    expect(s.grants).toEqual(items);
    expect(
      run([server({ type: 'conversation_closed', conversationId: 'c1', reason: 'x' })], s).grants,
    ).toEqual([]);
  });

  it('stores the latest file search and the files of a prompt', () => {
    const s = run([
      server({ type: 'files', query: 'ag', entries: ['a/agent.ts'] }),
      server({ type: 'user_prompt', text: 'see @a/agent.ts', files: ['a/agent.ts'] }),
      server({ type: 'user_prompt', text: 'plain' }),
    ]);
    expect(s.fileSearch).toEqual({ query: 'ag', entries: ['a/agent.ts'] });
    expect(s.items).toMatchObject([
      { kind: 'user', files: ['a/agent.ts'] },
      { kind: 'user', text: 'plain' },
    ]);
    expect(s.items[1]).not.toHaveProperty('files');
  });

  it('stores session info', () => {
    const s = run([
      server({
        type: 'session_ready',
        protocolVersion: 1,
        conversationId: 'c1',
        sessionId: 's',
        agent: { name: 'Copilot', version: '1.0' },
        cwd: '/work',
        settings: [],
        capabilities: { images: false },
      }),
    ]);
    expect(s.session).toEqual({
      agent: { name: 'Copilot', version: '1.0' },
      cwd: '/work',
      imagesSupported: false,
    });
  });

  it('adds a user message and starts a turn', () => {
    const s = run([server({ type: 'user_prompt', text: 'hi' })]);
    expect(s.items).toEqual([{ kind: 'user', id: 'item-1', text: 'hi' }]);
    expect(s.turnActive).toBe(true);
  });

  it('stores the image capability and keeps images on user items', () => {
    const images = [{ mimeType: 'image/png' as const, data: 'AAAA' }];
    const s = run([
      server({
        type: 'session_ready',
        protocolVersion: 1,
        conversationId: 'c1',
        sessionId: 's',
        agent: null,
        cwd: '/w',
        settings: [],
        capabilities: { images: true },
      }),
      server({ type: 'user_prompt', text: '', images }),
    ]);
    expect(s.session?.imagesSupported).toBe(true);
    expect(s.items).toEqual([{ kind: 'user', id: 'item-1', text: '', images }]);
  });

  it('resets the conversation on session_ready', () => {
    const ready = server({
      type: 'session_ready',
      protocolVersion: 1,
      conversationId: 'c2',
      sessionId: 's',
      agent: null,
      cwd: '/w',
      settings: [],
      capabilities: { images: false },
    });
    const s = run([
      server({ type: 'user_prompt', text: 'x' }),
      permission(),
      { type: 'setting_requested' },
      server({ type: 'setting_error', message: 'bad' }),
      { type: 'setting_requested' },
      ready,
    ]);
    expect(s.items).toEqual([]);
    expect(s.turnActive).toBe(false);
    expect(s.settingPending).toBe(false);
    expect(s.settingError).toBeNull();
    expect(s.session).toEqual({ agent: null, cwd: '/w', imagesSupported: false });
  });

  it('applies permission_answered from the server', () => {
    const answered = run([
      permission(),
      server({ type: 'permission_answered', requestId: 'r1', optionId: 'a' }),
    ]);
    expect(answered.items[0]).toMatchObject({ status: 'answered', chosenOptionId: 'a' });
    const dismissed = run([
      permission(),
      server({ type: 'permission_answered', requestId: 'r1', optionId: null }),
    ]);
    expect(dismissed.items[0]).toMatchObject({ status: 'dismissed', chosenOptionId: null });
  });

  it('is idempotent with a local optimistic answer', () => {
    const s = run([
      permission(),
      { type: 'permission_answered', requestId: 'r1', optionId: 'a' },
      server({ type: 'permission_answered', requestId: 'r1', optionId: 'a' }),
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ status: 'answered', chosenOptionId: 'a' });
  });

  it('renders a replayed history like the live one', () => {
    const history: ChatAction[] = [
      server({ type: 'user_prompt', text: 'go' }),
      thought('hmm'),
      chunk('Hel'),
      chunk('lo'),
      toolCall(),
      permission(),
      server({ type: 'permission_answered', requestId: 'r1', optionId: 'a' }),
      server({ type: 'turn_end', stopReason: 'cancelled' }),
    ];
    const ready = server({
      type: 'session_ready',
      protocolVersion: 1,
      conversationId: 'c1',
      sessionId: 's',
      agent: null,
      cwd: '/w',
      settings: [],
      capabilities: { images: false },
    });
    const live = run([ready, ...history]);
    const replayed = run([ready, ...history], run([ready, chunk('stale')]));
    expect(replayed.items).toEqual(live.items);
    expect(live.items.find((i) => i.kind === 'tool')).toMatchObject({ interrupted: 'cancelled' });
    expect(live.turnActive).toBe(false);
  });

  it('appends consecutive message chunks', () => {
    const s = run([chunk('Hel'), chunk('lo')]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: 'agent', text: 'Hello' });
  });

  it('starts a new agent message when the messageId changes', () => {
    const withId = (text: string, messageId: string): ChatAction =>
      server({ type: 'agent_event', event: { type: 'message_chunk', text, messageId } });
    const state = run([
      withId('Info: retrying', 'm1'),
      withId('Le fichier ', 'm2'),
      withId('est créé.', 'm2'),
    ]);
    expect(state.items.map((item) => (item.kind === 'agent' ? item.text : item.kind))).toEqual([
      'Info: retrying',
      'Le fichier est créé.',
    ]);
  });

  it('appends chunks without messageId to a message without messageId', () => {
    const state = run([chunk('a'), chunk('b')]);
    expect(state.items).toHaveLength(1);
    expect(state.items[0]).toMatchObject({ kind: 'agent', text: 'ab' });
  });

  it('separates a chunk without messageId from a message that has one', () => {
    const state = run([
      server({
        type: 'agent_event',
        event: { type: 'message_chunk', text: 'answer', messageId: 'm1' },
      }),
      chunk('Info: notice'),
    ]);
    expect(state.items.map((i) => i.kind === 'agent' && i.text)).toEqual([
      'answer',
      'Info: notice',
    ]);
  });

  it('appends thought chunks separately from messages', () => {
    const s = run([thought('a'), thought('b'), chunk('c')]);
    expect(s.items.map((i) => i.kind)).toEqual(['thought', 'agent']);
    expect(s.items[0]).toMatchObject({ text: 'ab' });
  });

  it('starts a new agent message after a tool call', () => {
    const s = run([chunk('one'), toolCall(), chunk('two')]);
    expect(s.items.map((i) => i.kind)).toEqual(['agent', 'tool', 'agent']);
    expect(s.items[2]).toMatchObject({ text: 'two' });
  });

  it('merges tool_call_update with only present fields', () => {
    const s = run([
      toolCall(),
      server({
        type: 'agent_event',
        event: {
          type: 'tool_call_update',
          toolCall: { id: 't1', status: 'completed', title: undefined },
        },
      }),
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({
      kind: 'tool',
      toolCall: { title: 'Edit file', status: 'completed', locations: ['a.ts'] },
    });
  });

  it('creates a tool call from an update for an unknown id', () => {
    const s = run([
      server({
        type: 'agent_event',
        event: { type: 'tool_call_update', toolCall: { id: 'x', status: 'failed' } },
      }),
    ]);
    expect(s.items[0]).toMatchObject({ kind: 'tool', toolCall: { id: 'x', status: 'failed' } });
  });

  it('handles the permission answered flow', () => {
    const s = run([permission(), { type: 'permission_answered', requestId: 'r1', optionId: 'a' }]);
    expect(s.items[0]).toMatchObject({
      kind: 'permission',
      status: 'answered',
      chosenOptionId: 'a',
    });
  });

  it('handles permission dismissal', () => {
    const s = run([permission(), server({ type: 'permission_dismissed', requestId: 'r1' })]);
    expect(s.items[0]).toMatchObject({ status: 'dismissed', chosenOptionId: null });
  });

  it('does not overwrite an answered permission on dismissal', () => {
    const s = run([
      permission(),
      { type: 'permission_answered', requestId: 'r1', optionId: 'a' },
      server({ type: 'permission_dismissed', requestId: 'r1' }),
    ]);
    expect(s.items[0]).toMatchObject({ status: 'answered' });
  });

  it('ends the turn silently on end_turn', () => {
    const s = run([
      server({ type: 'user_prompt', text: 'x' }),
      server({ type: 'turn_end', stopReason: 'end_turn' }),
    ]);
    expect(s.turnActive).toBe(false);
    expect(s.items).toHaveLength(1);
  });

  it('adds a Cancelled notice', () => {
    const s = run([
      server({ type: 'user_prompt', text: 'x' }),
      server({ type: 'turn_end', stopReason: 'cancelled' }),
    ]);
    expect(s.turnActive).toBe(false);
    expect(s.items.at(-1)).toMatchObject({ kind: 'notice', level: 'info', text: 'Cancelled' });
  });

  it('adds a refusal notice', () => {
    const s = run([server({ type: 'turn_end', stopReason: 'refusal' })]);
    expect(s.items[0]).toMatchObject({ text: 'Refused by the agent' });
  });

  it('adds an error notice on turn_error and ends the turn', () => {
    const s = run([
      server({ type: 'user_prompt', text: 'x' }),
      server({ type: 'turn_error', message: 'boom' }),
    ]);
    expect(s.turnActive).toBe(false);
    expect(s.items.at(-1)).toMatchObject({ kind: 'notice', level: 'error', text: 'boom' });
  });

  it('records fatal errors', () => {
    const s = run([
      server({ type: 'user_prompt', text: 'x' }),
      server({ type: 'fatal_error', message: 'dead' }),
    ]);
    expect(s.fatalError).toBe('dead');
    expect(s.turnActive).toBe(false);
  });

  it('tracks connection status and stops the turn when closed', () => {
    const s = run([
      { type: 'connection', status: 'open' },
      server({ type: 'user_prompt', text: 'x' }),
      { type: 'connection', status: 'closed' },
    ]);
    expect(s.connection).toBe('closed');
    expect(s.turnActive).toBe(false);
  });

  it('generates deterministic unique ids', () => {
    const s = run([server({ type: 'user_prompt', text: 'a' }), chunk('b'), toolCall()]);
    expect(s.items.map((i) => i.id)).toEqual(['item-1', 'item-2', 'item-3']);
  });

  describe('interrupted tool calls', () => {
    const tools = (s: ChatState) => s.items.filter((i) => i.kind === 'tool');
    const end = (stopReason: 'cancelled' | 'end_turn'): ChatAction =>
      server({ type: 'turn_end', stopReason });

    it('marks pending tools as cancelled on a cancelled turn', () => {
      expect(tools(run([toolCall(), end('cancelled')]))[0]).toMatchObject({
        interrupted: 'cancelled',
      });
    });

    it('marks in-progress tools as interrupted on other stop reasons and errors', () => {
      const update = server({
        type: 'agent_event',
        event: { type: 'tool_call_update', toolCall: { id: 't1', status: 'in_progress' } },
      });
      expect(tools(run([toolCall(), update, end('end_turn')]))[0]).toMatchObject({
        interrupted: 'end_turn',
      });
      const failed = run([toolCall(), server({ type: 'turn_error', message: 'x' })]);
      expect(tools(failed)[0]).toMatchObject({ interrupted: 'error' });
    });

    it('leaves completed and failed tools untouched', () => {
      const done = server({
        type: 'agent_event',
        event: { type: 'tool_call_update', toolCall: { id: 't1', status: 'completed' } },
      });
      expect(tools(run([toolCall(), done, end('cancelled')]))[0]).not.toHaveProperty('interrupted');
    });
  });

  describe('settings', () => {
    const setting = (value: string): SessionSetting => ({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: value,
      options: [
        { value: 'agent', name: 'Agent' },
        { value: 'plan', name: 'Plan' },
      ],
    });
    const ready = (settings: SessionSetting[]): ChatAction =>
      server({
        type: 'session_ready',
        protocolVersion: 1,
        conversationId: 'c1',
        sessionId: 's',
        agent: null,
        cwd: '/w',
        settings,
        capabilities: { images: false },
      });
    const update = (settings: SessionSetting[]): ChatAction =>
      server({ type: 'agent_event', event: { type: 'settings_update', settings } });

    it('takes the initial settings from session_ready', () => {
      expect(run([ready([setting('agent')])]).settings).toEqual([setting('agent')]);
    });

    it('replaces settings on settings_update without adding an item', () => {
      const s = run([ready([setting('agent')]), update([setting('plan')])]);
      expect(s.settings).toEqual([setting('plan')]);
      expect(s.items).toHaveLength(0);
    });

    it('tracks the pending change and clears it on update', () => {
      const pending = run([ready([setting('agent')]), { type: 'setting_requested' }]);
      expect(pending.settingPending).toBe(true);
      const done = run([update([setting('plan')])], pending);
      expect(done.settingPending).toBe(false);
    });

    it('keeps the error until the next attempt or update', () => {
      const failed = run([
        { type: 'setting_requested' },
        server({ type: 'setting_error', message: 'nope' }),
      ]);
      expect(failed.settingError).toBe('nope');
      expect(failed.settingPending).toBe(false);
      expect(run([{ type: 'setting_requested' }], failed).settingError).toBeNull();
      expect(run([update([])], failed).settingError).toBeNull();
    });
  });

  describe('usage', () => {
    const usage = (usedTokens: number) =>
      server({
        type: 'agent_event',
        event: {
          type: 'usage_update',
          usage: { usedTokens, contextSize: 1000, cost: { amount: 0.5, currency: 'USD' } },
        },
      });

    it('keeps the latest usage without adding an item', () => {
      const s = run([usage(100), usage(250)]);
      expect(s.usage).toEqual({
        usedTokens: 250,
        contextSize: 1000,
        cost: { amount: 0.5, currency: 'USD' },
      });
      expect(s.items).toHaveLength(0);
    });

    it('is null initially and reset by session_ready', () => {
      expect(initialChatState.usage).toBeNull();
      const s = run([
        usage(100),
        server({
          type: 'session_ready',
          protocolVersion: 1,
          conversationId: 'c',
          sessionId: 's',
          agent: null,
          cwd: '/w',
          settings: [],
          capabilities: { images: false },
        }),
      ]);
      expect(s.usage).toBeNull();
    });
  });

  describe('plan', () => {
    const plan = (...statuses: PlanEntry['status'][]): ChatAction =>
      server({
        type: 'agent_event',
        event: {
          type: 'plan',
          entries: statuses.map((status, i) => ({ content: `Step ${String(i + 1)}`, status })),
        },
      });
    const prompt = server({ type: 'user_prompt', text: 'next' });

    it('keeps the latest plan without adding an item', () => {
      const s = run([plan('in_progress', 'pending'), plan('completed', 'in_progress')]);
      expect(s.plan?.map((e) => e.status)).toEqual(['completed', 'in_progress']);
      expect(s.items).toHaveLength(0);
    });

    it('drops an empty plan', () => {
      expect(run([plan('pending'), plan()]).plan).toBeNull();
    });

    it('drops a finished plan with the next request, but keeps an unfinished one', () => {
      expect(run([plan('completed', 'completed'), prompt]).plan).toBeNull();
      expect(run([plan('completed', 'pending'), prompt]).plan).toHaveLength(2);
    });
  });
});

describe('commands', () => {
  const update = (commands: { name: string; description: string }[]): ChatAction =>
    server({ type: 'agent_event', event: { type: 'commands_update', commands } });

  it('stores commands, replaces them, and resets on session_ready', () => {
    const list = [{ name: 'usage', description: 'Show usage' }];
    const stored = run([update(list)]);
    expect(stored.commands).toEqual(list);
    expect(run([update([])], stored).commands).toEqual([]);
    const reset = run(
      [
        server({
          type: 'session_ready',
          protocolVersion: 1,
          conversationId: 'c',
          sessionId: 's',
          agent: null,
          cwd: '/w',
          settings: [],
          capabilities: { images: false },
        }),
      ],
      stored,
    );
    expect(reset.commands).toEqual([]);
  });
});

describe('conversations', () => {
  const ready = (conversationId: string): ServerMessage => ({
    type: 'session_ready',
    protocolVersion: 1,
    conversationId,
    sessionId: 's',
    agent: null,
    cwd: '/w',
    settings: [],
    capabilities: { images: false },
  });
  const items = [
    { id: 'a', title: 'first', cwd: '/w', createdAt: 1, lastActivity: 2, state: 'idle' as const },
  ];

  it('stores the list and the shown conversation', () => {
    const state = run([server({ type: 'conversations', items }), server(ready('a'))]);
    expect(state.conversations).toEqual(items);
    expect(state.currentConversationId).toBe('a');
  });

  it('keeps the latest directory listing per requested path', () => {
    const state = run([
      server({ type: 'directories', request: '~/', path: '/home/me/', entries: ['a', 'b'] }),
      server({
        type: 'directories',
        request: '/nope/',
        path: '/nope',
        entries: [],
        error: 'No such directory',
      }),
      server({ type: 'directories', request: '~/', path: '/home/me/', entries: ['c'] }),
    ]);
    expect(state.directories['~/']).toEqual({ path: '/home/me/', entries: ['c'] });
    expect(state.directories['/nope/']).toMatchObject({ error: 'No such directory' });
  });

  it('remembers the latest turn error until a conversation is shown', () => {
    const failed = run([server({ type: 'turn_error', message: 'No such directory: /x' })]);
    expect(failed.lastTurnError).toEqual({ n: 1, text: 'No such directory: /x' });
    expect(run([server(ready('a'))], failed).lastTurnError).toBeNull();
  });

  it('clears the view when the shown conversation is closed, until the next session_ready', () => {
    const open = run([
      server(ready('a')),
      server({ type: 'user_prompt', text: 'hi' }),
      chunk('hello'),
    ]);
    expect(open.turnActive).toBe(true);
    const closed = run(
      [server({ type: 'conversation_closed', conversationId: 'a', reason: 'Gone' })],
      open,
    );
    expect(closed).toMatchObject({
      items: [],
      turnActive: false,
      session: null,
      currentConversationId: null,
      closedReason: 'Gone',
    });
    const reopened = run([server(ready('b'))], closed);
    expect(reopened.closedReason).toBeNull();
    expect(reopened.currentConversationId).toBe('b');
  });
});

describe('past sessions', () => {
  it('stores the latest past_sessions answer', () => {
    const items = [{ sessionId: 's1', cwd: '/p', title: 'Hi', updatedAt: null }];
    const state = chatReducer(initialChatState, {
      type: 'server',
      message: { type: 'past_sessions', supported: true, items },
    });
    expect(state.pastSessions).toEqual({ supported: true, items });
  });

  it('ignores user_message_chunk events', () => {
    const state = chatReducer(initialChatState, {
      type: 'server',
      message: { type: 'agent_event', event: { type: 'user_message_chunk', text: 'x' } },
    });
    expect(state).toBe(initialChatState);
  });
});

describe('chatReducer with sub-agents', () => {
  const subChunk = (agentId: string, messageId: string, text: string): ChatAction =>
    server({ type: 'agent_event', event: { type: 'message_chunk', text, messageId, agentId } });
  const subTool = (agentId: string, id: string): ChatAction =>
    server({
      type: 'agent_event',
      event: {
        type: 'tool_call',
        toolCall: { ...tool, id, title: `Read ${id}`, kind: 'read', agentId },
      },
    });

  it('keeps interleaved chunks of parallel sub-agents apart', () => {
    const s = run([
      server({ type: 'user_prompt', text: 'go' }),
      subChunk('a', 'ma', 'The server '),
      subChunk('b', 'mb', 'The chat '),
      subChunk('a', 'ma', 'keeps state.'),
      subChunk('b', 'mb', 'uses a reducer.'),
    ]);
    expect(s.items).toMatchObject([
      { kind: 'user' },
      {
        kind: 'subagent',
        agentId: 'a',
        items: [{ kind: 'agent', text: 'The server keeps state.' }],
      },
      {
        kind: 'subagent',
        agentId: 'b',
        items: [{ kind: 'agent', text: 'The chat uses a reducer.' }],
      },
    ]);
    // Ids stay unique across groups.
    const ids = s.items.flatMap((i) =>
      i.kind === 'subagent' ? [i.id, ...i.items.map((x) => x.id)] : [i.id],
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('continues the main message across sub-agent updates', () => {
    const s = run([
      server({
        type: 'agent_event',
        event: { type: 'message_chunk', text: 'Waiting ', messageId: 'm' },
      }),
      subTool('a', 'r1'),
      server({
        type: 'agent_event',
        event: { type: 'message_chunk', text: 'for them.', messageId: 'm' },
      }),
    ]);
    expect(s.items).toMatchObject([
      { kind: 'agent', text: 'Waiting for them.' },
      { kind: 'subagent', agentId: 'a', items: [{ kind: 'tool', toolCall: { id: 'r1' } }] },
    ]);
  });

  it('updates a sub-agent tool call in its group, and creates an unknown one there', () => {
    const s = run([
      subTool('a', 'r1'),
      server({
        type: 'agent_event',
        event: {
          type: 'tool_call_update',
          toolCall: { id: 'r1', status: 'completed', agentId: 'a' },
        },
      }),
      server({
        type: 'agent_event',
        event: {
          type: 'tool_call_update',
          toolCall: { id: 'r2', status: 'in_progress', agentId: 'a' },
        },
      }),
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({
      kind: 'subagent',
      items: [
        { kind: 'tool', toolCall: { id: 'r1', status: 'completed' } },
        { kind: 'tool', toolCall: { id: 'r2', status: 'in_progress' } },
      ],
    });
  });

  it('marks sub-agent tool calls interrupted when the turn ends', () => {
    const s = run([subTool('a', 'r1'), server({ type: 'turn_end', stopReason: 'cancelled' })]);
    expect(s.items[0]).toMatchObject({
      kind: 'subagent',
      items: [{ kind: 'tool', interrupted: 'cancelled' }],
    });
  });

  it('records when a sub-agent was last updated', () => {
    const s = run([subChunk('a', 'ma', 'x'), chunk('main'), subChunk('a', 'ma', 'y')]);
    const group = s.items.find((i) => i.kind === 'subagent');
    expect(group?.kind === 'subagent' ? group.seq : null).toBe(s.nextId);
  });
});

describe('chatReducer with attached files', () => {
  it('keeps the files of a message, and ignores upload answers', () => {
    const attachments = [
      { id: 'u1', name: 'a.pdf', mimeType: 'application/pdf', size: 3, kind: 'pdf' as const },
    ];
    const s = run([
      server({ type: 'user_prompt', text: 'read', attachments }),
      server({ type: 'user_prompt', text: 'plain', attachments: [] }),
      server({
        type: 'file_uploaded',
        uploadId: 'u2',
        attachment: { ...attachments[0], id: 'u2' } as never,
      }),
    ]);
    expect(s.items).toMatchObject([
      { kind: 'user', attachments },
      { kind: 'user', text: 'plain' },
    ]);
    expect(s.items[1]).not.toHaveProperty('attachments');
  });
});

describe('chatReducer opening a conversation', () => {
  const ready = server({
    type: 'session_ready',
    protocolVersion: 1,
    conversationId: 'c2',
    sessionId: 's2',
    agent: null,
    cwd: '/w',
    settings: [],
    capabilities: { images: false },
  });
  const opening = { type: 'opening', opening: { kind: 'new', cwd: '/w' } } as const;

  it('shows the conversation being started until it is ready', () => {
    const asked = run([server({ type: 'user_prompt', text: 'old' }), opening]);
    expect(asked.opening).toEqual({ kind: 'new', cwd: '/w' });
    // The conversation shown so far stays, behind the starting screen.
    expect(asked.items).toHaveLength(1);
    expect(run([ready], asked).opening).toBeNull();
  });

  it('gives up when the start is refused or the conversation goes away', () => {
    for (const message of [
      server({ type: 'request_error', message: 'Folder refused' }),
      server({ type: 'fatal_error', message: 'boom' }),
      server({ type: 'conversation_closed', conversationId: 'c1', reason: 'x' }),
    ]) {
      expect(run([opening, message]).opening).toBeNull();
    }
    const resume = { type: 'opening', opening: { kind: 'resume', sessionId: 'p1' } } as const;
    expect(run([resume]).opening).toEqual({ kind: 'resume', sessionId: 'p1' });
  });
});

describe('project maps', () => {
  it('starts null, updates on project_maps, and survives conversation switches', () => {
    expect(initialChatState.projectMaps).toBeNull();
    const items = [
      {
        project: 'orders',
        name: 'Orders',
        state: 'stale' as const,
        reasons: ['src/orders.ts changed'],
        ref: 'main',
        commitRead: 'abc123',
        changedFiles: 2,
        fetched: true,
        updating: false,
      },
    ];
    const stored = run([server({ type: 'project_maps', items, checking: true })]);
    expect(stored.projectMaps).toEqual({ items, checking: true });

    const ready = server({
      type: 'session_ready',
      protocolVersion: 1,
      conversationId: 'c2',
      sessionId: 's2',
      agent: null,
      cwd: '/w',
      settings: [],
      capabilities: { images: false },
    });
    const switched = run([ready], stored);
    expect(switched.projectMaps).toEqual({ items, checking: true });

    const closed = run(
      [server({ type: 'conversation_closed', conversationId: 'c2', reason: 'gone' })],
      switched,
    );
    expect(closed.projectMaps).toEqual({ items, checking: true });

    const updated = run([server({ type: 'project_maps', items: [], checking: false })], closed);
    expect(updated.projectMaps).toEqual({ items: [], checking: false });
  });
});
