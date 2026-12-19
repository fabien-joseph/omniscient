import type { ImageAttachment } from '@omniscient/shared';
import { useCallback, useRef, useState } from 'react';
import { requestNotificationPermission, useAttention } from './chat/useAttention.ts';
import { downloadText, exportFileName, toMarkdown } from './chat/exportMarkdown.ts';
import { pendingAlerts, showPermissionInChat } from './chat/permissions.ts';
import { useVisibleRequests } from './chat/useVisibleRequests.ts';
import { useAutoScroll } from './chat/useAutoScroll.ts';
import { isWideScreen, usePanelOpen } from './chat/usePanelOpen.ts';
import { useChat } from './chat/useChat.ts';
import { AlertsPanel, PanelToggle } from './components/AlertsPanel.tsx';
import { Composer } from './components/Composer.tsx';
import { GrantsIndicator } from './components/GrantsIndicator.tsx';
import { FolderPicker } from './components/FolderPicker.tsx';
import { NewConversationDialog } from './components/NewConversationDialog.tsx';
import { OmniLogo } from './components/OmniLogo.tsx';
import { useFavicon } from './logo.ts';
import { ArrowDownIcon, FolderIcon, PenIcon } from './components/icons.tsx';
import { MessageList } from './components/MessageList.tsx';
import { PermissionBubbles } from './components/PermissionBubbles.tsx';
import { PlanPanel } from './components/PlanPanel.tsx';
import { SettingsBar, SettingsNotices } from './components/SettingsBar.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { Tooltip } from './components/Tooltip.tsx';

export function App() {
  const {
    state,
    sendPrompt,
    uploadFile,
    discardUpload,
    searchFiles,
    cancel,
    answerPermission,
    answerQuestion,
    setSetting,
    newConversation,
    listDirectories,
    newFromTemplate,
    listTemplates,
    saveTemplate,
    deleteTemplate,
    openConversation,
    closeConversation,
    renameConversation,
    listPastSessions,
    resumeSession,
    refreshMaps,
    updateMap,
  } = useChat();
  const { connection, session, turnActive, fatalError, settings, settingError, settingPending } =
    state;
  const closedReason = state.closedReason;
  /** A conversation asked for and not shown yet: its agent is starting. */
  const opening = state.opening;
  const resumedTitle =
    opening?.kind === 'resume'
      ? (state.pastSessions?.items.find((p) => p.sessionId === opening.sessionId)?.title ?? null)
      : null;
  // Permission requests and questions: both wait for the user.
  const pending = pendingAlerts(state.items);
  const permissionPending = pending.length > 0;
  const [panelOpen, setPanelOpen] = usePanelOpen();
  // Requests read in the panel or put away: no floating bubble for them.
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const unseen = pending.filter((i) => !seen.has(i.requestId));
  // Cards on screen in the chat need no bubble: it would show them twice.
  const onScreen = useVisibleRequests(pending.map((i) => i.requestId));
  const bubbled = unseen.filter((i) => !onScreen.has(i.requestId));
  const markSeen = () => {
    setSeen(new Set([...seen, ...unseen.map((i) => i.requestId)]));
  };
  // An open panel shows every request with its details: bubbles would repeat it.
  if (panelOpen && unseen.length > 0) markSeen();
  const showInChat = (requestId: string) => {
    // Narrow screens: the open panel covers the chat.
    if (panelOpen && !isWideScreen()) setPanelOpen(false);
    showPermissionInChat(requestId);
  };
  const togglePanel = () => {
    setPanelOpen(!panelOpen);
  };
  const status =
    connection === 'connecting'
      ? 'Connecting…'
      : connection === 'closed'
        ? 'Disconnected'
        : opening
          ? 'Starting agent…'
          : !session
            ? closedReason !== null
              ? 'No conversation open'
              : 'Starting agent…'
            : turnActive
              ? 'Agent is working…'
              : 'Ready';
  const statusState =
    connection === 'closed'
      ? 'error'
      : connection === 'open' && session && !opening
        ? turnActive
          ? 'busy'
          : 'ready'
        : 'wait';
  const agent = session?.agent;
  /** The "start a conversation" dialog, or the folder picker it leads to. */
  const [dialog, setDialog] = useState<'new' | 'folder' | null>(null);
  // The dialog ends when a conversation is shown (the server always answers
  // a start with one), or stays open with the error.
  const [readyWhenOpened, setReadyWhenOpened] = useState(0);
  const shownDialog = state.readyCount === readyWhenOpened ? dialog : null;
  if (dialog !== null && shownDialog === null) setDialog(null);
  const cwd = session?.cwd;
  const newHere = useCallback(() => {
    newConversation(cwd);
  }, [newConversation, cwd]);
  const openDialog = (which: 'new' | 'folder') => {
    setReadyWhenOpened(state.readyCount);
    setDialog(which);
  };
  const openNewDialog = () => {
    openDialog('new');
  };
  const openPicker = () => {
    openDialog('folder');
  };
  const startInFolder = (path: string) => {
    newConversation(path);
  };
  useAttention(state);
  useFavicon();
  const onSend = (
    text: string,
    images: ImageAttachment[],
    files: string[] = [],
    attachments: string[] = [],
  ) => {
    requestNotificationPermission();
    sendPrompt(text, images, files, attachments);
  };
  const exportConversation = () => {
    const now = new Date();
    const title =
      state.conversations.find((c) => c.id === state.currentConversationId)?.title ?? null;
    const markdown = toMarkdown(state.items, {
      title,
      cwd: session?.cwd ?? '',
      agent: agent ? `${agent.name} ${agent.version}` : null,
      exportedAt: now,
      grants: state.grants,
    });
    downloadText(exportFileName(title, now), markdown);
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const { atBottom, onScroll, scrollToBottom } = useAutoScroll(
    scrollRef,
    state.items,
    state.items.at(-1)?.kind === 'user',
    // Each conversation shown (opened, reloaded) starts at its bottom.
    state.readyCount,
  );
  const settingsDisabled =
    connection !== 'open' ||
    session === null ||
    opening !== null ||
    turnActive ||
    permissionPending ||
    settingPending;
  return (
    <div className="shell">
      <Sidebar
        conversations={state.conversations}
        currentId={opening ? null : state.currentConversationId}
        disabled={connection !== 'open'}
        onNew={newHere}
        onNewMore={openNewDialog}
        onOpen={openConversation}
        onClose={closeConversation}
        onRename={renameConversation}
        onExport={session ? exportConversation : undefined}
        pastSessions={state.pastSessions}
        turnErrorCount={state.turnErrorCount}
        onListPast={listPastSessions}
        onResume={resumeSession}
        account={state.accountUsage}
        projectMaps={state.projectMaps}
        mapsDisabled={connection !== 'open' || session === null || opening !== null}
        onRefreshMaps={refreshMaps}
        onUpdateMap={updateMap}
      />
      <main className="app">
        {/* No visible top bar: the state shows through the composer; kept for screen readers and tests. */}
        <div className="sr-only" role="status" aria-live="polite" data-state={statusState}>
          <span data-testid="status">{status}</span>
        </div>
        <div className="scroll" ref={scrollRef} onScroll={onScroll}>
          <div className="column">
            {opening && connection === 'open' ? (
              <div className="empty-state opening-state" data-testid="conversation-starting">
                <div className="empty-title opening-title">
                  <OmniLogo size={22} animated />
                  <span className="shimmer">
                    {opening.kind === 'new'
                      ? 'Starting a new conversation…'
                      : 'Opening the session…'}
                  </span>
                </div>
                <div className="empty-agent">
                  {opening.kind === 'resume' && resumedTitle
                    ? resumedTitle
                    : `${agent?.name ?? 'The agent'} is starting. You can already write your message.`}
                </div>
                {opening.kind === 'new' ? (
                  <div className="empty-cwd-btn opening-cwd">
                    <FolderIcon size={14} />
                    <span className="empty-cwd">{opening.cwd ?? session?.cwd ?? ''}</span>
                  </div>
                ) : null}
              </div>
            ) : closedReason !== null && connection === 'open' ? (
              <div className="empty-state closed-notice" data-testid="conversation-closed">
                <div className="empty-title">{closedReason}</div>
                {state.lastTurnError ? (
                  <div className="banner banner-error" data-testid="resume-error" role="alert">
                    {state.lastTurnError.text}
                  </div>
                ) : null}
                <div className="closed-actions">
                  <button
                    type="button"
                    className="btn btn-allow-soft"
                    disabled={state.conversations.length === 0}
                    onClick={() => {
                      const latest = state.conversations[0];
                      if (latest) openConversation(latest.id);
                    }}
                  >
                    Open the latest conversation
                  </button>
                  <button
                    type="button"
                    className="btn btn-allow"
                    onClick={() => {
                      newConversation();
                    }}
                  >
                    New conversation
                  </button>
                </div>
              </div>
            ) : state.items.length === 0 && session && connection === 'open' && !fatalError ? (
              <div className="empty-state">
                <OmniLogo size={140} animated className="empty-logo" />
                <div className="empty-title">What should we work on?</div>
                <div className="empty-agent">
                  {agent ? `${agent.name} ${agent.version}` : 'Unknown agent'}
                </div>
                <Tooltip content="Change folder">
                  <button
                    type="button"
                    className="empty-cwd-btn"
                    data-testid="change-folder"
                    aria-label={`Change folder (${session.cwd})`}
                    onClick={openPicker}
                  >
                    <FolderIcon size={14} />
                    <span className="empty-cwd">{session.cwd}</span>
                  </button>
                </Tooltip>
              </div>
            ) : (
              <MessageList
                items={state.items}
                onAnswer={answerPermission}
                onAnswerQuestion={answerQuestion}
                turnActive={turnActive}
              />
            )}
            <div className="dock">
              {atBottom ? null : (
                <Tooltip content="Scroll to bottom">
                  <button
                    type="button"
                    className="jump-btn"
                    aria-label="Scroll to bottom"
                    onClick={scrollToBottom}
                  >
                    <ArrowDownIcon size={16} />
                  </button>
                </Tooltip>
              )}
              {connection === 'closed' ? (
                <div className="banner">Disconnected — reload the page</div>
              ) : null}
              {fatalError ? (
                <div className="banner banner-error" data-testid="fatal-error" role="alert">
                  {fatalError}
                </div>
              ) : null}
              {state.plan && !opening ? <PlanPanel entries={state.plan} /> : null}
              <SettingsNotices settings={settings} error={settingError} />
              <Composer
                onSend={onSend}
                onStop={cancel}
                busy={turnActive && !opening}
                disabled={connection !== 'open' || session === null || fatalError !== null}
                waitingFor={opening ? 'The conversation is starting…' : null}
                usage={opening ? null : state.usage}
                commands={state.commands}
                onSearchFiles={searchFiles}
                fileResults={state.fileSearch}
                promptEchoes={state.promptEchoCount}
                promptRefusals={state.promptRefusedCount}
                conversationShown={state.readyCount}
                imagesSupported={session?.imagesSupported ?? false}
                uploadFile={uploadFile}
                discardUpload={discardUpload}
                toolbar={
                  <>
                    <Tooltip content="New conversation">
                      <button
                        type="button"
                        className="icon-btn new-conversation-btn"
                        data-testid="new-conversation"
                        aria-label="New conversation"
                        disabled={connection !== 'open' || session === null || opening !== null}
                        onClick={newHere}
                      >
                        <PenIcon size={14} />
                      </button>
                    </Tooltip>
                    <SettingsBar
                      settings={settings}
                      disabled={settingsDisabled}
                      onChange={setSetting}
                    />
                    <GrantsIndicator grants={opening ? [] : state.grants} />
                  </>
                }
              />
            </div>
          </div>
        </div>
      </main>
      {panelOpen ? null : (
        <div className="alerts-reveal">
          <PanelToggle open={false} pending={pending.length} onToggle={togglePanel} />
          {bubbled.length > 0 && !opening ? (
            <PermissionBubbles
              requests={bubbled}
              onAnswer={answerPermission}
              onAnswerQuestion={answerQuestion}
              onShow={showInChat}
              onDismiss={markSeen}
            />
          ) : null}
        </div>
      )}
      <AlertsPanel
        items={state.items}
        open={panelOpen}
        onToggle={togglePanel}
        onAnswer={answerPermission}
        onAnswerQuestion={answerQuestion}
        onShow={showInChat}
      />
      {shownDialog === 'new' ? (
        <NewConversationDialog
          templates={state.templates}
          error={state.lastTurnError}
          onListTemplates={listTemplates}
          onSaveTemplate={saveTemplate}
          onDeleteTemplate={deleteTemplate}
          onStart={newFromTemplate}
          onPickFolder={() => {
            setDialog('folder');
          }}
          onCancel={() => {
            setDialog(null);
          }}
        />
      ) : null}
      {shownDialog === 'folder' ? (
        <FolderPicker
          initialPath={session?.cwd ?? ''}
          directories={state.directories}
          error={state.lastTurnError}
          onList={listDirectories}
          onStart={startInFolder}
          onCancel={() => {
            setDialog(null);
          }}
        />
      ) : null}
    </div>
  );
}
