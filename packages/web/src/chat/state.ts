import type {
  AccountUsage,
  ConversationSummary,
  FileAttachment,
  ImageAttachment,
  PastSession,
  PermissionRequest,
  PlanEntry,
  ProjectMapStatus,
  SessionGrant,
  SessionSetting,
  SlashCommand,
  StopReason,
  ToolCall,
  ToolCallPatch,
  Usage,
} from '@omniscient/shared';
import type {
  ConversationTemplate,
  QuestionAnswer,
  QuestionRequest,
  QuestionStatus,
  ServerMessage,
} from '@omniscient/shared';

/** The latest `project_maps` status for the knowledge base. */
export interface ProjectMapsState {
  items: ProjectMapStatus[];
  checking: boolean;
}

/** The latest `templates` answer; `n` counts them, to tell a new one. */
export interface TemplateList {
  items: ConversationTemplate[];
  error: string | null;
  /** The template just saved, when this answers a save. */
  saved: string | null;
  n: number;
}

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

export type PermissionStatus = 'pending' | 'answered' | 'dismissed';

export type ChatItem =
  | {
      kind: 'user';
      id: string;
      text: string;
      images?: ImageAttachment[];
      files?: string[];
      attachments?: FileAttachment[];
    }
  | { kind: 'agent'; id: string; text: string; messageId?: string }
  | { kind: 'thought'; id: string; text: string; messageId?: string }
  | {
      kind: 'tool';
      id: string;
      toolCall: ToolCall;
      /** UI-only: the turn ended while the call was still pending/in progress. */
      interrupted?: StopReason | 'error';
    }
  | {
      kind: 'permission';
      id: string;
      requestId: string;
      request: PermissionRequest;
      status: PermissionStatus;
      chosenOptionId: string | null;
    }
  /** A question of the agent, as a form; shown in place of its `ask_user` tool call. */
  | {
      kind: 'question';
      id: string;
      requestId: string;
      request: QuestionRequest;
      status: QuestionStatus;
      answer: QuestionAnswer | null;
    }
  | { kind: 'notice'; id: string; level: 'info' | 'error'; text: string }
  /**
   * Everything one sub-agent did (messages, thoughts, tool calls), in order.
   * Sub-agents run in parallel: grouping keeps their interleaved updates
   * apart. Shown in place of the tool call that started it, if known.
   */
  | {
      kind: 'subagent';
      id: string;
      agentId: string;
      items: ChatItem[];
      /** `nextId` after its latest update: items numbered from it came later. */
      seq: number;
    };

export interface SessionInfo {
  agent: { name: string; version: string } | null;
  cwd: string;
  /** The agent accepts image attachments. */
  imagesSupported: boolean;
}

export interface DirectoryListing {
  /** The path as resolved by the server. */
  path: string;
  entries: string[];
  error?: string;
}

export interface PastSessions {
  /** False when the agent cannot list or load sessions. */
  supported: boolean;
  items: PastSession[];
}

/**
 * A conversation asked for and not shown yet: a new one (its agent starts),
 * or a past session being loaded. The page shows it at once.
 */
export type Opening = { kind: 'new'; cwd: string | null } | { kind: 'resume'; sessionId: string };

export interface ChatState {
  items: ChatItem[];
  /** Set when the user asks for a conversation, until it is shown or refused. */
  opening: Opening | null;
  nextId: number;
  connection: ConnectionStatus;
  session: SessionInfo | null;
  turnActive: boolean;
  fatalError: string | null;
  settings: SessionSetting[];
  settingError: string | null;
  /** A `set_setting` was sent and not answered yet. */
  settingPending: boolean;
  /** The agent's latest plan, if it published one. */
  plan: PlanEntry[] | null;
  /** Latest context usage reported by the agent. */
  usage: Usage | null;
  /** Slash commands the agent offers (each update replaces the list). */
  commands: SlashCommand[];
  /** Latest `files` answer (for `@` mentions); null until the first one. */
  fileSearch: { query: string; entries: string[] } | null;
  /** Every conversation, most recent activity first. */
  conversations: ConversationSummary[];
  /** The conversation shown in this tab, null when none is open. */
  currentConversationId: string | null;
  /** Why the shown conversation went away; null while one is open. */
  closedReason: string | null;
  /** Latest `past_sessions` answer; null until the first one. */
  pastSessions: PastSessions | null;
  /** Latest `list_directories` answers, keyed by the path that was requested. */
  directories: Record<string, DirectoryListing>;
  /** The latest `turn_error` (n counts them); cleared when a conversation is shown. */
  lastTurnError: { n: number; text: string } | null;
  turnErrorCount: number;
  /** How many `session_ready` were received: a conversation was (re)shown. */
  readyCount: number;
  /** Counters the composer watches to know if its last message was taken or refused. */
  promptEchoCount: number;
  promptRefusedCount: number;
  /** What the user allowed with "Always allow" in the shown conversation. */
  grants: SessionGrant[];
  /** The account's quotas across conversations (Copilot), once read. */
  accountUsage: AccountUsage | null;
  /** The conversation templates; null until asked for. */
  templates: TemplateList | null;
  /** The knowledge base's project maps and their freshness; null before the first message. */
  projectMaps: ProjectMapsState | null;
}

export type ChatAction =
  | { type: 'server'; message: ServerMessage }
  | { type: 'connection'; status: ConnectionStatus }
  | { type: 'permission_answered'; requestId: string; optionId: string }
  | { type: 'setting_requested' }
  | { type: 'opening'; opening: Opening };

export const initialChatState: ChatState = {
  items: [],
  opening: null,
  nextId: 1,
  connection: 'connecting',
  session: null,
  turnActive: false,
  fatalError: null,
  settings: [],
  settingError: null,
  settingPending: false,
  plan: null,
  usage: null,
  commands: [],
  fileSearch: null,
  conversations: [],
  currentConversationId: null,
  closedReason: null,
  pastSessions: null,
  directories: {},
  lastTurnError: null,
  turnErrorCount: 0,
  readyCount: 0,
  promptEchoCount: 0,
  promptRefusedCount: 0,
  grants: [],
  accountUsage: null,
  templates: null,
  projectMaps: null,
};

const STOP_NOTICES: Record<StopReason, string | null> = {
  end_turn: null,
  cancelled: 'Cancelled',
  refusal: 'Refused by the agent',
  max_tokens: 'Stopped: maximum tokens reached',
  max_turn_requests: 'Stopped: maximum number of model requests reached',
};

/** A list of items and the counter that numbers new ones. */
interface ItemList {
  items: ChatItem[];
  nextId: number;
}

function pushItem(list: ItemList, build: (id: string) => ChatItem): ItemList {
  const id = `item-${String(list.nextId)}`;
  return { items: [...list.items, build(id)], nextId: list.nextId + 1 };
}

/** The number in an item id (`item-12` → 12): items are numbered in order. */
export function itemNumber(item: ChatItem): number {
  return Number(item.id.slice('item-'.length));
}

function push(state: ChatState, build: (id: string) => ChatItem): ChatState {
  return { ...state, ...pushItem(state, build) };
}

/**
 * Applies `change` to the items of `agentId` (a sub-agent's group, created on
 * its first update), or to the conversation's own items for the main agent.
 */
function inAgent(
  state: ChatState,
  agentId: string | undefined,
  change: (list: ItemList) => ItemList,
): ChatState {
  if (agentId === undefined) return { ...state, ...change(state) };
  let base: ItemList = state;
  let index = state.items.findLastIndex((i) => i.kind === 'subagent' && i.agentId === agentId);
  if (index === -1) {
    base = pushItem(state, (id) => ({ kind: 'subagent', id, agentId, items: [], seq: 0 }));
    index = base.items.length - 1;
  }
  const group = base.items[index];
  if (group?.kind !== 'subagent') return state;
  const changed = change({ items: group.items, nextId: base.nextId });
  const items = base.items.map((item, i) =>
    i === index ? { ...group, items: changed.items, seq: changed.nextId } : item,
  );
  return { ...state, items, nextId: changed.nextId };
}

/**
 * Appends a chunk to the last item of the same kind and the same `messageId`
 * (both absent counts as the same); otherwise a new item starts. Copilot sends
 * its "Info: …" notices without a messageId, between messages that have one.
 * Sub-agent groups started in the meantime do not split the message.
 */
function appendText(
  list: ItemList,
  kind: 'agent' | 'thought',
  text: string,
  messageId: string | undefined,
): ItemList {
  const index = list.items.findLastIndex((i) => i.kind !== 'subagent');
  const last = list.items[index];
  if (last?.kind === kind && last.messageId === messageId) {
    const items = list.items.map((item, i) =>
      i === index ? { ...last, text: last.text + text } : item,
    );
    return { ...list, items };
  }
  return pushItem(list, (id) =>
    messageId === undefined ? { kind, id, text } : { kind, id, text, messageId },
  );
}

function definedOnly(patch: ToolCallPatch): ToolCallPatch {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]: [string, unknown]) => value !== undefined),
  ) as ToolCallPatch;
}

/** Applies a patch to the latest card with that id, looking into sub-agent groups too. */
function patchLatestTool(items: ChatItem[], patch: ToolCallPatch): ChatItem[] | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    let next: ChatItem | null = null;
    if (item?.kind === 'tool' && item.toolCall.id === patch.id) {
      next = { ...item, toolCall: { ...item.toolCall, ...patch } };
    } else if (item?.kind === 'subagent') {
      const inner = patchLatestTool(item.items, patch);
      if (inner) next = { ...item, items: inner };
    }
    if (next) return items.map((existing, j) => (j === i ? next : existing));
  }
  return null;
}

function mergeToolCall(state: ChatState, patch: ToolCallPatch): ChatState {
  const clean = definedOnly(patch);
  // The latest card with that id (an agent may reuse ids across turns).
  const items = patchLatestTool(state.items, clean);
  if (items) return { ...state, items };
  const base: ToolCall = {
    title: patch.id,
    kind: 'other',
    status: 'pending',
    content: [],
    locations: [],
    ...clean,
  };
  return inAgent(state, patch.agentId, (list) =>
    pushItem(list, (id) => ({ kind: 'tool', id, toolCall: base })),
  );
}

function interruptItems(items: ChatItem[], reason: StopReason | 'error'): ChatItem[] {
  return items.map((item) => {
    if (item.kind === 'subagent') return { ...item, items: interruptItems(item.items, reason) };
    return item.kind === 'tool' &&
      (item.toolCall.status === 'pending' || item.toolCall.status === 'in_progress')
      ? { ...item, interrupted: reason }
      : item;
  });
}

/** Tool calls still active when a turn ends will never get a final update. */
function interruptTools(state: ChatState, reason: StopReason | 'error'): ChatState {
  return { ...state, items: interruptItems(state.items, reason) };
}

function updatePermission(
  state: ChatState,
  requestId: string,
  update: { status: PermissionStatus; chosenOptionId: string | null },
): ChatState {
  const items = state.items.map((item) =>
    item.kind === 'permission' && item.requestId === requestId && item.status === 'pending'
      ? { ...item, ...update }
      : item,
  );
  return { ...state, items };
}

function updateQuestion(
  state: ChatState,
  requestId: string,
  update: { status: QuestionStatus; answer: QuestionAnswer | null },
): ChatState {
  const items = state.items.map((item) =>
    item.kind === 'question' && item.requestId === requestId && item.status === 'pending'
      ? { ...item, ...update }
      : item,
  );
  return { ...state, items };
}

function reduceServer(state: ChatState, message: ServerMessage): ChatState {
  switch (message.type) {
    case 'session_ready':
      // The conversation history (if any) follows: start from a clean slate.
      return {
        ...state,
        items: [],
        opening: null,
        nextId: 1,
        turnActive: false,
        fatalError: null,
        settingError: null,
        settingPending: false,
        plan: null,
        usage: null,
        commands: [],
        fileSearch: null,
        currentConversationId: message.conversationId,
        readyCount: state.readyCount + 1,
        closedReason: null,
        lastTurnError: null,
        grants: [],
        session: {
          agent: message.agent,
          cwd: message.cwd,
          imagesSupported: message.capabilities.images,
        },
        settings: message.settings,
      };
    case 'user_prompt':
      return push(
        {
          ...state,
          turnActive: true,
          promptEchoCount: state.promptEchoCount + 1,
          // A finished plan goes away with the next request.
          plan: state.plan?.every((e) => e.status === 'completed') === true ? null : state.plan,
        },
        (id) => ({
          kind: 'user',
          id,
          text: message.text,
          ...(message.images && message.images.length > 0 ? { images: message.images } : {}),
          ...(message.files && message.files.length > 0 ? { files: message.files } : {}),
          ...(message.attachments && message.attachments.length > 0
            ? { attachments: message.attachments }
            : {}),
        }),
      );
    case 'permission_answered':
      return updatePermission(
        state,
        message.requestId,
        message.optionId === null
          ? { status: 'dismissed', chosenOptionId: null }
          : { status: 'answered', chosenOptionId: message.optionId },
      );
    case 'agent_event': {
      const event = message.event;
      switch (event.type) {
        case 'message_chunk':
          return inAgent(state, event.agentId, (list) =>
            appendText(list, 'agent', event.text, event.messageId),
          );
        case 'thought_chunk':
          return inAgent(state, event.agentId, (list) =>
            appendText(list, 'thought', event.text, event.messageId),
          );
        case 'tool_call': {
          const { toolCall } = event;
          return inAgent(state, toolCall.agentId, (list) =>
            pushItem(list, (id) => ({ kind: 'tool', id, toolCall })),
          );
        }
        case 'tool_call_update':
          return mergeToolCall(state, event.toolCall);
        case 'settings_update':
          return {
            ...state,
            settings: event.settings,
            settingError: null,
            settingPending: false,
          };
        case 'commands_update':
          return { ...state, commands: event.commands };
        case 'usage_update':
          return { ...state, usage: event.usage };
        case 'plan':
          return { ...state, plan: event.entries.length > 0 ? event.entries : null };
        case 'user_message_chunk':
          // The server turns these into `user_prompt`; nothing to do here.
          return state;
      }
      return state;
    }
    case 'permission_request':
      return push(state, (id) => ({
        kind: 'permission',
        id,
        requestId: message.requestId,
        request: message.request,
        status: 'pending',
        chosenOptionId: null,
      }));
    case 'permission_dismissed':
      return updatePermission(state, message.requestId, {
        status: 'dismissed',
        chosenOptionId: null,
      });
    case 'context_cleared': {
      const time = new Date(message.at).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
      });
      return push(state, (id) => ({
        kind: 'notice',
        id,
        level: 'info',
        text: `Context cleared · ${time}`,
      }));
    }
    case 'question_request':
      return push(state, (id) => ({
        kind: 'question',
        id,
        requestId: message.requestId,
        request: message.request,
        status: 'pending',
        answer: null,
      }));
    case 'question_answered':
      return updateQuestion(state, message.requestId, {
        status: message.answer.action === 'accept' ? 'answered' : 'declined',
        answer: message.answer,
      });
    case 'question_dismissed':
      return updateQuestion(state, message.requestId, { status: 'dismissed', answer: null });
    case 'turn_end': {
      const text = STOP_NOTICES[message.stopReason];
      const next = interruptTools({ ...state, turnActive: false }, message.stopReason);
      return text === null
        ? next
        : push(next, (id) => ({ kind: 'notice', id, level: 'info', text }));
    }
    case 'turn_error':
      return push(
        {
          ...interruptTools({ ...state, turnActive: false }, 'error'),
          turnErrorCount: state.turnErrorCount + 1,
          lastTurnError: { n: state.turnErrorCount + 1, text: message.message },
        },
        (id) => ({
          kind: 'notice',
          id,
          level: 'error',
          text: message.message,
        }),
      );
    case 'prompt_refused': {
      const refused = { ...state, promptRefusedCount: state.promptRefusedCount + 1 };
      if (message.message === undefined) return refused;
      return push(
        {
          ...refused,
          turnErrorCount: state.turnErrorCount + 1,
          lastTurnError: { n: state.turnErrorCount + 1, text: message.message },
        },
        (id) => ({ kind: 'notice', id, level: 'error', text: message.message ?? '' }),
      );
    }
    case 'request_error':
      // A refused request: shown like an error, but a running turn goes on.
      // A conversation being opened was refused: the shown one stays.
      return push(
        {
          ...state,
          opening: null,
          turnErrorCount: state.turnErrorCount + 1,
          lastTurnError: { n: state.turnErrorCount + 1, text: message.message },
        },
        (id) => ({ kind: 'notice', id, level: 'error', text: message.message }),
      );
    case 'setting_error':
      return { ...state, settingError: message.message, settingPending: false };
    case 'fatal_error':
      return { ...state, opening: null, turnActive: false, fatalError: message.message };
    case 'directories': {
      const { request, path, entries, error } = message;
      const listing: DirectoryListing =
        error === undefined ? { path, entries } : { path, entries, error };
      return { ...state, directories: { ...state.directories, [request]: listing } };
    }
    case 'files':
      return { ...state, fileSearch: { query: message.query, entries: message.entries } };
    case 'grants':
      return { ...state, grants: message.items };
    case 'file_uploaded':
    case 'upload_error':
      // Answered to the upload that asked (see useChat).
      return state;
    case 'conversations':
      return { ...state, conversations: message.items };
    case 'templates':
      return {
        ...state,
        templates: {
          items: message.items,
          error: message.error ?? null,
          saved: message.saved ?? null,
          n: (state.templates?.n ?? 0) + 1,
        },
      };
    case 'account_usage':
      return { ...state, accountUsage: message.usage };
    case 'project_maps':
      return { ...state, projectMaps: { items: message.items, checking: message.checking } };
    case 'past_sessions':
      return { ...state, pastSessions: { supported: message.supported, items: message.items } };
    case 'conversation_closed':
      return {
        ...state,
        items: [],
        opening: null,
        nextId: 1,
        turnActive: false,
        plan: null,
        usage: null,
        commands: [],
        session: null,
        currentConversationId: null,
        settingError: null,
        settingPending: false,
        closedReason: message.reason,
        lastTurnError: null,
        grants: [],
      };
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'server':
      return reduceServer(state, action.message);
    case 'connection':
      return {
        ...state,
        connection: action.status,
        turnActive: action.status === 'closed' ? false : state.turnActive,
      };
    case 'permission_answered':
      return updatePermission(state, action.requestId, {
        status: 'answered',
        chosenOptionId: action.optionId,
      });
    case 'setting_requested':
      return { ...state, settingPending: true, settingError: null };
    case 'opening':
      return { ...state, opening: action.opening };
  }
}
