import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTarget } from '../apps/extension-host/build-target.mjs';
import { loadIdentity } from '../apps/extension-host/dist-extension/pairing.js';

test('local slot defaults stay local, hosted builds pin a single secure endpoint', () => {
  assert.equal(buildTarget().wsOrigin, 'ws://127.0.0.1:4380');
  assert.equal(buildTarget('qa').wsOrigin, 'ws://127.0.0.1:4480');
  assert.deepEqual(buildTarget(undefined, 'https://WebGPT.example.test:443/'), {
    slot: 'hosted', name: 'WebGPT (Hosted)', wsOrigin: 'wss://webgpt.example.test',
  });
  assert.equal(buildTarget(undefined, 'https://example.test:8443').wsOrigin, 'wss://example.test:8443');
  for (const slot of ['dev', 'qa']) assert.throws(() => buildTarget(slot, 'https://example.test'));
});

test('an invalid hosted target aborts the build without using a local fallback', () => {
  for (const value of ['', ' ', 'http://example.test', 'wss://example.test', 'https://', 'https://*.example.test',
    'https://a.test https://b.test', 'https://@example.test', 'https://user:secret@example.test',
    'https://example.test/path', 'https://example.test/a/..', 'https://example.test?code=x',
    'https://example.test#', 'https://example.test/;', 'https://example.test:0', 'https://example.test:65536',
    'https://example.test\n', 'https://example.test; connect-src *'])
    assert.throws(() => buildTarget(undefined, value), /WEBGPT_HOSTED_ORIGIN/);
});

test('one Chrome profile retains independent local and per-origin pairing credentials', async () => {
  const saved = { token: 'existing-local-token' };
  const storage = {
    setAccessLevel: async options => assert.equal(options.accessLevel, 'TRUSTED_CONTEXTS'),
    get: async keys => Object.fromEntries(keys.map(key => [key, saved[key]])),
    set: async updates => Object.assign(saved, updates),
    remove: async key => { delete saved[key]; },
  };
  const local = await loadIdentity(storage, buildTarget().wsOrigin);
  const first = await loadIdentity(storage, 'wss://a.test');
  assert.equal(first.profile, local.profile);
  assert.equal(first.token, '');
  await first.remember('first-token');
  const second = await loadIdentity(storage, 'wss://b.test');
  assert.equal(second.token, '');
  await second.remember('second-token');
  assert.equal((await loadIdentity(storage, 'wss://a.test')).token, 'first-token');
  await first.remember('');
  assert.equal((await loadIdentity(storage, 'wss://a.test')).token, '');
  assert.equal((await loadIdentity(storage, 'wss://b.test')).token, 'second-token');
  assert.equal((await loadIdentity(storage, buildTarget().wsOrigin)).token, 'existing-local-token');
  assert.equal(saved.profile, local.profile);
});
