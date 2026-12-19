import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AgentEvent, PermissionDecision, PermissionRequest } from '@omniscient/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachmentBlock } from './agent-process.js';
import {
  AgentStartError,
  SettingNotAllowedError,
  startAgent,
  type AgentProcess,
  type SessionHandlers,
} from './index.js';

// Integration tests: the real mock agent, as a child process over stdio.
const MOCK_AGENT = fileURLToPath(new URL('../../../mock-agent/dist/bin.js', import.meta.url));

const agents: AgentProcess[] = [];

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.stop()));
});

async function start(delayMs = 0, env: Record<string, string> = {}, args: string[] = []) {
  const agent = await startAgent({
    command: process.execPath,
    args: [MOCK_AGENT, ...args],
    cwd: process.cwd(),
    env: {
      ...process.env,
      MOCK_AGENT_DELAY_MS: String(delayMs),
      // Its own sessions: other tests' agents do not list them.
      MOCK_AGENT_SESSIONS_DIR: mkdtempSync(path.join(tmpdir(), 'mock-sessions-')),
      ...env,
    },
  });
  agents.push(agent);
  return agent;
}

function recorder(
  decide: (request: PermissionRequest, signal: AbortSignal) => Promise<PermissionDecision> = () =>
    Promise.resolve(null),
) {
  const events: AgentEvent[] = [];
  const permissionRequests: PermissionRequest[] = [];
  const handlers: SessionHandlers = {
    onEvent: (event) => events.push(event),
    onPermissionRequest: (request, signal) => {
      permissionRequests.push(request);
      return decide(request, signal);
    },
    onQuestion: () => Promise.resolve(null),
  };
  const text = () =>
    events.map((event) => (event.type === 'message_chunk' ? event.text : '')).join('');
  return { handlers, events, permissionRequests, text };
}

describe('startAgent (with the mock agent)', () => {
  it('runs the initialize handshake', async () => {
    const agent = await start();
    expect(agent.info).toEqual({ name: 'mock-agent', version: '0.0.0' });
  });

  it('lists past sessions and loads one, replaying its history', async () => {
    const agent = await start();
    expect(agent.pastSessions).toEqual({ list: true, load: true });
    const first = await agent.newSession(process.cwd(), recorder().handlers);
    await expect(agent.listSessions()).resolves.toEqual([]);
    await first.prompt('hello');
    const listed = await agent.listSessions();
    expect(listed).toEqual([
      {
        sessionId: first.id,
        cwd: process.cwd(),
        title: 'hello',
        updatedAt: expect.any(String) as unknown,
      },
    ]);

    const replay = recorder();
    const loaded = await agent.loadSession(first.id, process.cwd(), replay.handlers);
    expect(loaded.id).toBe(first.id);
    expect(loaded.settings.length).toBeGreaterThan(0);
    expect(replay.events[0]).toEqual({ type: 'user_message_chunk', text: 'hello' });
    expect(replay.text()).toContain('You said: **hello**');

    // Closed, it can still be loaded again.
    await loaded.close();
    const again = await agent.loadSession(first.id, process.cwd(), recorder().handlers);
    expect(again.id).toBe(first.id);
  });

  it('streams message chunks and ends the turn', async () => {
    const agent = await start();
    const { handlers, events, text } = recorder();
    const session = await agent.newSession(process.cwd(), handlers);

    await expect(session.prompt('hello')).resolves.toBe('end_turn');
    expect(events.length).toBeGreaterThan(3);
    expect(text()).toContain('You said: **hello**');
  });

  it('answers requests that only read, and forwards the others', async () => {
    const agent = await start(0, {}, ['--add-dir', '/mock/trusted']);
    const { handlers, permissionRequests, text } = recorder(() =>
      Promise.resolve({ optionId: 'reject-once' }),
    );
    const session = await agent.newSession(process.cwd(), handlers);
    await session.prompt('read-only');
    expect(permissionRequests.map((r) => r.toolCall.title)).toEqual(['rm /mock/trusted/a']);
    expect(text()).toBe('Answers: allow-once, allow-once, reject-once');
  });

  it('asks before reading a directory that was not added', async () => {
    const agent = await start();
    const { handlers, permissionRequests } = recorder();
    const session = await agent.newSession(process.cwd(), handlers);
    await session.prompt('read-only');
    expect(permissionRequests.map((r) => r.toolCall.title)).toEqual([
      'Access paths outside trusted directories',
      'rm /mock/trusted/a',
    ]);
  });

  it('forwards a permission request and the chosen option', async () => {
    const agent = await start();
    const { handlers, events, permissionRequests, text } = recorder(() =>
      Promise.resolve({ optionId: 'allow-once' }),
    );
    const session = await agent.newSession(process.cwd(), handlers);

    await expect(session.prompt('permission')).resolves.toBe('end_turn');
    expect(permissionRequests).toEqual([
      {
        toolCall: {
          id: expect.stringMatching(/^mock-tool-/) as unknown,
          title: 'Edit src/example.ts',
          kind: 'edit',
        },
        options: [
          { id: 'allow-once', label: 'Allow', kind: 'allow_once' },
          { id: 'allow-always', label: 'Always allow', kind: 'allow_always' },
          { id: 'reject-once', label: 'Reject', kind: 'reject_once' },
        ],
      },
    ]);
    const toolCall = events.find((event) => event.type === 'tool_call')?.toolCall;
    expect(toolCall).toMatchObject({ kind: 'edit', status: 'pending' });
    expect(events).toContainEqual({
      type: 'tool_call_update',
      toolCall: { id: toolCall?.id, status: 'completed' },
    });
    expect(text()).toContain('updated');
  });

  it('dismisses a pending permission request on cancel', async () => {
    const agent = await start();
    let permissionSignal: AbortSignal | undefined;
    const { handlers } = recorder(
      (_request, signal) =>
        new Promise(() => {
          permissionSignal = signal; // never answered by the "user"
        }),
    );
    const session = await agent.newSession(process.cwd(), handlers);

    const turn = session.prompt('permission');
    await vi.waitFor(() => {
      expect(permissionSignal).toBeDefined();
    });
    await session.cancel();

    await expect(turn).resolves.toBe('cancelled');
    expect(permissionSignal?.aborted).toBe(true);
  });

  it('cancels a running turn', async () => {
    const agent = await start();
    const { handlers, events } = recorder();
    const session = await agent.newSession(process.cwd(), handlers);

    const turn = session.prompt('slow');
    await vi.waitFor(() => {
      expect(events.length).toBeGreaterThan(0);
    });
    await session.cancel();
    await expect(turn).resolves.toBe('cancelled');
  });

  it('rejects the prompt when the agent returns an error', async () => {
    const agent = await start();
    const session = await agent.newSession(process.cwd(), recorder().handlers);
    await expect(session.prompt('error')).rejects.toThrow('scenario "error"');
  });

  it('reports the exit and rejects the prompt when the agent crashes', async () => {
    const agent = await start();
    const session = await agent.newSession(process.cwd(), recorder().handlers);

    await expect(session.prompt('crash')).rejects.toThrow();
    await expect(agent.exited).resolves.toEqual({ code: 1, signal: null });
  });

  it('stops the agent by closing stdin', async () => {
    const agent = await start();
    await expect(agent.stop()).resolves.toEqual({ code: 0, signal: null });
  });

  it('stops listing past sessions when the agent keeps returning a cursor', async () => {
    const agent = await start(0, { MOCK_AGENT_ENDLESS_LIST: '1' });
    const session = await agent.newSession(process.cwd(), recorder().handlers);
    await session.prompt('hello');
    const listed = await agent.listSessions();
    expect(listed.map((s) => s.sessionId)).toEqual([session.id]);
  });

  it('fails clearly when the agent command does not exist', async () => {
    const attempt = startAgent({
      command: 'omniscient-no-such-command',
      args: [],
      cwd: process.cwd(),
    });
    await expect(attempt).rejects.toThrow(AgentStartError);
    await expect(attempt).rejects.toThrow('Cannot start agent');
  });

  it('fails clearly when the command is not an ACP agent', async () => {
    const attempt = startAgent({
      command: process.execPath,
      args: [
        '-e',
        'process.stdin.resume(); process.stdout.write("not json\\n"); setTimeout(() => process.exit(3), 100)',
      ],
      cwd: process.cwd(),
    });
    await expect(attempt).rejects.toThrow(AgentStartError);
  });

  it('times out when the agent never answers initialize', async () => {
    const attempt = startAgent({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume()'],
      cwd: process.cwd(),
      initTimeoutMs: 200,
    });
    await expect(attempt).rejects.toThrow('did not answer "initialize" within 200 ms');
  });

  it('exposes settings and changes them, refusing unsafe values', async () => {
    const agent = await start();
    const { handlers, text } = recorder();
    const session = await agent.newSession(process.cwd(), handlers);

    expect(session.settings.map((s) => [s.id, s.currentValue])).toEqual([
      ['mode', 'mock-mode#agent'],
      ['model', 'mock-fast'],
    ]);
    expect(session.settings[0]?.options.map((o) => o.name)).toEqual(['Agent', 'Plan']);

    const updated = await session.setSetting('model', 'mock-smart');
    expect(updated.find((s) => s.id === 'model')?.currentValue).toBe('mock-smart');
    expect(session.settings).toBe(updated);
    await session.prompt('settings');
    expect(text()).toContain('Model: Mock Smart.');

    await expect(session.setSetting('mode', 'mock-mode#autopilot')).rejects.toThrow(
      SettingNotAllowedError,
    );
    await expect(session.setSetting('allow_all', 'on')).rejects.toThrow(SettingNotAllowedError);
  });

  it('reports settings changed by the agent itself', async () => {
    const agent = await start();
    const { handlers, events } = recorder();
    const session = await agent.newSession(process.cwd(), handlers);

    await session.prompt('plan');
    const update = events.find((e) => e.type === 'settings_update');
    expect(update?.settings.find((s) => s.id === 'mode')?.currentValue).toBe('mock-mode#plan');
    expect(session.settings.find((s) => s.id === 'mode')?.currentValue).toBe('mock-mode#plan');
  });
});

describe('attachmentBlock', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'attachment-block-'));
  const write = (name: string, data: string | Buffer) => {
    const file = path.join(dir, name);
    writeFileSync(file, data);
    return file;
  };
  const accepts = { images: true, embeddedContext: true };

  it('puts a text file in the message, with its name', async () => {
    const file = write('say "hi".md', '# Hi\n');
    await expect(
      attachmentBlock(
        { path: file, name: 'say "hi".md', mimeType: 'text/markdown', kind: 'text' },
        accepts,
      ),
    ).resolves.toEqual({
      type: 'text',
      text: '<attached_file name="say &quot;hi&quot;.md" type="text/markdown">\n# Hi\n\n</attached_file>',
    });
  });

  it('embeds a PDF, or links to it when the agent cannot take embedded content', async () => {
    const file = write('a.pdf', '%PDF-1.4');
    const pdf = { path: file, name: 'a.pdf', mimeType: 'application/pdf', kind: 'pdf' as const };
    await expect(attachmentBlock(pdf, accepts)).resolves.toEqual({
      type: 'resource',
      resource: {
        uri: pathToFileURL(file).href,
        mimeType: 'application/pdf',
        blob: Buffer.from('%PDF-1.4').toString('base64'),
      },
    });
    await expect(
      attachmentBlock(pdf, { images: true, embeddedContext: false }),
    ).resolves.toMatchObject({
      type: 'resource_link',
      uri: pathToFileURL(file).href,
      name: 'a.pdf',
    });
  });

  it('sends an image as an image, and other files as a link to the copy', async () => {
    const image = write('p.png', Buffer.from([0x89, 0x50]));
    await expect(
      attachmentBlock(
        { path: image, name: 'p.png', mimeType: 'image/png', kind: 'image' },
        accepts,
      ),
    ).resolves.toEqual({ type: 'image', mimeType: 'image/png', data: 'iVA=' });
    const docx = write('r.docx', Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    await expect(
      attachmentBlock(
        { path: docx, name: 'r.docx', mimeType: 'application/vnd.openxmlformats', kind: 'file' },
        accepts,
      ),
    ).resolves.toEqual({
      type: 'resource_link',
      uri: pathToFileURL(docx).href,
      name: 'r.docx',
      mimeType: 'application/vnd.openxmlformats',
    });
  });
});
