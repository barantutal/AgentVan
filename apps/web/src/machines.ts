import type { HostResources, PhoneChat } from '@agentvan/shared';

export type Machine = { id: string; origin: string; saved: boolean };
export type Overview = { chats: PhoneChat[]; canCreate: boolean; canContinue: boolean; resources?: HostResources };
export type Snapshot = { overview?: Overview; error?: string };

const messages: Record<string, string> = {
  offline: 'Could not reach this machine. Check Tailscale and make sure AgentVan is running.',
  changed: 'The chat or access changed. Check the latest messages before trying again.',
  denied: 'Check the shared folder and Continue permissions on the other computer.',
  missing: 'This chat is no longer shared.',
  handoffUnavailable: 'Check that the source chat is shared and update AgentVan on the source machine.',
  handoffBusy: 'Finish the turn and resolve queued messages on the source machine before handing off.',
  gitDenied: 'Enable Allow Git handoff for the shared chat folder on the remote machine.',
  gitSource: 'No transferable diff. Check the Git root, tracked changes, sensitive content and the 96 KiB limit.',
  gitDestination: 'Choose a clean Git root at the same commit and check that the patch applies.',
  unpaired: 'Pair again',
  storage: 'Cannot access saved pairings. Check your system keychain and AgentVan folder.',
  saveFailed: 'Could not save the pairing. Revoke the new AgentVan Desktop entry on the host before trying again.',
  invalid: 'Check your input and try again.',
  code: 'Invalid or expired code. Generate a new code on the other computer.',
  duplicate: 'This machine is already in your list.',
  removed: 'Machine disconnected.',
  busy: 'Pairing in progress.',
};

export async function machineCall<T>(input: object): Promise<T> {
  const reply = await window.agentvanDesktop!.machines!(input);
  if (reply.error) throw new Error(messages[reply.error] ?? 'Machine unavailable.');
  return reply.data as T;
}

export function problem(error: unknown) {
  return error instanceof Error ? error.message : 'Machine unavailable.';
}

export function machineLabel(origin: string) {
  return origin.slice('https://'.length);
}

// A slow or sleeping host must not delay peers, overlap its own requests, or
// restore a removed pairing when an earlier response finally arrives.
export function watchMachine(id: string, publish: (state: Snapshot) => void,
    read = () => machineCall<Overview>({ op: 'summary', id })) {
  return watchRead(read, publish);
}

export function watchRead<T>(read: () => Promise<T>, publish: (state: { overview?: T; error?: string }) => void) {
  let disposed = false, busy = false, again = false;
  let timer: ReturnType<typeof setTimeout>;
  async function refresh() {
    if (disposed) return;
    if (busy) { again = true; return; }
    clearTimeout(timer);
    busy = true;
    let delay = 5000;
    try {
      const overview = await read();
      if (!disposed) publish({ overview });
    } catch (error) {
      if (!disposed) publish({ error: problem(error) });
      delay = 15000;
    } finally {
      busy = false;
      if (!disposed) timer = setTimeout(refresh, again ? 0 : delay);
      again = false;
    }
  }
  void refresh();
  return { refresh, stop() { disposed = true; clearTimeout(timer); } };
}
