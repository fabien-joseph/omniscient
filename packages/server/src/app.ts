import { existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  CONVERSATION_PARAM,
  MAX_TITLE_LENGTH,
  NOTES_VARIABLE,
  PROTOCOL_VERSION,
  WS_PATH,
  fillTemplate,
  templateTitle,
  templateVariables,
  usesNotes,
  type AccountUsage,
  type ClientMessage,
  type PastSession,
  type ServerMessage,
  type TemplateDraft,
} from '@omniscient/shared';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AgentProcess, AgentSession, SessionHandlers } from './acp/index.js';
import { AccountWatcher } from './account-watcher.js';
import { AgentManager } from './agent-manager.js';
import type { Config } from './config.js';
import { Conversation, type ConversationView } from './conversation.js';
import {
  fetchCopilotAccount,
  fetchCopilotPrices,
  isCopilotCommand,
  withPrices,
  type ModelPrices,
} from './copilot/index.js';
import { expandPath, listDirectories, resolveDirectory } from './directories.js';
import { listFiles, searchFiles } from './files.js';
import { MapWatcher, type MapReport, type MapWatcherOptions } from './knowledge/map-watcher.js';
import { createStaticHandler } from './static-files.js';
import { UploadStore } from './uploads.js';
import {
  TemplateStore,
  createNotesFile,
  defaultNotesDir,
  defaultTemplatesFile,
} from './templates.js';
import { MAX_CLIENT_MESSAGE_BYTES, parseClientMessage } from './ws/client-message.js';
import { isAllowedHost, isAllowedOrigin } from './ws/request-guard.js';

/** Conversations kept in memory; beyond it, the oldest one no tab shows is ended. */
const MAX_CONVERSATIONS = 20;
/** An idle conversation no tab shows sleeps (its agent process stops) after this. */
const SLEEP_AFTER_MS = 10 * 60 * 1000;
/** How often sleepy conversations are looked for. */
const SLEEP_CHECK_MS = 60 * 1000;

export interface App {
  server: Server;
  agents: AgentManager;
  /** Starts listening; resolves with the actual port. */
  listen(): Promise<number>;
  close(): Promise<void>;
}

export interface AppOptions {
  log?: (line: string) => void;
  /** Logs a summary of every ACP message. */
  debug?: boolean;
  /**
   * Loads the model token prices, once, when the server starts listening.
   * Default: read from the Copilot CLI catalog when the agent is Copilot.
   */
  loadModelPrices?: (() => Promise<ModelPrices>) | null;
  /**
   * Reads the account's quotas, at start and after turns.
   * Default: from the Copilot CLI when the agent is Copilot.
   */
  loadAccountUsage?: (() => Promise<AccountUsage | null>) | null;
  /** Wait after a turn ends before reading the account's quotas again (default 10 s). */
  accountAfterTurnMs?: number;
  /** Most conversations kept (default 20); the oldest idle hidden ones are ended. */
  maxConversations?: number;
  /** Folder under which this server keeps uploaded files (default: the user's cache). */
  uploadsParent?: string;
  /** The conversation templates' file (default: `~/.config/omniscient/templates.json`). */
  templatesFile?: string;
  /** Where conversations started from a template keep their notes (default: the user's data). */
  notesDir?: string;
  /** Idle time before a conversation no tab shows sleeps (default 10 min). */
  sleepAfterMs?: number;
  /** How often to look for conversations to put to sleep (default 1 min). */
  sleepCheckMs?: number;
  /** Overrides for the knowledge-base map watcher, or `null` to disable it (tests). */
  mapWatcher?: Partial<
    Pick<MapWatcherOptions, 'check' | 'now' | 'waitMs' | 'intervalMs' | 'env' | 'home'>
  > | null;
}

export function createApp(config: Config, options: AppOptions = {}): App {
  const log =
    options.log ??
    ((line: string) => {
      console.error(line);
    });
  const agents = new AgentManager({
    command: config.agent.command,
    args: config.agent.args,
    cwd: config.cwd,
    knowledgeDir: config.knowledgeDir,
    ...(options.debug
      ? {
          onDebug: (line: string) => {
            log(`[acp] ${line}`);
          },
        }
      : {}),
    onLog: (line) => {
      log(`[agent] ${line}`);
    },
  });
  const serveStatic = createStaticHandler(config.webRoot);
  const uploads = UploadStore.create(options.uploadsParent);
  const templates = new TemplateStore(options.templatesFile ?? defaultTemplatesFile());
  const notesDir = options.notesDir ?? defaultNotesDir();
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });

  const port = () => (server.address() as AddressInfo).port;

  server.on('request', (req, res) => {
    if (!isAllowedHost(req.headers.host, port())) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end('Forbidden host');
      return;
    }
    serveStatic(req, res).catch((error: unknown) => {
      log(`static file error: ${String(error)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (
      path !== WS_PATH ||
      !isAllowedHost(req.headers.host, port()) ||
      !isAllowedOrigin(req.headers.origin, port(), config.extraOrigins)
    ) {
      log(`rejected WebSocket upgrade (path ${path}, origin ${String(req.headers.origin)})`);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      void handleConnection(ws, url.searchParams.get(CONVERSATION_PARAM));
    });
  });

  const conversations = new Map<string, Conversation>();
  let modelPrices: ModelPrices = new Map();
  const loadModelPrices =
    options.loadModelPrices !== undefined
      ? options.loadModelPrices
      : isCopilotCommand(config.agent.command)
        ? () =>
            fetchCopilotPrices({
              command: config.agent.command,
              cwd: config.cwd,
              ...(options.debug
                ? {
                    debug: (line: string) => {
                      log(`[prices] ${line}`);
                    },
                  }
                : {}),
            })
        : null;
  const loadAccountUsage =
    options.loadAccountUsage !== undefined
      ? options.loadAccountUsage
      : isCopilotCommand(config.agent.command)
        ? () =>
            fetchCopilotAccount({
              command: config.agent.command,
              cwd: config.cwd,
              ...(options.debug
                ? {
                    debug: (line: string) => {
                      log(`[account] ${line}`);
                    },
                  }
                : {}),
            })
        : null;
  const account = loadAccountUsage
    ? new AccountWatcher({
        load: loadAccountUsage,
        onUpdate: (usage) => {
          for (const send of listeners) send({ type: 'account_usage', usage });
        },
        watched: () => listeners.size > 0,
        ...(options.accountAfterTurnMs === undefined
          ? {}
          : { afterTurnMs: options.accountAfterTurnMs, minIntervalMs: 0 }),
      })
    : null;
  const resolvedCwd = path.resolve(config.cwd);
  const resolvedKnowledgeDir = path.resolve(config.knowledgeDir);
  const inKnowledgeBase =
    resolvedCwd === resolvedKnowledgeDir && isExistingDirectory(resolvedKnowledgeDir);
  const maps =
    inKnowledgeBase && options.mapWatcher !== null
      ? new MapWatcher({
          baseDir: resolvedKnowledgeDir,
          home: options.mapWatcher?.home ?? homedir(),
          ...(options.mapWatcher?.env !== undefined ? { env: options.mapWatcher.env } : {}),
          log: (line) => {
            log(`[maps] ${line}`);
          },
          onChange: () => {
            broadcastMaps();
          },
          ...(options.mapWatcher?.check !== undefined ? { check: options.mapWatcher.check } : {}),
          ...(options.mapWatcher?.now !== undefined ? { now: options.mapWatcher.now } : {}),
          ...(options.mapWatcher?.waitMs !== undefined
            ? { waitMs: options.mapWatcher.waitMs }
            : {}),
          ...(options.mapWatcher?.intervalMs !== undefined
            ? { intervalMs: options.mapWatcher.intervalMs }
            : {}),
        })
      : null;

  const decorateSettings = (settings: Parameters<typeof withPrices>[0]) =>
    withPrices(settings, modelPrices);

  /**
   * Runs `open` in a new agent process; the process is stopped if it fails.
   * When the process exits on its own (crash), its conversation ends.
   */
  async function inNewAgent(
    conversation: Conversation,
    open: (agent: AgentProcess) => Promise<AgentSession>,
  ): Promise<{ agent: AgentProcess; session: AgentSession }> {
    const agent = await agents.start();
    let session: AgentSession;
    try {
      session = await open(agent);
    } catch (error) {
      void agent.stop();
      throw error;
    }
    void agent.exited.then(({ code, signal }) => {
      // Not when it was stopped to sleep, or ended with its conversation.
      if (conversation.agent !== agent) return;
      endConversation(
        conversation,
        `The agent exited (code ${String(code)}, signal ${String(signal)}). Start a new conversation to restart it.`,
      );
    });
    return { agent, session };
  }

  /** Starts a conversation in its own agent process. */
  async function startConversation(
    cwd: string,
    past?: PastSession,
    template?: { name: string; prompt: string; title: string },
  ): Promise<Conversation> {
    const reload = (handlers: SessionHandlers, sessionId: string, at: string) =>
      inNewAgent(conversation, (agent) => agent.loadSession(sessionId, at, handlers));
    const conversationMaps =
      maps !== null && path.resolve(cwd) === resolvedKnowledgeDir
        ? {
            prepare: (text: string, seen: Set<string>) => maps.prepare(text, seen),
            sent: (report: MapReport) => {
              const project = report.autoUpdate;
              if (project === null) return;
              void startMapUpdate(project).catch((error: unknown) => {
                log(`[maps] automatic update failed for ${project}: ${errorText(error)}`);
              });
            },
            settle: (update: Parameters<MapWatcher['settle']>[0]) => maps.settle(update),
          }
        : undefined;
    const conversation: Conversation = new Conversation(
      decorateSettings,
      uploads,
      reload,
      conversationMaps,
    );
    if (past) conversation.prepareResume(past);
    if (template) conversation.useTemplate(template.name, template.prompt);
    const { agent, session } = await inNewAgent(conversation, (started) =>
      past
        ? started.loadSession(past.sessionId, cwd, conversation.handlers)
        : started.newSession(cwd, conversation.handlers),
    );
    conversation.start(
      session,
      {
        protocolVersion: PROTOCOL_VERSION,
        sessionId: session.id,
        agent: agent.info,
        cwd,
        settings: session.settings,
        capabilities: agent.capabilities,
      },
      agent,
    );
    if (template) conversation.rename(template.title);
    evictDetachedConversations();
    conversations.set(conversation.id, conversation);
    return conversation;
  }

  /** Puts idle conversations no tab shows to sleep: their agent processes stop. */
  const sleepTimer = setInterval(() => {
    const now = Date.now();
    for (const conversation of conversations.values()) {
      if (conversation.canSleep(now, options.sleepAfterMs ?? SLEEP_AFTER_MS)) {
        log(`conversation ${conversation.id} sleeps: its agent process stops`);
        conversation.sleep();
      }
    }
  }, options.sleepCheckMs ?? SLEEP_CHECK_MS);
  sleepTimer.unref();

  function endConversation(conversation: Conversation, reason?: string): void {
    conversations.delete(conversation.id);
    conversation.end(reason);
    broadcastList();
  }

  /**
   * Keeps at most MAX_CONVERSATIONS: ends the least recently active ones that
   * no tab shows and that are idle. A conversation that works in the
   * background or waits for a permission is never ended this way.
   */
  function evictDetachedConversations(): void {
    const detached = [...conversations.values()]
      .filter((conversation) => !conversation.attached && conversation.summary.state === 'idle')
      .sort((a, b) => a.summary.lastActivity - b.summary.lastActivity);
    const max = options.maxConversations ?? MAX_CONVERSATIONS;
    while (conversations.size >= max && detached.length > 0) {
      const oldest = detached.shift();
      if (oldest) endConversation(oldest);
    }
  }

  /** Past sessions being loaded, so that one is never loaded twice. */
  const resuming = new Map<string, Promise<Conversation>>();

  /** Every open tab, to keep its conversation list up to date. */
  const listeners = new Set<(message: ServerMessage) => void>();
  let listScheduled = false;

  function conversationList(): ServerMessage {
    return {
      type: 'conversations',
      items: [...conversations.values()]
        .map((c) => c.summary)
        .sort((a, b) => b.lastActivity - a.lastActivity),
    };
  }

  /** Sends the list to every tab, once per burst of changes. */
  function broadcastList(): void {
    if (listScheduled) return;
    listScheduled = true;
    setImmediate(() => {
      listScheduled = false;
      const list = conversationList();
      for (const send of listeners) send(list);
    });
  }

  let mapsScheduled = false;

  function projectMapsMessage(): ServerMessage | null {
    return maps ? { type: 'project_maps', items: maps.items, checking: maps.checking } : null;
  }

  /** Sends map statuses to every tab, once per burst of changes. */
  function broadcastMaps(): void {
    if (!maps || mapsScheduled) return;
    mapsScheduled = true;
    setImmediate(() => {
      mapsScheduled = false;
      const message = projectMapsMessage();
      if (!message) return;
      for (const send of listeners) send(message);
    });
  }

  function register(conversation: Conversation): void {
    let state = conversation.summary.state;
    conversation.onChange = () => {
      // A turn ended: the account's usage changed.
      const next = conversation.summary.state;
      if (state !== 'idle' && next === 'idle') account?.turnEnded();
      state = next;
      broadcastList();
    };
    broadcastList();
  }

  /**
   * Starts a conversation in the knowledge base to update a project's map from its main branch.
   * Needs no attached tab: automatic background updates and sidebar clicks share this path.
   */
  async function startMapUpdate(project: string): Promise<Conversation> {
    if (!maps) {
      throw new Error('Map updates are only available in the knowledge base');
    }
    const note = await maps.prepareUpdate(project);
    const name = maps.items.find((item) => item.project === project)?.name ?? project;
    const title = `Update the map of ${name}`.slice(0, MAX_TITLE_LENGTH);
    const promptText = `Update the knowledge base map of ${name} from its main branch.`;
    let next: Conversation;
    try {
      next = await startConversation(resolvedKnowledgeDir);
    } catch (error) {
      void maps.settle(note.update);
      throw error;
    }
    next.rename(title);
    register(next);
    next.sendUpdate(promptText, note);
    return next;
  }

  async function handleConnection(ws: WebSocket, requestedId: string | null): Promise<void> {
    const send = (message: ServerMessage) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };
    let conversation: Conversation | null = null;
    let switching = false;
    let closed = false;
    const view: ConversationView = {
      send,
      close: (reason) => {
        // Opened in another tab, closed elsewhere, or its agent exited.
        if (conversation) {
          send({ type: 'conversation_closed', conversationId: conversation.id, reason });
          conversation = null;
        }
      },
      alive: () =>
        new Promise((resolve) => {
          if (ws.readyState !== ws.OPEN) {
            resolve(false);
            return;
          }
          const done = (answer: boolean) => {
            clearTimeout(timer);
            ws.off('pong', onPong);
            ws.off('close', onClose);
            resolve(answer);
          };
          const onPong = () => {
            done(ws.readyState === ws.OPEN);
          };
          const onClose = () => {
            done(false);
          };
          const timer = setTimeout(onClose, ALIVE_TIMEOUT_MS);
          ws.on('pong', onPong);
          ws.on('close', onClose);
          ws.ping();
        }),
    };

    /** `failure`: the message for a failed start (default: a fatal agent error). */
    const show = async (
      start: () => Promise<Conversation>,
      failure?: (message: string) => ServerMessage,
    ) => {
      switching = true;
      const previous = conversation;
      previous?.detach(view);
      conversation = null;
      try {
        const next = await start();
        if (closed) return;
        conversation = next;
        next.attach(view);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (failure) {
          // Back to the conversation shown before, if it still exists.
          if (!closed && previous && conversations.has(previous.id) && !previous.attached) {
            conversation = previous;
            previous.attach(view);
          }
          send(failure(message));
          // Nothing to go back to: the tab has no conversation.
          if (!closed && !conversation) send({ type: 'fatal_error', message });
        } else {
          log(`agent start failed: ${message}`);
          send({ type: 'fatal_error', message });
        }
      } finally {
        switching = false;
      }
    };

    const startAndRegister = async (cwd = config.cwd, past?: PastSession) => {
      const next = await startConversation(cwd, past);
      register(next);
      return next;
    };

    /**
     * The most recently active conversation no other tab shows, or a new one:
     * never take a conversation away from another tab.
     */
    const openLatest = (except?: Conversation) => {
      const latest = [...conversations.values()]
        .filter((c) => c !== except && !c.attached)
        .sort((a, b) => b.summary.lastActivity - a.summary.lastActivity)[0];
      return show(latest ? () => Promise.resolve(latest) : () => startAndRegister());
    };

    /**
     * Shows an empty conversation (no message yet) that no other tab shows,
     * or starts one: empty conversations do not pile up in the list.
     */
    const openEmpty = async (cwd = config.cwd) => {
      const isEmptyIn = (c: Conversation) => c.isEmpty && c.summary.cwd === cwd;
      // Already on an empty conversation in that directory: shown again, so
      // the browser gets an answer.
      if (conversation && isEmptyIn(conversation)) {
        conversation.attach(view);
        return;
      }
      // Leaving an empty conversation for another directory: it is not kept.
      const left = conversation?.isEmpty === true ? conversation : null;
      const empty = [...conversations.values()].find((c) => isEmptyIn(c) && !c.attached);
      // On failure the tab stays on its conversation, and gets the error.
      await show(empty ? () => Promise.resolve(empty) : () => startAndRegister(cwd), (message) => ({
        type: 'request_error',
        message: `Cannot start the agent: ${message}`,
      }));
      if (left && left !== conversation && !left.attached) endConversation(left);
    };

    const newConversation = async (requested: string | undefined) => {
      if (requested === undefined) return openEmpty();
      let cwd: string;
      try {
        cwd = await resolveDirectory(requested, config.cwd);
      } catch (error) {
        send({
          type: 'request_error',
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      await openEmpty(cwd);
    };

    /** Sends the templates to this tab, with what went wrong, if anything. */
    const sendTemplates = async (extra: { error?: string; saved?: string } = {}) => {
      try {
        send({ type: 'templates', items: await templates.list(), ...extra });
      } catch (error) {
        send({ type: 'templates', items: [], error: errorText(error) });
      }
    };

    const saveTemplate = async (draft: TemplateDraft) => {
      try {
        // Checked now rather than when a conversation starts from it.
        if (draft.cwd?.trim()) await resolveDirectory(draft.cwd.trim(), config.cwd);
        const saved = await templates.save(draft);
        await sendTemplates({ saved: saved.id });
      } catch (error) {
        await sendTemplates({ error: errorText(error) });
      }
    };

    const deleteTemplate = async (id: string) => {
      try {
        await templates.delete(id);
        await sendTemplates();
      } catch (error) {
        await sendTemplates({ error: errorText(error) });
      }
    };

    /**
     * Starts a conversation from a template: in its folder, named from its
     * title, with its notes file when its pre-prompt asks for one.
     */
    const newFromTemplate = async (id: string, given: Record<string, string>) => {
      const refuse = (message: string) => {
        send({ type: 'request_error', message });
      };
      let started: { cwd: string; name: string; prompt: string; title: string };
      try {
        const template = await templates.get(id);
        if (!template) {
          refuse('This template no longer exists');
          return;
        }
        const values: Record<string, string> = {};
        for (const name of templateVariables(template)) {
          values[name] = (Object.hasOwn(given, name) ? (given[name] ?? '') : '')
            .replace(/\s+/g, ' ')
            .trim();
        }
        const missing = Object.keys(values).filter((name) => values[name] === '');
        if (missing.length > 0) {
          refuse(`Fill in ${missing.join(', ')}`);
          return;
        }
        const cwd = template.cwd ? await resolveDirectory(template.cwd, config.cwd) : config.cwd;
        const title = templateTitle(template, values).slice(0, MAX_TITLE_LENGTH);
        if (usesNotes(template)) {
          values[NOTES_VARIABLE] = await createNotesFile(notesDir, template.name, title);
        }
        started = {
          cwd,
          name: template.name,
          prompt: fillTemplate(template.prompt, values),
          title,
        };
      } catch (error) {
        refuse(`Cannot start from the template: ${errorText(error)}`);
        return;
      }
      // Leaving an empty conversation: it is not kept (as for a new one).
      const left = conversation?.isEmpty === true ? conversation : null;
      await show(
        async () => {
          const next = await startConversation(started.cwd, undefined, started);
          register(next);
          return next;
        },
        (message) => ({ type: 'request_error', message: `Cannot start the agent: ${message}` }),
      );
      if (left && left !== conversation && !left.attached) endConversation(left);
    };

    /**
     * Starts a conversation in the knowledge base to update a project's map from its main branch.
     */
    const updateMap = async (project: string) => {
      if (!maps) {
        send({
          type: 'request_error',
          message: 'Map updates are only available in the knowledge base',
        });
        return;
      }
      let next: Conversation;
      try {
        next = await startMapUpdate(project);
      } catch (error) {
        send({ type: 'request_error', message: errorText(error) });
        return;
      }
      if (closed) return;
      const left = conversation?.isEmpty === true ? conversation : null;
      await show(() => Promise.resolve(next));
      if (left && left !== conversation && !left.attached) endConversation(left);
    };

    /** Past sessions not open in a conversation. */
    const pastSessions = async (): Promise<PastSession[]> => {
      const all = await agents.withAgent((agent) => agent.listSessions());
      const open = new Set([...conversations.values()].map((c) => c.sessionId));
      return all.filter((p) => !open.has(p.sessionId));
    };

    const sendPastSessions = async () => {
      try {
        // One agent for both questions: a borrowed one, or one started for it.
        const { supported, all } = await agents.withAgent(async (agent) => {
          const can = agent.pastSessions.list && agent.pastSessions.load;
          return { supported: can, all: can ? await agent.listSessions() : [] };
        });
        const open = new Set([...conversations.values()].map((c) => c.sessionId));
        const items = all.filter((p) => !open.has(p.sessionId));
        send({ type: 'past_sessions', supported, items });
      } catch (error) {
        send({
          type: 'request_error',
          message: `Cannot list past sessions: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    };

    const resumeSession = async (sessionId: string) => {
      const open = [...conversations.values()].find((c) => c.sessionId === sessionId);
      if (open) {
        await show(() => Promise.resolve(open));
        return;
      }
      // Registered at once, so that a double click loads the session only once.
      let loading = resuming.get(sessionId);
      if (!loading) {
        loading = pastSessions()
          .then((sessions) => {
            const past = sessions.find((p) => p.sessionId === sessionId);
            if (!past) throw new Error(SESSION_GONE);
            return startAndRegister(past.cwd, past);
          })
          .finally(() => resuming.delete(sessionId));
        resuming.set(sessionId, loading);
      }
      const load = loading;
      await show(
        () => load,
        (message) => ({
          type: 'request_error',
          message: message === SESSION_GONE ? message : `Cannot resume the session: ${message}`,
        }),
      );
    };

    const sendFiles = async (query: string) => {
      const cwd = conversation?.summary.cwd;
      const entries = cwd ? searchFiles(await listFiles(cwd).catch(() => []), query) : [];
      send({ type: 'files', query, entries });
    };

    const sendDirectories = async (request: string, hidden: boolean) => {
      try {
        const dir = await resolveDirectory(request === '' ? '~' : request, config.cwd);
        send({
          type: 'directories',
          request,
          path: dir,
          entries: await listDirectories(dir, hidden),
        });
      } catch (error) {
        send({
          type: 'directories',
          request,
          path: expandPath(request, config.cwd),
          entries: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    /** Files this tab uploaded: those not sent are removed when it goes away. */
    const uploaded = new Set<string>();
    const upload = async (message: Extract<ClientMessage, { type: 'upload_file' }>) => {
      const { uploadId, name, mimeType } = message;
      try {
        const attachment = await uploads.save(
          uploadId,
          name,
          mimeType,
          Buffer.from(message.data, 'base64'),
        );
        if (closed) {
          await uploads.remove([uploadId], true);
          return;
        }
        uploaded.add(uploadId);
        send({ type: 'file_uploaded', uploadId, attachment });
      } catch (error) {
        send({
          type: 'upload_error',
          uploadId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    };

    listeners.add(send);
    ws.on('close', () => {
      closed = true;
      listeners.delete(send);
      void uploads.remove(uploaded, true).catch(() => undefined);
      // The conversation goes on without the tab, ready to be resumed.
      conversation?.detach(view);
    });
    ws.on('message', (data, isBinary) => {
      const raw = isBinary ? null : rawDataToString(data);
      const message = raw === null ? null : parseClientMessage(raw);
      // A refused prompt is answered as such: the browser gives the draft back.
      const refuse = (text: string, prompt: boolean) => {
        send(
          prompt
            ? { type: 'prompt_refused', message: text }
            : { type: 'request_error', message: text },
        );
      };
      if (!message) {
        refuse('Invalid message', raw !== null && looksLikePrompt(raw));
      } else if (
        switching &&
        message.type !== 'list_directories' &&
        message.type !== 'list_past_sessions' &&
        message.type !== 'rename_conversation' &&
        message.type !== 'search_files' &&
        message.type !== 'upload_file' &&
        message.type !== 'discard_upload' &&
        message.type !== 'refresh_maps'
      ) {
        refuse('The session is not ready yet', message.type === 'prompt');
      } else if (message.type === 'refresh_maps') {
        void maps?.refresh();
      } else if (message.type === 'update_map') {
        void updateMap(message.project);
      } else if (message.type === 'upload_file') {
        void upload(message);
      } else if (message.type === 'discard_upload') {
        if (uploaded.delete(message.uploadId)) {
          void uploads.remove([message.uploadId], true).catch(() => undefined);
        }
      } else if (message.type === 'search_files') {
        void sendFiles(message.query);
      } else if (message.type === 'list_past_sessions') {
        void sendPastSessions();
      } else if (message.type === 'resume_session') {
        void resumeSession(message.sessionId);
      } else if (message.type === 'list_directories') {
        void sendDirectories(message.path, message.hidden === true);
      } else if (message.type === 'new_conversation') {
        void newConversation(message.cwd);
      } else if (message.type === 'new_from_template') {
        void newFromTemplate(message.templateId, message.values);
      } else if (message.type === 'list_templates') {
        void sendTemplates();
      } else if (message.type === 'save_template') {
        void saveTemplate(message.template);
      } else if (message.type === 'delete_template') {
        void deleteTemplate(message.templateId);
      } else if (message.type === 'open_conversation') {
        const target = conversations.get(message.conversationId);
        if (!target) {
          send({ type: 'request_error', message: 'This conversation no longer exists' });
        } else if (target !== conversation) {
          void show(() => Promise.resolve(target));
        }
      } else if (message.type === 'rename_conversation') {
        conversations.get(message.conversationId)?.rename(message.title);
      } else if (message.type === 'close_conversation') {
        const target = conversations.get(message.conversationId);
        if (!target) return;
        const wasShown = target === conversation;
        if (wasShown) {
          conversation?.detach(view);
          conversation = null;
        }
        endConversation(target);
        if (wasShown) void openLatest(target);
      } else if (!conversation) {
        refuse('No conversation is open', message.type === 'prompt');
      } else {
        conversation.handle(message);
      }
    });

    send(conversationList());
    const initialMaps = projectMapsMessage();
    if (initialMaps) send(initialMaps);
    if (account?.latest) send({ type: 'account_usage', usage: account.latest });
    const existing = requestedId === null ? undefined : conversations.get(requestedId);
    // Not taken from a tab that still shows it (a duplicated tab asks for the
    // same one); a reloaded page's old connection is closed or dead.
    if (existing && !(await existing.shownInLiveTab())) {
      await show(() => Promise.resolve(existing));
    } else {
      await openEmpty();
    }
  }

  return {
    server,
    agents,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          resolve(port());
          void uploads.pruneStale().catch(() => undefined);
          account?.start();
          maps?.start();
          loadModelPrices?.()
            .then((prices) => {
              modelPrices = prices;
              if (prices.size > 0) {
                for (const conversation of conversations.values()) conversation.refreshSettings();
              }
            })
            .catch(() => undefined);
        });
      }),
    close: async () => {
      clearInterval(sleepTimer);
      account?.stop();
      maps?.stop();
      for (const conversation of conversations.values()) conversation.end();
      conversations.clear();
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      await agents.stop();
      await uploads.close().catch(() => undefined);
    },
  };
}

/** How long a tab has to answer a ping before its conversation is taken. */
const ALIVE_TIMEOUT_MS = 1000;
const SESSION_GONE = 'This session no longer exists';

function rawDataToString(data: WebSocket.RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

function isExistingDirectory(dir: string): boolean {
  try {
    return existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** An invalid message that was meant as a prompt (e.g. too many images). */
function looksLikePrompt(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    return (
      typeof value === 'object' && value !== null && 'type' in value && value.type === 'prompt'
    );
  } catch {
    return false;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
