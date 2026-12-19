import type { ProjectMapStatus } from '@omniscient/shared';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectMaps } from './ProjectMaps.tsx';

const MAPS_KEY = 'omniscient.maps-open';

function nth(list: HTMLElement[], index: number): HTMLElement {
  const element = list[index];
  if (!element) throw new Error('missing element');
  return element;
}

function parentOf(el: HTMLElement): HTMLElement {
  if (!el.parentElement) throw new Error('missing parent');
  return el.parentElement;
}

function mapStatus(overrides: Partial<ProjectMapStatus> = {}): ProjectMapStatus {
  return {
    project: 'orders',
    name: 'Orders',
    state: 'stale',
    reasons: ['src/orders.ts deleted', 'src/intake.ts added'],
    ref: 'main',
    commitRead: 'abc123',
    changedFiles: 2,
    fetched: true,
    updating: false,
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ProjectMaps', () => {
  it('renders nothing when maps is null or empty', () => {
    const { container, rerender } = render(<ProjectMaps maps={null} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<ProjectMaps maps={{ items: [], checking: false }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows stale rows, badge count, and summary line for current and unknown maps', () => {
    render(
      <ProjectMaps
        maps={{
          checking: false,
          items: [
            mapStatus({ project: 'orders', name: 'Orders', changedFiles: 2 }),
            mapStatus({
              project: 'billing',
              name: 'Billing',
              changedFiles: 1,
              reasons: ['src/bill.ts modified'],
            }),
            mapStatus({
              project: 'auth',
              name: 'Auth',
              changedFiles: 0,
              reasons: ['Reference branch moved'],
            }),
            mapStatus({ project: 'core', name: 'Core', state: 'current', reasons: [] }),
            mapStatus({ project: 'ui', name: 'UI', state: 'current', reasons: [] }),
            mapStatus({
              project: 'legacy',
              name: 'Legacy',
              state: 'unknown',
              reasons: ['Repository not found'],
            }),
          ],
        }}
      />,
    );
    expect(screen.getByTestId('project-maps')).toBeInTheDocument();
    expect(screen.getByLabelText('3 out of date')).toHaveTextContent('3');
    const rows = screen.getAllByTestId('map-row');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('Orders');
    expect(rows[0]).toHaveTextContent('2 files changed');
    expect(rows[1]).toHaveTextContent('Billing');
    expect(rows[1]).toHaveTextContent('1 file changed');
    expect(rows[2]).toHaveTextContent('Auth');
    expect(rows[2]).toHaveTextContent('Reference branch moved');
    expect(screen.getByTestId('maps-rest')).toHaveTextContent('2 up to date · 1 not checked');
  });

  it('shows only the rest line and no badge when nothing is stale', () => {
    render(
      <ProjectMaps
        maps={{
          checking: false,
          items: [
            mapStatus({ project: 'a', name: 'A', state: 'current', reasons: [] }),
            mapStatus({ project: 'b', name: 'B', state: 'current', reasons: [] }),
          ],
        }}
      />,
    );
    expect(screen.queryAllByTestId('map-row')).toHaveLength(0);
    expect(screen.queryByLabelText(/out of date/)).not.toBeInTheDocument();
    expect(screen.getByTestId('maps-rest')).toHaveTextContent('2 up to date');
  });

  it('calls onUpdate and onRefresh on click', async () => {
    const onUpdate = vi.fn();
    const onRefresh = vi.fn();
    render(
      <ProjectMaps
        maps={{ checking: false, items: [mapStatus()] }}
        onUpdate={onUpdate}
        onRefresh={onRefresh}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Update the map of Orders' }));
    expect(onUpdate).toHaveBeenCalledWith('orders');
    await userEvent.click(screen.getByTestId('maps-refresh'));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it('shows tooltips for stale map details and unknown maps', () => {
    vi.useFakeTimers();
    render(
      <ProjectMaps
        maps={{
          checking: false,
          items: [
            mapStatus({
              fetched: false,
              ref: 'origin/main',
              reasons: ['src/orders.ts deleted', 'src/intake.ts added'],
            }),
            mapStatus({
              project: 'legacy',
              name: 'Legacy',
              state: 'unknown',
              reasons: ['Repository not found'],
            }),
          ],
        }}
      />,
    );
    const row = screen.getByTestId('map-row');
    const text = within(row).getByText('Orders').closest('.map-text');
    if (!text) throw new Error('missing map-text');
    fireEvent.mouseEnter(text);
    act(() => {
      vi.advanceTimersByTime(450);
    });
    const staleTip = screen.getByRole('tooltip');
    expect(staleTip).toHaveTextContent('src/orders.ts deleted');
    expect(staleTip).toHaveTextContent('src/intake.ts added');
    expect(staleTip).toHaveTextContent('Compared with origin/main');
    expect(staleTip).toHaveTextContent('origin could not be reached');
    fireEvent.mouseLeave(text);

    const rest = screen.getByTestId('maps-rest');
    fireEvent.mouseEnter(rest);
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Legacy: Repository not found');
  });

  it('disables Update with a tooltip when blocked, when another is updating, or when disconnected', () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <ProjectMaps
        maps={{
          checking: false,
          items: [
            mapStatus({ project: 'orders', name: 'Orders', blocked: 'Uncommitted changes' }),
            mapStatus({ project: 'billing', name: 'Billing', updating: true }),
          ],
        }}
      />,
    );
    const rows = screen.getAllByTestId('map-row');
    const ordersBtn = within(nth(rows, 0)).getByTestId('map-update');
    expect(ordersBtn).toBeDisabled();
    const wrap = parentOf(ordersBtn);
    fireEvent.mouseEnter(wrap);
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Uncommitted changes');
    fireEvent.mouseLeave(wrap);

    expect(rows[1]).toHaveTextContent('Updating');
    expect(within(nth(rows, 1)).queryByTestId('map-update')).not.toBeInTheDocument();

    rerender(
      <ProjectMaps
        maps={{
          checking: false,
          items: [
            mapStatus({ project: 'orders', name: 'Orders' }),
            mapStatus({ project: 'billing', name: 'Billing', updating: true }),
          ],
        }}
      />,
    );
    const otherBtn = within(nth(screen.getAllByTestId('map-row'), 0)).getByTestId('map-update');
    expect(otherBtn).toBeDisabled();
    fireEvent.mouseEnter(parentOf(otherBtn));
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Another map is updating');
    fireEvent.mouseLeave(parentOf(otherBtn));

    rerender(
      <ProjectMaps
        disabled
        maps={{
          checking: false,
          items: [mapStatus({ project: 'orders', name: 'Orders' })],
        }}
      />,
    );
    const disconnectedBtn = screen.getByTestId('map-update');
    expect(disconnectedBtn).toBeDisabled();
    fireEvent.mouseEnter(parentOf(disconnectedBtn));
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Not ready yet');
  });

  it('disables and spins the refresh button while checking', () => {
    render(<ProjectMaps maps={{ checking: true, items: [mapStatus()] }} />);
    const refresh = screen.getByTestId('maps-refresh');
    expect(refresh).toBeDisabled();
    expect(refresh.querySelector('svg')).toHaveClass('spin');
  });

  it('is open by default, toggles, and remembers the choice', async () => {
    const { unmount } = render(<ProjectMaps maps={{ checking: false, items: [mapStatus()] }} />);
    const toggle = screen.getByTestId('maps-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('map-row')).toBeInTheDocument();

    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('map-row')).not.toBeInTheDocument();
    expect(localStorage.getItem(MAPS_KEY)).toBe('false');

    unmount();
    render(<ProjectMaps maps={{ checking: false, items: [mapStatus()] }} />);
    expect(screen.getByTestId('maps-toggle')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('map-row')).not.toBeInTheDocument();
  });
});
