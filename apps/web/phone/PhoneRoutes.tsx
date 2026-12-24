import React from 'react';
import type { PhoneApproval, PhoneChat, PhoneSession } from '@agentvan/shared';
import { agents } from './api.ts';
import { buildPhoneRoutes as buildRoutes, type PhoneRouteItem } from './phoneRoutesLogic.ts';

export type { PhoneRouteItem, PhoneRouteTone } from './phoneRoutesLogic.ts';

export function buildPhoneRoutes(
  approvals: readonly PhoneApproval[],
  chats: readonly PhoneChat[],
  sessions: readonly PhoneSession[],
): PhoneRouteItem[] {
  return buildRoutes(approvals, chats, sessions, agents);
}

export function PhoneRoutesRail({
  items,
  onOpen,
}: {
  items: readonly PhoneRouteItem[];
  onOpen: (item: PhoneRouteItem) => void;
}) {
  if (items.length === 0) return null;
  const pendingCount = items.filter((item) => item.pending).length;
  return (
    <section className="phone-routes" aria-label="Live routes">
      <div className="phone-routes-head">
        <small>Live routes</small>
        <span className={pendingCount > 0 ? 'phone-routes-pill pending' : 'phone-routes-pill'}>
          {pendingCount > 0
            ? `${pendingCount} ${pendingCount === 1 ? 'awaiting approval' : 'awaiting approvals'}`
            : `${items.length} active`}
        </span>
      </div>
      <div className="phone-routes-list">
        {items.map((item) => (
          <div key={item.id} className={`phone-route-lane tone-${item.tone}`}>
            <span className="phone-route-station" aria-hidden="true">
              {item.stationMark}
            </span>
            <button
              type="button"
              className="phone-route-btn"
              onClick={() => onOpen(item)}
            >
              <span className="phone-route-text">
                <strong>{item.title}</strong>
                <span>{item.subtitle}</span>
              </span>
              <span className="phone-route-status">{item.statusLabel}</span>
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}
