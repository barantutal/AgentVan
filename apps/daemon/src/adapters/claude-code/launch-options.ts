import { execFile } from 'node:child_process';
import type { LaunchOptionsDTO, LaunchServerOption } from '@agentvan/shared';
import { isAgentVanServer, type KnownServer } from './profiles.ts';
import { type ProjectConfigPaths, readLoadBlocks, readProjectConfig } from './project-config.ts';

// The "Extra settings" list in the launcher. Design: docs/10-session-load-selection.md.
//
// Server and connector names are read from `claude mcp list` output: it makes no model call
// and also names claude.ai connectors (no other local source has the full list).
// It checks connections one by one, so it takes a few seconds; the result is cached per project.

const CACHE_MS = 5 * 60_000;
const FAILED_CACHE_MS = 30_000;
const STATUS: Record<string, LaunchServerOption['status']> = { '✔': 'connected', '!': 'needs-auth', '✘': 'failed' };

/** Parses `claude mcp list` lines: `<name>: <address> - <mark> <status>` */
export function parseMcpList(text: string): Array<KnownServer & { status: LaunchServerOption['status'] }> {
  const out: Array<KnownServer & { status: LaunchServerOption['status'] }> = [];
  for (const line of text.split('\n')) {
    const m = /^(.+?): .* - (✔|!|✘)/u.exec(line.trim());
    if (!m?.[1] || !m[2]) continue;
    const name = m[1];
    if (isAgentVanServer(name)) continue;
    const kind = name.startsWith('claude.ai ') ? 'connector' : name.startsWith('plugin:') ? 'plugin' : 'local';
    out.push({ name, kind, status: STATUS[m[2]] ?? 'unknown' });
  }
  return out;
}

type Listing = { servers: ReturnType<typeof parseMcpList>; error: string | null };

export function createLaunchOptions(getBin: () => string, paths: () => ProjectConfigPaths) {
  const cache = new Map<string, { at: number; ttl: number; listing: Promise<Listing> }>();

  const list = (cwd: string): Promise<Listing> => {
    const hit = cache.get(cwd);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.listing;
    const entry = { at: Date.now(), ttl: CACHE_MS, listing: Promise.resolve<Listing>({ servers: [], error: null }) };
    entry.listing = new Promise<Listing>((resolve) => {
      execFile(getBin(), ['mcp', 'list'], { cwd, timeout: 45_000, maxBuffer: 1 << 20 }, (err, stdout) => {
        const servers = parseMcpList(String(stdout ?? ''));
        if (err && servers.length === 0) {
          entry.ttl = FAILED_CACHE_MS;
          resolve({ servers, error: 'Could not get the server list (claude mcp list).' });
        } else resolve({ servers, error: null });
      });
    });
    cache.set(cwd, entry);
    return entry.listing;
  };

  return {
    /** Servers the selection needs to know about; used when launching with a custom selection. */
    async knownServers(cwd: string): Promise<KnownServer[]> {
      return (await list(cwd)).servers.map(({ name, kind }) => ({ name, kind }));
    },

    async read(cwd: string): Promise<LaunchOptionsDTO> {
      const listing = await list(cwd);
      const p = paths();
      const blocks = readLoadBlocks(cwd, p);
      const servers: LaunchServerOption[] = listing.servers.map((s) => ({
        name: s.name,
        kind: s.kind,
        status: s.status,
        locked: blocks.servers.get(s.name) ?? (s.kind === 'connector' ? blocks.connectors : null),
      }));
      const plugins = readProjectConfig(cwd, p)
        .plugins.filter((pl) => !pl.id.startsWith('agentvan@') && !pl.id.startsWith('kervan@'))
        .map((pl) => ({
          id: pl.id,
          locked: pl.offElsewhere ? 'Off in user or shared settings' : pl.offHere ? 'Off in project settings' : null,
        }));
      return { cwd, servers, plugins, error: listing.error };
    },
  };
}
