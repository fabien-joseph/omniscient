/**
 * Agent vocabulary shared by the server and the web UI.
 * Independent from ACP: the server's ACP adapter maps protocol types to these.
 */

export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export type ToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';

export type ToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type ToolCallContent =
  | { type: 'text'; text: string }
  | { type: 'diff'; path: string; oldText: string | null; newText: string };

export interface ToolCall {
  id: string;
  title: string;
  kind: ToolKind;
  status: ToolCallStatus;
  content: ToolCallContent[];
  locations: string[];
  /** For a shell command (`execute`): the command line, when the agent gives it. */
  command?: string;
  /** The sub-agent that made this call; absent for the main agent. */
  agentId?: string;
  /**
   * The sub-agent this call started, when the agent says so in its output
   * (Copilot's `task` tool starts one in the background).
   */
  startedAgentId?: string;
}

/** Partial update of a tool call: only `id` is guaranteed. */
export type ToolCallPatch = Partial<Omit<ToolCall, 'id'>> & { id: string };

export type PermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface PermissionOption {
  id: string;
  label: string;
  kind: PermissionOptionKind;
}

export interface PermissionRequest {
  /** The tool call needing approval; fields not sent by the agent are absent. */
  toolCall: ToolCallPatch;
  options: PermissionOption[];
  /**
   * For a shell command: the programs it runs (e.g. `["git", "grep"]`), when
   * the agent says. With Copilot CLI, "Always allow" covers these programs.
   */
  commands?: string[];
}

/** Something the user allowed for the rest of the session ("Always allow"). */
export interface SessionGrant {
  /** What it covers: the programs of a shell command, or the request's title. */
  label: string;
  kind?: ToolKind;
  /** When it was granted (ms since epoch). */
  at: number;
}

/** `null` means the request was dismissed without choosing an option. */
export type PermissionDecision = { optionId: string } | null;

/** What a session setting controls. Only these categories are exposed to the UI. */
/** `context_size`: how much context the model gets (e.g. Copilot's 100K / 936K tiers). */
export type SettingCategory = 'mode' | 'model' | 'thought_level' | 'context_size';

/** Token prices in AI credits per million tokens. */
export interface TokenPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface SettingOption {
  value: string;
  name: string;
  description?: string;
  /**
   * Relative cost reported by the agent, as it gives it (Copilot: premium
   * request multiplier such as "1x" or "0.33x"). Absent when unknown.
   */
  cost?: string;
  /** Token prices, when the agent publishes them (Copilot, outside ACP). */
  pricing?: TokenPricing;
  /**
   * The option lets the agent act without asking (e.g. Copilot's Autopilot).
   * It is never offered; it only appears when the agent is already using it.
   */
  unsafe?: true;
}

/** A session setting the user can change, such as the model. */
export interface SessionSetting {
  id: string;
  name: string;
  category: SettingCategory;
  currentValue: string;
  options: SettingOption[];
}

/** How much of the model's context window the conversation uses. */
export interface Usage {
  /** Tokens currently in the context. */
  usedTokens: number;
  /** Size of the context window, in tokens. */
  contextSize: number;
  /** Cumulative cost of the session, when the agent reports it. */
  cost?: { amount: number; currency: string };
}

/** Image types every multimodal agent is expected to accept. */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageMimeType = (typeof IMAGE_MIME_TYPES)[number];

/** Largest image accepted, in bytes (decoded). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Most images in one message. */
export const MAX_IMAGES_PER_PROMPT = 5;
/** Longest conversation title. */
export const MAX_TITLE_LENGTH = 100;
/** Most files mentioned in one message. */
export const MAX_FILES_PER_PROMPT = 20;

/** Largest file attached to a message (images pasted as images: see MAX_IMAGE_BYTES). */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_PROMPT = 10;

/**
 * How the agent gets an attached file: its text in the message (`text`), its
 * content (`pdf`, `image`), or a link to a copy on disk that it opens with
 * its own tools (`file`, e.g. .docx or .zip). Decided by the server from the
 * file's content.
 */
export type AttachmentKind = 'text' | 'pdf' | 'image' | 'file';

/** A file uploaded to the server, then attached to a message. */
export interface FileAttachment {
  /** The upload id. */
  id: string;
  name: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  kind: AttachmentKind;
}

/** An image attached to a message, base64-encoded (no `data:` prefix). */
export interface ImageAttachment {
  mimeType: ImageMimeType;
  data: string;
}

/** A conversation, as listed in the sidebar. */
export interface ConversationSummary {
  id: string;
  /** Start of the first message, or null before any. */
  title: string | null;
  /** Working directory of the conversation. */
  cwd: string;
  /** Name of the template it was started from, if any. */
  template?: string;
  /** Epoch milliseconds. */
  createdAt: number;
  lastActivity: number;
  /** `waiting_permission`: a permission request awaits an answer. */
  state: 'idle' | 'working' | 'waiting_permission';
}

/** A command the agent understands when a message starts with `/name`. */
export interface SlashCommand {
  name: string;
  description: string;
  /** What to type after the name, when the command takes input. */
  hint?: string;
}

/** One step of the agent's plan (its to-do list). */
export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
}

export type AgentEvent =
  /**
   * Chunks sharing a `messageId` belong to the same message; a new id starts a
   * new one. `agentId`: the sub-agent that wrote it (absent: the main agent).
   * Sub-agents run in parallel, so their chunks arrive interleaved.
   */
  | { type: 'message_chunk'; text: string; messageId?: string; agentId?: string }
  | { type: 'thought_chunk'; text: string; messageId?: string; agentId?: string }
  | { type: 'tool_call'; toolCall: ToolCall }
  | { type: 'tool_call_update'; toolCall: ToolCallPatch }
  /** The agent changed its settings (the full list replaces the previous one). */
  | { type: 'settings_update'; settings: SessionSetting[] }
  | { type: 'usage_update'; usage: Usage }
  /** The agent's plan; each update replaces the whole list. */
  | { type: 'plan'; entries: PlanEntry[] }
  /** The commands the agent offers; each update replaces the whole list. */
  | { type: 'commands_update'; commands: SlashCommand[] }
  /** Part of a past user message, replayed when a past session is loaded. */
  | { type: 'user_message_chunk'; text?: string; image?: ImageAttachment };

/** A session the agent kept, which can be resumed. */
export interface PastSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  /** ISO 8601, or null if the agent does not say. */
  updatedAt: string | null;
}

/**
 * One quota of the user's account (Copilot: chat, completions, premium
 * requests), for the whole account, not one conversation.
 */
export interface AccountQuota {
  /** As the agent names it (Copilot: `chat`, `completions`, `premium_interactions`). */
  id: string;
  unlimited: boolean;
  /** What the plan includes for the period (0 when unlimited). */
  entitlement: number;
  used: number;
  /** 0 to 100. */
  remainingPercent: number;
  /** Used beyond the entitlement, when the plan allows it. */
  overage: number;
  /** When the quota starts again (ISO date), if known. */
  resetDate?: string;
}

/** The account's usage across every conversation and tool, as the agent's provider reports it. */
export interface AccountUsage {
  /** Who is signed in, if known. */
  login?: string;
  quotas: AccountQuota[];
  /** Epoch milliseconds. */
  updatedAt: number;
}

/** Freshness status of a project map in the knowledge base. */
export interface ProjectMapStatus {
  project: string;
  /** First alias from front matter, else the project id. */
  name: string;
  state: 'current' | 'stale' | 'unknown';
  reasons: string[];
  ref?: string;
  /** The sheet's commit. */
  commitRead?: string;
  changedFiles: number;
  fetched: boolean;
  updating: boolean;
  /** Why a click cannot update it now, e.g. uncommitted changes. */
  blocked?: string;
}
