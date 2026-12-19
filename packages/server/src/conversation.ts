import { randomUUID } from 'node:crypto';
import {
  MAX_TITLE_LENGTH,
  type AgentEvent,
  type ClientMessage,
  type ConversationSummary,
  type FileAttachment,
  type ImageAttachment,
  type PermissionDecision,
  type PermissionRequest,
  type SessionGrant,
  type ServerMessage,
  type SessionSetting,
} from '@omniscient/shared';
import {
  answerError,
  splitTemplatePrompt,
  withMapNote,
  withoutMapNote,
  withTemplatePrompt,
  type QuestionAnswer,
  type QuestionRequest,
} from '@omniscient/shared';
import type { MapNote, MapReport, MapUpdate } from './knowledge/map-watcher.js';
import { resolveFileInside } from './files.js';
import { attachmentOf, type UploadStore } from './uploads.js';
import { isClearCommand, offeredCommands, refusedCommand } from './slash-commands.js';
import {
  SettingNotAllowedError,
  type AgentProcess,
  type AgentSession,
  type SessionHandlers,
} from './acp/index.js';

/** A browser tab showing the conversation. */
export interface ConversationView {
  send(message: ServerMessage): void;
  /** The conversation is no longer shown by this view (opened elsewhere, ended). */
  close(reason: string): void;
  /** The tab behind the view still answers (not a closed or dead connection). */
  alive(): Promise<boolean>;
}

type ReadyMessage = Extract<ServerMessage, { type: 'session_ready' }>;

/** The client messages a conversation handles; the app handles the others. */
export type ConversationMessage = Extract<
  ClientMessage,
  { type: 'prompt' | 'cancel' | 'permission_response' | 'question_response' | 'set_setting' }
>;

/** Messages after which the conversation's summary may differ. */
const SUMMARY_CHANGES = new Set<ServerMessage['type']>([
  'user_prompt',
  'turn_end',
  'turn_error',
  'permission_request',
  'permission_answered',
  'permission_dismissed',
  'question_request',
  'question_answered',
  'question_dismissed',
]);

const TITLE_LENGTH = 60;

/** How far back a sub-agent's chunk looks for the rest of its message in the history. */
const MERGE_LOOKBACK = 500;

/** The sub-agent behind an event, if any. */
function agentOf(event: AgentEvent): string | undefined {
  switch (event.type) {
    case 'message_chunk':
    case 'thought_chunk':
      return event.agentId;
    case 'tool_call':
    case 'tool_call_update':
      return event.toolCall.agentId;
    default:
      return undefined;
  }
}

/** Map-freshness hook given only to conversations in the knowledge base. */
export interface ConversationMaps {
  prepare(text: string, seen: Set<string>): Promise<MapReport | null>;
  sent(report: MapReport): void;
  settle(update: MapUpdate): Promise<void>;
}

/** What the user wrote: a template's pre-prompt in front of a first message left out. */
function messageText(text: string): string {
  const clean = withoutMapNote(text);
  const split = splitTemplatePrompt(clean);
  if (split) return split.text;
  // Cut short (an agent's title for a session): nothing the user wrote is left.
  return clean.startsWith(TEMPLATE_TAG) ? '' : clean;
}

const TEMPLATE_TAG = '<conversation_template name="';

/** The template a first message was written from, if any. */
function templateOf(text: string): string | undefined {
  if (!text.startsWith(TEMPLATE_TAG)) return undefined;
  const end = text.indexOf('"', TEMPLATE_TAG.length);
  return end < 0 ? undefined : text.slice(TEMPLATE_TAG.length, end);
}

function titleOf(
  text: string,
  images: number,
  attachments: readonly FileAttachment[] = [],
): string {
  const line = messageText(text).replace(/\s+/g, ' ').trim();
  if (line === '' && images === 0 && attachments[0]) return attachments[0].name;
  if (line === '') return images > 1 ? `${String(images)} images` : 'Image';
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH - 1)}…` : line;
}

/**
 * One agent session and its history. It outlives browser connections: a tab
 * attaches to it, and a reloaded tab attaches again and receives the history.
 * Nothing is decided while no tab is attached: a running turn goes on, and a
 * permission request waits for an answer.
 *
 * Create it, pass `handlers` to `newSession`, then call `start`.
 */
export class Conversation {
  readonly id = randomUUID();
  readonly createdAt = Date.now();
  private lastActivity = this.createdAt;
  private title: string | null = null;
  /** The user named the conversation: messages no longer change its title. */
  private named = false;
  /** Called when the summary (title, state, activity) may have changed. */
  onChange: () => void = () => undefined;
  private session: AgentSession | null = null;
  /** Its own agent process (one per conversation); null while asleep. */
  private agentProcess: AgentProcess | null = null;
  /**
   * Asleep: its agent process was stopped to save memory (idle, shown in no
   * tab for a while). Its history stays; it wakes up, in a new process that
   * loads its session, when shown again or given a message.
   */
  private sleeping = false;
  private waking: Promise<void> | null = null;
  /** The settings when it fell asleep, set again once awake. */
  private settingsBeforeSleep: SessionSetting[] = [];
  /** While a woken session replays its history (already known): updates are ignored. */
  private restoring = false;
  /** Last time it was shown or active: it falls asleep a while after. */
  private lastSeen = Date.now();
  private ready: ReadyMessage | null = null;
  private view: ConversationView | null = null;
  private readonly history: ServerMessage[] = [];
  /** A prompt was sent and the agent has not answered the last one yet. */
  private turnActive = false;
  /** Prompts received and not yet sent (checks pending, queued). */
  private preparing = 0;
  /** Prompts are checked then sent one at a time, in the order received. */
  private promptQueue: Promise<void> = Promise.resolve();
  /** Stop was clicked: prompts numbered up to this one are not sent. */
  private cancelledUpTo = 0;
  /** Number of the last prompt sent: only its end ends the turn (ADR 0011). */
  private lastPrompt = 0;
  /** Prompts received, including those still being checked. */
  private promptCount = 0;

  /** Busy: a turn runs or a prompt is about to be sent (settings are locked). */
  private get turnRunning(): boolean {
    return this.turnActive || this.preparing > 0;
  }
  private ended = false;
  private nextPermissionId = 1;
  /** True while a past session's history is being replayed. */
  private replaying = false;
  /** The last replayed event was part of a user message (its chunks are merged). */
  private inUserMessage = false;
  /** The title the agent gave a resumed session. */
  private agentTitle: string | null = null;
  /** The template it was started from (else found in a resumed first message). */
  private templateName: string | null = null;
  /** The template's pre-prompt, until it goes with the first message. */
  private templatePrompt: string | null = null;
  /** The template's pre-prompt as filled at the start: it goes again after `/clear`. */
  private templateText: string | null = null;
  private readonly pendingPermissions = new Map<string, (decision: PermissionDecision) => void>();
  /** Questions waiting for the user, and what they ask (to check the answers). */
  private readonly pendingQuestions = new Map<string, (answer: QuestionAnswer | null) => void>();
  private readonly questionRequests = new Map<string, QuestionRequest>();
  private nextQuestionId = 1;
  /** The requests behind `pendingPermissions`, to know what an answer grants. */
  private readonly permissionRequests = new Map<string, PermissionRequest>();
  private readonly grants: SessionGrant[] = [];

  readonly handlers: SessionHandlers = {
    onEvent: (event) => {
      if (this.restoring) return;
      if (event.type === 'user_message_chunk') {
        this.replayUserMessage(event.text ?? '', event.image);
      } else {
        this.inUserMessage = false;
        this.emit({ type: 'agent_event', event });
      }
    },
    onPermissionRequest: (request, signal) =>
      this.restoring ? Promise.resolve(null) : this.askPermission(request, signal),
    onQuestion: (request, signal) =>
      this.restoring ? Promise.resolve(null) : this.askQuestion(request, signal),
  };

  /** Files sent in this conversation: removed when it ends. */
  private readonly attachmentIds: string[] = [];
  /** Maps already reported in this conversation, as `<project>@<target>`. */
  private readonly seenMaps = new Set<string>();
  /** Map update awaiting the end of the current turn (kept across redirects). */
  private pendingMapUpdate: MapUpdate | null = null;

  constructor(
    /** Adds information to the settings before they are sent (e.g. model prices). */
    private readonly decorate: (settings: SessionSetting[]) => SessionSetting[] = (settings) =>
      settings,
    /** Where the files attached to messages were uploaded. */
    private readonly uploads?: UploadStore,
    /**
     * Starts a new agent process and loads the session in it, to wake the
     * conversation up (its updates go to `handlers` while it replays).
     */
    private readonly reload?: (
      handlers: SessionHandlers,
      sessionId: string,
      cwd: string,
    ) => Promise<{ agent: AgentProcess; session: AgentSession }>,
    /** Knowledge-base map freshness watcher, only when cwd is the knowledge base. */
    private readonly maps?: ConversationMaps,
  ) {}

  /** Sends the settings again, e.g. once model prices are known. */
  refreshSettings(): void {
    if (this.session) {
      this.emit({
        type: 'agent_event',
        event: { type: 'settings_update', settings: this.session.settings },
      });
    }
  }

  /** `agent`: the process the session runs in, owned by this conversation. */
  start(
    session: AgentSession,
    ready: Omit<ReadyMessage, 'type' | 'conversationId'>,
    agent?: AgentProcess,
  ): void {
    this.session = session;
    this.agentProcess = agent ?? null;
    this.ready = { type: 'session_ready', conversationId: this.id, ...ready };
    if (this.replaying) {
      for (const message of this.history) {
        if (message.type === 'user_prompt') {
          message.text = withoutMapNote(message.text);
        }
      }
      if (this.history.some((m) => m.type === 'user_prompt')) {
        // The replayed history has no turn ends: the last turn is over.
        this.history.push({ type: 'turn_end', stopReason: 'end_turn' });
        if (!this.named) this.title ??= this.automaticTitle();
      }
    }
    this.replaying = false;
    this.inUserMessage = false;
  }

  /**
   * Disposable: no message yet (not a resumed one with history), none being
   * sent, and not named by the user.
   */
  get isEmpty(): boolean {
    return (
      !this.named &&
      this.preparing === 0 &&
      // Cleared with /clear: kept, it is not a new conversation.
      !this.history.some((m) => m.type === 'user_prompt' || m.type === 'context_cleared')
    );
  }

  /** The agent's title for a resumed session, else the start of the first message. */
  private automaticTitle(): string | null {
    if (this.agentTitle) return this.agentTitle;
    const first = this.history.find((m) => m.type === 'user_prompt');
    return first ? titleOf(first.text, first.images?.length ?? 0, first.attachments) : null;
  }

  /**
   * Call before loading a past session: its replayed history is recorded
   * without counting as activity, and it keeps the agent's title.
   */
  prepareResume(past: { title: string | null; updatedAt: string | null }): void {
    this.replaying = true;
    if (past.title) {
      this.agentTitle = titleOf(withoutMapNote(past.title), 0);
      this.title = this.agentTitle;
    }
    const updatedAt = past.updatedAt ? Date.parse(past.updatedAt) : NaN;
    if (!Number.isNaN(updatedAt)) this.lastActivity = updatedAt;
  }

  /** A replayed user message arrives in chunks: consecutive ones form one prompt. */
  private replayUserMessage(text: string, image: ImageAttachment | undefined): void {
    // Only replayed history is expected; an echo of a live prompt is ignored.
    if (!this.replaying) return;
    const last = this.history.at(-1);
    if (this.inUserMessage && last?.type === 'user_prompt') {
      last.text += text;
      if (image) last.images = [...(last.images ?? []), image];
      return;
    }
    this.inUserMessage = true;
    this.emit({ type: 'user_prompt', text, ...(image ? { images: [image] } : {}) });
  }

  /**
   * Started from a template: its pre-prompt goes in front of the first
   * message (one that is not a slash command), and it is named after it.
   * Call before `start`; the title reaches the agent's session with `rename`.
   */
  useTemplate(name: string, prompt: string): void {
    this.templateName = name;
    this.templatePrompt = prompt;
    this.templateText = prompt;
  }

  private get template(): string | undefined {
    if (this.templateName !== null) return this.templateName;
    const first = this.history.find((m) => m.type === 'user_prompt');
    return first ? templateOf(first.text) : undefined;
  }

  get summary(): ConversationSummary {
    const template = this.template;
    return {
      id: this.id,
      title: this.title,
      cwd: this.ready?.cwd ?? '',
      ...(template !== undefined ? { template } : {}),
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
      state: !this.turnRunning
        ? 'idle'
        : this.pendingPermissions.size > 0 || this.pendingQuestions.size > 0
          ? 'waiting_permission'
          : 'working',
    };
  }

  /**
   * Renames the conversation (and the agent's session, if it can). An empty
   * title goes back to the automatic one.
   */
  rename(title: string): void {
    const name = title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_LENGTH);
    if (name === '') {
      this.named = false;
      this.title = this.automaticTitle();
      if (this.title !== null) void this.session?.setTitle(this.title).catch(() => undefined);
    } else {
      this.named = true;
      this.title = name;
      void this.session?.setTitle(name).catch(() => undefined);
    }
    this.onChange();
  }

  /** The agent's session id, once started. */
  get sessionId(): string | null {
    return this.ready?.sessionId ?? null;
  }

  get attached(): boolean {
    return this.view !== null;
  }

  /** Shown in a tab that still answers. */
  async shownInLiveTab(): Promise<boolean> {
    return (await this.view?.alive()) ?? false;
  }

  /** Shows the conversation in a tab: sends `session_ready`, then the history. */
  /** The agent process it runs on now (null while asleep). */
  get agent(): AgentProcess | null {
    return this.agentProcess;
  }

  get asleep(): boolean {
    return this.sleeping;
  }

  /** Idle, shown in no tab, and nothing happened for `idleMs`. */
  canSleep(now: number, idleMs: number): boolean {
    return (
      !this.ended &&
      !this.sleeping &&
      this.waking === null &&
      this.session !== null &&
      this.view === null &&
      !this.turnRunning &&
      this.pendingPermissions.size === 0 &&
      this.pendingQuestions.size === 0 &&
      now - this.lastSeen >= idleMs
    );
  }

  /** Stops its agent process; the history and the session id stay. */
  sleep(): void {
    const { session, agentProcess } = this;
    if (!session || this.sleeping || this.reload === undefined) return;
    this.sleeping = true;
    this.settingsBeforeSleep = session.settings;
    this.session = null;
    this.agentProcess = null;
    void session
      .close()
      .catch(() => undefined)
      .then(() => agentProcess?.stop());
  }

  /** Wakes it up if asleep: a new agent process loads its session. */
  private ensureAwake(): Promise<void> {
    if (!this.sleeping) return Promise.resolve();
    this.waking ??= this.wake().finally(() => {
      this.waking = null;
    });
    return this.waking;
  }

  private async wake(): Promise<void> {
    const sessionId = this.ready?.sessionId;
    if (!this.reload || sessionId === undefined) throw new Error('This session cannot be reloaded');
    this.restoring = true;
    let woken: { agent: AgentProcess; session: AgentSession };
    try {
      woken = await this.reload(this.handlers, sessionId, this.ready?.cwd ?? '');
    } finally {
      this.restoring = false;
    }
    const { agent, session } = woken;
    if (this.ended) {
      void session
        .close()
        .catch(() => undefined)
        .then(() => agent.stop());
      return;
    }
    this.session = session;
    this.agentProcess = agent;
    this.sleeping = false;
    this.lastSeen = Date.now();
    // The reloaded session may be back to the default mode or model.
    await this.restoreSettings(session, this.settingsBeforeSleep);
    this.emit({
      type: 'agent_event',
      event: { type: 'settings_update', settings: session.settings },
    });
    // The agent forgot what was always allowed (it lives in its process).
    if (this.grants.length > 0) {
      this.grants.length = 0;
      this.emit({ type: 'grants', items: [] });
    }
  }

  attach(view: ConversationView): void {
    this.lastSeen = Date.now();
    if (this.sleeping) void this.ensureAwake().catch(() => undefined);
    if (this.view && this.view !== view) {
      this.view.close('This conversation was opened in another tab.');
    }
    this.view = view;
    if (this.ready) {
      view.send({
        ...this.ready,
        settings: this.decorate(this.session?.settings ?? this.ready.settings),
      });
    }
    for (const message of this.history) view.send(message);
  }

  detach(view: ConversationView): void {
    if (this.view === view) {
      this.view = null;
      this.lastSeen = Date.now();
    }
  }

  handle(message: ConversationMessage): void {
    switch (message.type) {
      case 'prompt': {
        const number = ++this.promptCount;
        this.preparing++;
        const { text, images = [], files = [], attachments = [] } = message;
        this.promptQueue = this.promptQueue
          .then(() => this.prompt(number, text, images, files, attachments))
          .catch(() => undefined)
          .finally(() => {
            this.preparing--;
            queueMicrotask(() => {
              this.onChange();
            });
          });
        break;
      }
      case 'cancel':
        // Prompts not sent yet are dropped; the running turn is cancelled.
        this.cancelledUpTo = this.promptCount;
        if (this.turnActive) {
          void this.session?.cancel().catch(() => undefined);
        }
        break;
      case 'permission_response': {
        const resolve = this.pendingPermissions.get(message.requestId);
        // Only an option the agent offered (or null: refused) is passed on.
        const offered =
          message.optionId === null ||
          (this.permissionRequests
            .get(message.requestId)
            ?.options.some((o) => o.id === message.optionId) ??
            false);
        if (resolve && !offered) {
          this.sendNow({ type: 'request_error', message: 'Unknown permission option' });
        } else if (resolve) {
          this.pendingPermissions.delete(message.requestId);
          this.emit({
            type: 'permission_answered',
            requestId: message.requestId,
            optionId: message.optionId,
          });
          this.noteGrant(message.requestId, message.optionId);
          resolve(message.optionId === null ? null : { optionId: message.optionId });
        }
        break;
      }
      case 'question_response': {
        const resolve = this.pendingQuestions.get(message.requestId);
        const request = this.questionRequests.get(message.requestId);
        if (!resolve || !request) break;
        // Checked here, not only in the page: the browser is not trusted.
        const problem =
          message.answer.action === 'accept' ? answerError(request, message.answer.values) : null;
        if (problem !== null) {
          this.sendNow({ type: 'request_error', message: problem });
          break;
        }
        this.pendingQuestions.delete(message.requestId);
        this.questionRequests.delete(message.requestId);
        this.emit({
          type: 'question_answered',
          requestId: message.requestId,
          answer: message.answer,
        });
        resolve(message.answer);
        break;
      }
      case 'set_setting':
        this.setSetting(message.settingId, message.value);
        break;
    }
  }

  /** Sends a prompt with a prepared map note through the same queue and path as user prompts. */
  sendUpdate(text: string, note: MapNote): void {
    const number = ++this.promptCount;
    this.preparing++;
    this.promptQueue = this.promptQueue
      .then(() => this.prompt(number, text, [], [], [], note))
      .catch(() => {
        if (this.pendingMapUpdate === note.update) {
          this.settlePendingMapUpdate();
        } else {
          void this.maps?.settle(note.update);
        }
      })
      .finally(() => {
        this.preparing--;
        queueMicrotask(() => {
          this.onChange();
        });
      });
  }

  /** Ends the conversation: dismisses pending requests and stops the turn. */
  end(reason?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.settlePendingMapUpdate();
    for (const resolve of this.pendingPermissions.values()) resolve(null);
    this.pendingPermissions.clear();
    for (const resolve of this.pendingQuestions.values()) resolve(null);
    this.pendingQuestions.clear();
    const { session, agentProcess } = this;
    if (session) {
      const cancelled = this.turnRunning ? session.cancel() : Promise.resolve();
      void cancelled
        .then(() => session.close())
        .catch(() => undefined)
        .then(() => agentProcess?.stop());
    }
    this.view?.close(reason ?? 'This conversation was closed.');
    this.view = null;
    void this.uploads?.remove(this.attachmentIds).catch(() => undefined);
  }

  /** Sends to the attached tab, if any, without recording. */
  private sendNow(message: ServerMessage): void {
    this.view?.send(message);
  }

  /** Records a message in the history and sends it to the attached tab. */
  private emit(message: ServerMessage): void {
    if (this.ended) return;
    this.lastSeen = Date.now();
    if (SUMMARY_CHANGES.has(message.type)) {
      if (message.type === 'user_prompt' && !this.replaying) {
        this.lastActivity = Date.now();
        if (!this.named)
          this.title ??= titleOf(message.text, message.images?.length ?? 0, message.attachments);
      }
      queueMicrotask(() => {
        this.onChange();
      });
    }
    if (message.type === 'agent_event' && message.event.type === 'commands_update') {
      message = {
        ...message,
        event: { ...message.event, commands: offeredCommands(message.event.commands) },
      };
    }
    if (message.type === 'agent_event' && message.event.type === 'settings_update') {
      message = {
        ...message,
        event: { ...message.event, settings: this.decorate(message.event.settings) },
      };
    }
    this.record(message);
    this.sendNow(message);
  }

  /** Consecutive chunks of one message, and consecutive usage updates, are merged. */
  private record(message: ServerMessage): void {
    // Only the latest list of grants matters.
    if (message.type === 'grants') {
      const previous = this.history.findIndex((m) => m.type === 'grants');
      if (previous >= 0) this.history.splice(previous, 1);
      this.history.push(message);
      return;
    }
    // Only the latest plan and command list matter: each update replaces the whole list.
    if (
      message.type === 'agent_event' &&
      (message.event.type === 'plan' || message.event.type === 'commands_update')
    ) {
      const kind = message.event.type;
      const previous = this.history.findIndex(
        (m) => m.type === 'agent_event' && m.event.type === kind,
      );
      if (previous >= 0) this.history.splice(previous, 1);
      this.history.push(message);
      return;
    }
    const last = this.history.at(-1);
    if (
      message.type === 'agent_event' &&
      message.event.type === 'usage_update' &&
      last?.type === 'agent_event' &&
      last.event.type === 'usage_update'
    ) {
      this.history[this.history.length - 1] = message;
      return;
    }
    if (
      message.type === 'agent_event' &&
      (message.event.type === 'message_chunk' || message.event.type === 'thought_chunk')
    ) {
      const { event } = message;
      // A sub-agent's chunks arrive interleaved with other agents' updates:
      // they join its own latest update when that is the same message.
      const index =
        event.agentId === undefined
          ? this.history.length - 1
          : this.history.findLastIndex(
              (m, i) =>
                i >= this.history.length - MERGE_LOOKBACK &&
                m.type === 'agent_event' &&
                agentOf(m.event) === event.agentId,
            );
      const previous = this.history[index];
      if (
        previous?.type === 'agent_event' &&
        previous.event.type === event.type &&
        previous.event.messageId === event.messageId &&
        previous.event.agentId === event.agentId
      ) {
        this.history[index] = {
          ...previous,
          event: { ...previous.event, text: previous.event.text + event.text },
        };
        return;
      }
    }
    this.history.push(message);
  }

  private settlePendingMapUpdate(): void {
    const update = this.pendingMapUpdate;
    if (update === null) return;
    this.pendingMapUpdate = null;
    void this.maps?.settle(update);
  }

  private async prompt(
    number: number,
    text: string,
    images: ImageAttachment[],
    files: string[],
    attachmentIds: string[],
    preparedNote?: MapNote,
  ): Promise<void> {
    const settlePrepared = () => {
      if (preparedNote) void this.maps?.settle(preparedNote.update);
    };
    if ((!this.session && !this.sleeping) || this.ended) {
      settlePrepared();
      this.sendNow({ type: 'prompt_refused', message: 'The session is not ready yet' });
      return;
    }
    const refused = refusedCommand(text);
    if (refused !== null) {
      settlePrepared();
      this.sendNow({ type: 'prompt_refused', message: refused });
      return;
    }
    if (
      isClearCommand(text) &&
      images.length === 0 &&
      files.length === 0 &&
      attachmentIds.length === 0
    ) {
      settlePrepared();
      if (this.turnActive) {
        this.sendNow({
          type: 'prompt_refused',
          message: 'The agent is working: stop it before /clear',
        });
        return;
      }
      await this.clearContext();
      return;
    }
    if (images.length > 0 && this.ready?.capabilities.images !== true) {
      settlePrepared();
      this.sendNow({ type: 'prompt_refused', message: 'This agent does not accept images' });
      return;
    }
    const attachments = attachmentIds.map((id) => this.uploads?.get(id));
    if (attachments.some((a) => a === undefined)) {
      settlePrepared();
      this.sendNow({
        type: 'prompt_refused',
        message: 'An attached file is no longer available: attach it again',
      });
      return;
    }
    const uploads = attachments.filter((a) => a !== undefined);
    const cwd = this.ready?.cwd ?? '';
    const resolved = await Promise.all(files.map((file) => resolveFileInside(cwd, file)));
    const missing = files.filter((_, i) => resolved[i] === null);
    if (missing.length > 0) {
      settlePrepared();
      this.sendNow({ type: 'prompt_refused', message: `File not found: ${missing.join(', ')}` });
      return;
    }
    // Check map freshness before ended/cancelled checks so Stop and end are honoured.
    const report =
      preparedNote === undefined && this.maps && !text.startsWith('/')
        ? await this.maps.prepare(text, this.seenMaps)
        : null;
    // Ended, or stopped by the user, while the files or maps were checked.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (this.ended) {
      settlePrepared();
      this.settlePendingMapUpdate();
      return;
    }
    if (number <= this.cancelledUpTo) {
      settlePrepared();
      this.sendNow({ type: 'prompt_refused' });
      return;
    }
    // Sent during a turn, it redirects the agent: the running turn is
    // cancelled by the agent, and its pending permission requests refused.
    if (this.turnActive) this.dismissPermissions();
    for (const upload of uploads) {
      this.uploads?.claim(upload.id);
      this.attachmentIds.push(upload.id);
    }
    this.lastPrompt = number;
    this.turnActive = true;
    if (preparedNote) {
      if (this.pendingMapUpdate !== null && this.pendingMapUpdate !== preparedNote.update) {
        void this.maps?.settle(this.pendingMapUpdate);
      }
      this.pendingMapUpdate = preparedNote.update;
    }
    if (this.templatePrompt !== null && this.templateName !== null && !text.startsWith('/')) {
      text = withTemplatePrompt(this.templateName, this.templatePrompt, text);
      this.templatePrompt = null;
    }
    // The browser and history never see the hidden map note.
    this.emit({
      type: 'user_prompt',
      text,
      ...(images.length > 0 ? { images } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(uploads.length > 0 ? { attachments: uploads.map(attachmentOf) } : {}),
    });
    const noteText = preparedNote?.text ?? report?.text;
    const agentText = noteText !== undefined ? withMapNote(text, noteText) : text;
    const links = files.map((name, i) => ({ path: resolved[i] ?? '', name }));
    try {
      await this.ensureAwake();
    } catch (error) {
      if (number !== this.lastPrompt) return;
      this.turnActive = false;
      this.settlePendingMapUpdate();
      this.emit({
        type: 'turn_error',
        message: `Cannot restart the agent: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    const session = this.session;
    // Ended, stopped or redirected while the agent woke up.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!session || this.ended || number !== this.lastPrompt) {
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (this.ended || !session) this.settlePendingMapUpdate();
      return;
    }
    if (number <= this.cancelledUpTo) {
      this.turnActive = false;
      this.settlePendingMapUpdate();
      this.emit({ type: 'turn_end', stopReason: 'cancelled' });
      return;
    }
    if (report) this.maps?.sent(report);
    session.prompt(agentText, images, links, uploads).then(
      (stopReason) => {
        if (number !== this.lastPrompt) return;
        this.turnActive = false;
        this.settlePendingMapUpdate();
        this.emit({ type: 'turn_end', stopReason });
      },
      (error: unknown) => {
        if (number !== this.lastPrompt) return;
        this.turnActive = false;
        this.settlePendingMapUpdate();
        this.emit({
          type: 'turn_error',
          message: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  /** Records an "Always allow" answer, so the user can see what was granted. */
  private noteGrant(requestId: string, optionId: string | null): void {
    const request = this.permissionRequests.get(requestId);
    this.permissionRequests.delete(requestId);
    const option = request?.options.find((o) => o.id === optionId);
    if (!request || option?.kind !== 'allow_always') return;
    const label = request.commands?.join(', ') ?? request.toolCall.title ?? 'Permission';
    if (this.grants.some((g) => g.label === label)) return;
    this.grants.push({
      label,
      ...(request.toolCall.kind ? { kind: request.toolCall.kind } : {}),
      at: Date.now(),
    });
    this.emit({ type: 'grants', items: [...this.grants] });
  }

  /** Refuses every pending permission request and question, and removes them from the tabs. */
  private dismissPermissions(): void {
    for (const [requestId, resolve] of this.pendingPermissions) {
      this.pendingPermissions.delete(requestId);
      this.permissionRequests.delete(requestId);
      this.emit({ type: 'permission_dismissed', requestId });
      resolve(null);
    }
    for (const [requestId, resolve] of this.pendingQuestions) {
      this.pendingQuestions.delete(requestId);
      this.questionRequests.delete(requestId);
      this.emit({ type: 'question_dismissed', requestId });
      resolve(null);
    }
  }

  private setSetting(settingId: string, value: string): void {
    if (this.sleeping) {
      this.ensureAwake().then(
        () => {
          this.setSetting(settingId, value);
        },
        (error: unknown) => {
          this.sendNow({
            type: 'setting_error',
            message: `Cannot restart the agent: ${error instanceof Error ? error.message : String(error)}`,
          });
        },
      );
      return;
    }
    const session = this.session;
    if (!session) {
      this.sendNow({ type: 'setting_error', message: 'The session is not ready yet' });
      return;
    }
    if (this.turnRunning) {
      this.sendNow({ type: 'setting_error', message: 'Settings cannot change during a turn' });
      return;
    }
    session
      .setSetting(settingId, value)
      .then((settings) => {
        this.emit({ type: 'agent_event', event: { type: 'settings_update', settings } });
      })
      .catch((error: unknown) => {
        this.sendNow({
          type: 'setting_error',
          message:
            error instanceof SettingNotAllowedError
              ? error.message
              : `The agent refused the change: ${error instanceof Error ? error.message : String(error)}`,
        });
      });
  }

  private askPermission(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionDecision> {
    if (this.ended) return Promise.resolve(null);
    const requestId = `permission-${String(this.nextPermissionId++)}`;
    return new Promise((resolve) => {
      const onAbort = () => {
        this.permissionRequests.delete(requestId);
        if (this.pendingPermissions.delete(requestId)) {
          this.emit({ type: 'permission_dismissed', requestId });
          resolve(null);
        }
      };
      this.permissionRequests.set(requestId, request);
      this.pendingPermissions.set(requestId, (decision) => {
        signal.removeEventListener('abort', onAbort);
        resolve(decision);
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'permission_request', requestId, request });
    });
  }

  /**
   * `/clear`: a fresh session in the same agent process replaces the
   * current one, with the same settings. The history is dropped; tabs get
   * `session_ready` again, then `context_cleared`. A template's pre-prompt
   * goes again with the next message. The old session stays in the agent's
   * past sessions (History).
   */
  private async clearContext(): Promise<void> {
    try {
      await this.ensureAwake();
    } catch (error) {
      this.sendNow({
        type: 'prompt_refused',
        message: `Cannot restart the agent: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    const agent = this.agentProcess;
    const old = this.session;
    const ready = this.ready;
    if (!agent || !old || !ready || this.ended) {
      this.sendNow({ type: 'prompt_refused', message: 'The session is not ready yet' });
      return;
    }
    let fresh: AgentSession;
    try {
      fresh = await agent.newSession(ready.cwd, this.handlers);
    } catch (error) {
      this.sendNow({
        type: 'prompt_refused',
        message: `Cannot start a fresh session: ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- may end while awaiting
    if (this.ended) {
      void fresh.close().catch(() => undefined);
      return;
    }
    await this.restoreSettings(fresh, old.settings);
    this.session = fresh;
    void old.close().catch(() => undefined);
    this.ready = { ...ready, sessionId: fresh.id, settings: fresh.settings };
    this.history.length = 0;
    this.grants.length = 0;
    this.seenMaps.clear();
    this.agentTitle = null;
    if (this.templateText !== null) this.templatePrompt = this.templateText;
    this.lastActivity = Date.now();
    this.sendNow(this.ready);
    this.emit({ type: 'context_cleared', at: Date.now() });
    this.onChange();
  }

  /** Sets again, on a new or reloaded session, the settings the user had chosen. */
  private async restoreSettings(
    session: AgentSession,
    before: readonly SessionSetting[],
  ): Promise<void> {
    for (const setting of before) {
      const now = session.settings.find((s) => s.id === setting.id);
      if (now && now.currentValue !== setting.currentValue) {
        await session.setSetting(setting.id, setting.currentValue).catch(() => undefined);
      }
    }
  }

  /** Like a permission request: waits for the user, however long, until answered or aborted. */
  private askQuestion(
    request: QuestionRequest,
    signal: AbortSignal,
  ): Promise<QuestionAnswer | null> {
    if (this.ended) return Promise.resolve(null);
    const requestId = `question-${String(this.nextQuestionId++)}`;
    return new Promise((resolve) => {
      const onAbort = () => {
        this.questionRequests.delete(requestId);
        if (this.pendingQuestions.delete(requestId)) {
          this.emit({ type: 'question_dismissed', requestId });
          resolve(null);
        }
      };
      this.questionRequests.set(requestId, request);
      this.pendingQuestions.set(requestId, (answer) => {
        signal.removeEventListener('abort', onAbort);
        resolve(answer);
      });
      signal.addEventListener('abort', onAbort, { once: true });
      this.emit({ type: 'question_request', requestId, request });
    });
  }
}
