import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App.tsx';

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const live = () => FakeWebSocket.instances.filter((s) => s.readyState !== 3).at(-1);

function nth(list: HTMLElement[], index: number): HTMLElement {
  const element = list[index];
  if (!element) throw new Error('missing element');
  return element;
}

describe('App', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
  });
  afterEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('announces the connecting status without a visible top bar', () => {
    render(<App />);
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…');
    expect(screen.getByTestId('status')).toHaveTextContent('Connecting…');
  });

  it('runs a prompt round trip', async () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    const ws = live();
    expect(ws?.url).toMatch(/^ws:\/\/.+\/ws$/);
    act(() => {
      ws?.open();
      ws?.receive({
        type: 'session_ready',
        protocolVersion: 1,
        conversationId: 'c1',
        sessionId: 's',
        agent: { name: 'Copilot', version: '2' },
        cwd: '/work',
        settings: [],
        capabilities: { images: false },
      });
    });
    expect(screen.getByTestId('status')).toHaveTextContent('Ready');
    expect(screen.getByText(/Copilot 2/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Message'), 'hi{Enter}');
    expect(ws?.sent.map((s) => JSON.parse(s) as unknown)).toEqual([{ type: 'prompt', text: 'hi' }]);
    act(() => {
      ws?.receive({ type: 'user_prompt', text: 'hi' });
    });
    expect(screen.getByTestId('user-message')).toHaveTextContent('hi');
    expect(screen.getByTestId('status')).toHaveTextContent('Agent is working…');

    act(() => {
      ws?.receive({ type: 'agent_event', event: { type: 'message_chunk', text: 'Hello **you**' } });
      ws?.receive({ type: 'turn_end', stopReason: 'end_turn' });
    });
    expect(screen.getByTestId('agent-message')).toHaveTextContent('Hello you');
    expect(screen.getByTestId('status')).toHaveTextContent('Ready');
  });

  it('fills the usage indicator once the agent reports it, and shows the empty state before', async () => {
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.receive({
        type: 'session_ready',
        protocolVersion: 1,
        conversationId: 'c1',
        sessionId: 's',
        agent: null,
        cwd: '/work',
        settings: [],
        capabilities: { images: false },
      });
    });
    expect(screen.getByText('What should we work on?')).toBeInTheDocument();
    expect(screen.getByTestId('usage')).toHaveAttribute('aria-valuenow', '0');
    act(() => {
      ws?.receive({
        type: 'agent_event',
        event: {
          type: 'usage_update',
          usage: {
            usedTokens: 76_800,
            contextSize: 128_000,
            cost: { amount: 0.02, currency: 'USD' },
          },
        },
      });
    });
    expect(screen.getByTestId('usage')).toHaveAttribute('aria-valuenow', '60');
    await userEvent.hover(screen.getByTestId('usage'));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('77k of 128k');
  });

  it('does not render raw HTML from the agent', () => {
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.receive({
        type: 'agent_event',
        event: { type: 'message_chunk', text: '<img src=x onerror=alert(1)>' },
      });
    });
    expect(screen.getByTestId('agent-message').querySelector('img')).toBeNull();
  });

  it('shows disconnected state and disables the composer', () => {
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.close();
    });
    expect(screen.getByTestId('status')).toHaveTextContent('Disconnected');
    expect(screen.getByText('Disconnected — reload the page')).toBeInTheDocument();
    expect(screen.getByLabelText('Message')).toBeDisabled();
  });

  it('shows fatal errors', () => {
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.receive({ type: 'fatal_error', message: 'agent died' });
    });
    expect(screen.getByTestId('fatal-error')).toHaveTextContent('agent died');
    expect(screen.getByLabelText('Message')).toBeDisabled();
  });

  const ready = (conversationId: string) => ({
    type: 'session_ready',
    protocolVersion: 1,
    conversationId,
    sessionId: 's',
    agent: null,
    cwd: '/work',
    settings: [],
    capabilities: { images: false },
  });

  it('connects without a conversation parameter on a fresh tab and stores the id', () => {
    render(<App />);
    const ws = live();
    expect(ws?.url).not.toContain('conversation=');
    act(() => {
      ws?.open();
      ws?.receive(ready('abc'));
    });
    expect(sessionStorage.getItem('omniscient.conversation')).toBe('abc');
  });

  it('resumes the stored conversation', () => {
    sessionStorage.setItem('omniscient.conversation', 'a b/1');
    render(<App />);
    expect(live()?.url).toMatch(/\/ws\?conversation=a%20b%2F1$/);
  });

  it('still works when sessionStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.receive(ready('abc'));
    });
    expect(screen.getByTestId('status')).toHaveTextContent('Ready');
  });

  it('starts a new conversation without asking, even while a turn runs', async () => {
    render(<App />);
    const ws = live();
    const button = screen.getByTestId('new-conversation');
    expect(button).toBeDisabled();
    act(() => {
      ws?.open();
      ws?.receive(ready('c1'));
      ws?.receive({ type: 'user_prompt', text: 'hi' });
    });
    expect(button).toBeEnabled();
    const confirm = vi.spyOn(window, 'confirm');
    await userEvent.click(button);
    expect(confirm).not.toHaveBeenCalled();
    expect(ws?.sent.map((s) => JSON.parse(s) as unknown)).toEqual([
      { type: 'new_conversation', cwd: '/work' },
    ]);

    act(() => {
      ws?.receive(ready('c2'));
    });
    expect(screen.queryByTestId('user-message')).toBeNull();
    expect(sessionStorage.getItem('omniscient.conversation')).toBe('c2');
  });

  it('lists conversations, opens one, and offers a way out when the shown one is closed', async () => {
    render(<App />);
    const ws = live();
    act(() => {
      ws?.open();
      ws?.receive({
        type: 'conversations',
        items: [
          {
            id: 'c1',
            title: 'hi',
            cwd: '/work',
            createdAt: 1,
            lastActivity: Date.now(),
            state: 'idle',
          },
          {
            id: 'c2',
            title: null,
            cwd: '/work',
            createdAt: 1,
            lastActivity: Date.now(),
            state: 'idle',
          },
        ],
      });
      ws?.receive(ready('c1'));
    });
    const items = screen.getAllByTestId('conversation-item');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveAttribute('aria-current', 'true');
    await userEvent.click(nth(items, 1));
    expect(ws?.sent.map((s) => JSON.parse(s) as unknown)).toEqual([
      { type: 'open_conversation', conversationId: 'c2' },
    ]);

    act(() => {
      ws?.receive({
        type: 'conversation_closed',
        conversationId: 'c1',
        reason: 'Opened elsewhere',
      });
    });
    expect(screen.getByTestId('conversation-closed')).toHaveTextContent('Opened elsewhere');
    expect(screen.getByLabelText('Message')).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Open the latest conversation' }));
    expect(ws?.sent.map((s) => JSON.parse(s) as unknown).at(-1)).toEqual({
      type: 'open_conversation',
      conversationId: 'c1',
    });
  });

  it('shows a floating bubble for new requests until the panel is opened', async () => {
    render(<App />);
    const ws = live();
    const ask = (requestId: string, title: string) => {
      ws?.receive({
        type: 'permission_request',
        requestId,
        request: {
          toolCall: { id: requestId, title },
          options: [
            { id: 'once', label: 'Allow', kind: 'allow_once' },
            { id: 'no', label: 'Reject', kind: 'reject_once' },
          ],
        },
      });
    };
    act(() => {
      ws?.open();
      ws?.receive(ready('c1'));
      ask('p1', 'Edit a.ts');
    });
    const bubble = screen.getByTestId('permission-bubble');
    expect(bubble).toHaveTextContent('Edit a.ts');
    expect(screen.getByTestId('alerts-badge')).toHaveTextContent('1');

    // Opening the panel shows it there instead; closing it does not bring the bubble back.
    await userEvent.click(screen.getByTestId('show-alerts'));
    expect(screen.queryByTestId('permission-bubble')).not.toBeInTheDocument();
    expect(screen.getByTestId('alerts-panel')).toHaveTextContent('Edit a.ts');
    await userEvent.click(screen.getByTestId('hide-alerts'));
    expect(screen.queryByTestId('permission-bubble')).not.toBeInTheDocument();
    expect(screen.getByTestId('alerts-badge')).toHaveTextContent('1');

    // A new request gets its own bubble; answering it there answers the agent.
    act(() => {
      ask('p2', 'Edit b.ts');
    });
    const next = screen.getByTestId('permission-bubble');
    expect(next).toHaveTextContent('Edit b.ts');
    expect(next).not.toHaveTextContent('Edit a.ts');
    await userEvent.click(within(next).getByRole('button', { name: 'Reject' }));
    expect(ws?.sent.map((m) => JSON.parse(m) as unknown).at(-1)).toEqual({
      type: 'permission_response',
      requestId: 'p2',
      optionId: 'no',
    });
    expect(screen.queryByTestId('permission-bubble')).not.toBeInTheDocument();
  });
});
