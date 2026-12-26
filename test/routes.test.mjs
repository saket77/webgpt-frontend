import test from 'node:test';
import assert from 'node:assert/strict';
import { LocalClients } from '../apps/extension-host/dist-extension/local.js';
import { localEndpoint, Route } from '../apps/extension-host/dist-extension/routes.js';
import { validRelay } from '../apps/extension-host/dist-extension/protocol.js';

const ticket = 'b_-' + 'A'.repeat(40);
const fragment = '#41373.' + ticket;
const session = { sessionId: 'one', status: 'connecting', client: 'Assistant', internal: false };
const fixture = () => ({
  ended: [], requests: [], actions: [],
  end(id) { this.ended.push(id); },
  request(frame, owner) { this.requests.push({ frame, owner }); },
  userAction(id, type) { this.actions.push({ id, type }); },
  describe: () => ({ tabIds: [] }),
});

const chat = { ...session, internal: true, status: 'idle' };
const message = { type: 'message', sessionId: chat.sessionId, role: 'assistant', text: 'Done' };
function attachment(name, str) {
  const bytes = Buffer.from(str);
  return { name, size: bytes.length, base64: bytes.toString('base64') };
}

test('file cards resolve per reply and session, never through transcript bytes or paths', async () => {
  const route = new Route({ source: 'hosted' }, fixture());
  const sessions = [chat, { ...chat, sessionId: 'two' }];
  route.replace(sessions);
  const xml = attachment('Report.xml', '<Workbook>Αθήνα</Workbook>');
  const png = attachment('Picture.PNG', [0, 255, 27]);
  const update = attachment('Report.xml', '<Workbook>December</Workbook>');
  await route.receive({ ...message, files: [xml, png] });
  route.replace(sessions);
  await route.receive({ ...message, files: [update] });
  await route.receive({ ...message, text: '[Download](./file.xml)' });
  await route.receive({ ...message, role: 'user', files: [xml] });
  const views = route.views();
  const [first, second, plain, user] = views[0].messages;
  assert.doesNotMatch(JSON.stringify(views), /base64/);
  assert.deepEqual(first.files.map(f => f.name), [xml.name, png.name]);
  assert.equal(first.files[0].size, xml.size);
  assert.equal(plain.files, undefined);
  assert.equal(user.files, undefined);
  const id = first.files[0].id;
  assert.equal(route.download('one', id), xml.base64);
  assert.equal(route.download('one', first.files[1].id), png.base64);
  assert.equal(route.download('one', second.files[0].id), update.base64);
  assert.throws(() => route.download('two', id));
  assert.throws(() => route.download('one', xml.name));
  route.replace([]);
  route.replace(sessions);
  assert.throws(() => route.download('one', id));
});

test('invalid files, oversized transfers and excess attachments cannot produce download buttons', async () => {
  const route = new Route({ source: 'dev' }, fixture());
  route.replace([chat]);
  const ok = attachment('report.csv', 'sample');
  for (const files of [null, {}, [null], Array(11).fill(ok), [{ ...ok, size: -1 }],
      [{ ...ok, size: 5 * 1024 * 1024 + 1 }], [{ ...ok, base64: '////////', size: 5 }],
      [{ ...ok, base64: '????????' }], [{ ...ok, name: '../private.csv' }],
      [{ ...ok, name: 'http://example.test/file.csv' }], [{ ...ok, name: 'file.exe' }]]) {
    await route.receive({ ...message, files });
    const last = route.views()[0].messages.at(-1);
    assert.equal(last.text, message.text);
    assert.equal(last.fileError, true);
    assert.equal(last.files, undefined);
  }
  const max = attachment('archive.zip', Buffer.alloc(5 * 1024 * 1024));
  await route.receive({ ...message, files: [max, max, ok] });
  const last = route.views()[0].messages.at(-1);
  assert.equal(last.files.length, 2);
  assert.equal(last.fileError, true);
});

test('bootstrap can only name a numeric IPv4 loopback port and a 32-byte base64url ticket', () => {
  const { endpoint, origin } = localEndpoint(fragment);
  assert.equal(origin, 'ws://127.0.0.1:41373');
  assert.equal(endpoint, origin + '/local/' + ticket);
  for (const port of [1024, 65535]) assert.ok(localEndpoint('#' + port + '.' + ticket));
  for (const value of [null, {}, '', fragment.slice(1), fragment + '?', fragment + '\n', fragment + 'a',
    fragment.slice(0, -1), fragment.replace('_', '/'), ...['1023', '0', '04137', '65536', '1e4',
      '127.0.0.1:4312', '4312@remote.test', '4312/other'].map(port => '#' + port + '.' + ticket)])
    assert.throws(() => localEndpoint(value));
  const target = origin + '/relay/' + ticket;
  assert.ok(validRelay(target, origin));
  for (const url of [endpoint, target + '?id=x', target + '/more', target + '#a', target + '\n',
    target.replace('41373', '41374'), target.replace('127.0.0.1', 'localhost'), target.replace('ws:', 'wss:'),
    'wss://example.test/relay/' + ticket, origin + '/relay/%2F', origin + '/relay/'])
    assert.equal(validRelay(url, origin), false);
});

test('hosted and two local controls can use the same raw ID without crossing session boundaries', async () => {
  const bridge = fixture();
  const controls = ['hosted', 'local', 'local'].map((source, index) => {
    const sent = [];
    const owner = { source, send: data => sent.push(data), origin: index ? 'ws://127.0.0.1:500' + index : 'wss://host' };
    return { route: new Route(owner, bridge), sent };
  });
  for (const { route } of controls) {
    const internal = route.owner.source === 'hosted';
    route.replace([{ ...session, internal }]);
    await route.receive({ ...session, type: 'pick', internal, relayUrl: route.owner.origin + '/relay/a' });
    await route.receive({ type: 'message', sessionId: 'one', role: 'assistant', text: 'panel only' });
  }
  const [hosted, first, second] = controls;
  const keys = bridge.requests.map(req => req.frame.sessionId);
  assert.equal(new Set(keys).size, 3);
  assert.equal(hosted.route.views()[0].messages[0].text, 'panel only');
  assert.equal(first.route.views()[0].messages.length, 0);
  assert.equal(first.route.views()[0].runId, 'one');
  assert.equal(first.route.views()[0].route, 'local');
  bridge.requests[1].owner.send({ type: 'diagnostic', sessionId: keys[1] });
  first.route.action(keys[1], 'stop');
  assert.deepEqual(first.sent, [{ type: 'diagnostic', sessionId: 'one' }, { type: 'stop', sessionId: 'one' }]);
  assert.throws(() => second.route.action(keys[1], 'disconnect'));
  assert.throws(() => second.route.replace([{ ...session, sessionId: keys[1] }]));
  assert.throws(() => second.route.replace([{ ...session, internal: true }]));
  assert.throws(() => second.route.replace([session, session]));
  await assert.rejects(second.route.receive({ type: 'activity', sessionId: 'one', label: {} }));
  hosted.route.replace([]);
  assert.deepEqual(bridge.ended, [keys[0]]);
  assert.equal(first.route.views().length, 1);
  assert.equal(second.route.views().length, 1);
  second.route.action(keys[2], 'disconnect');
  assert.deepEqual(second.sent, [{ type: 'disconnect', sessionId: 'one' }]);
  assert.deepEqual(hosted.sent, []);
});

test('local control has no pairing code, no fallback and no reconnect after stopping', async t => {
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { this.url = url; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
    close() { this.readyState = 3; this.onclose(); }
  }
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = Socket;
  const bridge = fixture();
  const local = new LocalClients(bridge, () => {});
  const profile = crypto.randomUUID();
  for (const invalid of [{ type: 'ready', sessions: [], token: 'invalid' }, { type: 'ready', sessions: [session] },
    { type: 'error', code: 'PAIR_REQUIRED' }, { type: 'sessions', sessions: [] }]) {
    const start = local.open(fragment, profile);
    sockets.at(-1).receive(invalid);
    await assert.rejects(start, /closed/);
    assert.equal(local.active.size, 0);
  }
  const ready = local.open(fragment, profile);
  const socket = sockets.at(-1);
  t.after(() => socket.close());
  await assert.rejects(local.open(fragment, profile), /already/);
  socket.onopen();
  assert.deepEqual(socket.sent, [{ type: 'hello', profile }]);
  socket.receive({ type: 'ready', sessions: [] });
  await ready;
  socket.receive({ type: 'sessions', sessions: [session] });
  socket.close();
  assert.equal(local.active.size, 0);
  assert.equal(bridge.ended.length, 1);
  assert.equal(sockets.length, 5);
});
