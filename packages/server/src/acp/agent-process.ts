import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { Readable, Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type CreateElicitationResponse,
  type ContentBlock,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import type {
  AgentEvent,
  AttachmentKind,
  ImageAttachment,
  PastSession,
  PermissionDecision,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  SessionSetting,
  StopReason,
} from '@omniscient/shared';
import { addedDirs } from '../agent-args.js';
import { autoApproval } from './auto-approve.js';
import {
  isSettingChoiceAllowed,
  toAgentEvent,
  toElicitationResponse,
  toPermissionRequest,
  toQuestionRequest,
  toSessionSettings,
  toStopReason,
} from './mapping.js';

export interface AgentLaunchOptions {
  command: string;
  args: readonly string[];
  /** Working directory of the agent process. */
  cwd: string;
  /** Knowledge base folder where Markdown sheets may be created or updated without asking. */
  knowledgeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Receives the agent's stderr, line by line. */
  onLog?: (line: string) => void;
  /** Maximum time to wait for the `initialize` response. Default: 60 s. */
  initTimeoutMs?: number;
  /** Receives a one-line summary of every ACP message (debugging). */
  onDebug?: (line: string) => void;
}

export interface SessionHandlers {
  onEvent: (event: AgentEvent) => void;
  /**
   * Must resolve with the user's decision. `signal` aborts when the turn is
   * cancelled or the agent goes away: the UI should then dismiss the request.
   */
  onPermissionRequest: (
    request: PermissionRequest,
    signal: AbortSignal,
  ) => Promise<PermissionDecision>;
  /**
   * A question to the user, as a form. Must resolve with the answer, or null
   * when it will not be answered (aborted like a permission request).
   */
  onQuestion: (request: QuestionRequest, signal: AbortSignal) => Promise<QuestionAnswer | null>;
}

/** A file attached to a message, kept on disk by the server. */
export interface AgentAttachment {
  path: string;
  name: string;
  mimeType: string;
  kind: AttachmentKind;
}

export interface AgentSession {
  readonly id: string;
  /**
   * Sends a message and resolves when the turn ends: `text` (may be empty),
   * the images, the attached files (see `attachmentBlock`), then a link to
   * each mentioned file (absolute paths; `name` is how the user wrote it).
   */
  prompt(
    text: string,
    images?: readonly ImageAttachment[],
    files?: readonly { path: string; name: string }[],
    attachments?: readonly AgentAttachment[],
  ): Promise<StopReason>;
  /** Cancels the running turn. Pending permission requests are dismissed. */
  cancel(): Promise<void>;
  /** Renames the session in the agent, if it supports it (else does nothing). */
  setTitle(title: string): Promise<void>;
  /**
   * Frees the session in the agent (it stays on disk, listed as a past
   * session) if the agent supports it; no more events are delivered.
   */
  close(): Promise<void>;
  /** The settings the user can change, as last reported by the agent. */
  readonly settings: SessionSetting[];
  /**
   * Changes a setting and resolves with the new settings. Rejects with
   * `SettingNotAllowedError` for a setting or value that is not offered.
   */
  setSetting(settingId: string, value: string): Promise<SessionSetting[]>;
}

export interface AgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface AgentProcess {
  readonly info: { name: string; version: string } | null;
  /** What the agent accepts in a prompt besides text. */
  readonly capabilities: { images: boolean };
  /** Which past-session methods the agent supports. */
  readonly pastSessions: { list: boolean; load: boolean };
  newSession(cwd: string, handlers: SessionHandlers): Promise<AgentSession>;
  /** The sessions the agent kept (most recent first); [] if it cannot list them. */
  listSessions(): Promise<PastSession[]>;
  /**
   * Loads a past session: its history is replayed through `handlers` (with
   * `user_message_chunk` events) before this resolves.
   */
  loadSession(sessionId: string, cwd: string, handlers: SessionHandlers): Promise<AgentSession>;
  /** Resolves when the agent process has exited. */
  readonly exited: Promise<AgentExit>;
  /** Stops the agent (closes stdin, then kills it if it does not exit). */
  stop(): Promise<AgentExit>;
}

export class AgentStartError extends Error {}

export class SettingNotAllowedError extends Error {}

interface SessionEntry {
  handlers: SessionHandlers;
  pendingPermissions: Set<AbortController>;
  settings: SessionSetting[];
}

const STOP_TIMEOUT_MS = 3000;
/** Most past sessions listed (pages are followed up to this). */
/** At most this many `session/list` requests for one listing. */
const MAX_PAST_SESSION_PAGES = 20;
const MAX_PAST_SESSIONS = 200;
const DEFAULT_INIT_TIMEOUT_MS = 60_000;

/** Spawns an ACP agent over stdio and runs the `initialize` handshake. */
export async function startAgent(options: AgentLaunchOptions): Promise<AgentProcess> {
  const child = spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const spawned = new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => {
      reject(new AgentStartError(`Cannot start agent "${options.command}": ${error.message}`));
    });
  });
  const exited = new Promise<AgentExit>((resolve) => {
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });

  await spawned;

  if (options.onLog) {
    forwardLines(child.stderr, options.onLog);
  } else {
    child.stderr.resume();
  }

  const sessions = new Map<string, SessionEntry>();
  const debug = options.onDebug ?? (() => undefined);
  const trustedDirs = addedDirs(options.args, homedir(), options.cwd);

  const connection: ClientConnection = client({ name: 'omniscient' })
    .onNotification(methods.client.session.update, ({ params }) => {
      debug(`<- session/update ${describeUpdate(params.update)}`);
      const session = sessions.get(params.sessionId);
      if (params.update.sessionUpdate === 'config_option_update') {
        debug(`   configOptions: ${describeConfigOptions(params.update.configOptions)}`);
        if (session) {
          session.settings = toSessionSettings(params.update.configOptions);
          session.handlers.onEvent({ type: 'settings_update', settings: session.settings });
        }
        return;
      }
      const event = toAgentEvent(params.update);
      if (event) {
        session?.handlers.onEvent(event);
      }
    })
    .onRequest(
      methods.client.session.requestPermission,
      async ({ params, signal }): Promise<RequestPermissionResponse> => {
        debug(
          `<- session/request_permission tool=${params.toolCall.toolCallId} options=${params.options
            .map((o) => `${o.optionId}:${o.kind}:"${o.name}"`)
            .join(', ')}`,
        );
        const session = sessions.get(params.sessionId);
        if (!session) {
          return { outcome: { outcome: 'cancelled' } };
        }
        const approved = autoApproval(params, trustedDirs, options.knowledgeDir);
        if (approved !== null) {
          debug(`-> ${approved} (allowed without asking)`);
          return { outcome: { outcome: 'selected', optionId: approved } };
        }
        const controller = new AbortController();
        const abort = () => {
          controller.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        session.pendingPermissions.add(controller);
        try {
          const decision = await Promise.race([
            session.handlers.onPermissionRequest(toPermissionRequest(params), controller.signal),
            aborted(controller.signal),
          ]);
          return decision === null || controller.signal.aborted
            ? { outcome: { outcome: 'cancelled' } }
            : { outcome: { outcome: 'selected', optionId: decision.optionId } };
        } finally {
          signal.removeEventListener('abort', abort);
          session.pendingPermissions.delete(controller);
        }
      },
    )
    .onRequest(
      methods.client.elicitation.create,
      async ({ params, signal }): Promise<CreateElicitationResponse> => {
        debug(`<- elicitation/create mode=${params.mode} "${params.message.slice(0, 80)}"`);
        const request = toQuestionRequest(params);
        const session =
          'sessionId' in params && typeof params.sessionId === 'string'
            ? sessions.get(params.sessionId)
            : undefined;
        // Not a form, or not tied to a session of ours: nothing to show it in.
        if (!request || !session) return toElicitationResponse(null);
        const controller = new AbortController();
        const abort = () => {
          controller.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        session.pendingPermissions.add(controller);
        try {
          const answer = await Promise.race([
            session.handlers.onQuestion(request, controller.signal),
            aborted(controller.signal),
          ]);
          return toElicitationResponse(controller.signal.aborted ? null : answer);
        } finally {
          signal.removeEventListener('abort', abort);
          session.pendingPermissions.delete(controller);
        }
      },
    )
    .connect(
      ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    );

  void exited.then(({ code, signal }) => {
    for (const session of sessions.values()) {
      for (const pending of session.pendingPermissions) pending.abort();
    }
    connection.close(new Error(`Agent exited (code ${String(code)}, signal ${String(signal)})`));
  });

  const stop = async (): Promise<AgentExit> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      // Closing stdin should be enough; then SIGTERM, then SIGKILL.
      const term = setTimeout(() => child.kill('SIGTERM'), STOP_TIMEOUT_MS);
      const kill = setTimeout(() => child.kill('SIGKILL'), 2 * STOP_TIMEOUT_MS);
      const exit = await exited;
      clearTimeout(term);
      clearTimeout(kill);
      return exit;
    }
    return exited;
  };

  let info: AgentProcess['info'];
  let capabilities: AgentProcess['capabilities'];
  let pastSessions: AgentProcess['pastSessions'];
  let embeddedContext = false;
  let canClose = false;
  let canSetTitle = false;
  try {
    const timeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const init = await connection.agent
      .request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          // Forms only: Copilot CLI then asks its questions (`ask_user`) this way.
          clientCapabilities: { elicitation: { form: {} } },
          clientInfo: { name: 'omniscient', version: '0.0.0' },
        },
        { cancellationSignal: timeout, stopWaitingOnCancel: true },
      )
      .catch((error: unknown) => {
        throw timeout.aborted
          ? new AgentStartError(`Agent did not answer "initialize" within ${String(timeoutMs)} ms`)
          : error;
      });
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentStartError(
        `Unsupported ACP protocol version ${String(init.protocolVersion)} (expected ${String(PROTOCOL_VERSION)})`,
      );
    }
    info = init.agentInfo ? { name: init.agentInfo.name, version: init.agentInfo.version } : null;
    capabilities = { images: init.agentCapabilities?.promptCapabilities?.image === true };
    embeddedContext = init.agentCapabilities?.promptCapabilities?.embeddedContext === true;
    canClose = init.agentCapabilities?.sessionCapabilities?.close != null;
    canSetTitle = init.agentCapabilities?.sessionCapabilities?.title != null;
    pastSessions = {
      list: init.agentCapabilities?.sessionCapabilities?.list != null,
      load: init.agentCapabilities?.loadSession === true,
    };
  } catch (error) {
    await stop();
    throw error instanceof AgentStartError
      ? error
      : new AgentStartError(`Agent initialization failed: ${errorMessage(error)}`);
  }

  const sessionOf = (sessionId: string, entry: SessionEntry): AgentSession => {
    return {
      id: sessionId,
      async prompt(text, images = [], files = [], attachments = []) {
        const started = Date.now();
        debug(
          `-> session/prompt (${String(text.length)} chars, ${String(images.length)} image(s), ${String(attachments.length)} attachment(s), ${String(files.length)} file(s))`,
        );
        const attached = await Promise.all(
          attachments.map((a) =>
            attachmentBlock(a, { images: capabilities.images, embeddedContext }),
          ),
        );
        const prompt: ContentBlock[] = [
          ...(text === '' ? [] : [{ type: 'text' as const, text }]),
          ...images.map((image) => ({
            type: 'image' as const,
            mimeType: image.mimeType,
            data: image.data,
          })),
          ...attached,
          ...files.map((file) => ({
            type: 'resource_link' as const,
            uri: pathToFileURL(file.path).href,
            name: file.name,
          })),
        ];
        try {
          const response = await connection.agent.request(methods.agent.session.prompt, {
            sessionId,
            prompt,
          });
          debug(
            `<- session/prompt stopReason=${response.stopReason} after ${String(Date.now() - started)} ms`,
          );
          return toStopReason(response.stopReason);
        } catch (error) {
          debug(
            `<- session/prompt error after ${String(Date.now() - started)} ms: ${errorMessage(error)}`,
          );
          throw error;
        }
      },
      async cancel() {
        // ACP: the client answers pending permission requests with `cancelled`.
        for (const pending of entry.pendingPermissions) pending.abort();
        debug('-> session/cancel');
        await connection.agent.notify(methods.agent.session.cancel, { sessionId });
      },
      async setTitle(title) {
        if (!canSetTitle) return;
        debug(`-> session/set_title ${sessionId}`);
        await connection.agent.request(methods.agent.session.setTitle, { sessionId, title });
      },
      async close() {
        for (const pending of entry.pendingPermissions) pending.abort();
        sessions.delete(sessionId);
        if (!canClose) return;
        debug(`-> session/close ${sessionId}`);
        await connection.agent.request(methods.agent.session.close, { sessionId });
      },
      get settings() {
        return entry.settings;
      },
      async setSetting(settingId, value) {
        // Checked here, not only in the UI: the browser is not trusted.
        if (!isSettingChoiceAllowed(entry.settings, settingId, value)) {
          throw new SettingNotAllowedError(`Setting "${settingId}" cannot be set to "${value}"`);
        }
        debug(`-> session/set_config_option ${settingId}=${value}`);
        const response = await connection.agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: settingId,
          value,
        });
        entry.settings = toSessionSettings(response.configOptions);
        return entry.settings;
      },
    };
  };

  return {
    info,
    capabilities,
    pastSessions,
    exited,
    stop,
    async newSession(cwd, handlers) {
      const { sessionId, configOptions } = await connection.agent.request(
        methods.agent.session.new,
        { cwd, mcpServers: [] },
      );
      debug(`<- session/new ${sessionId} configOptions: ${describeConfigOptions(configOptions)}`);
      const entry: SessionEntry = {
        handlers,
        pendingPermissions: new Set(),
        settings: toSessionSettings(configOptions),
      };
      sessions.set(sessionId, entry);
      return sessionOf(sessionId, entry);
    },
    async listSessions() {
      if (!pastSessions.list) return [];
      const found: PastSession[] = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      // Bounded even for an agent that keeps returning a cursor.
      for (let pages = 0; pages < MAX_PAST_SESSION_PAGES; pages++) {
        debug(`-> session/list${cursor ? ` cursor=${cursor}` : ''}`);
        const page = await connection.agent.request(methods.agent.session.list, {
          ...(cursor ? { cursor } : {}),
        });
        for (const session of page.sessions.map(toPastSession)) {
          if (!found.some((s) => s.sessionId === session.sessionId)) found.push(session);
        }
        cursor = page.nextCursor ?? undefined;
        if (!cursor || seen.has(cursor) || page.sessions.length === 0) break;
        if (found.length >= MAX_PAST_SESSIONS) break;
        seen.add(cursor);
      }
      return found
        .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
        .slice(0, MAX_PAST_SESSIONS);
    },
    async loadSession(sessionId, cwd, handlers) {
      // Registered first: the history is replayed before the answer.
      const entry: SessionEntry = { handlers, pendingPermissions: new Set(), settings: [] };
      sessions.set(sessionId, entry);
      debug(`-> session/load ${sessionId}`);
      try {
        const { configOptions } = await connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          mcpServers: [],
        });
        entry.settings = toSessionSettings(configOptions);
      } catch (error) {
        sessions.delete(sessionId);
        throw error;
      }
      return sessionOf(sessionId, entry);
    },
  };
}

/**
 * How an attached file reaches the agent. Copilot CLI (1.0.128) ignores text
 * sent as an embedded resource but reads it in the message, reads a PDF sent
 * as embedded content, and opens other files with its own tools (which may
 * ask for permission) through a link to the server's copy.
 */
export async function attachmentBlock(
  attachment: AgentAttachment,
  accepts: { images: boolean; embeddedContext: boolean },
): Promise<ContentBlock> {
  const uri = pathToFileURL(attachment.path).href;
  const { name, mimeType } = attachment;
  if (attachment.kind === 'text') {
    const content = await readFile(attachment.path, 'utf8');
    const quotedName = name.replaceAll('"', '&quot;');
    return {
      type: 'text',
      text: `<attached_file name="${quotedName}" type="${mimeType}">\n${content}\n</attached_file>`,
    };
  }
  if (attachment.kind === 'pdf' && accepts.embeddedContext) {
    const blob = (await readFile(attachment.path)).toString('base64');
    return { type: 'resource', resource: { uri, mimeType, blob } };
  }
  if (attachment.kind === 'image' && accepts.images) {
    const data = (await readFile(attachment.path)).toString('base64');
    return { type: 'image', mimeType, data };
  }
  return { type: 'resource_link', uri, name, mimeType };
}

function toPastSession(info: SessionInfo): PastSession {
  return {
    sessionId: info.sessionId,
    cwd: info.cwd,
    title: info.title ?? null,
    updatedAt: info.updatedAt ?? null,
  };
}

function describeUpdate(update: SessionUpdate): string {
  const parts: string[] = [update.sessionUpdate];
  if ('messageId' in update && update.messageId) parts.push(`messageId=${update.messageId}`);
  if ('toolCallId' in update) parts.push(`tool=${update.toolCallId}`);
  if ('status' in update && update.status) parts.push(`status=${update.status}`);
  if (update.sessionUpdate === 'usage_update') {
    parts.push(`used=${String(update.used)}/${String(update.size)}`);
    if (update.cost) parts.push(`cost=${String(update.cost.amount)} ${update.cost.currency}`);
  }
  if (
    (update.sessionUpdate === 'agent_message_chunk' ||
      update.sessionUpdate === 'agent_thought_chunk') &&
    update.content.type === 'text'
  ) {
    parts.push(JSON.stringify(update.content.text.slice(0, 80)));
  }
  return parts.join(' ');
}

function describeConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
): string {
  if (!configOptions?.length) return '(none)';
  return configOptions
    .map((option) => {
      const head = `${option.id}[${option.type}, ${option.category ?? 'no category'}]=${JSON.stringify(option.currentValue)}`;
      if (option.type !== 'select') return head;
      const describe = (o: { value: string; name: string; _meta?: unknown }) =>
        `${o.value}:"${o.name}"${o._meta ? ` ${JSON.stringify(o._meta)}` : ''}`;
      const choices = option.options.map((item) =>
        'group' in item
          ? `group ${JSON.stringify(item.name)}{${item.options.map(describe).join(', ')}}`
          : describe(item),
      );
      return `${head} {${choices.join(', ')}}`;
    })
    .join(' | ');
}

function aborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        resolve(null);
      },
      { once: true },
    );
  });
}

function forwardLines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  });
  stream.on('end', () => {
    if (buffer) onLine(buffer);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
