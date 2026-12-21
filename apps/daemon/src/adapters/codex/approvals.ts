import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DesktopApproval } from '@agentvan/shared';

// Never build a grant from browser data. Keep the validated protocol payload private
// and send only a complete, human-readable projection to the review card.
function exact(value: any, keys: string[]) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => keys.includes(k));
}

function visible(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

function location(value: unknown): value is string {
  return visible(value) && !/[\n\t]/.test(value) && path.isAbsolute(value);
}

function context(p: any) {
  if (!visible(p.itemId) || !location(p.cwd) || (p.reason != null && typeof p.reason !== 'string') ||
      (p.environmentId != null && !visible(p.environmentId)) || JSON.stringify(p).length > 150000) return;
  return { id: randomUUID(), cwd: p.cwd, reason: p.reason || undefined, environment: p.environmentId ?? undefined };
}

export function commandApproval(p: any): DesktopApproval | undefined {
  const base = context(p);
  if (!base || (p.kind != null && p.kind !== 'command') || !visible(p.command)) return;
  if (p.availableDecisions != null && (!Array.isArray(p.availableDecisions) || !p.availableDecisions.includes('accept'))) return;
  const target = p.networkApprovalContext;
  if (target != null && (!exact(target, ['host', 'protocol']) || !visible(target.host) ||
      !['http', 'https', 'socks5Tcp', 'socks5Udp'].includes(target.protocol))) return;
  return { ...base, tool: 'Command', command: p.command, network: target ?? undefined };
}

export interface McpInvocation {
  id: string;
  server: string;
  tool: string;
  environmentId?: string | null;
  arguments: unknown;
}

// Accept only a native, single-call confirmation for the exact invocation we saw start.
// MCP forms and sign-in links must never be interpreted as permission to run a tool.
export function mcpApproval(cwd: string, p: any, active: Iterable<McpInvocation>) {
  const meta = p._meta;
  const schema = p.requestedSchema;
  if (p.mode !== 'form' || meta?.codex_approval_kind !== 'mcp_tool_call' ||
      !visible(p.serverName) || !visible(meta.tool_name) || !visible(p.message) ||
      (p.environmentId != null && !visible(p.environmentId)) ||
      !exact(schema, ['type', 'properties', 'required', '$schema']) || schema.type !== 'object' ||
      !exact(schema.properties, []) || (schema.required != null && (!Array.isArray(schema.required) || schema.required.length)) ||
      JSON.stringify(p).length > 150000) return;
  const input = meta.tool_params ?? {};
  if (typeof input !== 'object' || Array.isArray(input)) return;
  const matches = [...active].filter(item => item.server === p.serverName && item.tool === meta.tool_name &&
    (item.environmentId ?? null) === (p.environmentId ?? null) && isDeepStrictEqual(item.arguments ?? {}, input));
  if (matches.length !== 1) return;
  const request: DesktopApproval = {
    id: randomUUID(), cwd, tool: 'CodexTool', name: p.serverName + ' / ' + meta.tool_name,
    reason: p.message, environment: p.environmentId ?? undefined, input,
  };
  return { request, item: matches[0]!.id };
}

function pathLabel(raw: any): string | undefined {
  if (raw?.type === 'path' && exact(raw, ['type', 'path']) && location(raw.path)) return raw.path;
  if (raw?.type === 'glob_pattern' && exact(raw, ['type', 'pattern']) && visible(raw.pattern)) return 'Pattern · ' + raw.pattern;
  if (raw?.type !== 'special' || !exact(raw, ['type', 'value'])) return;
  const v = raw.value;
  if (v?.kind === 'project_roots' && exact(v, ['kind', 'subpath']) && (v.subpath == null || visible(v.subpath))) {
    return 'Project roots' + (v.subpath ? ' · ' + v.subpath : '');
  }
  if (!exact(v, ['kind'])) return;
  switch (v.kind) {
    case 'tmpdir': return 'Temporary directory';
    case 'slash_tmp': return '/tmp';
    case 'minimal': return 'Minimal system paths';
    case 'root': return '/ (entire filesystem)';
  }
}

export function accessApproval(p: any) {
  const base = context(p);
  if (!base || !exact(p.permissions, ['network', 'fileSystem'])) return;
  const { network, fileSystem } = p.permissions;
  if (network != null && (!exact(network, ['enabled']) || network.enabled !== true)) return;
  const files: Extract<DesktopApproval, { tool: 'Permissions' }>['files'] = [];
  if (fileSystem != null) {
    if (!exact(fileSystem, ['read', 'write', 'entries', 'globScanMaxDepth'])) return;
    const depth = fileSystem.globScanMaxDepth;
    if (depth !== undefined && (!Number.isSafeInteger(depth) || depth < 0)) return;
    for (const access of ['read', 'write'] as const) {
      const paths = fileSystem[access] ?? [];
      if (!Array.isArray(paths)) return;
      for (const file of paths) {
        if (!location(file)) return;
        files.push({ access, path: file });
      }
    }
    if (fileSystem.entries !== undefined && !Array.isArray(fileSystem.entries)) return;
    for (const entry of fileSystem.entries ?? []) {
      if (!exact(entry, ['access', 'path']) || !['read', 'write', 'deny'].includes(entry.access)) return;
      const label = pathLabel(entry.path);
      if (!label) return;
      files.push({ access: entry.access, path: label });
    }
  }
  if (!network && !files.some(f => f.access !== 'deny')) return;
  // Codex 0.178 sends the same concrete path in both the legacy list and entries.
  const unique = new Map(files.map(file => [JSON.stringify(file), file]));
  const request: DesktopApproval = { ...base, tool: 'Permissions', network: !!network, files: [...unique.values()],
    globScanMaxDepth: fileSystem?.globScanMaxDepth };
  const permissions = structuredClone({ ...(network && { network }), ...(fileSystem && { fileSystem }) });
  return { request, permissions };
}
