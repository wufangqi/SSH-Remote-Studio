'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const contractPath = path.join(root, 'contracts', 'app-contract.json');
const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

test('generated browser contract matches the canonical JSON', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'sync-contract.cjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('command names are unique and implemented commands are explicit', () => {
  const names = contract.commands.map((command) => command.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.includes('app_info'));
  assert.ok(names.includes('contract_info'));
  assert.ok(contract.commands.every((command) => command.status === 'implemented'));
});

test('sensitive inputs and credential redaction are declared', () => {
  const connect = contract.commands.find((command) => command.name === 'ssh_connect');
  const credentialSet = contract.commands.find((command) => command.name === 'credential_set');
  assert.deepEqual(connect.sensitiveInputs, ['password']);
  assert.deepEqual(credentialSet.sensitiveInputs, ['value']);
  assert.equal(contract.credentialBoundary.rendererMayReadStoredValue, false);
  assert.equal(contract.credentialBoundary.rendererMayPersistPlaintext, false);
  assert.deepEqual(contract.credentialBoundary.logsAndSnapshotsMustRedact, [
    'password',
    'privateKey',
    'credentialValue',
  ]);
});

test('event and error envelopes are versioned', () => {
  assert.equal(contract.schemaVersion, 1);
  assert.deepEqual(contract.eventEnvelope.fields, [
    'name',
    'connectionId',
    'generation',
    'occurredAt',
    'payload',
  ]);
  assert.deepEqual(contract.error.fields, ['code', 'message', 'details']);
  assert.ok(contract.events.every((event) => event.status === 'reserved'));
});
