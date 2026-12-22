import type { PhoneChat } from '@agentvan/shared';

// The native chat switcher reads this value from the foreground page. No native
// methods, cookies, messages or project grants are exposed through this interface.
export function mobileSnapshot(chats: PhoneChat[], updated: number) {
  return {
    updated,
    working: chats.filter(c => c.status === 'working').length,
    waiting: chats.filter(c => c.action === 'decide').length,
    rows: chats.filter(c => !c.archived).map(c => ({
      id: c.id, title: c.title || c.project,
      status: c.action === 'decide' ? 'Needs you' : c.status,
    })),
  };
}
