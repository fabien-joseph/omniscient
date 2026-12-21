import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { UsageIndicator } from './UsageIndicator.tsx';

describe('UsageIndicator', () => {
  it('shows an empty bar without usage', async () => {
    render(<UsageIndicator usage={null} />);
    const el = screen.getByTestId('usage');
    expect(el).toHaveAttribute('aria-valuenow', '0');
    expect(el.querySelector('.usage-bar')).toBeEmptyDOMElement();
    await userEvent.hover(el);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Context: no usage reported yet');
  });

  it('shows a bar, with percent, tokens and cost in its tooltip', async () => {
    render(
      <UsageIndicator
        usage={{
          usedTokens: 15_360,
          contextSize: 128_000,
          cost: { amount: 0.02, currency: 'USD' },
        }}
      />,
    );
    const el = screen.getByTestId('usage');
    expect(el).toHaveTextContent('');
    expect(el).toHaveAttribute('aria-valuenow', '12');
    expect(el.querySelector('.usage-bar-fill')).toHaveStyle({ width: '12%' });
    await userEvent.hover(el);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'Context: 15k of 128k tokens used (12%) · cost $0.02',
    );
    expect(el).toHaveClass('usage-ok');
  });

  it.each([
    [69_000, 'usage-ok'],
    [70_000, 'usage-warn'],
    [89_000, 'usage-warn'],
    [90_000, 'usage-danger'],
  ])('uses the right level at %i/100000 tokens', (usedTokens, className) => {
    render(<UsageIndicator usage={{ usedTokens, contextSize: 100_000 }} />);
    expect(screen.getByTestId('usage')).toHaveClass(className);
  });
});
