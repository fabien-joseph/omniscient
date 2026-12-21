import type { AccountQuota, AccountUsage as Usage } from '@omniscient/shared';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatReducer, initialChatState } from '../chat/state.ts';
import { AccountUsage } from './AccountUsage.tsx';

const unlimitedChat: AccountQuota = {
  id: 'chat',
  unlimited: true,
  entitlement: 0,
  used: 0,
  remainingPercent: 100,
  overage: 0,
};

const premium: AccountQuota = {
  id: 'premium_interactions',
  unlimited: false,
  entitlement: 300,
  used: 88,
  remainingPercent: 70.6,
  overage: 0,
  resetDate: '2027-01-01T00:00:00.000Z',
};

const usage: Usage = {
  login: 'someone',
  quotas: [
    unlimitedChat,
    premium,
    {
      id: 'completions',
      unlimited: true,
      entitlement: 0,
      used: 0,
      remainingPercent: 100,
      overage: 0,
    },
  ],
  updatedAt: Date.now() - 3 * 60_000,
};

describe('AccountUsage', () => {
  it('shows one ring for the limited quota, and no unlimited quota', () => {
    render(<AccountUsage usage={usage} />);
    expect(screen.queryByText('someone')).not.toBeInTheDocument();
    const ring = screen.getByTestId('account-ring');
    expect(ring).toHaveAccessibleName('Account usage. Premium requests: 29.4% used');
    expect(ring).toHaveClass('usage-ok');
    expect(ring).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/Chat|Completions|Unlimited/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('account-popover')).not.toBeInTheDocument();
  });

  it('shows the details of each limited quota on click', async () => {
    render(<AccountUsage usage={usage} />);
    const ring = screen.getByTestId('account-ring');
    await userEvent.click(ring);
    expect(ring).toHaveAttribute('aria-expanded', 'true');
    const pop = screen.getByRole('dialog', { name: /Copilot usage/ });
    const quotas = screen.getAllByTestId('account-quota');
    expect(quotas).toHaveLength(1);
    expect(quotas[0]).toHaveTextContent('Premium requests212 left');
    expect(quotas[0]).toHaveTextContent(/88 of 300 used · 70.6% left · resets /);
    expect(pop).toHaveTextContent('Updated 3 min ago');
    expect(pop).not.toHaveTextContent(/Chat|Completions/);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(ring).toHaveFocus();
  });

  it('rings the most used quota, colored by its level, and shows the overage', async () => {
    const two: Usage = {
      quotas: [
        { ...premium, id: 'chat', used: 50, remainingPercent: 83.3 },
        { ...premium, used: 320, remainingPercent: 0, overage: 20 },
      ],
      updatedAt: Date.now(),
    };
    render(<AccountUsage usage={two} />);
    const ring = screen.getByTestId('account-ring');
    expect(ring).toHaveAccessibleName('Account usage. Premium requests: 100% used');
    expect(ring).toHaveClass('usage-danger');
    await userEvent.click(ring);
    const [chatRow, premiumRow] = screen.getAllByTestId('account-quota');
    expect(chatRow).toHaveTextContent('Chat250 left');
    expect(premiumRow).toHaveTextContent('Premium requests0 left');
    expect(premiumRow).toHaveTextContent('20 over the quota');
  });

  describe('pace', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('marks where the usage should be, also on a quota without its own reset date', async () => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 20, 12) });
      const { resetDate, ...undated } = premium;
      expect(resetDate).toBeDefined();
      render(
        <AccountUsage usage={{ ...usage, quotas: [premium, { ...undated, id: 'completions' }] }} />,
      );
      await userEvent.click(screen.getByTestId('account-ring'));
      expect(screen.getAllByTestId('account-pace')).toHaveLength(2);
      // A Sunday; the total depends on the holidays of the time zone.
      for (const quota of screen.getAllByTestId('account-quota')) {
        expect(quota).toHaveTextContent(
          /Now: day off, 14 of 2[23] working days passed · 6[14]% exp/,
        );
      }
    });

    it('marks nothing without a reset date', async () => {
      const { resetDate, ...undated } = premium;
      expect(resetDate).toBeDefined();
      render(<AccountUsage usage={{ ...usage, quotas: [undated] }} />);
      await userEvent.click(screen.getByTestId('account-ring'));
      expect(screen.queryByTestId('account-pace')).not.toBeInTheDocument();
    });
  });

  it('shows no ring when every quota is unlimited', () => {
    render(<AccountUsage usage={{ ...usage, quotas: [unlimitedChat] }} />);
    expect(screen.getByText('Copilot')).toBeInTheDocument();
    expect(screen.queryByTestId('account-ring')).not.toBeInTheDocument();
  });

  it('closes on an outside click', async () => {
    render(<AccountUsage usage={usage} />);
    await userEvent.click(screen.getByTestId('account-ring'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(document.body);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('is kept by the chat state when the server sends it', () => {
    const state = chatReducer(initialChatState, {
      type: 'server',
      message: { type: 'account_usage', usage },
    });
    expect(state.accountUsage).toBe(usage);
  });
});
