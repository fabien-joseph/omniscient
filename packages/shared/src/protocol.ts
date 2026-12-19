/**
 * WebSocket protocol between the browser and the server, at path `/ws`.
 * Messages are JSON objects discriminated by `type`.
 *
 * A conversation (one agent session) outlives the WebSocket: the browser
 * reconnects with `/ws?conversation=<id>` to resume it, for example after a
 * page reload. The server then sends `session_ready` followed by the
 * conversation's history, as the same messages that were sent live.
 */
import type {
  AccountUsage,
  AgentEvent,
  ConversationSummary,
  FileAttachment,
  ImageAttachment,
  PastSession,
  PermissionRequest,
  ProjectMapStatus,
  SessionGrant,
  SessionSetting,
  StopReason,
} from './domain.js';
import type { ConversationTemplate, TemplateDraft } from './templates.js';
import type { QuestionAnswer, QuestionRequest } from './questions.js';

export const PROTOCOL_VERSION = 1;

export const WS_PATH = '/ws';

/** Query parameter of the WebSocket URL naming the conversation to resume. */
export const CONVERSATION_PARAM = 'conversation';

/** Messages sent by the browser. */
export type ClientMessage =
  /** `text` may be empty when images are attached. */
  /**
   * `files`: paths relative to the conversation's directory, mentioned with
   * `@` in the text; the agent gets a link to each.
   */
  /** `attachments`: ids of files uploaded with `upload_file` (answered with `file_uploaded`). */
  | {
      type: 'prompt';
      text: string;
      images?: ImageAttachment[];
      files?: string[];
      attachments?: string[];
    }
  /**
   * Uploads a file to attach to a message: `uploadId` is a UUID chosen by the
   * browser, `data` the content in base64. Answered with `file_uploaded` or
   * `upload_error`. Files are uploaded one by one, as soon as they are added.
   */
  | { type: 'upload_file'; uploadId: string; name: string; mimeType: string; data: string }
  /** Forgets an upload that will not be sent (removed from the message). */
  | { type: 'discard_upload'; uploadId: string }
  /** Searches the conversation's files, for `@` mentions (answer: `files`). */
  | { type: 'search_files'; query: string }
  | { type: 'cancel' }
  /** `optionId: null` dismisses the request (treated as a refusal by the agent). */
  | { type: 'permission_response'; requestId: string; optionId: string | null }
  /** Answers a question of the agent (`question_request`); checked against its fields. */
  | { type: 'question_response'; requestId: string; answer: QuestionAnswer }
  /** Changes a session setting; answered with a `settings_update` event or `setting_error`. */
  | { type: 'set_setting'; settingId: string; value: string }
  /**
   * Starts a new conversation and shows it; the current one goes on in the
   * background. `cwd`: its working directory (absolute or `~/…`; default: the
   * server's).
   */
  | { type: 'new_conversation'; cwd?: string }
  /**
   * Starts a new conversation from a template and shows it: in the template's
   * folder, named from its title, its pre-prompt sent in front of the first
   * message. `values`: one for each of its variables (`templateVariables`).
   */
  | { type: 'new_from_template'; templateId: string; values: Record<string, string> }
  /** Asks for the saved templates (answer: `templates`). */
  | { type: 'list_templates' }
  /** Creates a template (no `id`) or changes one; answered with `templates`. */
  | { type: 'save_template'; template: TemplateDraft }
  /** Deletes a template; answered with `templates`. */
  | { type: 'delete_template'; templateId: string }
  /**
   * Renames a conversation; an empty title goes back to the automatic one
   * (the start of the first message).
   */
  | { type: 'rename_conversation'; conversationId: string; title: string }
  /** Asks for the agent's past sessions (answer: `past_sessions`). */
  | { type: 'list_past_sessions' }
  /** Loads a past session into a new conversation and shows it. */
  | { type: 'resume_session'; sessionId: string }
  /** Lists the subdirectories of `path` (absolute or `~/…`), for the folder picker. */
  | { type: 'list_directories'; path: string; hidden?: boolean }
  /** Shows another conversation; the current one goes on in the background. */
  | { type: 'open_conversation'; conversationId: string }
  /**
   * Ends a conversation (cancels its turn, refuses its pending permissions).
   * Closing the one shown opens the most recent other one, or a new one.
   */
  | { type: 'close_conversation'; conversationId: string }
  /** Checks the freshness of every project map in the knowledge base again now. */
  | { type: 'refresh_maps' }
  /** Starts and shows a conversation that updates the named project's map from its main branch. */
  | { type: 'update_map'; project: string };

/** Messages sent by the server. */
export type ServerMessage =
  | {
      type: 'session_ready';
      protocolVersion: number;
      /** Pass it back as the `conversation` query parameter to resume this conversation. */
      conversationId: string;
      sessionId: string;
      agent: { name: string; version: string } | null;
      cwd: string;
      settings: SessionSetting[];
      /** What the agent accepts in a message besides text. */
      capabilities: { images: boolean };
    }
  /** The user's message, echoed so that every view of the conversation shows it. */
  | {
      type: 'user_prompt';
      text: string;
      images?: ImageAttachment[];
      files?: string[];
      attachments?: FileAttachment[];
    }
  /** Answer to `upload_file`: the file is ready to be attached. */
  | { type: 'file_uploaded'; uploadId: string; attachment: FileAttachment }
  /** Answer to `upload_file`: the file was refused (too large, unreadable…). */
  | { type: 'upload_error'; uploadId: string; message: string }
  /**
   * What the user allowed with "Always allow" in this conversation (the
   * whole list each time). Grants made before a session was resumed are not
   * known.
   */
  | { type: 'grants'; items: SessionGrant[] }
  /**
   * A request could not be done (invalid message, missing file, unknown
   * conversation…). Unlike `turn_error`, a running turn goes on.
   */
  | { type: 'request_error'; message: string }
  /**
   * A `prompt` was not sent to the agent: refused (`message` says why), or
   * dropped silently because Stop was clicked before it went out. Answers
   * prompts in the order sent, like `user_prompt` does for the taken ones.
   */
  | { type: 'prompt_refused'; message?: string }
  /** Answer to `search_files`: relative paths, best match first. */
  | { type: 'files'; query: string; entries: string[] }
  | { type: 'agent_event'; event: AgentEvent }
  | { type: 'permission_request'; requestId: string; request: PermissionRequest }
  /** The user answered this request (`optionId: null`: dismissed). */
  | { type: 'permission_answered'; requestId: string; optionId: string | null }
  /** The agent no longer waits for this request (turn cancelled, agent gone…). */
  | { type: 'permission_dismissed'; requestId: string }
  /** The agent asks the user something, as a form; waits until answered (or the turn stops). */
  | { type: 'question_request'; requestId: string; request: QuestionRequest }
  /** A question was answered (in this tab or another). */
  | { type: 'question_answered'; requestId: string; answer: QuestionAnswer }
  /**
   * `/clear` started a fresh agent session in this conversation: the agent
   * remembers nothing of the earlier messages, and the page drops them. Sent
   * after a new `session_ready`, and kept as the first entry of the history.
   */
  | { type: 'context_cleared'; at: number }
  /** A question will not be answered any more (Stop, redirect, the agent gave up). */
  | { type: 'question_dismissed'; requestId: string }
  | { type: 'turn_end'; stopReason: StopReason }
  /** A `set_setting` request failed; the settings are unchanged. */
  | { type: 'setting_error'; message: string }
  /** The current turn failed; the session can still be used. */
  | { type: 'turn_error'; message: string }
  /** The session is unusable (agent failed to start). */
  | { type: 'fatal_error'; message: string }
  /**
   * Answer to `list_past_sessions`: the sessions not open in a conversation,
   * most recent first. `supported` is false if the agent cannot list them.
   */
  | { type: 'past_sessions'; supported: boolean; items: PastSession[] }
  /** Answer to `list_directories`: `path` resolved, or `error`. */
  | { type: 'directories'; request: string; path: string; entries: string[]; error?: string }
  /**
   * The account's quotas (Copilot only): sent on connection when known, and
   * whenever they are read again (after turns, and every few minutes).
   */
  | { type: 'account_usage'; usage: AccountUsage }
  /** Every conversation, most recent activity first; sent on connection and on every change. */
  | { type: 'conversations'; items: ConversationSummary[] }
  /**
   * The saved templates. `error`: why they could not be read or saved (the
   * file is left as it is); `saved`: the id of the template just saved.
   */
  | { type: 'templates'; items: ConversationTemplate[]; error?: string; saved?: string }
  /**
   * The conversation shown is no longer shown here: opened in another tab,
   * closed elsewhere, or its agent exited. Open or start another one.
   */
  | { type: 'conversation_closed'; conversationId: string; reason: string }
  /**
   * The knowledge base's project maps and their freshness; sent on connection
   * when known and on every change.
   */
  | { type: 'project_maps'; items: ProjectMapStatus[]; checking: boolean };
