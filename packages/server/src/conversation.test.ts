/* eslint-disable @typescript-eslint/unbound-method -- the methods looked at are vi.fn() mocks */
import {
  PROTOCOL_VERSION,
  withMapNote,
  type ServerMessage,
  type StopReason,
} from '@omniscient/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AgentSession } from './acp/index.js';
import { Conversation, type ConversationView } from './conversation.js';
import type { MapNote, MapReport, MapUpdate } from './knowledge/map-watcher.js';

function makeFakeSession(
  onPrompt: (text: string) => Promise<StopReason> = () => Promise.resolve('end_turn'),
): AgentSession {
  return {
    id: 'session-1',
    settings: [],
    prompt: vi.fn((text: string) => onPrompt(text)),
    cancel: vi.fn(() => Promise.resolve()),
    setSetting: vi.fn(() => Promise.resolve([])),
    setTitle: vi.fn(() => Promise.resolve()),
    close: vi.fn(() => Promise.resolve()),
  };
}

function makeFakeView() {
  const sent: ServerMessage[] = [];
  const view: ConversationView = {
    send: (message) => {
      sent.push(message);
    },
    close: () => undefined,
    alive: () => Promise.resolve(true),
  };
  return { view, sent };
}

function makeUpdate(project = 'orders'): MapUpdate {
  return { project, target: 'abcdef1234567890', commits: true };
}

describe('Conversation map notes', () => {
  it('sends the report to the agent but not the browser, and calls sent once handed to the agent', async () => {
    const report: MapReport = { text: 'orders: the map is STALE.', autoUpdate: 'orders' };
    const sentHook = vi.fn();
    const settle = vi.fn(() => Promise.resolve());
    const prepare = vi.fn(() => Promise.resolve(report));
    const session = makeFakeSession();

    const conversation = new Conversation((settings) => settings, undefined, undefined, {
      prepare,
      sent: sentHook,
      settle,
    });
    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });
    const { view, sent } = makeFakeView();
    conversation.attach(view);

    conversation.handle({ type: 'prompt', text: 'Check orders' });
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    const userPrompt = sent.find((m) => m.type === 'user_prompt');
    expect(userPrompt).toEqual({ type: 'user_prompt', text: 'Check orders' });
    expect(session.prompt).toHaveBeenCalledWith(
      withMapNote('Check orders', report.text),
      [],
      [],
      [],
    );
    expect(sentHook).toHaveBeenCalledTimes(1);
    expect(sentHook).toHaveBeenCalledWith(report);
    expect(settle).not.toHaveBeenCalled();
  });

  it('does not call sent when a message is stopped during prepare or refused', async () => {
    const report: MapReport = { text: 'orders: stale', autoUpdate: 'orders' };
    const sentHook = vi.fn();
    const settle = vi.fn(() => Promise.resolve());
    let resolvePrepare!: (value: MapReport | null) => void;
    const prepare = vi.fn(
      () =>
        new Promise<MapReport | null>((resolve) => {
          resolvePrepare = resolve;
        }),
    );
    const session = makeFakeSession();

    const conversation = new Conversation((settings) => settings, undefined, undefined, {
      prepare,
      sent: sentHook,
      settle,
    });
    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });
    const { view, sent } = makeFakeView();
    conversation.attach(view);

    // Refused command never calls prepare or sent.
    conversation.handle({ type: 'prompt', text: '/allow-all on' });
    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'prompt_refused')).toBe(true);
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(sentHook).not.toHaveBeenCalled();

    // Stopped during prepare never calls sent.
    sent.length = 0;
    conversation.handle({ type: 'prompt', text: 'Check orders' });
    await vi.waitFor(() => {
      expect(prepare).toHaveBeenCalledTimes(1);
    });

    conversation.handle({ type: 'cancel' });
    resolvePrepare(report);

    await vi.waitFor(() => {
      expect(sent.some((m) => m.type === 'prompt_refused')).toBe(true);
    });
    expect(session.prompt).not.toHaveBeenCalled();
    expect(sentHook).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it('settles sendUpdate when the turn ends and does not call sent', async () => {
    const update = makeUpdate();
    const note: MapNote = { text: 'orders: update instructions', update };
    const sentHook = vi.fn();
    const settle = vi.fn(() => Promise.resolve());
    const prepare = vi.fn(() => Promise.resolve(null));
    let finishTurn!: (reason: StopReason) => void;
    const session = makeFakeSession(
      () =>
        new Promise<StopReason>((resolve) => {
          finishTurn = resolve;
        }),
    );

    const conversation = new Conversation((settings) => settings, undefined, undefined, {
      prepare,
      sent: sentHook,
      settle,
    });
    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });

    conversation.sendUpdate('Update orders', note);
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(sentHook).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();

    finishTurn('end_turn');
    await vi.waitFor(() => {
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(update);
    });
  });

  it('settles sendUpdate when stopped before sending', async () => {
    const update = makeUpdate();
    const note: MapNote = { text: 'orders: update instructions', update };
    const settle = vi.fn(() => Promise.resolve());
    const session = makeFakeSession();

    const conversation = new Conversation((settings) => settings, undefined, undefined, {
      prepare: () => Promise.resolve(null),
      sent: () => undefined,
      settle,
    });
    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });

    conversation.sendUpdate('Update orders', note);
    conversation.handle({ type: 'cancel' });

    await vi.waitFor(() => {
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(update);
    });
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it('strips map notes from replayed history chunks and resumed titles', () => {
    const session = makeFakeSession();
    const conversation = new Conversation();
    const noted = withMapNote('Check orders', 'orders: STALE');
    conversation.prepareResume({ title: noted, updatedAt: null });

    conversation.handlers.onEvent({
      type: 'user_message_chunk',
      text: noted.slice(0, 15),
    });
    conversation.handlers.onEvent({
      type: 'user_message_chunk',
      text: noted.slice(15),
    });

    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });

    const { view, sent } = makeFakeView();
    conversation.attach(view);

    expect(conversation.summary.title).toBe('Check orders');
    expect(sent.find((m) => m.type === 'user_prompt')).toEqual({
      type: 'user_prompt',
      text: 'Check orders',
    });
  });

  it('keeps the update pending across a redirect until the last turn ends', async () => {
    const update = makeUpdate();
    const settle = vi.fn(() => Promise.resolve());
    const prepare = vi.fn(() => Promise.resolve(null));
    const resolvers: ((reason: StopReason) => void)[] = [];
    const session = makeFakeSession(
      () =>
        new Promise<StopReason>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const conversation = new Conversation((settings) => settings, undefined, undefined, {
      prepare,
      sent: () => undefined,
      settle,
    });
    conversation.start(session, {
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.id,
      agent: null,
      cwd: '/kb',
      settings: [],
      capabilities: { images: false },
    });

    conversation.sendUpdate('Update orders', { text: 'orders: update', update });
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(1);
    });

    conversation.handle({ type: 'prompt', text: 'Redirect' });
    await vi.waitFor(() => {
      expect(session.prompt).toHaveBeenCalledTimes(2);
    });

    // First turn finishing must not settle the update yet.
    resolvers[0]?.('cancelled');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settle).not.toHaveBeenCalled();

    // Final turn finishing settles it once.
    resolvers[1]?.('end_turn');
    await vi.waitFor(() => {
      expect(settle).toHaveBeenCalledTimes(1);
      expect(settle).toHaveBeenCalledWith(update);
    });
  });
});
