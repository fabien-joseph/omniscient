import type { ProjectMapStatus } from '@omniscient/shared';
import type { ProjectMapsState } from '../chat/state.ts';
import { useState } from 'react';
import { ChevronIcon, RefreshIcon } from './icons.tsx';
import { Tooltip } from './Tooltip.tsx';

const MAPS_STORAGE_KEY = 'omniscient.maps-open';

function readMapsOpen(): boolean {
  try {
    return localStorage.getItem(MAPS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function storeMapsOpen(value: boolean): void {
  try {
    localStorage.setItem(MAPS_STORAGE_KEY, String(value));
  } catch {
    // the choice just won't be remembered
  }
}

function staleSummary(map: ProjectMapStatus): string {
  if (map.changedFiles === 1) return '1 file changed';
  if (map.changedFiles > 1) return `${String(map.changedFiles)} files changed`;
  return map.reasons[0] ?? '';
}

function staleTooltipLines(map: ProjectMapStatus): string[] {
  const lines = [...map.reasons];
  if (map.ref !== undefined && map.ref !== '') lines.push(`Compared with ${map.ref}`);
  if (!map.fetched) lines.push('origin could not be reached');
  return lines;
}

function restText(currentCount: number, unknownCount: number): string {
  const parts: string[] = [];
  if (currentCount > 0) parts.push(`${String(currentCount)} up to date`);
  if (unknownCount > 0) parts.push(`${String(unknownCount)} not checked`);
  return parts.join(' · ');
}

function updateDisabledReason(
  map: ProjectMapStatus,
  anyUpdating: boolean,
  disabled: boolean,
): string | null {
  if (disabled) return 'Not ready yet';
  if (map.blocked !== undefined && map.blocked !== '') return map.blocked;
  if (anyUpdating && !map.updating) return 'Another map is updating';
  return null;
}

function TooltipLines({ lines }: { lines: string[] }) {
  return (
    <div className="maps-tooltip">
      {lines.map((line, i) => (
        <div key={i}>{line}</div>
      ))}
    </div>
  );
}

interface ProjectMapsProps {
  maps: ProjectMapsState | null;
  disabled?: boolean;
  onRefresh?: () => void;
  onUpdate?: (project: string) => void;
}

/**
 * Sidebar section showing which knowledge base project maps are behind their
 * code, with a button to ask the agent to update one.
 */
export function ProjectMaps({ maps, disabled = false, onRefresh, onUpdate }: ProjectMapsProps) {
  const [open, setOpenState] = useState(readMapsOpen);

  if (maps === null || maps.items.length === 0) return null;

  const setOpen = (value: boolean) => {
    setOpenState(value);
    storeMapsOpen(value);
  };

  const stale = maps.items.filter((m) => m.state === 'stale');
  const current = maps.items.filter((m) => m.state === 'current');
  const unknown = maps.items.filter((m) => m.state === 'unknown');
  const anyUpdating = maps.items.some((m) => m.updating);
  const rest = restText(current.length, unknown.length);
  const unknownLines = unknown.map(
    (m) => `${m.name}: ${m.reasons.length > 0 ? m.reasons.join('; ') : 'Not checked'}`,
  );

  return (
    <section className="project-maps" aria-label="Project maps" data-testid="project-maps">
      <div className="maps-header">
        <button
          type="button"
          className="maps-toggle"
          data-testid="maps-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          <ChevronIcon size={12} />
          <span>Project maps</span>
          {stale.length > 0 ? (
            <span className="maps-badge" aria-label={`${String(stale.length)} out of date`}>
              {stale.length}
            </span>
          ) : null}
        </button>
        <Tooltip content="Check again">
          <button
            type="button"
            className="icon-btn maps-refresh"
            aria-label="Check again"
            data-testid="maps-refresh"
            disabled={maps.checking || disabled}
            onClick={() => {
              onRefresh?.();
            }}
          >
            <RefreshIcon size={14} className={maps.checking ? 'spin' : undefined} />
          </button>
        </Tooltip>
      </div>
      {open ? (
        <div className="maps-body">
          {stale.length > 0 ? (
            <ul className="maps-list">
              {stale.map((map) => {
                const tooltipLines = staleTooltipLines(map);
                const disabledReason = updateDisabledReason(map, anyUpdating, disabled);
                const buttonDisabled = disabledReason !== null;
                return (
                  <li key={map.project} className="map-row" data-testid="map-row">
                    <Tooltip
                      content={
                        tooltipLines.length > 0 ? <TooltipLines lines={tooltipLines} /> : null
                      }
                    >
                      <div className="map-text">
                        <span className="map-name">{map.name}</span>
                        <span className="map-meta">{staleSummary(map)}</span>
                      </div>
                    </Tooltip>
                    {map.updating ? (
                      <span className="map-updating" role="status">
                        <span className="conv-spinner" aria-hidden="true" />
                        <span>Updating</span>
                      </span>
                    ) : (
                      <Tooltip content={disabledReason}>
                        <span className="map-update-wrap" tabIndex={buttonDisabled ? 0 : undefined}>
                          <button
                            type="button"
                            className="map-update"
                            data-testid="map-update"
                            aria-label={`Update the map of ${map.name}`}
                            disabled={buttonDisabled}
                            onClick={() => {
                              onUpdate?.(map.project);
                            }}
                          >
                            Update
                          </button>
                        </span>
                      </Tooltip>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {rest !== '' ? (
            <Tooltip
              content={unknownLines.length > 0 ? <TooltipLines lines={unknownLines} /> : null}
            >
              <p className="maps-rest" data-testid="maps-rest">
                {rest}
              </p>
            </Tooltip>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
