import path from 'node:path';

const MAX_ACTIVITY = 120;

const clip = (text: string, max = MAX_ACTIVITY) => {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

function shortTarget(detail: string): string {
  const clean = detail.trim();
  if (!clean) return '';
  if (clean.includes('/') && !clean.includes(' ')) {
    const base = path.basename(clean);
    if (base) return base;
  }
  return clean;
}

/**
 * Produces a concise present-participle activity string for the chat subagent bar
 * (e.g. "Reading OAuthServerRegistration.cs", "Grepping ItemsController.cs").
 */
export function formatSubagentActivity(toolName: string, detail = ''): string {
  const name = toolName.trim();
  const clean = detail.replace(/\s+/g, ' ').trim();
  const target = shortTarget(clean);

  switch (name) {
    case 'Read':
    case 'read_file':
    case 'view_file':
      return clip(target ? `Reading ${target}` : 'Reading file');
    case 'Grep':
    case 'grep_search':
      return clip(clean ? `Grepping ${clean}` : 'Grepping files');
    case 'Glob':
    case 'find_by_name':
    case 'list_dir':
      return clip(clean ? `Searching ${clean}` : 'Searching files');
    case 'Edit':
    case 'Write':
    case 'Patch':
    case 'edit_file':
    case 'write_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
      return clip(target ? `Editing ${target}` : 'Editing file');
    case 'Bash':
    case 'Command':
    case 'run_command':
      return clip(clean ? `Running ${clean}` : 'Running command');
    case 'WebSearch':
    case 'search_web':
      return clip(clean ? `Searching web: ${clean}` : 'Searching web');
    case 'WebFetch':
    case 'read_url_content':
      return clip(clean ? `Fetching ${clean}` : 'Fetching URL');
    default:
      return clip(clean ? `${name} ${clean}` : name || 'Working…');
  }
}

export function firstLine(text: unknown, max = 120): string | undefined {
  if (typeof text !== 'string') return;
  const line = text.split(/\r?\n/).find(l => l.trim().length > 0)?.trim();
  if (!line) return;
  return clip(line, max);
}
