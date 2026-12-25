import assert from 'node:assert/strict';
import test from 'node:test';
import { diagnostics } from '../apps/extension-host/dist-extension/diagnostics.js';
import { checkCdpMethod } from '../apps/extension-host/dist-extension/bridge/cdpPolicy.js';
import { ClientSession } from '../apps/extension-host/dist-extension/bridge/clientSession.js';
import { isDebuggableUrl } from '../apps/extension-host/dist-extension/bridge/ownedTab.js';
import { record, validRelay } from '../apps/extension-host/dist-extension/protocol.js';

test('relay URLs require the configured WebSocket origin and one opaque path segment', () => {
  const origins = ['ws://127.0.0.1:4380', 'ws://127.0.0.1:4480', 'wss://example.test', 'wss://example.test:8443'];
  for (const origin of origins) {
    assert.ok(validRelay(origin + '/relay/aBCd9_0123-xyz', origin));
    for (const bad of ['a?token=b', 'foo#bar', '', '../x', 'a/b', '%2f', 'a\\b'])
      assert.equal(validRelay(origin + '/relay/' + bad, origin), false);
    for (const other of [...origins, 'ws://localhost:4380', 'ws://example.test', 'wss://example.test.evil.test',
      origin + '@example.test', 'https://example.test', 'wss://sub.example.test'])
      assert.equal(validRelay(other + '/relay/x', origin), other === origin);
    assert.equal(validRelay(origin + '/worker/x', origin), false);
    assert.equal(validRelay(null, origin), false);
  }
});

test('only web and blank tabs can be shared or navigated to', () => {
  for (const url of ['about:blank', 'http://127.0.0.1:3000', 'https://example.test']) {
    assert.equal(isDebuggableUrl(url), true);
    checkCdpMethod('Page.navigate', { url });
  }
  for (const url of [undefined, 'chrome://settings', 'chrome-extension://example/', 'file:///tmp/x', 'javascript:alert()', 'data:text/html,x']) {
    assert.equal(isDebuggableUrl(url), false);
    assert.throws(() => checkCdpMethod('Page.navigate', { url }));
  }
});

test('browser-wide state and cross-target commands never reach the debugger', () => {
  for (const method of [
    'Storage.getCookies', 'Network.getAllCookies', 'Network.setCookie', 'Network.clearBrowserCookies',
    'DOMStorage.getDOMStorageItems', 'Browser.grantPermissions', 'Browser.setPermission',
    'Target.getTargets', 'Target.attachToTarget', 'Target.activateTarget', 'Target.sendMessageToTarget',
    'Target.attachToBrowserTarget', 'Target.getBrowserContexts', 'Target.exposeDevToolsProtocol',
  ]) assert.throws(() => checkCdpMethod(method), /not allowed/);
  assert.throws(() => checkCdpMethod('Target.getTargetInfo', { targetId: 'other' }), /not allowed/);
  for (const method of ['Target.getTargetInfo', 'Target.setAutoAttach', 'Page.captureScreenshot', 'Runtime.evaluate'])
    checkCdpMethod(method);
});

test('raw v3 CDP waits for consent and routes only registered sessions', async () => {
  const frames = [];
  const channel = { send: frame => frames.push(frame), closed: false };
  const client = new ClientSession(channel, { ownedTab: () => undefined }, { clientName: 'Test', background: false });
  channel.onMessage({ id: 1, method: 'Browser.getVersion' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(frames, []);
  client.didInitialize();
  channel.onMessage({ id: 2, method: 'Runtime.evaluate', sessionId: 'foreign' });
  channel.onMessage({ id: 3, method: 'Target.closeTarget', params: { targetId: 'foreign' } });
  channel.onMessage({ id: 4, method: 'Target.createTarget', params: { url: 'chrome://extensions/' } });
  await new Promise(resolve => setImmediate(resolve));
  const byId = id => frames.find(f => f.id === id);
  assert.equal(byId(1).result.protocolVersion, '1.3');
  assert.match(byId(2).error.message, /No tab/);
  assert.deepEqual(byId(3).result, { success: false });
  assert.match(byId(4).error.message, /Only HTTP/);
});

test('messages and activity stay in their own turn when labels repeat', () => {
  const log = { messages: [], activities: [] };
  const action = { type: 'activity', source: 'chrome', label: 'Inspect', phase: 'started' };
  for (const text of ['One', 'Two']) {
    record(log, { type: 'message', role: 'user', text });
    record(log, action);
    record(log, { ...action, phase: 'completed' });
  }
  assert.deepEqual(log.activities.map(entry => entry.afterMessage), log.messages.map(entry => entry.id));
  assert.ok(log.activities.every(entry => entry.phase === 'completed'));
  record(log, { type: 'question', id: 'qid', text: 'Continue?' });
  assert.deepEqual(log.question, { id: 'qid', text: 'Continue?' });
});

test('diagnostics limit event data and reserve space for Stop and Disconnect', () => {
  const sent = [];
  const report = diagnostics('session', data => sent.push(data), () => 12_000);
  report('invalid event');
  report('connection_error', 'private error text');
  assert.deepEqual(sent, []);
  for (let i = 0; i < 20; i++) report('debugger_error', 'command_failed');
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], { type: 'diagnostic', sessionId: 'session', event: 'debugger_error', reason: 'command_failed', tabCount: 1000 });
  for (let i = 0; i < 100; i++) report('tab_attached');
  assert.equal(sent.length, 60);
  report('stop', 'user');
  report('disconnect', 'user');
  assert.deepEqual(sent.slice(-2).map(frame => frame.event), ['stop', 'disconnect']);
  for (let i = 0; i < 20; i++) report('stop', 'user');
  assert.equal(sent.length, 64);
  const offline = diagnostics('session', () => { throw new Error('socket closed'); }, () => 1);
  assert.doesNotThrow(() => offline('disconnect', 'user'));
});
