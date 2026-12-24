import type { ChatSlashCommand } from '@agentvan/shared';

const local = [
  { name: 'model', description: 'Choose a model and reasoning level' },
  { name: 'permissions', description: 'Change permissions for the next message' },
  { name: 'tools', description: 'Choose a tool profile' },
  { name: 'new', description: 'Start a new chat in this folder' },
  { name: 'handoff', description: 'Review a handoff to another agent' },
] as const;

export type AppCommand = typeof local[number]['name'];
export type ComposerCommand = ChatSlashCommand & (
  | { source: 'app'; name: AppCommand; unavailable?: string }
  | { source: 'provider' }
);

// Only client-defined entries can invoke local actions. Provider metadata is untrusted.
export function composerCommands(provider: readonly ChatSlashCommand[], unavailable: Partial<Record<AppCommand, string>>) {
  const commands: ComposerCommand[] = local.map(cmd => ({ ...cmd, source: 'app', unavailable: unavailable[cmd.name] }));
  const names = new Set<string>();
  for (const cmd of provider) {
    const key = cmd.name.toLowerCase();
    if (!key || names.has(key) || typedAppCommand('/' + key)) continue;
    names.add(key);
    commands.push({ ...cmd, source: 'provider' });
  }
  return commands;
}

export function searchCommands(commands: readonly ComposerCommand[], query: string) {
  const term = query.toLowerCase();
  const rank = (cmd: ComposerCommand) => {
    const name = cmd.name.toLowerCase();
    if (name === term) return 0;
    if (name.startsWith(term)) return 1;
    if (name.includes(term)) return 2;
    if (cmd.description?.toLowerCase().includes(term)) return 3;
    return 4;
  };
  return commands.filter(cmd => rank(cmd) < 4).sort((a, b) => rank(a) - rank(b));
}

// Send, Queue and Steer can bypass autocomplete (paste, Escape, restored drafts).
export function typedAppCommand(text: string) {
  const token = /^\/(\S+)/.exec(text)?.[1];
  if (!token) return;
  const command = local.find(cmd => cmd.name === token.toLowerCase());
  if (command) return { name: command.name, rest: text.slice(token.length + 1).trimStart() };
}
