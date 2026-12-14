'use strict';
// Renderer checks for the read-only terminal cwd API used by the dispatch
// dialog. terminal.js only defines App.terminal at load time, so the real file
// runs in a vm context with the few globals its methods touch. No PTY, no DOM.

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'src', 'terminal.js'), 'utf8');

function createTerminal() {
  const writes = [];
  const context = {
    App: {},
    window: {
      api: {
        terminal: {
          write: async (id, data) => { writes.push({ id, data }); },
        },
      },
    },
    document: { hidden: false },
    $: () => null,
    t: (key) => key,
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const terminal = context.App.terminal;
  terminal.renderFollow = () => {};
  return { terminal, writes, context };
}

function addHost(terminal, connectionId, localId, overrides = {}) {
  terminal.hosts.set(connectionId, {
    connectionId,
    ids: [localId],
    activeId: localId,
  });
  const pane = {
    localId,
    hostId: connectionId,
    status: 'ready',
    backendId: `${localId}-backend`,
    remoteCwd: null,
    ...overrides,
  };
  terminal.panes.set(localId, pane);
  return pane;
}

test('cwdFor reads the selected tab of the requested host only', () => {
  const { terminal } = createTerminal();
  const first = addHost(terminal, 'conn-a', 'a::1', { remoteCwd: '/srv/one' });
  const second = addHost(terminal, 'conn-b', 'b::1', { remoteCwd: '/srv/two' });
  assert.equal(terminal.cwdFor('conn-a'), '/srv/one');
  assert.equal(terminal.cwdFor('conn-b'), '/srv/two');

  // Selecting another tab of the same host changes what the dialog observes.
  terminal.hosts.get('conn-a').ids.push('a::2');
  terminal.hosts.get('conn-a').activeId = 'a::2';
  terminal.panes.set('a::2', {
    localId: 'a::2', hostId: 'conn-a', status: 'ready', backendId: 'a::2-b', remoteCwd: '/srv/three',
  });
  assert.equal(terminal.cwdFor('conn-a'), '/srv/three');
  assert.equal(first.remoteCwd, '/srv/one');
  assert.equal(second.remoteCwd, '/srv/two');
});

test('cwdStateFor reports why a host has no cwd', () => {
  const { terminal } = createTerminal();
  const missing = terminal.cwdStateFor('missing');
  assert.equal(missing.ok, false);
  assert.equal(missing.cwd, null);
  assert.equal(missing.reason, 'noTerminal');

  addHost(terminal, 'opening', 'o::1', { status: 'opening' });
  assert.equal(terminal.cwdStateFor('opening').reason, 'notReady');

  addHost(terminal, 'fish', 'f::1', { cwdError: 'unsupported' });
  assert.equal(terminal.cwdStateFor('fish').reason, 'unsupported');

  addHost(terminal, 'failed', 'x::1', { cwdError: 'failed' });
  assert.equal(terminal.cwdStateFor('failed').reason, 'failed');

  addHost(terminal, 'waiting', 'w::1');
  assert.equal(terminal.cwdStateFor('waiting').reason, 'waiting');

  addHost(terminal, 'ready', 'r::1', { remoteCwd: '/home/zx' });
  const ready = terminal.cwdStateFor('ready');
  assert.equal(ready.ok, true);
  assert.equal(ready.cwd, '/home/zx');
  assert.equal(ready.reason, '');
});

test('cwd observers receive only the active pane cwd and can unsubscribe', () => {
  const { terminal } = createTerminal();
  const active = addHost(terminal, 'conn-a', 'a::1', { remoteCwd: '/srv/one' });
  terminal.hosts.get('conn-a').ids.push('a::2');
  terminal.panes.set('a::2', {
    localId: 'a::2', hostId: 'conn-a', status: 'ready', backendId: 'a::2-b', remoteCwd: '/srv/two',
  });
  const background = terminal.panes.get('a::2');

  const seen = [];
  const off = terminal.onCwdChange((event) => seen.push(event));
  terminal.notifyCwd('conn-a');
  // A background tab's OSC 7 must not masquerade as the selected tab's cwd.
  terminal.onOscCwd(background, '/srv/background');
  terminal.onOscCwd(active, '/srv/selected');
  assert.deepEqual(seen.map((event) => event.cwd), ['/srv/one', '/srv/selected']);

  off();
  terminal.notifyCwd('conn-a');
  assert.equal(seen.length, 2);
});

test('ensureIntegration injects the hook for a forced cwd request without follow-terminal', async () => {
  const { terminal, writes, context } = createTerminal();
  const pane = addHost(terminal, 'conn-a', 'a::1', { shell: 'bash' });
  terminal.injectionState = () => ({ ok: true, clearInput: false, hadInput: false });
  // File-page follow stays off for the whole test.
  context.App.files = { followTerminal: false };

  // No force and no follow: nothing is written.
  await terminal.ensureIntegration(pane);
  assert.equal(writes.length, 0);
  assert.equal(pane.integration, undefined);

  // A forced request from the dialog installs the hook once.
  await terminal.ensureIntegration(pane, { force: true });
  assert.equal(writes.length, 1);
  assert.match(writes[0].data, /__srs_osc7/);
  assert.equal(pane.integration, true);
  assert.equal(pane.forceIntegration, false);

  // Already integrated: a second request is a no-op.
  await terminal.ensureIntegration(pane, { force: true });
  assert.equal(writes.length, 1);
});

test('requestCwd forces integration only when a ready pane is still waiting', async () => {
  const { terminal } = createTerminal();
  const pane = addHost(terminal, 'conn-a', 'a::1', { shell: 'bash' });
  let calls = 0;
  terminal.ensureIntegration = async (target, options) => {
    calls += 1;
    assert.equal(target, pane);
    assert.equal(options.force, true);
    pane.remoteCwd = '/srv/late';
  };

  const state = await terminal.requestCwd('conn-a');
  assert.equal(calls, 1);
  assert.equal(state.ok, true);
  assert.equal(state.cwd, '/srv/late');
  assert.equal(state.reason, '');

  // A ready host already has a cwd: no shell write is requested again.
  await terminal.requestCwd('conn-a');
  assert.equal(calls, 1);

  // No terminal / not ready / unsupported never inject.
  assert.equal((await terminal.requestCwd('missing')).reason, 'noTerminal');
  addHost(terminal, 'opening', 'o::1', { status: 'opening' });
  assert.equal((await terminal.requestCwd('opening')).reason, 'notReady');
  addHost(terminal, 'fish', 'f::1', { cwdError: 'unsupported' });
  assert.equal((await terminal.requestCwd('fish')).reason, 'unsupported');
  assert.equal(calls, 1);
});
