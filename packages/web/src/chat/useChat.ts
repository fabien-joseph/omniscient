import { CONVERSATION_PARAM, WS_PATH } from '@omniscient/shared';
import type {
  ClientMessage,
  FileAttachment,
  ImageAttachment,
  ServerMessage,
  QuestionAnswer,
  TemplateDraft,
} from '@omniscient/shared';
import { useCallback, useEffect, useReducer, useRef } from 'react';
import { addRecentFolder } from './recentFolders.ts';
import { chatReducer, initialChatState } from './state.ts';
import type { ChatState } from './state.ts';

export interface UseChat {
  state: ChatState;
  /** `attachments`: ids of files uploaded with `uploadFile`. */
  sendPrompt: (
    text: string,
    images?: ImageAttachment[],
    files?: string[],
    attachments?: string[],
  ) => void;
  /** Uploads a file (base64 content) to attach to a message; rejects with the reason it was refused. */
  uploadFile: (name: string, mimeType: string, data: string) => Promise<FileAttachment>;
  /** Forgets an uploaded file that will not be sent. */
  discardUpload: (uploadId: string) => void;
  searchFiles: (query: string) => void;
  cancel: () => void;
  answerPermission: (requestId: string, optionId: string) => void;
  setSetting: (settingId: string, value: string) => void;
  newConversation: (cwd?: string) => void;
  listDirectories: (path: string, hidden: boolean) => void;
  newFromTemplate: (templateId: string, values: Record<string, string>) => void;
  listTemplates: () => void;
  answerQuestion: (requestId: string, answer: QuestionAnswer) => void;
  saveTemplate: (template: TemplateDraft) => void;
  deleteTemplate: (templateId: string) => void;
  openConversation: (conversationId: string) => void;
  closeConversation: (conversationId: string) => void;
  renameConversation: (conversationId: string, title: string) => void;
  listPastSessions: () => void;
  resumeSession: (sessionId: string) => void;
  refreshMaps: () => void;
  updateMap: (project: string) => void;
}

export const CONVERSATION_STORAGE_KEY = 'omniscient.conversation';

function readStoredConversation(): string | null {
  try {
    return sessionStorage.getItem(CONVERSATION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeConversation(id: string): void {
  try {
    sessionStorage.setItem(CONVERSATION_STORAGE_KEY, id);
  } catch {
    // storage unavailable: the conversation just won't survive a reload
  }
}

function parseServerMessage(data: unknown): ServerMessage | null {
  if (typeof data !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === 'object' && parsed !== null && 'type' in parsed) {
      return parsed as ServerMessage;
    }
  } catch {
    // ignore non-JSON frames
  }
  return null;
}

export function useChat(): UseChat {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const socketRef = useRef<WebSocket | null>(null);
  /** Uploads waiting for the server's answer. */
  const uploadsRef = useRef(
    new Map<string, { resolve: (a: FileAttachment) => void; reject: (e: Error) => void }>(),
  );

  useEffect(() => {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const stored = readStoredConversation();
    const query = stored ? `?${CONVERSATION_PARAM}=${encodeURIComponent(stored)}` : '';
    const socket = new WebSocket(`${scheme}://${location.host}${WS_PATH}${query}`);
    socketRef.current = socket;
    let disposed = false;
    dispatch({ type: 'connection', status: 'connecting' });
    socket.onopen = () => {
      if (!disposed) dispatch({ type: 'connection', status: 'open' });
    };
    const failUploads = () => {
      for (const { reject } of uploadsRef.current.values()) reject(new Error('Disconnected'));
      uploadsRef.current.clear();
    };
    socket.onclose = () => {
      failUploads();
      if (!disposed) dispatch({ type: 'connection', status: 'closed' });
    };
    socket.onmessage = (event: MessageEvent) => {
      if (disposed) return;
      const message = parseServerMessage(event.data);
      if (!message) return;
      if (message.type === 'file_uploaded' || message.type === 'upload_error') {
        const waiting = uploadsRef.current.get(message.uploadId);
        uploadsRef.current.delete(message.uploadId);
        if (message.type === 'file_uploaded') waiting?.resolve(message.attachment);
        else waiting?.reject(new Error(message.message));
        return;
      }
      if (message.type === 'session_ready' && typeof message.conversationId === 'string') {
        storeConversation(message.conversationId);
        if (message.cwd) addRecentFolder(message.cwd);
      }
      dispatch({ type: 'server', message });
    };
    return () => {
      disposed = true;
      failUploads();
      if (socketRef.current === socket) socketRef.current = null;
      socket.close();
    };
  }, []);

  const send = useCallback((message: ClientMessage): boolean => {
    const socket = socketRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }, []);

  const sendPrompt = useCallback(
    (
      text: string,
      images: ImageAttachment[] = [],
      files: string[] = [],
      attachments: string[] = [],
    ) => {
      // The server echoes the prompt as `user_prompt`; the item is added then.
      send({
        type: 'prompt',
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
    },
    [send],
  );
  const uploadFile = useCallback(
    (name: string, mimeType: string, data: string) =>
      new Promise<FileAttachment>((resolve, reject) => {
        const uploadId = crypto.randomUUID();
        uploadsRef.current.set(uploadId, { resolve, reject });
        if (!send({ type: 'upload_file', uploadId, name, mimeType, data })) {
          uploadsRef.current.delete(uploadId);
          reject(new Error('Disconnected'));
        }
      }),
    [send],
  );
  const discardUpload = useCallback(
    (uploadId: string) => {
      send({ type: 'discard_upload', uploadId });
    },
    [send],
  );
  const searchFiles = useCallback(
    (query: string) => {
      send({ type: 'search_files', query });
    },
    [send],
  );
  const newConversation = useCallback(
    (cwd?: string) => {
      if (send(cwd ? { type: 'new_conversation', cwd } : { type: 'new_conversation' })) {
        dispatch({ type: 'opening', opening: { kind: 'new', cwd: cwd ?? null } });
      }
    },
    [send],
  );
  const newFromTemplate = useCallback(
    (templateId: string, values: Record<string, string>) => {
      if (send({ type: 'new_from_template', templateId, values })) {
        dispatch({ type: 'opening', opening: { kind: 'new', cwd: null } });
      }
    },
    [send],
  );
  const answerQuestion = useCallback(
    (requestId: string, answer: QuestionAnswer) => {
      send({ type: 'question_response', requestId, answer });
    },
    [send],
  );
  const listTemplates = useCallback(() => {
    send({ type: 'list_templates' });
  }, [send]);
  const saveTemplate = useCallback(
    (template: TemplateDraft) => {
      send({ type: 'save_template', template });
    },
    [send],
  );
  const deleteTemplate = useCallback(
    (templateId: string) => {
      send({ type: 'delete_template', templateId });
    },
    [send],
  );
  const listDirectories = useCallback(
    (path: string, hidden: boolean) => {
      send(
        hidden ? { type: 'list_directories', path, hidden } : { type: 'list_directories', path },
      );
    },
    [send],
  );
  const openConversation = useCallback(
    (conversationId: string) => {
      send({ type: 'open_conversation', conversationId });
    },
    [send],
  );
  const closeConversation = useCallback(
    (conversationId: string) => {
      send({ type: 'close_conversation', conversationId });
    },
    [send],
  );
  const renameConversation = useCallback(
    (conversationId: string, title: string) => {
      send({ type: 'rename_conversation', conversationId, title });
    },
    [send],
  );
  const listPastSessions = useCallback(() => {
    send({ type: 'list_past_sessions' });
  }, [send]);
  const resumeSession = useCallback(
    (sessionId: string) => {
      if (send({ type: 'resume_session', sessionId })) {
        dispatch({ type: 'opening', opening: { kind: 'resume', sessionId } });
      }
    },
    [send],
  );
  const refreshMaps = useCallback(() => {
    send({ type: 'refresh_maps' });
  }, [send]);
  const updateMap = useCallback(
    (project: string) => {
      if (send({ type: 'update_map', project })) {
        dispatch({ type: 'opening', opening: { kind: 'new', cwd: null } });
      }
    },
    [send],
  );
  const cancel = useCallback(() => {
    send({ type: 'cancel' });
  }, [send]);
  const answerPermission = useCallback(
    (requestId: string, optionId: string) => {
      if (send({ type: 'permission_response', requestId, optionId })) {
        dispatch({ type: 'permission_answered', requestId, optionId });
      }
    },
    [send],
  );

  const setSetting = useCallback(
    (settingId: string, value: string) => {
      if (send({ type: 'set_setting', settingId, value })) dispatch({ type: 'setting_requested' });
    },
    [send],
  );

  return {
    state,
    sendPrompt,
    uploadFile,
    discardUpload,
    searchFiles,
    cancel,
    answerPermission,
    setSetting,
    newConversation,
    listDirectories,
    newFromTemplate,
    listTemplates,
    answerQuestion,
    saveTemplate,
    deleteTemplate,
    openConversation,
    closeConversation,
    renameConversation,
    listPastSessions,
    resumeSession,
    refreshMaps,
    updateMap,
  };
}
