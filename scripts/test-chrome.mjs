// Local integration only. Neither connect to a real WebGPT daemon nor open a user profile.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';

const root = await mkdtemp(join(tmpdir(), 'webgpt-test-'));
const extension = join(root, 'extension');
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end('<title>' + req.url.slice(1) + '</title><input aria-label="Local input">');
});
const sockets = new WebSocketServer({ server });
const code = '17032145';
const token = randomUUID();
const sessions = new Map();
const relays = new Map();
const clients = new Map();
const controlEvents = [];
const diagnosticFrames = [];
let control;
let context;
let profile;
let from;
let http;
let ws;
let panel;
let worker;

function send(frame) {
  control.send(JSON.stringify(frame));
}
function status() {
  send({ type: 'sessions', sessions: [...sessions.values()] });
}
function pick(sessionId, client, internal = false) {
  sessions.set(sessionId, { sessionId, client, internal, status: 'connecting' });
  status();
  send({ type: 'pick', sessionId, client, internal, relayUrl: ws + '/relay/' + sessionId });
}
function received(frame) {
  controlEvents.push(frame.type);
  const { type, sessionId } = frame;
  if (type === 'diagnostic') {
    assert.ok(Object.keys(frame).every(key => ['type', 'sessionId', 'event', 'reason', 'tabCount'].includes(key)));
    diagnosticFrames.push(frame);
    return;
  }
  if (type === 'hello') {
    if (frame.token !== code && frame.token !== token)
      return send({ type: 'error', code: 'PAIR_REQUIRED', message: 'Use a valid code.' });
    send({ type: 'ready', token, sessions: [] });
  } else if (type === 'disconnect' || type === 'reject') {
    sessions.delete(sessionId);
    status();
  } else if (type === 'chat' && !sessionId) {
    pick('chat', 'WebGPT', true);
    send({ type: 'message', sessionId: 'chat', role: 'user', text: frame.text });
  } else if (type === 'answer' || type === 'chat' || type === 'stop') {
    sessions.get(sessionId).status = type === 'stop' ? 'stopped' : 'running';
    if (type !== 'stop') send({ type: 'message', sessionId, role: 'user', text: frame.text });
    status();
  } else if (type === 'ping') send({ type: 'pong' });
}
sockets.on('connection', (socket, req) => {
  const url = new URL(req.url, http);
  if (url.pathname === '/extension') {
    assert.equal(req.headers.origin, from);
    profile ??= url.searchParams.get('profile');
    assert.match(profile, /^[\da-f-]{36}$/);
    assert.equal(url.searchParams.get('profile'), profile);
    control = socket;
    socket.on('message', raw => received(JSON.parse(raw)));
    return;
  }
  const [, side, id] = url.pathname.split('/');
  if (side === 'relay') {
    assert.equal(req.headers.origin, from);
    relays.set(id, socket);
    sessions.get(id).status = id === 'chat' ? 'running' : 'idle';
    status();
  } else clients.set(id, socket);
  const peer = () => side === 'relay' ? clients.get(id) : relays.get(id);
  socket.on('message', raw => peer()?.send(raw.toString()));
  socket.on('close', () => peer()?.close());
});

async function until(predicate, what) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = await predicate();
    if (value) return value;
    await sleep(75);
  }
  throw new Error('Timed out waiting for ' + what);
}
async function capture(page, name) {
  const dir = process.env.WEBGPT_TEST_SCREENSHOTS_DIR;
  if (!dir) return;
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' });
}
async function page(name) {
  const result = await context.newPage();
  await result.goto(http + '/' + name);
  return result;
}
async function picker() {
  const current = await until(() => context.pages().find(p => p.url().endsWith('/connect.html')), 'picker');
  await current.locator('#client').filter({ hasText: /\S/ }).waitFor();
  return current;
}
async function approve(id, label, exclude) {
  const ui = await picker();
  if (exclude) assert.equal(await ui.getByRole('checkbox', { name: exclude }).count(), 0);
  for (const input of await ui.getByRole('checkbox').all()) await input.uncheck();
  await ui.getByRole('checkbox', { name: label }).check();
  if (id === 'chat') await capture(ui, 'picker');
  await ui.getByRole('button', { name: 'Share tabs' }).click();
  await until(() => relays.has(id) && ui.isClosed(), 'picker approval for ' + id);
  const browser = await chromium.connectOverCDP(ws + '/agent/' + id, { noDefaults: true, timeout: 12000 });
  return browser.contexts()[0];
}
async function tabs() {
  return worker.evaluate(() => chrome.tabs.query({}));
}

try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  http = 'http://127.0.0.1:' + port;
  ws = 'ws://127.0.0.1:' + port;
  await cp(join(import.meta.dirname, '../apps/extension-host/dist-extension'), extension, { recursive: true });
  await writeFile(join(extension, 'slot.js'), `export const SLOT = "dev"; export const PORT = ${port}; export const WS_ORIGIN = "${ws}";\n`);
  context = await chromium.launchPersistentContext(join(root, 'profile'), {
    channel: 'chromium', headless: true, executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE,
    args: ['--disable-background-networking', '--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  context.setDefaultTimeout(9000);
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  from = worker.url().replace('/background.js', '');
  panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 720 });
  await panel.goto(from + '/sidepanel.html');
  await panel.getByLabel('Pairing code').waitFor();
  await capture(panel, 'pair');
  const pair = async value => {
    await panel.getByLabel('Pairing code').fill(value);
    await panel.getByRole('button', { name: 'Pair profile' }).click();
  };
  await pair('00000000');
  await panel.getByText('Use a valid code.').waitFor();
  await pair(code);
  await panel.getByLabel('Message Codex').waitFor();
  assert.equal((await worker.evaluate(() => chrome.storage.local.get('token'))).token, token);
  control.close();
  await until(() => controlEvents.filter(type => type === 'hello').length === 3, 'reconnect using scoped token');
  await panel.getByLabel('Message Codex').waitFor();
  console.log('Pairing, invalid code and persistent reconnect passed');

  const first = await page('Alpha');
  const second = await page('Beta');
  await page('Gamma');
  pick('one', 'External A');
  const a = await approve('one', 'Alpha');
  assert.deepEqual(a.pages().map(page => page.url()), [first.url()]);
  await a.pages()[0].getByLabel('Local input').fill('Hello through CDP');
  assert.equal(await first.getByLabel('Local input').inputValue(), 'Hello through CDP');
  await assert.rejects(a.newCDPSession(a.pages()[0]), /not allowed/);
  await assert.rejects(a.cookies(), /not allowed/);
  await assert.rejects(a.pages()[0].goto('file:///not-shared'), /Only HTTP/);
  pick('two', 'External B');
  const b = await approve('two', 'Beta', 'Alpha');
  assert.deepEqual(b.pages().map(page => page.url()), [second.url()]);
  const groups = await worker.evaluate(() => chrome.tabGroups.query({}));
  assert.equal(new Set(groups.map(group => group.color)).size, 2);
  const gamma = (await tabs()).find(tab => tab.title === 'Gamma');
  const groupId = groups.find(group => group.title === 'External A').id;
  await worker.evaluate(([id, groupId]) => chrome.tabs.group({ tabIds: [id], groupId }), [gamma.id, groupId]);
  await until(() => a.pages().length === 2, 'manually added tab');
  await worker.evaluate(id => chrome.tabs.ungroup(id), gamma.id);
  await until(() => a.pages().length === 1, 'manual unshare');
  assert.equal(b.pages().length, 1);
  const created = await a.newPage();
  await created.goto(http + '/New');
  await until(async () => (await tabs()).some(t => t.title === 'New' && t.groupId === groupId), 'client-created tab grouping');
  await created.close();
  console.log('Direct Playwright CDP, isolated groups, policy, create, drag in and drag out passed');

  pick('deny', 'Rejected');
  await (await picker()).getByRole('button', { name: 'Cancel' }).click();
  await until(() => controlEvents.includes('reject'), 'cancel');
  assert.ok(!relays.has('deny'));
  await panel.getByLabel('Message Codex').fill('Read my tab');
  await panel.getByRole('button', { name: 'Send' }).click();
  const chat = await approve('chat', 'Gamma', 'Beta');
  assert.equal(chat.pages().length, 1);
  send({ type: 'activity', sessionId: 'chat', source: 'codex', phase: 'started', label: 'Read title' });
  await panel.getByText('Read title', { exact: true }).first().waitFor();
  sessions.get('chat').status = 'awaiting_user';
  status();
  send({ type: 'question', sessionId: 'chat', id: 'q1', text: 'Continue?' });
  await panel.getByLabel('Answer Codex').fill('Go ahead');
  await capture(panel, 'question');
  await panel.getByRole('button', { name: 'Send' }).click();
  await panel.getByText('Go ahead').waitFor();
  await panel.getByRole('button', { name: 'Stop' }).click();
  await panel.getByText('Stopped.', { exact: false }).waitFor();
  await panel.getByLabel('Message Codex').fill('Keep going');
  await panel.getByRole('button', { name: 'Send' }).click();
  await panel.getByText('Keep going').waitFor();
  assert.equal(await panel.getByText('Read my tab').count(), 1);
  await panel.getByRole('button', { name: /Sessions/ }).click();
  await panel.getByRole('button', { name: 'Disconnect' }).first().waitFor();
  await capture(panel, 'sessions');
  await panel.getByRole('button', { name: 'Disconnect' }).first().click();
  await until(() => !sessions.has('one') && relays.get('one').readyState === 3, 'disconnect');
  assert.ok(!first.isClosed());
  assert.ok(!second.isClosed());
  assert.equal(b.pages().length, 1);
  console.log('Consent rejection, chat, questions, Stop, resume and disconnect without closing tabs passed');

  async function approveRadio(id, label) {
    pick(id, 'Another client');
    const ui = await picker();
    await ui.getByRole('radio', { name: label }).check();
    await ui.getByRole('button', { name: 'Share tabs' }).click();
    await until(() => relays.has(id) && (ui.isClosed() || !ui.url().endsWith('/connect.html')), 'radio approval');
    const browser = await chromium.connectOverCDP(ws + '/agent/' + id, { noDefaults: true, timeout: 12000 });
    return browser.contexts()[0];
  }
  const adopted = await approveRadio('adopt', /External A/);
  assert.deepEqual(adopted.pages().map(p => p.url()), [first.url()]);
  const blank = await approveRadio('blank', 'Start with a blank tab');
  assert.deepEqual(blank.pages().map(p => p.url()), ['about:blank']);
  assert.equal(controlEvents.filter(name => name === 'disconnect').length, 1);
  console.log('Existing group adoption and explicit blank-tab selection passed');
  const event = (id, name) => diagnosticFrames.find(item => item.sessionId === id && item.event === name);
  for (const name of ['picker_opened', 'picker_approved', 'group_created', 'tab_attached', 'tab_detached', 'disconnect'])
    assert.ok(event('one', name), 'Missing ' + name);
  assert.equal(event('one', 'tab_added').tabCount, 2);
  assert.equal(event('one', 'tab_removed').tabCount, 1);
  assert.equal(event('chat', 'stop').reason, 'user');
  assert.equal(event('deny', 'picker_rejected').reason, 'user');
  assert.ok(event('adopt', 'group_adopted'));
  assert.doesNotMatch(JSON.stringify(diagnosticFrames), /External example|Hello through CDP|Alpha|Beta|Gamma|http:/);
  console.log('Session-scoped picker, debugger, group and lifecycle diagnostics passed');
} catch (error) {
  if (context) {
    for (const p of context.pages().filter(p => p.url().startsWith('chrome-extension:')))
      console.error(p.url(), (await p.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(0, 256));
  }
  throw error;
} finally {
  for (const socket of sockets.clients) socket.terminate();
  sockets.close();
  server.close();
  await context?.close();
  await rm(root, { recursive: true, force: true });
}
