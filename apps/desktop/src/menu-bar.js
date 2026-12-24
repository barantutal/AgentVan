// Accept only display text and a navigation target from the panel. All menu
// roles and callbacks are owned by the main process.
function isRow(row) {
  return row && ['terminal', 'chat', 'orchestration', 'session'].includes(row.kind)
    && typeof row.id === 'string' && row.id.length > 0 && row.id.length <= 512
    && typeof row.waiting === 'boolean' && typeof row.label === 'string';
}

function menuLabel(text) {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  // Keep the duration and distinguishing suffix visible on long project names.
  return chars.length > 64 ? chars.slice(0, 39).join('') + '…' + chars.slice(-24).join('') : clean || 'Open session';
}

const agents = [
  ['claude-code', 'Claude Code'], ['codex', 'Codex'], ['gemini', 'Gemini'], ['antigravity', 'Antigravity'],
];

function launchMenu(details, openTarget) {
  const projects = Array.isArray(details.projects) ? details.projects.slice(0, 5)
    .filter(p => typeof p?.label === 'string' && typeof p.id === 'string' && p.id && p.id.length <= 512) : [];
  const available = agents.filter(([agent]) => !Array.isArray(details.installed) || details.installed.includes(agent));
  const submenu = available.map(([agent, label]) => ({
    label,
    submenu: [
      ...projects.map(({ id, label }) => ({
        label: menuLabel(label), click: () => openTarget({ kind: 'launch', agent, project: id }),
      })),
      ...(projects.length ? [{ type: 'separator' }] : []),
      { label: 'Choose Folder…', click: () => openTarget({ kind: 'launch', agent }) },
    ],
  }));
  return submenu.length ? { label: 'Start Agent', submenu } : { label: 'No agent CLIs detected', enabled: false };
}

export function activityMenu(rows, showWindow, openTarget, details) {
  const online = Array.isArray(rows);
  const items = online ? rows.filter(isRow) : [];
  const waiting = items.filter(row => row.waiting);
  const working = items.filter(row => !row.waiting);
  const title = online
    ? [working.length && '▶ ' + working.length, waiting.length && '! ' + waiting.length].filter(Boolean).join('  ')
    : '–';
  const summary = !online ? 'Disconnected' : !items.length ? 'No active agents'
    : working.length + ' running · ' + waiting.length + ' waiting for you';

  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [];
  function section(name, group) {
    if (!group.length) return;
    template.push({ label: name + ' (' + group.length + ')', enabled: false });
    for (const { kind, id, label } of group) {
      template.push({ label: menuLabel(label), click: () => openTarget({ kind, id }) });
    }
    template.push({ type: 'separator' });
  }
  section('Waiting for you', waiting);
  section('Running', working);
  if (!items.length) template.push({ label: summary, enabled: false }, { type: 'separator' });
  if (online && details) {
    if (typeof details.today === 'string') template.push({ label: menuLabel(details.today), enabled: false });
    template.push(launchMenu(details, openTarget), { type: 'separator' });
  }
  template.push({ label: 'Open AgentVan', click: showWindow }, { role: 'quit', label: 'Quit AgentVan' });
  return { title, tooltip: 'AgentVan · ' + summary, template };
}
