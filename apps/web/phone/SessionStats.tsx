import { useEffect, useState } from 'react';
import type { PhoneStats } from '@agentvan/shared';
import { api } from './api.ts';

export function SessionStats({ project, open }: { project: string; open: () => void }) {
  const [stats, setStats] = useState<PhoneStats>();
  useEffect(() => {
    let active = true;
    api<PhoneStats>('/api/review/' + encodeURIComponent(project) + '/changes?stats=1')
      .then((value) => {
        if (active) setStats(value);
      })
      .catch(() => {}); // Review provides the full error and retry action.
    return () => {
      active = false;
    };
  }, [project]);
  return (
    <button className="stats" onClick={open}>
      {stats && (
        <>
          <small>Working tree · vs HEAD</small>
          <span className="actions">
            <strong>
              {stats.count} tracked {stats.count === 1 ? 'file' : 'files'}
            </strong>
            <span className="waiting">+{stats.added}</span>
            <span className="error">−{stats.removed}</span>
          </span>
          {stats.names.map((name) => (
            <bdi key={name}>{name}</bdi>
          ))}
          {stats.count > stats.names.length && <bdi>+{stats.count - stats.names.length} more</bdi>}
          {!!stats.untracked && <bdi>{stats.untracked} untracked</bdi>}
        </>
      )}
      <span className="stats-link">Review project changes</span>
    </button>
  );
}
