import { Connections } from './connections.js';
import { loadIdentity } from './pairing.js';
import type { Frame, State } from './protocol.js';
import { LocalClients } from './local.js';
import { Route } from './routes.js';
import { SLOT, WS_ORIGIN } from './slot.js';

const hostedHost = SLOT === 'hosted' ? new URL(WS_ORIGIN).host : undefined;
let socket: WebSocket | undefined;
let connection: State['connection'] = 'connecting';
let error: string | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let keepalive: ReturnType<typeof setInterval> | undefined;
let failures = 0;
let needsCode = false;

// A worker restart reuses the profile. Never put the pairing token in a URL,
// picker payload, panel state or content script.
const identity = loadIdentity(chrome.storage.local, WS_ORIGIN);

function snapshot(): State {
  return { slot: SLOT, hostedHost, connection, error,
    sessions: [primary, ...local.active.values()].flatMap(route => route.views()) };
}

function changed() {
  void chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
}

function notify(frame: object) {
  if ('type' in frame && frame.type === 'diagnostic' && socket && socket.bufferedAmount > 64 * 1024) return;
  if (connection === 'ready' && socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify(frame));
}

const connections = new Connections(changed);
const primary = new Route({ source: SLOT, origin: WS_ORIGIN, send: notify }, connections);
const local = new LocalClients(connections, changed);

async function receive(ws: WebSocket, frame: Frame) {
  if (ws !== socket || frame.type === 'pong') return;
  if (frame.type === 'error') {
    error = frame.message;
    if (frame.code === 'PAIR_REQUIRED') {
      needsCode = true;
      connection = 'pair';
      void (await identity).remember('');
      ws.close();
    }
  } else if (frame.type === 'ready' && connection === 'connecting') {
    const credentials = await identity;
    if (ws !== socket) return;
    if (frame.token) {
      void credentials.remember(frame.token);
    }
    connection = 'ready';
    failures = 0;
    error = undefined;
    primary.replace(frame.sessions);
    keepalive = setInterval(() => notify({ type: 'ping' }), 20_000);
  } else if (connection === 'ready') {
    await primary.receive(frame);
  }
  changed();
}

async function connect(code?: string) {
  const credentials = await identity;
  if (socket || (needsCode && !code)) return;
  if (!code && !credentials.token) {
    needsCode = true;
    connection = 'pair';
    changed();
    return;
  }
  clearTimeout(retry);
  needsCode = false;
  connection = 'connecting';
  error = undefined;
  changed();
  const ws = socket = new WebSocket(WS_ORIGIN + '/extension?profile=' + encodeURIComponent(credentials.profile));
  const timeout = setTimeout(() => {
    if (socket === ws && connection === 'connecting') ws.close();
  }, 10_000);
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token: code ?? credentials.token }));
  ws.onmessage = event => {
    let frame: Frame;
    try { frame = JSON.parse(event.data); } catch { ws.close(); return; }
    void receive(ws, frame).catch(reason => {
      error = reason.message;
      changed();
    });
  };
  ws.onclose = () => {
    clearTimeout(timeout);
    if (ws !== socket) return;
    socket = undefined;
    clearInterval(keepalive);
    if (!credentials.token) needsCode = true;
    connection = needsCode ? 'pair' : 'offline';
    primary.replace([]);
    if (!error) error = hostedHost ? 'Cannot reach WebGPT at ' + hostedHost + '.'
      : 'Cannot reach WebGPT. Check that the local service is running.';
    changed();
    if (!needsCode) retry = setTimeout(() => void connect(), Math.min(30_000, 1000 * 2 ** failures++));
  };
}

type PanelAction = { type: string; code?: string; sessionId?: string; text?: string; id?: string };

async function panel({ type, code, sessionId, text, id }: PanelAction) {
  if (type === 'state') return snapshot();
  if (type === 'pair' && connection === 'pair' && code && /^\d{8}$/.test(code)) return connect(code);
  if (type === 'retry') return connect();
  if (type === 'download' && sessionId && id) return primary.download(sessionId, id);
  if ((type === 'disconnect' || type === 'stop') && sessionId) {
    const owner = [primary, ...local.active.values()].find(route => route.sessions.has(sessionId));
    if (!owner) throw new Error('This session is no longer available.');
    return owner.action(sessionId, type);
  }
  if (connection !== 'ready' || socket?.readyState !== WebSocket.OPEN) throw new Error('Connect to WebGPT first.');
  const session = sessionId ? primary.sessions.get(sessionId) : undefined;
  error = undefined;
  if (type === 'answer' && session?.internal && id && id === session.question?.id && text?.trim()) {
    notify({ type, sessionId, id, text });
    delete session.question;
  } else if (type === 'chat' && text?.trim() && (!sessionId || session?.internal)) {
    notify({ type, text, sessionId });
  } else {
    throw new Error('This action is no longer available.');
  }
  changed();
}

async function bootstrap(sender: chrome.runtime.MessageSender, fragment: unknown) {
  if (sender.tab?.id === undefined || sender.tab.incognito || sender.frameId !== 0)
    throw new Error('Open the local client in a regular Chrome profile.');
  // Chrome can report the navigation URL in MessageSender even after
  // replaceState. Accept only that same fragment or the stripped page.
  const page = chrome.runtime.getURL('local-connect.html');
  if (typeof fragment !== 'string' || (sender.url !== page && sender.url !== page + fragment))
    throw new Error('Invalid local connection page.');
  const tab = await chrome.tabs.get(sender.tab.id);
  if (tab.url !== page || tab.pendingUrl || tab.incognito) throw new Error('This request has expired.');
  return local.open(fragment, (await identity).profile);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.frameId && sender.frameId !== 0) return;
  const result = sender.url === chrome.runtime.getURL('sidepanel.html') ? panel(message)
    : sender.url === chrome.runtime.getURL('connect.html') ? connections.fromPicker(sender, message.type, message.selection)
      : message.type === 'local-connect'
        ? bootstrap(sender, message.fragment) : undefined;
  if (!result) return;
  result.then(value => respond({ value }), reason => respond({ error: reason.message }));
  return true;
});

void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'reconnect') void connect();
});
chrome.runtime.onStartup.addListener(() => void connect());
chrome.runtime.onInstalled.addListener(() => void connect());
void chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
void connect();
