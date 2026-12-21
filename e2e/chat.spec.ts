import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from './fixtures.js';
import type { Page } from '@playwright/test';

async function openChat(page: Page) {
  await page.goto('/');
  await expect(page.getByTestId('status')).toHaveText('Ready');
}

/** The server is shared by parallel tests: a unique word tells their conversations apart. */
const uniqueWord = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 8)}`;

/**
 * A conversation taller than the window, then the chat scrolled up with the
 * wheel (as a user would): what comes next is out of view.
 */
async function fillChat(page: Page) {
  await page.setViewportSize({ width: 1280, height: 560 });
  for (const word of ['first', 'second']) {
    await send(page, word);
    await expect(page.getByTestId('status')).toHaveText('Ready');
  }
}
async function scrollChatUp(page: Page) {
  await page.locator('.scroll').hover();
  await page.mouse.wheel(0, -5000);
}

async function send(page: Page, text: string) {
  await page.getByLabel('Message').fill(text);
  await page.getByLabel('Message').press('Enter');
}

test('shows the agent and working directory', async ({ page }) => {
  await openChat(page);
  await expect(page.getByText(/mock-agent 0\.0\.0/)).toBeVisible();
});

test('streams a Markdown answer', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello world');

  await expect(page.getByTestId('user-message')).toHaveText(/hello world/);
  const answer = page.getByTestId('agent-message');
  await expect(answer).toContainText('You said: hello world');
  await expect(answer.locator('strong')).toHaveText('hello world');
  await expect(answer.locator('pre code.language-ts')).toContainText('export function greet');
  await expect(answer.locator('pre code.language-diff')).toContainText('+const answer = 42;');
  await expect(page.getByTestId('status')).toHaveText('Ready');
});

test('shows the context usage after a turn', async ({ page }) => {
  await openChat(page);
  await expect(page.getByTestId('usage')).toBeVisible();
  await expect(page.getByTestId('usage')).toHaveAttribute('aria-valuenow', '0');
  await send(page, 'hello');
  await expect(page.getByTestId('status')).toHaveText('Ready');
  const usage = page.getByTestId('usage');
  await expect(usage).toBeVisible();
  await expect(usage).toHaveAttribute('aria-valuenow', /[1-9]/);
  await usage.hover();
  await expect(page.getByRole('tooltip')).toContainText(/of 128k tokens/);
});

test('approves a file edit', async ({ page }) => {
  await openChat(page);
  await send(page, 'permission');

  const request = page.getByTestId('permission-request');
  await expect(request).toContainText('Edit src/example.ts');
  await expect(request).toContainText('const answer = 42;');
  await request.getByRole('button', { name: 'Allow', exact: true }).click();

  await expect(request).toContainText('Answered: Allow');
  await expect(page.getByTestId('agent-message').last()).toContainText('src/example.ts updated');
  // Answered, the request joins the tool call on one folded activity line.
  const activity = page.getByTestId('activity');
  await expect(activity).toHaveCount(1);
  await expect(activity.getByTestId('activity-label')).toHaveText('1 tool call');
  await activity.getByRole('button', { expanded: false }).first().click();
  // Collapsed to one summary line: no option buttons left, details on demand.
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toHaveCount(0);
  await expect(request.getByRole('button', { expanded: false })).toHaveCount(1);
  await expect(page.getByTestId('tool-call').last()).toHaveAttribute('data-status', 'completed');
});

test('rejects a file edit', async ({ page }) => {
  await openChat(page);
  await send(page, 'permission');

  await page.getByTestId('permission-request').getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByTestId('agent-message').last()).toContainText('did not change the file');
  await expect(page.getByTestId('tool-call')).toContainText('failed');
});

test('never approves on its own: the request waits for the user', async ({ page }) => {
  await openChat(page);
  await send(page, 'permission');

  const request = page.getByTestId('permission-request');
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
  await expect(page.getByTestId('status')).toHaveText('Agent is working…');
});

test('stops a running turn', async ({ page }) => {
  await openChat(page);
  await send(page, 'slow');

  await expect(page.getByTestId('agent-message')).toContainText('Slow chunk 1.');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByTestId('notice')).toContainText(/cancel/i);
  await expect(page.getByTestId('status')).toHaveText('Ready');
});

test('cancelling dismisses a pending permission request', async ({ page }) => {
  await openChat(page);
  await send(page, 'permission');

  const request = page.getByTestId('permission-request');
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(request).toContainText('No longer needed');
  await expect(page.getByTestId('status')).toHaveText('Ready');
});

test('answers a permission from the floating bubble, or finds it in the chat', async ({ page }) => {
  await openChat(page);
  await fillChat(page);
  await send(page, 'permission');
  const bubble = page.getByTestId('permission-bubble');
  // Its card is in view: no bubble repeats it.
  await expect(page.getByTestId('permission-request')).toBeInViewport();
  await expect(bubble).toHaveCount(0);
  await scrollChatUp(page);
  await expect(bubble).toContainText('Edit src/example.ts');
  await expect(page.getByTestId('alerts-badge')).toHaveText('1');
  // Always allow needs its explanation: only in the chat and the panel.
  await expect(bubble.getByRole('button', { name: 'Always allow' })).toHaveCount(0);

  await bubble.getByRole('button', { name: 'Show in chat' }).click();
  const card = page.getByTestId('permission-request');
  await expect(card).toHaveClass(/permission-flash/);
  await expect(card.getByRole('button', { name: 'Allow', exact: true })).toBeFocused();
  // Now in view: the bubble steps aside, and comes back once scrolled away.
  await expect(bubble).toHaveCount(0);
  await scrollChatUp(page);

  await bubble.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(card).toContainText('Answered: Allow');
  await expect(bubble).toBeHidden();
  await expect(page.getByTestId('alerts-badge')).toBeHidden();
  await expect(page.getByTestId('agent-message').last()).toContainText('src/example.ts updated');
});

test('folds several requests into one bubble, and the panel replaces it', async ({ page }) => {
  await openChat(page);
  await fillChat(page);
  await send(page, 'permissions');
  await expect(page.getByTestId('permission-request')).toHaveCount(2);
  await scrollChatUp(page);

  const bubble = page.getByTestId('permission-bubble');
  await expect(bubble).toContainText('2 permission requests');
  await expect(page.getByTestId('alerts-badge')).toHaveText('2');
  await bubble.getByRole('button', { name: /2 permission requests/ }).click();
  const rows = bubble.getByTestId('bubble-request');
  await expect(rows).toHaveCount(2);
  await rows.filter({ hasText: 'Edit src/a.ts' }).getByRole('button', { name: 'Allow' }).click();
  await expect(bubble).toContainText('Permission requested');
  await expect(rows).toHaveCount(1);

  // The panel shows the rest with what the agent said, and the bubble goes for good.
  await page.getByTestId('show-alerts').click();
  await expect(bubble).toBeHidden();
  const panel = page.getByTestId('alerts-panel');
  const entry = panel.getByTestId('alert-entry');
  await expect(entry).toContainText('Edit src/b.ts');
  await expect(entry.getByTestId('alert-context')).toContainText(
    'I need to edit two files at once',
  );
  await expect(panel).toContainText('Answered: Allow');
  await entry.getByRole('button', { name: 'Reject' }).click();
  await expect(page.getByTestId('agent-message').last()).toContainText('Done: src/a.ts updated.');
  await expect(panel.getByTestId('alert-entry')).toHaveCount(0);

  await page.getByTestId('hide-alerts').click();
  await expect(panel).toBeHidden();
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(page.getByTestId('alerts-panel')).toBeHidden();
});

test('resizes both side panels by dragging their edge, and remembers it', async ({ page }) => {
  await openChat(page);
  await page.getByTestId('show-alerts').click();
  const drag = async (name: string, dx: number) => {
    const handle = page.getByRole('separator', { name });
    const box = await handle.boundingBox();
    if (!box) throw new Error('no handle');
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(x + dx, box.y + 200, { steps: 5 });
    await page.mouse.up();
  };
  const panel = page.getByTestId('alerts-panel');
  const sidebar = page.getByTestId('sidebar');
  const widthOf = async (locator: typeof panel) => (await locator.boundingBox())?.width ?? 0;
  // Default widths, once the panel has finished opening.
  await expect.poll(() => widthOf(panel)).toBe(360);
  const panelBefore = 360;
  const sidebarBefore = await widthOf(sidebar);

  await drag('Resize the requests panel', -60);
  await drag('Resize the conversations sidebar', 40);
  await expect.poll(() => widthOf(panel)).toBeCloseTo(panelBefore + 60, 0);
  await expect.poll(() => widthOf(sidebar)).toBeCloseTo(sidebarBefore + 40, 0);

  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect.poll(() => widthOf(panel)).toBeCloseTo(panelBefore + 60, 0);
  await expect.poll(() => widthOf(sidebar)).toBeCloseTo(sidebarBefore + 40, 0);
});

test('shows an agent error and stays usable', async ({ page }) => {
  await openChat(page);
  await send(page, 'error');
  await expect(page.getByTestId('notice')).toContainText('scenario "error"');

  await send(page, 'still there?');
  await expect(page.getByTestId('agent-message')).toContainText('still there?');
});

test('picks the model and shows it to the agent', async ({ page }) => {
  await openChat(page);
  const model = page.getByTestId('setting-model');
  const mode = page.getByTestId('setting-mode');
  await expect(model).toHaveText('Mock Fast');
  await expect(mode).toHaveText('Agent');
  await mode.click();
  await expect(page.getByRole('option', { name: 'Autopilot' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await model.click();
  await page.getByRole('option', { name: 'Mock Smart' }).click();
  await expect(model).toHaveText('Mock Smart');
  await send(page, 'settings');
  await expect(page.getByTestId('agent-message')).toContainText('Model: Mock Smart.');
});

test('follows a mode change made by the agent', async ({ page }) => {
  await openChat(page);
  await send(page, 'plan');
  await expect(page.getByTestId('agent-message')).toContainText('Switched to Plan mode.');
  await expect(page.getByTestId('setting-mode')).toHaveText('Plan');
});

test('keeps the conversation after a reload', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello');
  await expect(page.getByTestId('agent-message')).toContainText('You said: hello');

  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(page.getByTestId('user-message')).toHaveText(/hello/);
  await expect(page.getByTestId('agent-message')).toContainText('You said: hello');
});

test('resumes a pending permission request after a reload', async ({ page }) => {
  await openChat(page);
  await send(page, 'permission');
  const request = page.getByTestId('permission-request');
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();

  await page.reload();
  await expect(request).toHaveCount(1);
  await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
  await request.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(request).toContainText('Answered: Allow');
  await expect(page.getByTestId('agent-message').last()).toContainText('Done:');
  await expect(page.getByTestId('status')).toHaveText('Ready');
});

test('starts a new conversation', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello');
  await expect(page.getByTestId('agent-message')).toContainText('You said: hello');

  await expect(page.getByTestId('status')).toHaveText('Ready');

  await page.getByTestId('new-conversation').click();
  await expect(page.getByTestId('user-message')).toHaveCount(0);
  await expect(page.getByTestId('agent-message')).toHaveCount(0);

  await send(page, 'again');
  await expect(page.getByTestId('agent-message')).toContainText('You said: again');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
});

test('starting a new conversation never asks, and the old one keeps working', async ({ page }) => {
  const word = uniqueWord('slow');
  await openChat(page);
  await send(page, `slow ${word}`);
  await expect(page.getByTestId('agent-message')).toContainText('Slow chunk 1.');

  page.on('dialog', () => {
    throw new Error('unexpected dialog');
  });
  await page.getByTestId('new-conversation').click();
  await expect(page.getByTestId('user-message')).toHaveCount(0);
  await expect(page.getByTestId('status')).toHaveText('Ready');
  const old = page.getByTestId('conversation-item').filter({ hasText: word });
  await expect(old.getByTestId('conversation-working')).toBeVisible();
});

test.describe('conversations sidebar', () => {
  const all = (page: Page) => page.getByTestId('conversation-item');
  const withWord = (page: Page, word: string) => all(page).filter({ hasText: word });

  async function ready(page: Page) {
    await expect(page.getByTestId('status')).toHaveText('Ready');
  }

  async function converse(page: Page, text: string) {
    await send(page, text);
    await expect(page.getByTestId('agent-message').last()).toContainText(`You said: ${text}`);
    await ready(page);
  }

  test('lists conversations and switches between them', async ({ page }) => {
    const word = uniqueWord('w');
    await openChat(page);
    await converse(page, `hello ${word}`);
    await page.getByTestId('new-conversation').click();
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    await converse(page, `second ${word}`);

    const mine = withWord(page, word);
    await expect(mine).toHaveCount(2);
    await expect(mine.nth(0)).toContainText('second');
    await expect(mine.nth(0)).toHaveAttribute('aria-current', 'true');
    await expect(mine.nth(1)).toContainText('hello');

    await mine.nth(1).click();
    await expect(page.getByTestId('user-message')).toHaveText(`hello ${word}`);
    const answer = page.getByTestId('agent-message');
    await expect(answer).toContainText(`You said: hello ${word}`);
    await expect(answer.locator('strong')).toHaveText(`hello ${word}`);
    await expect(mine.nth(1)).toHaveAttribute('aria-current', 'true');
  });

  test('shows a conversation working in the background', async ({ page }) => {
    const word = uniqueWord('w');
    await openChat(page);
    await send(page, `slow ${word}`);
    await expect(page.getByTestId('agent-message')).toContainText('Slow chunk 1.');
    await page.getByTestId('new-conversation').click();
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    await expect(withWord(page, word).getByTestId('conversation-working')).toBeVisible();
  });

  test('shows a pending permission in the background and keeps it', async ({ page }) => {
    const word = uniqueWord('w');
    await openChat(page);
    await send(page, `permission ${word}`);
    await expect(page.getByTestId('permission-request')).toBeVisible();
    await page.getByTestId('new-conversation').click();
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    const waiting = withWord(page, word);
    await expect(waiting.getByTestId('conversation-waiting')).toBeVisible();

    await waiting.click();
    const request = page.getByTestId('permission-request');
    await expect(request.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
    await expect(request.getByRole('button', { name: 'Reject' })).toBeVisible();
  });

  test('closes the shown conversation and shows the other one', async ({ page }) => {
    const word = uniqueWord('w');
    await openChat(page);
    await converse(page, `hello ${word}`);
    await page.getByTestId('new-conversation').click();
    // Shown once its own agent has started.
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    await ready(page);
    await send(page, `slow ${word}`);
    await expect(page.getByTestId('agent-message')).toContainText('Slow chunk 1.');
    // Closing opens the most recently active other conversation. On the shared
    // server, a streaming one is reliably the freshest: it cannot be a parallel test's.
    await withWord(page, `hello ${word}`).click();
    await expect(page.getByTestId('user-message')).toHaveText(`hello ${word}`);

    const row = page.getByRole('listitem').filter({ has: withWord(page, `hello ${word}`) });
    await row.hover();
    await row.getByTestId('close-conversation').click();
    await expect(withWord(page, word)).toHaveCount(1);
    await expect(page.getByTestId('user-message')).toHaveText(`slow ${word}`);
    await expect(withWord(page, word)).toHaveAttribute('aria-current', 'true');
    await page.getByRole('button', { name: 'Stop' }).click();
    await ready(page);
  });

  test('keeps the shown conversation and the list after a reload', async ({ page }) => {
    const word = uniqueWord('w');
    await openChat(page);
    await converse(page, `hello ${word}`);
    await page.getByTestId('new-conversation').click();
    // Shown once its own agent has started.
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    await ready(page);
    await converse(page, `second ${word}`);
    await withWord(page, `hello ${word}`).click();
    await expect(page.getByTestId('user-message')).toHaveText(`hello ${word}`);

    await page.reload();
    await ready(page);
    await expect(withWord(page, word)).toHaveCount(2);
    await expect(page.getByTestId('user-message')).toHaveText(`hello ${word}`);
    await expect(withWord(page, `hello ${word}`)).toHaveAttribute('aria-current', 'true');
  });

  test('hides and shows the sidebar', async ({ page }) => {
    await openChat(page);
    await page.getByRole('button', { name: 'Hide sidebar' }).click();
    await expect(page.getByTestId('sidebar')).toBeHidden();
    await page.reload();
    await expect(page.getByTestId('sidebar')).toBeHidden();
    await page.getByRole('button', { name: 'Show sidebar' }).click();
    await expect(page.getByTestId('sidebar')).toBeVisible();
  });
});

test('notifies when the answer is ready while the tab is hidden', async ({ page }) => {
  // Simulate a hidden tab, and replace the Notification API (headless Chromium
  // cannot show notifications) with a recorder.
  await page.addInitScript({
    content: `
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      window.shownNotifications = [];
      window.Notification = class {
        static permission = 'granted';
        static requestPermission() { return Promise.resolve('granted'); }
        constructor(title, options) { window.shownNotifications.push(title + '|' + (options && options.body || '')); }
        close() {}
      };
    `,
  });
  await openChat(page);
  // Other tests' conversations may notify too (shared server): only count ours.
  const word = uniqueWord('w');
  await send(page, `hello ${word}`);
  await expect(page.getByTestId('agent-message').last()).toContainText('You said');
  await expect(page).toHaveTitle(/^● /);
  await expect
    .poll(async () => {
      const all = await page.evaluate<string[]>('window.shownNotifications');
      return all.filter((n) => n.includes(word));
    })
    .toEqual([expect.stringMatching(/^mock-agent has finished\|/)]);
});

test('shows the agent plan above the composer', async ({ page }) => {
  await openChat(page);
  await send(page, 'todo');
  const plan = page.getByTestId('plan');
  await expect(plan).toContainText('Plan completed');
  await expect(plan).toContainText('3/3');
  await plan.getByRole('button').click();
  await expect(plan.getByRole('listitem')).toHaveText([
    /Read the project files/,
    /Write the change/,
    /Run the tests/,
  ]);

  // A finished plan goes away with the next request.
  await send(page, 'hello');
  await expect(plan).toHaveCount(0);
});

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('shows the attach button', async ({ page }) => {
  await openChat(page);
  await expect(page.getByRole('button', { name: 'Attach files' })).toBeVisible();
});

test('sends an image the agent receives, and replays it after a reload', async ({ page }) => {
  await openChat(page);
  await page.getByTestId('attach-input').setInputFiles({
    name: 'tiny.png',
    mimeType: 'image/png',
    buffer: Buffer.from(TINY_PNG, 'base64'),
  });
  await expect(page.getByTestId('attachment')).toHaveCount(1);
  await send(page, 'look');
  await expect(page.getByTestId('agent-message')).toContainText('I received 1 image(s): image/png');
  await expect(page.getByTestId('user-image')).toHaveCount(1);
  await expect(page.getByTestId('attachment')).toHaveCount(0);
  await expect(page.getByTestId('status')).toHaveText('Ready');

  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(page.getByTestId('user-image')).toHaveCount(1);
});

test('Ctrl+Left at the start of a line goes to the line above', async ({ page }) => {
  await openChat(page);
  const input = page.getByRole('textbox', { name: 'Message' });
  await input.fill('Tell me:\n- the languages');
  // No DOM types here: the textarea as far as this test needs it.
  interface Area {
    selectionStart: number;
    setSelectionRange(start: number, end: number): void;
  }
  await input.evaluate((el) => {
    (el as unknown as Area).setSelectionRange(9, 9);
  });
  await input.press('Control+ArrowLeft');
  expect(await input.evaluate((el) => (el as unknown as Area).selectionStart)).toBe(8);
});

test('recalls sent messages with the arrow keys, even after a reload', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello');
  await expect(page.getByTestId('agent-message').last()).toContainText('You said');
  const input = page.getByRole('textbox', { name: 'Message' });
  await expect(input).toBeEnabled();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('hello');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('');

  await page.reload();
  await expect(input).toBeEnabled();
  await input.press('ArrowUp');
  await expect(input).toHaveValue('hello');
});

test('autocompletes slash commands and runs them', async ({ page }) => {
  await openChat(page);
  const input = page.getByRole('textbox', { name: 'Message' });
  await input.fill('/');
  const menu = page.getByTestId('command-menu');
  await expect(menu).toBeVisible();
  for (const name of ['/usage', '/review', '/compact']) {
    await expect(menu.getByRole('option', { name })).toBeVisible();
  }
  for (const name of ['/model', '/allow-all', '/autopilot', '/permissions']) {
    await expect(menu.getByRole('option', { name })).toHaveCount(0);
  }

  await input.fill('/us');
  await input.press('Enter');
  await expect(input).toHaveValue('/usage ');
  await input.press('Enter');
  await expect(page.getByTestId('agent-message').last()).toContainText('Ran command /usage.');

  await expect(input).toBeEnabled();
  await send(page, '/allow-all on');
  await expect(page.getByText('/allow-all is disabled here')).toBeVisible();
});

test.describe('folder picker', () => {
  const packages = path.resolve('packages');

  test('starts a conversation in another folder and keeps it for the next one', async ({
    page,
  }) => {
    await openChat(page);
    await page.getByTestId('change-folder').click();
    const input = page.getByTestId('folder-input');
    await expect(input).toBeFocused();
    await input.fill(`${packages}/`);
    const options = page.getByTestId('folder-option');
    await expect(options.filter({ hasText: /^web$/ })).toBeVisible();
    await expect(options.filter({ hasText: /^server$/ })).toBeVisible();

    await input.pressSequentially('w');
    await expect(options).toHaveText(['web']);
    await input.press('Tab');
    await expect(input).toHaveValue(`${packages}/web/`);
    await input.press('Enter');

    await expect(page.getByTestId('folder-picker')).toHaveCount(0);
    await expect(page.getByTestId('change-folder')).toContainText(`${packages}/web`);
    await expect(page.getByTestId('conversation-folder').first()).toHaveText('web');

    await page.getByTestId('new-conversation').click();
    await expect(page.getByTestId('conversation-item')).toHaveCount(1);
    await expect(page.getByTestId('change-folder')).toContainText(`${packages}/web`);
    await page.getByTestId('sidebar-new-conversation').click();
    await expect(page.getByTestId('change-folder')).toContainText(`${packages}/web`);
  });

  test('opens from the sidebar and reports a missing folder', async ({ page }) => {
    await openChat(page);
    await page.getByTestId('new-more').click();
    await page.getByTestId('new-choice-folder').click();
    const input = page.getByTestId('folder-input');
    await input.fill(`${packages}/missing-folder/x`);
    await expect(page.getByTestId('folder-error')).toContainText('No such directory');
    await input.fill(`${packages}/missing-folder`);
    await input.press('Enter');
    await expect(page.getByTestId('folder-error')).toContainText('No such directory');
    await expect(page.getByTestId('folder-picker')).toBeVisible();
    await input.press('Escape');
    await expect(page.getByTestId('folder-picker')).toHaveCount(0);
  });
});

test('resumes a past session from the history', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello');
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(page.getByTestId('agent-message').locator('strong')).toHaveText('hello');

  // Closing the only conversation makes the server start another one.
  await page.getByTestId('conversation-item').first().hover();
  await page.getByTestId('close-conversation').first().click();
  await expect(page.getByTestId('user-message')).toHaveCount(0);

  await page.getByTestId('history-toggle').click();
  const row = page.getByTestId('past-session').filter({ hasText: 'hello' });
  await expect(row).toHaveCount(1);
  await row.click();

  await expect(page.getByTestId('user-message')).toHaveText(/hello/);
  await expect(page.getByTestId('agent-message').locator('strong')).toHaveText('hello');
  await expect(page.getByTestId('conversation-item').filter({ hasText: 'hello' })).toHaveCount(1);
  await expect(page.getByTestId('past-session')).toHaveCount(0);
});

test('mentions a file with @ and sends it as a link', async ({ page }) => {
  await openChat(page);
  const input = page.getByLabel('Message');
  await input.fill('explain @agent.t');
  const options = page.getByTestId('file-option');
  await expect(options.first()).toBeVisible();
  await expect(
    page.getByTestId('file-menu').getByLabel('packages/mock-agent/src/agent.ts'),
  ).toBeVisible();
  await page.getByTestId('file-menu').getByLabel('packages/mock-agent/src/agent.ts').hover();
  await input.press('Enter');
  await expect(input).toHaveValue('explain @packages/mock-agent/src/agent.ts ');
  await input.press('Enter');

  await expect(page.getByTestId('file-mention')).toHaveText('packages/mock-agent/src/agent.ts');
  await expect(page.getByTestId('agent-message')).toContainText(
    'I received 1 file link(s): packages/mock-agent/src/agent.ts',
  );
});

test('streams a shell command live, then collapses it', async ({ page }) => {
  await openChat(page);
  await send(page, 'run');
  await page.getByTestId('permission-request').getByRole('button', { name: 'Allow once' }).click();

  const output = page.getByTestId('command-output');
  await expect(page.getByTestId('tool-call')).toContainText('npm test');
  await expect(output).toBeVisible();
  await expect(output).toContainText('test 2 of 6 passed');
  await expect(page.getByTestId('agent-message').last()).toContainText('All tests passed.');
  await expect(output).toBeHidden();
  await expect(page.getByTestId('exit-code')).toHaveText('exit code 0');
  await expect(output).not.toContainText('exited with code');
});

test('remembers "Always allow" for a program and lists it', async ({ page }) => {
  await openChat(page);
  await send(page, 'run');
  await expect(page.getByTestId('permission-hint')).toContainText('every npm command');
  await page.getByRole('button', { name: 'Always allow' }).click();
  await expect(page.getByTestId('agent-message').last()).toContainText('All tests passed.');

  const pill = page.getByTestId('grants');
  await expect(pill).toHaveText('1 always allowed');
  await pill.click();
  await expect(page.getByTestId('grants-popover')).toContainText('npm');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('grants-popover')).toBeHidden();

  await send(page, 'run');
  await expect(page.getByTestId('agent-message')).toHaveCount(2);
  await expect(page.getByTestId('permission-request')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Allow once' })).toHaveCount(0);
  await expect(page.getByTestId('status')).toHaveText('Ready');
});

test('keeps a failed command open', async ({ page }) => {
  await openChat(page);
  await send(page, 'run fail');
  await page.getByTestId('permission-request').getByRole('button', { name: 'Allow once' }).click();

  await expect(page.getByTestId('agent-message').last()).toContainText('The tests failed.');
  const output = page.getByTestId('command-output');
  await expect(output).toBeVisible();
  await expect(output).toContainText('FAILED');
  await expect(page.getByTestId('exit-code')).toHaveText('exit code 1');
});

test('exports the conversation as Markdown', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello');
  await expect(page.getByTestId('status')).toHaveText('Ready');

  const row = page.getByTestId('conversation-item').locator('xpath=..');
  await row.hover();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    row.getByTestId('export-conversation').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^hello-\d{8}-\d{4}\.md$/);
  const content = readFileSync(await download.path(), 'utf8');
  expect(content).toContain('## You');
  expect(content).toContain('hello');
  expect(content).toContain('## Agent');
  expect(content).toContain('You said: **hello**');
});

test.describe('theme', () => {
  test.use({ colorScheme: 'light' });

  const luminance = async (page: Page): Promise<number> =>
    page.evaluate<number>(`(() => {
      const [r = 0, g = 0, b = 0] = (getComputedStyle(document.body).backgroundColor.match(/[\\d.]+/g) ?? []).map(Number);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    })()`);

  test('chooses dark, keeps it after a reload, and goes back to system', async ({ page }) => {
    await openChat(page);
    expect(await luminance(page)).toBeGreaterThan(0.8);

    // One button; the choices in its menu.
    await expect(page.getByTestId('theme-dark')).toHaveCount(0);
    await page.getByTestId('theme-toggle').click();
    await page.getByTestId('theme-dark').click();
    await expect(page.getByRole('menu')).toHaveCount(0);
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await luminance(page)).toBeLessThan(0.2);

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByTestId('theme-toggle')).toHaveAccessibleName('Theme: Dark');
    expect(await luminance(page)).toBeLessThan(0.2);

    await page.getByTestId('theme-toggle').click();
    await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('theme-system').click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme');
    expect(await luminance(page)).toBeGreaterThan(0.8);
  });
});

test('renames a conversation, and clearing the name restores the automatic title', async ({
  page,
}) => {
  await openChat(page);
  const word = uniqueWord('rn');
  await send(page, word);
  await expect(page.getByTestId('status')).toHaveText('Ready');
  const row = page.getByTestId('conversation-item').filter({ hasText: word });
  await expect(row).toBeVisible();

  const rename = async (title: string) => {
    const li = page.locator('.conv-row').first();
    await li.hover();
    await li.getByTestId('rename-conversation').click();
    const input = li.getByTestId('rename-input');
    await input.fill(title);
    await input.press('Enter');
  };

  await rename('My task');
  const named = page.getByTestId('conversation-item').filter({ hasText: 'My task' });
  await expect(named).toBeVisible();

  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(named).toBeVisible();

  await send(page, `${word} again`);
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(named).toBeVisible();

  const li = page.locator('.conv-row').first();
  await li.hover();
  await li.getByTestId('rename-conversation').click();
  await li.getByTestId('rename-input').fill('');
  await li.getByTestId('rename-input').press('Enter');
  await expect(page.getByTestId('conversation-item').filter({ hasText: word })).toBeVisible();
  await expect(page.getByTestId('conversation-item').filter({ hasText: 'My task' })).toHaveCount(0);
});

test('groups what each sub-agent does in its own card', async ({ page }) => {
  await openChat(page);
  await send(page, 'subagents');
  await expect(page.getByTestId('status')).toHaveText('Ready');

  // Both sub-agents fold into one activity line between the agent's messages.
  const activity = page.getByTestId('activity');
  await expect(activity).toHaveCount(1);
  await expect(activity).toHaveAttribute('data-status', 'completed');
  await expect(activity.getByTestId('activity-label')).toHaveText('2 sub-agents');
  await activity.getByRole('button', { expanded: false }).first().click();

  const cards = page.getByTestId('subagent');
  await expect(cards).toHaveCount(2);
  await expect(cards.nth(0)).toContainText('Explore the server');
  await expect(cards.nth(1)).toContainText('search_code_subagent');
  for (const card of [cards.nth(0), cards.nth(1)]) {
    await expect(card).toHaveAttribute('data-status', 'completed');
    await expect(card.getByTestId('subagent-activity')).toHaveText('1 tool call');
  }
  // The main agent's messages stay whole and apart from the sub-agents' answers.
  await expect(page.locator('.messages > [data-testid="agent-message"]')).toHaveText([
    /I will ask two sub-agents\./,
    /Both sub-agents are done\./,
  ]);

  await cards.nth(0).getByRole('button', { expanded: false }).click();
  await expect(cards.nth(0)).toContainText('Viewing packages/server/src/app.ts');
  await expect(cards.nth(0).getByTestId('agent-message')).toContainText(
    'The server keeps conversations in memory.',
  );
  await expect(cards.nth(0)).not.toContainText('reducer');

  await page.reload();
  await expect(page.getByTestId('subagent')).toHaveCount(2);
  await expect(page.getByTestId('subagent').nth(1)).toContainText('search_code_subagent');
});

test('attaches files of any type for the agent to read', async ({ page }) => {
  await openChat(page);
  await expect(page.getByRole('button', { name: 'Attach files' })).toBeVisible();
  await page.getByTestId('attach-input').setInputFiles([
    { name: 'notes.md', mimeType: 'text/markdown', buffer: Buffer.from('# The word is PAPAYA\n') },
    { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n') },
    { name: 'data.zip', mimeType: 'application/zip', buffer: Buffer.from([0x50, 0x4b, 3, 4, 0]) },
  ]);
  const chips = page.getByTestId('file-attachment');
  await expect(chips).toHaveCount(3);
  for (const chip of await chips.all()) await expect(chip).toHaveAttribute('data-status', 'ready');
  await send(page, 'read them');

  await expect(page.getByTestId('user-attachment')).toHaveText([
    /notes\.md/,
    /report\.pdf/,
    /data\.zip/,
  ]);
  const answer = page.getByTestId('agent-message');
  await expect(answer).toContainText(
    'I received 1 embedded file(s): report.pdf (application/pdf).',
  );
  await expect(answer).toContainText('I read 1 attached text file(s): notes.md.');
  await expect(answer).toContainText('I received 1 file link(s): data.zip');
  await expect(answer.locator('strong').first()).toHaveText('read them');
  await expect(chips).toHaveCount(0);

  await page.reload();
  await expect(page.getByTestId('user-attachment')).toHaveCount(3);
});

test.describe('scrolling', () => {
  // No DOM types here: the scroll container as far as these tests need it.
  interface Scroller {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  }
  const position = (page: Page) =>
    page.locator('.scroll').evaluate((node) => {
      const el = node as unknown as Scroller;
      return { top: Math.round(el.scrollTop), max: el.scrollHeight - el.clientHeight };
    });

  test('reopens a long conversation at its bottom', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 600 });
    await openChat(page);
    // The race it guards against is timing-dependent: see useAutoScroll.test.tsx.
    for (let i = 1; i <= 6; i++) {
      await send(page, `long ${String(i)}`);
      await expect(page.getByTestId('status')).toHaveText('Ready');
    }
    await page.getByTestId('new-conversation').click();
    await expect(page.getByTestId('user-message')).toHaveCount(0);
    await expect(page.getByTestId('status')).toHaveText('Ready');
    await send(page, 'short');
    await expect(page.getByTestId('status')).toHaveText('Ready');

    await page.getByTestId('conversation-item').filter({ hasText: 'long 1' }).click();
    await expect(page.getByTestId('user-message').last()).toHaveText('long 6');
    await expect
      .poll(async () => {
        const { top, max } = await position(page);
        return max > 300 && top >= max - 2;
      })
      .toBe(true);
    await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toHaveCount(0);
  });

  test('stays where the user scrolled while the agent writes', async ({ page }) => {
    await page.setViewportSize({ width: 1000, height: 600 });
    await openChat(page);
    // Enough content to scroll.
    for (let i = 1; i <= 3; i++) {
      await send(page, `fill ${String(i)}`);
      await expect(page.getByTestId('status')).toHaveText('Ready');
    }
    await send(page, 'slow');
    await expect(page.getByText(/Slow chunk 10\./)).toBeVisible({ timeout: 15_000 });
    await page.mouse.move(500, 300);
    await page.mouse.wheel(0, -400);
    await expect(page.getByRole('button', { name: 'Scroll to bottom' })).toBeVisible();
    const held = await position(page);
    await page.waitForTimeout(600);
    const later = await position(page);
    expect(later.max).toBeGreaterThan(held.max);
    expect(later.top).toBe(held.top);

    await page.getByRole('button', { name: 'Scroll to bottom' }).click();
    await expect
      .poll(async () => {
        const { top, max } = await position(page);
        return top >= max - 2;
      })
      .toBe(true);
    await page.getByRole('button', { name: 'Stop' }).click();
  });
});

test('shows a new conversation at once, while its agent starts', async ({ page }) => {
  // The mock takes 1.5 s to create a session in a slow-start-* folder.
  const folder = mkdtempSync(path.join(tmpdir(), 'slow-start-'));
  await openChat(page);
  await page.getByTestId('change-folder').click();
  await page.getByTestId('folder-input').fill(folder);
  await page.getByTestId('folder-input').press('Enter');
  await expect(page.getByTestId('folder-picker')).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await send(page, 'first');
  await expect(page.getByTestId('status')).toHaveText('Ready');

  await page.getByTestId('new-conversation').click();
  const starting = page.getByTestId('conversation-starting');
  await expect(starting).toBeVisible({ timeout: 500 });
  await expect(starting).toContainText('Starting a new conversation');
  await expect(starting).toContainText(folder);
  await expect(page.getByTestId('user-message')).toHaveCount(0);
  await expect(page.getByTestId('status')).toHaveText('Starting agent…');
  // Sent meanwhile: it goes by itself once the conversation is ready.
  await send(page, 'early');
  await expect(page.getByRole('button', { name: 'Send' })).toHaveAttribute('data-queued', 'true');
  await expect(page.getByTestId('user-message')).toHaveCount(0);

  await expect(starting).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByTestId('user-message')).toHaveText('early');
  await expect(page.getByTestId('agent-message')).toContainText('You said: early');
});

test('shows the account usage as a ring, with the details on click', async ({ page }) => {
  // The mock agent has no quotas (Copilot's headless mode): add them to what the server sends.
  const usage = {
    login: 'someone',
    quotas: [
      { id: 'chat', unlimited: true, entitlement: 0, used: 0, remainingPercent: 100, overage: 0 },
      {
        id: 'premium_interactions',
        unlimited: false,
        entitlement: 300,
        used: 240,
        remainingPercent: 20,
        overage: 0,
        resetDate: '2027-01-01T00:00:00.000Z',
      },
    ],
    updatedAt: Date.now(),
  };
  await page.routeWebSocket(/\/ws/, (ws) => {
    const server = ws.connectToServer();
    let injected = false;
    server.onMessage((message) => {
      ws.send(message);
      if (!injected) {
        injected = true;
        ws.send(JSON.stringify({ type: 'account_usage', usage }));
      }
    });
  });
  await openChat(page);

  const ring = page.getByTestId('account-ring');
  await expect(ring).toHaveAccessibleName('Account usage. Premium requests: 80% used');
  await expect(ring).toHaveClass(/usage-warn/);
  await expect(page.getByTestId('account-usage')).not.toContainText('Chat');

  await ring.click();
  const pop = page.getByRole('dialog', { name: /Copilot usage/ });
  await expect(pop).toContainText('60 left');
  await expect(pop).toContainText('240 of 300 used');
  await expect(pop).not.toContainText('Chat');
  await page.keyboard.press('Escape');
  await expect(pop).toBeHidden();
  await expect(ring).toBeFocused();
});

test('resizes the composer from its top edge, and remembers it', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await openChat(page);
  const input = page.getByLabel('Message');
  const handle = page.getByRole('separator', { name: 'Resize the composer' });
  const height = async () => (await input.boundingBox())?.height ?? 0;
  const dragBy = async (dy: number) => {
    const box = await handle.boundingBox();
    if (!box) throw new Error('no handle');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + dy / 2);
    await page.mouse.move(x, y + dy);
    await page.mouse.up();
  };

  const oneLine = await height();
  await dragBy(-200);
  expect(await height()).toBeCloseTo(oneLine + 200, -1);
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  expect(await height()).toBeCloseTo(oneLine + 200, -1);
  const set = await height();

  // Longer text grows it beyond that height, up to 70 % of the window.
  await input.fill(Array.from({ length: 40 }, (_, i) => `line ${String(i)}`).join('\n'));
  await expect.poll(height).toBeCloseTo(800 * 0.7, -1);

  // Made smaller by hand: kept while writing, even below its text.
  await dragBy(450);
  const small = await height();
  expect(small).toBeLessThan(set);
  await input.press('End');
  await input.pressSequentially('\nmore');
  expect(await height()).toBe(small);

  // Sent: the next message starts at the height set last.
  await input.press('Enter');
  await expect(input).toHaveValue('');
  expect(await height()).toBe(small);
});

test.describe('templates', () => {
  const web = path.resolve('packages/web');

  test('creates a template, starts a conversation from it, and folds its pre-prompt', async ({
    page,
  }) => {
    await openChat(page);
    await page.getByTestId('new-more').click();
    const dialog = page.getByTestId('new-dialog');
    await dialog.getByTestId('new-choice-create').click();
    await dialog.getByTestId('template-name').fill('Bug fix');
    await dialog.getByTestId('template-title').fill('Bug fix — {{issue}}');
    await dialog.getByTestId('template-folder').fill(web);
    await dialog
      .getByTestId('template-prompt')
      .fill('You help with issue {{issue}}.\nKeep notes in {{notes}}.');
    await expect(dialog.getByTestId('template-variables')).toHaveText('Asked at the start: issue');
    await dialog.getByTestId('template-save').click();

    // Saved: back to the list.
    const item = dialog.getByTestId('template-item');
    await expect(item).toHaveCount(1);
    await expect(item).toContainText('Bug fix');
    await expect(item).toContainText(web);
    await item.getByTestId('template-open').click();
    await dialog.getByTestId('template-value').fill('BUG-42');
    await expect(dialog.getByTestId('template-title-preview')).toHaveText('Bug fix — BUG-42');
    await dialog.getByTestId('template-value').press('Enter');

    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('status')).toHaveText('Ready');
    const current = page.locator('.conv-row[data-current="true"]');
    await expect(current).toContainText('Bug fix — BUG-42');
    await expect(current.getByTestId('conversation-template')).toHaveText('Bug fix');
    await expect(page.getByTestId('change-folder')).toContainText(web);

    await send(page, 'first look');
    await expect(page.getByTestId('user-message')).toHaveText('first look');
    const note = page.getByTestId('template-prompt');
    await expect(note).toHaveCount(1);
    await expect(note.getByRole('button')).toHaveText('Template: Bug fix');
    await note.getByRole('button').click();
    await expect(note).toContainText('You help with issue BUG-42.');
    await expect(note).toContainText(
      /Keep notes in \/.+\/omniscient\/notes\/bug-fix\/bug-fix-bug-42\.md\./,
    );
    // The agent got the pre-prompt.
    await expect(page.getByTestId('agent-message')).toContainText('BUG-42');
    await expect(page.getByTestId('status')).toHaveText('Ready');

    // Only in front of the first message.
    await send(page, 'second look');
    await expect(page.getByTestId('user-message')).toHaveCount(2);
    await expect(page.getByTestId('template-prompt')).toHaveCount(1);
  });

  test('duplicates and deletes templates, and leads to the folder picker', async ({ page }) => {
    await openChat(page);
    await page.getByTestId('new-more').click();
    const dialog = page.getByTestId('new-dialog');
    await dialog.getByTestId('new-choice-create').click();
    await dialog.getByTestId('template-name').fill('Review');
    await dialog.getByTestId('template-prompt').fill('Review the changes.');
    await dialog.getByTestId('template-save').click();
    await expect(dialog.getByTestId('template-item')).toHaveCount(1);

    await dialog.getByRole('button', { name: 'Duplicate Review' }).click();
    await expect(dialog.getByTestId('template-name')).toHaveValue('Review (copy)');
    await dialog.getByTestId('template-save').click();
    await expect(dialog.getByTestId('template-item')).toHaveCount(2);

    await dialog.getByRole('button', { name: 'Delete Review (copy)' }).click();
    await dialog.getByTestId('template-delete-confirm').click();
    await expect(dialog.getByTestId('template-item')).toHaveCount(1);
    await expect(dialog.getByTestId('template-item')).toHaveText(/^Review/);

    // A template with no variable starts at once, in the server's folder.
    await dialog.getByTestId('template-open').click();
    await dialog.getByTestId('template-start-button').click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.locator('.conv-row[data-current="true"]').getByTestId('conversation-template'),
    ).toHaveText('Review');

    await page.getByTestId('new-more').click();
    await page.getByTestId('new-choice-folder').click();
    await expect(page.getByTestId('new-dialog')).toHaveCount(0);
    await expect(page.getByTestId('folder-picker')).toBeVisible();
  });
});

test.describe('questions', () => {
  test('answers a two-choice question from the bubble, in place of its ask_user call', async ({
    page,
  }) => {
    await openChat(page);
    await fillChat(page);
    await send(page, 'question');
    const card = page.getByTestId('question-card');
    await expect(card).toContainText('Which color do you prefer?');
    await scrollChatUp(page);
    // The question replaces the tool call that asks it.
    await expect(page.getByText('ask_user')).toHaveCount(0);
    await expect(page.getByTestId('alerts-badge')).toHaveText('1');

    const bubble = page.getByTestId('permission-bubble');
    await expect(bubble).toContainText('The agent asks');
    await bubble.getByRole('button', { name: 'Blue' }).click();

    await expect(card.getByTestId('question-state')).toHaveText('Answered');
    await expect(card.getByTestId('question-answer')).toHaveText('Blue');
    await expect(bubble).toHaveCount(0);
    await expect(page.getByTestId('agent-message').last()).toContainText(
      'User responded: {"color":"Blue"}',
    );
    await expect(page.getByTestId('status')).toHaveText('Ready');
  });

  test('fills a form with several fields, checked before it is sent', async ({ page }) => {
    await openChat(page);
    await send(page, 'form');
    const card = page.getByTestId('question-card');
    await expect(card).toContainText('Please provide the deployment details.');
    await expect(card.getByTestId('question-field')).toHaveCount(5);

    await card.getByTestId('question-send').click();
    await expect(card.getByTestId('question-error')).toHaveText('Summary is required');

    await card.getByLabel('Summary').fill('New login page');
    await card.getByLabel('Priority').fill('9');
    await card.getByTestId('question-send').click();
    await expect(card.getByTestId('question-error')).toHaveText('Priority must be at most 5');
    await card.getByLabel('Priority').fill('3');
    await card.getByRole('group', { name: 'Urgent' }).getByLabel('Yes').check();
    await card.getByLabel('Europe').check();
    await card.getByLabel('dev').check();
    await card.getByLabel('prod').check();
    await card.getByTestId('question-send').click();

    await expect(card.getByTestId('question-state')).toHaveText('Answered');
    await expect(card.getByTestId('question-answer')).toHaveText(
      'Summary: New login page · Priority: 3 · Urgent: Yes · Target: Europe · Environments: dev, prod',
    );
    await expect(page.getByTestId('agent-message').last()).toContainText(
      'User responded: {"summary":"New login page","priority":3,"urgent":true,"target":"eu","environments":["dev","prod"]}',
    );
  });

  test('answers from the side panel, and a stopped turn dismisses the question', async ({
    page,
  }) => {
    await openChat(page);
    await send(page, 'form');
    await page.getByTestId('show-alerts').click();
    const panel = page.getByTestId('alerts-panel');
    await expect(panel.getByTestId('question-card')).toContainText('deployment details');
    await panel.getByTestId('question-skip').click();
    await expect(page.locator('.messages').getByTestId('question-state')).toHaveText('Skipped');
    await expect(page.getByTestId('agent-message').last()).toContainText('User declined');
    await page.getByTestId('hide-alerts').click();
    await expect(page.getByTestId('status')).toHaveText('Ready');

    await send(page, 'question');
    await expect(page.getByTestId('question-card').last()).toContainText('Which color');
    await page.getByRole('button', { name: 'Stop' }).click();
    await expect(page.getByTestId('question-card').last().getByTestId('question-state')).toHaveText(
      'No longer asked',
    );
    await expect(page.getByTestId('permission-bubble')).toHaveCount(0);
  });
});

test('shows the logo: still in the sidebar until an agent works, moving on the empty screen', async ({
  page,
}) => {
  await openChat(page);
  const href = await page.locator('link[rel="icon"]').getAttribute('href');
  expect(href).toMatch(/^data:image\/svg\+xml,/);
  const brand = page.getByTestId('brand');
  await expect(brand).toContainText('Omniscient');
  await expect(brand.getByTestId('logo')).toHaveAttribute('data-animated', 'false');
  await expect(page.locator('.empty-state').getByTestId('logo')).toHaveAttribute(
    'data-animated',
    'true',
  );

  await send(page, 'slow');
  await expect(brand.getByTestId('logo')).toHaveAttribute('data-animated', 'true');
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect(brand.getByTestId('logo')).toHaveAttribute('data-animated', 'false');
});

test('keeps the preferences saved under the old name, agent-web-ui', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded') !== null) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem('agent-web-ui.theme', 'dark');
    localStorage.setItem('agent-web-ui.sidebar-width', '320');
  });
  await openChat(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const keys = await page.evaluate(() => ({
    theme: localStorage.getItem('omniscient.theme'),
    width: localStorage.getItem('omniscient.sidebar-width'),
    old: Object.keys(localStorage).filter((k) => k.startsWith('agent-web-ui.')),
  }));
  expect(keys).toEqual({ theme: 'dark', width: '320', old: [] });
});

test('answers a question with Other, as free text', async ({ page }) => {
  await openChat(page);
  await send(page, 'question');
  const card = page.getByTestId('question-card');
  await card.getByTestId('question-other').click();
  await card.getByTestId('question-other-input').fill('Green, with a bit of yellow');
  await card.getByTestId('question-other-input').press('Enter');
  await expect(card.getByTestId('question-answer')).toHaveText('Green, with a bit of yellow');
  await expect(page.getByTestId('agent-message').last()).toContainText(
    'User responded: {"color":"Green, with a bit of yellow"}',
  );
});

test('clears the context with /clear: a fresh session, an empty chat', async ({ page }) => {
  await openChat(page);
  await send(page, 'hello before');
  await expect(page.getByTestId('status')).toHaveText('Ready');

  await page.getByLabel('Message').fill('/cle');
  await expect(page.getByRole('option', { name: /clear/ })).toBeVisible();
  await page.getByLabel('Message').fill('/clear');
  await page.getByLabel('Message').press('Enter');

  await expect(page.getByTestId('user-message')).toHaveCount(0);
  await expect(page.getByTestId('notice')).toHaveText(/^Context cleared · /);
  await expect(page.getByTestId('status')).toHaveText('Ready');
  // The conversation stays, with its title.
  await expect(page.getByTestId('conversation-item')).toHaveCount(1);
  await expect(page.getByTestId('conversation-item')).toContainText('hello before');

  await send(page, 'hello after');
  await expect(page.getByTestId('user-message')).toHaveCount(1);
  await page.reload();
  await expect(page.getByTestId('status')).toHaveText('Ready');
  await expect(page.getByTestId('notice')).toHaveText(/^Context cleared · /);
  await expect(page.getByTestId('user-message')).toHaveText('hello after');
});
