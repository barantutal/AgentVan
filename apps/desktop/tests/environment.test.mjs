import assert from 'node:assert/strict';
import test from 'node:test';
import { daemonEnv } from '../src/environment.js';

const panel = '/Applications/AgentVan.app/Contents/Resources/agentvan/web';

test('a nested desktop launch uses its own UI instead of an older packaged panel', () => {
  const env = daemonEnv({ KERVAN_WEB_DIST: panel }, {
    AGENTVAN_WEB_DIST: panel, AGENTVAN_TERMINAL_ID: 'test', AGENTVAN_PORT: '4787',
  });
  assert.equal(env.AGENTVAN_WEB_DIST, undefined);
  assert.equal(env.KERVAN_WEB_DIST, undefined);
  assert.equal(env.AGENTVAN_PORT, '4787');
});

test('standalone overrides and explicit preview web builds remain usable', () => {
  assert.equal(daemonEnv({}, { AGENTVAN_WEB_DIST: panel }).AGENTVAN_WEB_DIST, panel);
  const preview = '/checkout/apps/web/dist';
  assert.equal(daemonEnv({ AGENTVAN_WEB_DIST: panel }, {
    AGENTVAN_TERMINAL_ID: 'test', AGENTVAN_WEB_DIST: preview,
  }).AGENTVAN_WEB_DIST, preview);
});
