import React from 'react';
import type { HostBattery, PhoneState } from '@agentvan/shared';
import { agents } from './api.ts';

const states: Record<HostBattery['state'], string> = {
  charging: 'Charging',
  discharging: 'Discharging',
  full: 'Full',
  idle: 'Not charging',
  unknown: 'Battery',
};

function duration(minutes: number) {
  if (minutes % 1440 === 0) return minutes / 1440 + 'd';
  if (minutes % 60 === 0) return minutes / 60 + 'h';
  return minutes + 'm';
}

function clock(time: number, now: number) {
  const date = new Date(time);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleString(undefined, {
    ...(!sameDay && { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function HostStatus({ battery, usage = [], now }: Pick<PhoneState, 'battery' | 'usage' | 'now'>) {
  return (
    <details className="host-status">
      <summary>
        <span>Usage limits</span>
        {battery && (
          <span className={battery.percent <= 20 && battery.state !== 'charging' ? 'error' : ''}>
            Laptop · {battery.percent}%{battery.state === 'charging' && ' ⚡'}
          </span>
        )}
      </summary>
      {battery && (
        <div className="host-line">
          Laptop battery{' '}
          <b>
            {states[battery.state]} · {battery.percent}%
          </b>
        </div>
      )}
      {usage.map(({ agent, reportedAt, windows }) => (
        <div key={agent} className="provider">
          <div className="host-line">
            <strong>{agents[agent]}</strong>Reported {clock(reportedAt, now)}
          </div>
          {windows.map(({ minutes, used, resetsAt }, i) => (
            <div key={i} className="limit">
              <div className="host-line">
                <b className={used >= 90 ? 'error' : ''}>
                  {duration(minutes)} · {Math.round(used * 10) / 10}% used
                </b>
                <span>Resets {clock(resetsAt, now)}</span>
              </div>
              <progress aria-label={agents[agent] + ' ' + duration(minutes) + ' usage'} value={used} max={100} />
            </div>
          ))}
        </div>
      ))}
      {usage.length < 2 && (
        <p>
          {!usage.length
            ? 'Waiting for Codex or Claude Code to report usage from a desktop session.'
            : usage[0]?.agent === 'codex'
              ? 'Claude Code usage is unavailable. Start a new desktop session after pairing. Custom status lines can prevent reporting.'
              : 'Waiting for a Codex desktop session to report usage.'}
        </p>
      )}
    </details>
  );
}
