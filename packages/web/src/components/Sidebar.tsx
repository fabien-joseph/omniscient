import type { AccountUsage as AccountUsageData, ConversationSummary } from '@omniscient/shared';
import type { PastSessions, ProjectMapsState } from '../chat/state.ts';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useResizableWidth, type WidthLimits } from '../chat/useResizableWidth.ts';
import { MAX_TITLE_LENGTH } from '@omniscient/shared';
import { formatRelativeTime, MINUTE } from '../format.ts';
import {
  ChevronIcon,
  CloseIcon,
  DownloadIcon,
  PlusIcon,
  PenIcon,
  PencilIcon,
  SidebarIcon,
} from './icons.tsx';
import { ResizeHandle } from './ResizeHandle.tsx';
import { AccountUsage } from './AccountUsage.tsx';
import { ProjectMaps } from './ProjectMaps.tsx';
import { ThemeToggle } from './ThemeToggle.tsx';
import { OmniLogo } from './OmniLogo.tsx';
import { Tooltip } from './Tooltip.tsx';

const SIDEBAR_STORAGE_KEY = 'omniscient.sidebar';
const HISTORY_STORAGE_KEY = 'omniscient.history-open';
const WIDE_QUERY = '(min-width: 900px)';
const SIDEBAR_WIDTH: WidthLimits = {
  storageKey: 'omniscient.sidebar-width',
  initial: 260,
  min: 200,
  max: 480,
};

function isWide(): boolean {
  return typeof window.matchMedia === 'function' ? window.matchMedia(WIDE_QUERY).matches : true;
}

function readInitialOpen(): boolean {
  try {
    const stored = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    if (stored === 'open') return true;
    if (stored === 'closed') return false;
  } catch {
    // storage unavailable: use the default
  }
  return isWide();
}

function storeOpen(open: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, open ? 'open' : 'closed');
  } catch {
    // the choice just won't be remembered
  }
}

function readHistoryOpen(): boolean {
  try {
    return localStorage.getItem(HISTORY_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function storeHistoryOpen(value: boolean): void {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, String(value));
  } catch {
    // the choice just won't be remembered
  }
}

function folderName(cwd: string): string {
  const trimmed = cwd.replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || '/';
}

interface SidebarProps {
  conversations: ConversationSummary[];
  currentId: string | null;
  disabled?: boolean;
  onNew: () => void;
  /** Opens the other ways to start one: in a folder, from a template. */
  onNewMore: () => void;
  onOpen: (id: string) => void;
  onClose: (id: string) => void;
  /** An empty title goes back to the automatic one. */
  onRename: (id: string, title: string) => void;
  /** Exports the shown conversation (only it is available to the client). */
  onExport?: () => void;
  /** Latest answer to `list_past_sessions`; null before the first one. */
  pastSessions: PastSessions | null;
  /** Counts `turn_error`s: a resume that fails ends its spinner. */
  turnErrorCount: number;
  onListPast: () => void;
  onResume: (sessionId: string) => void;
  /** The account's quotas (Copilot), shown at the bottom; null when unknown. */
  account?: AccountUsageData | null;
  /** The knowledge base's project maps and their freshness; null when unknown. */
  projectMaps?: ProjectMapsState | null;
  /** No update can start: the server refuses one while a conversation is starting. */
  mapsDisabled?: boolean;
  onRefreshMaps?: () => void;
  onUpdateMap?: (project: string) => void;
}

export function Sidebar({
  conversations,
  currentId,
  disabled = false,
  onNew,
  onNewMore,
  onOpen,
  onClose,
  onRename,
  onExport,
  pastSessions,
  turnErrorCount,
  onListPast,
  onResume,
  account = null,
  projectMaps = null,
  mapsDisabled = false,
  onRefreshMaps,
  onUpdateMap,
}: SidebarProps) {
  const [open, setOpenState] = useState(readInitialOpen);
  // The logo moves while an agent works, in any conversation.
  const anyWorking = conversations.some((c) => c.state === 'working');
  const [width, setWidth] = useResizableWidth(SIDEBAR_WIDTH);
  const [now, setNow] = useState(() => Date.now());
  const [historyOpen, setHistoryOpenState] = useState(readHistoryOpen);
  const [filter, setFilter] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  // The row being resumed shows a spinner until the next conversation (or error) shows up.
  const [resuming, setResuming] = useState<{
    id: string;
    shown: string | null;
    errors: number;
  } | null>(null);
  const setHistoryOpen = (value: boolean) => {
    setHistoryOpenState(value);
    storeHistoryOpen(value);
  };
  if (resuming && (resuming.shown !== currentId || resuming.errors !== turnErrorCount)) {
    setResuming(null);
  }
  // Refresh when expanded and whenever a conversation is opened or closed
  // (not on every activity: each refresh asks the agent).
  const openIds = conversations
    .map((c) => c.id)
    .sort()
    .join(' ');
  useEffect(() => {
    if (historyOpen) onListPast();
  }, [historyOpen, openIds, onListPast]);
  const setOpen = (value: boolean) => {
    setOpenState(value);
    storeOpen(value);
  };
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, MINUTE);
    return () => {
      clearInterval(timer);
    };
  }, []);
  // Narrow screens: the open sidebar is an overlay, so choosing something closes it.
  const closeIfOverlay = () => {
    if (!isWide()) setOpen(false);
  };

  const requestClose = (conversation: ConversationSummary) => {
    if (
      conversation.state !== 'idle' &&
      !window.confirm('Close this conversation? Its current turn will be stopped.')
    ) {
      return;
    }
    onClose(conversation.id);
  };

  return (
    <>
      {open ? null : (
        <div className="sidebar-reveal">
          <Tooltip content="Show sidebar">
            <button
              type="button"
              className="icon-btn"
              aria-label="Show sidebar"
              data-testid="show-sidebar"
              onClick={() => {
                setOpen(true);
              }}
            >
              <SidebarIcon size={16} />
            </button>
          </Tooltip>
        </div>
      )}
      <div
        className="sidebar-backdrop"
        data-open={open}
        data-testid="sidebar-backdrop"
        onClick={() => {
          setOpen(false);
        }}
      />
      <nav
        className="sidebar"
        aria-label="Conversations"
        data-open={open}
        data-testid="sidebar"
        inert={!open}
        style={{ '--sidebar-width': `${String(width)}px` } as CSSProperties}
      >
        <div className="sidebar-inner">
          <div className="sidebar-brand" data-testid="brand">
            <OmniLogo size={26} animated={anyWorking} />
            <span className="sidebar-brand-name">Omniscient</span>
          </div>
          <div className="sidebar-top">
            <button
              type="button"
              className="sidebar-new"
              data-testid="sidebar-new-conversation"
              disabled={disabled}
              onClick={() => {
                onNew();
                closeIfOverlay();
              }}
            >
              <PenIcon size={14} />
              <span>New conversation</span>
            </button>
            <Tooltip content="Start in a folder or from a template…">
              <button
                type="button"
                className="icon-btn"
                aria-label="Start in a folder or from a template…"
                aria-haspopup="dialog"
                data-testid="new-more"
                disabled={disabled}
                onClick={() => {
                  onNewMore();
                  closeIfOverlay();
                }}
              >
                <PlusIcon size={16} />
              </button>
            </Tooltip>
            <Tooltip content="Hide sidebar">
              <button
                type="button"
                className="icon-btn"
                aria-label="Hide sidebar"
                data-testid="hide-sidebar"
                onClick={() => {
                  setOpen(false);
                }}
              >
                <SidebarIcon size={16} />
              </button>
            </Tooltip>
          </div>
          <div className="sidebar-scroll">
            <ul className="conv-list">
              {conversations.map((conversation) => {
                const current = conversation.id === currentId;
                const editing = conversation.id === editingId;
                return (
                  <li key={conversation.id} className="conv-row" data-current={current}>
                    {editing ? (
                      <div className="conv-item editing" data-testid="conversation-item">
                        <span className="conv-text">
                          <TitleInput
                            initial={conversation.title ?? ''}
                            onDone={(value) => {
                              setEditingId(null);
                              if (value !== null && value !== (conversation.title ?? '')) {
                                onRename(conversation.id, value);
                              }
                            }}
                          />
                          <span className="conv-time">
                            {conversation.template !== undefined ? (
                              <>
                                <span className="conv-template" data-testid="conversation-template">
                                  {conversation.template}
                                </span>
                                {' · '}
                              </>
                            ) : null}
                            <Tooltip content={conversation.cwd}>
                              <span className="conv-folder" data-testid="conversation-folder">
                                {folderName(conversation.cwd)}
                              </span>
                            </Tooltip>
                            {' · '}
                            {formatRelativeTime(conversation.lastActivity, now)}
                          </span>
                        </span>
                        {conversation.state === 'working' ? (
                          <span
                            className="conv-spinner"
                            data-testid="conversation-working"
                            role="img"
                            aria-label="Working"
                          />
                        ) : conversation.state === 'waiting_permission' ? (
                          <Tooltip content="Waiting for you">
                            <span
                              className="conv-waiting"
                              data-testid="conversation-waiting"
                              role="img"
                              aria-label="Waiting for you"
                            />
                          </Tooltip>
                        ) : null}
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="conv-item"
                        data-testid="conversation-item"
                        aria-current={current ? 'true' : undefined}
                        onClick={() => {
                          if (current) return;
                          onOpen(conversation.id);
                          closeIfOverlay();
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'F2' && e.target === e.currentTarget) {
                            e.preventDefault();
                            setEditingId(conversation.id);
                          }
                        }}
                      >
                        <span className="conv-text">
                          <ConversationTitle
                            title={conversation.title}
                            onEdit={() => {
                              // Narrow screens: the first click already opened the
                              // conversation and closed the overlay; renaming there
                              // goes through the pencil action or F2.
                              if (!current && !isWide()) return;
                              setEditingId(conversation.id);
                            }}
                          />
                          <span className="conv-time">
                            {conversation.template !== undefined ? (
                              <>
                                <span className="conv-template" data-testid="conversation-template">
                                  {conversation.template}
                                </span>
                                {' · '}
                              </>
                            ) : null}
                            <Tooltip content={conversation.cwd}>
                              <span className="conv-folder" data-testid="conversation-folder">
                                {folderName(conversation.cwd)}
                              </span>
                            </Tooltip>
                            {' · '}
                            {formatRelativeTime(conversation.lastActivity, now)}
                          </span>
                        </span>
                        {conversation.state === 'working' ? (
                          <span
                            className="conv-spinner"
                            data-testid="conversation-working"
                            role="img"
                            aria-label="Working"
                          />
                        ) : conversation.state === 'waiting_permission' ? (
                          <Tooltip content="Waiting for you">
                            <span
                              className="conv-waiting"
                              data-testid="conversation-waiting"
                              role="img"
                              aria-label="Waiting for you"
                            />
                          </Tooltip>
                        ) : null}
                      </button>
                    )}
                    {editing ? null : (
                      <Tooltip content="Rename">
                        <button
                          type="button"
                          className="icon-btn conv-action conv-rename"
                          aria-label="Rename conversation"
                          data-testid="rename-conversation"
                          onClick={() => {
                            setEditingId(conversation.id);
                          }}
                        >
                          <PencilIcon size={14} />
                        </button>
                      </Tooltip>
                    )}
                    {current && onExport && !editing ? (
                      <Tooltip content="Export as Markdown">
                        <button
                          type="button"
                          className="icon-btn conv-action conv-export"
                          aria-label="Export as Markdown"
                          data-testid="export-conversation"
                          onClick={onExport}
                        >
                          <DownloadIcon size={14} />
                        </button>
                      </Tooltip>
                    ) : null}
                    {editing ? null : (
                      <button
                        type="button"
                        className="icon-btn conv-action conv-close"
                        aria-label="Close conversation"
                        data-testid="close-conversation"
                        onClick={() => {
                          requestClose(conversation);
                        }}
                      >
                        <CloseIcon size={14} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {pastSessions?.supported === false ? null : (
              <section className="history" aria-label="History">
                <button
                  type="button"
                  className="history-toggle"
                  data-testid="history-toggle"
                  aria-expanded={historyOpen}
                  onClick={() => {
                    setHistoryOpen(!historyOpen);
                  }}
                >
                  <ChevronIcon size={12} />
                  <span>History</span>
                </button>
                {historyOpen ? (
                  <HistoryList
                    pastSessions={pastSessions}
                    filter={filter}
                    onFilter={setFilter}
                    now={now}
                    resumingId={resuming?.id ?? null}
                    onResume={(id) => {
                      setResuming({ id, shown: currentId, errors: turnErrorCount });
                      onResume(id);
                      closeIfOverlay();
                    }}
                  />
                ) : null}
              </section>
            )}
          </div>
          <ProjectMaps
            maps={projectMaps}
            disabled={disabled || mapsDisabled}
            onRefresh={onRefreshMaps}
            onUpdate={(project) => {
              onUpdateMap?.(project);
              closeIfOverlay();
            }}
          />
          <div className="sidebar-bottom">
            {account ? <AccountUsage usage={account} /> : null}
            <ThemeToggle />
          </div>
        </div>
        {open ? (
          <ResizeHandle
            label="Resize the conversations sidebar"
            size={width}
            limits={SIDEBAR_WIDTH}
            edge="right"
            onChange={setWidth}
          />
        ) : null}
      </nav>
    </>
  );
}

/** The title, with its full text in a tooltip once the row has cut it short. */
function ConversationTitle({ title, onEdit }: { title: string | null; onEdit: () => void }) {
  const [truncated, setTruncated] = useState(false);
  return (
    <Tooltip content={truncated ? title : null}>
      <span
        className={title === null ? 'conv-title untitled' : 'conv-title'}
        data-testid="conversation-title"
        onMouseEnter={(e) => {
          const el = e.currentTarget;
          setTruncated(el.scrollWidth > el.clientWidth);
        }}
        onDoubleClick={onEdit}
      >
        {title ?? 'New conversation'}
      </span>
    </Tooltip>
  );
}

interface TitleInputProps {
  initial: string;
  /** `null` when cancelled. Called once. */
  onDone: (value: string | null) => void;
}

function TitleInput({ initial, onDone }: TitleInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useLayoutEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finish = (value: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(value);
  };
  return (
    <input
      ref={ref}
      className="conv-title-input"
      data-testid="rename-input"
      aria-label="Conversation title"
      placeholder="Automatic title"
      maxLength={MAX_TITLE_LENGTH}
      defaultValue={initial}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          finish(e.currentTarget.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          finish(null);
        }
      }}
      onBlur={(e) => {
        finish(e.currentTarget.value);
      }}
    />
  );
}

interface HistoryListProps {
  pastSessions: PastSessions | null;
  filter: string;
  onFilter: (value: string) => void;
  now: number;
  resumingId: string | null;
  onResume: (sessionId: string) => void;
}

function HistoryList({
  pastSessions,
  filter,
  onFilter,
  now,
  resumingId,
  onResume,
}: HistoryListProps) {
  if (pastSessions === null) return <p className="history-empty">Loading…</p>;
  const needle = filter.trim().toLowerCase();
  const items = pastSessions.items.filter(
    (s) =>
      needle === '' ||
      (s.title ?? '').toLowerCase().includes(needle) ||
      s.cwd.toLowerCase().includes(needle),
  );
  return (
    <>
      {pastSessions.items.length > 0 ? (
        <input
          type="search"
          className="history-filter"
          placeholder="Search history"
          aria-label="Search history"
          data-testid="history-filter"
          value={filter}
          onChange={(e) => {
            onFilter(e.target.value);
          }}
        />
      ) : null}
      {items.length === 0 ? (
        <p className="history-empty">
          {pastSessions.items.length === 0 ? 'No past sessions' : 'No matching sessions'}
        </p>
      ) : (
        <ul className="conv-list history-list">
          {items.map((s) => (
            <li key={s.sessionId} className="conv-row">
              <button
                type="button"
                className="conv-item past-item"
                data-testid="past-session"
                disabled={resumingId !== null}
                onClick={() => {
                  onResume(s.sessionId);
                }}
              >
                <span className="conv-text">
                  <span className={s.title === null ? 'conv-title untitled' : 'conv-title'}>
                    {s.title ?? 'Untitled session'}
                  </span>
                  <span className="conv-time">
                    <Tooltip content={s.cwd}>
                      <span className="conv-folder">{folderName(s.cwd)}</span>
                    </Tooltip>
                    {s.updatedAt === null || Number.isNaN(Date.parse(s.updatedAt))
                      ? null
                      : ` · ${formatRelativeTime(Date.parse(s.updatedAt), now)}`}
                  </span>
                </span>
                {resumingId === s.sessionId ? (
                  <span
                    className="conv-spinner"
                    data-testid="past-session-loading"
                    role="img"
                    aria-label="Loading"
                  />
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
