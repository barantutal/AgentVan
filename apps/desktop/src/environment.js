/** @param {NodeJS.ProcessEnv} env */
export function daemonEnv(env, parent = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    // Electron's own variables can break the daemon's Node.
    if (value === undefined || key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS') continue;
    out[key] = value;
  }
  // AGENTVAN_* (and legacy KERVAN_*) settings passed to Electron take precedence.
  for (const [key, value] of Object.entries(parent)) {
    if ((key.startsWith('AGENTVAN_') || key.startsWith('KERVAN_')) && value !== undefined) out[key] = value;
  }
  // A second desktop build started inside an AgentVan terminal can inherit the
  // parent app's bundled panel. Let this build resolve its own assets instead.
  if (out.AGENTVAN_TERMINAL_ID) {
    for (const key of ['AGENTVAN_WEB_DIST', 'KERVAN_WEB_DIST']) {
      if (out[key]?.endsWith('.app/Contents/Resources/agentvan/web')) delete out[key];
    }
  }
  delete out.AGENTVAN_DEV;
  delete out.KERVAN_DEV;
  return out;
}
