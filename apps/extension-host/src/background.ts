import { Connections } from './connections.js';
import { record, type Frame, type Session, type State, type Transcript } from './protocol.js';
import { PORT, SLOT } from './slot.js';

const logs = new Map<string, Transcript>();
let sessions: Session[] = [];
let socket: WebSocket | undefined;
let connection: State['connection'] = 'connecting';
let error: string | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let keepalive: ReturnType<typeof setInterval> | undefined;
let failures = 0;
let needsCode = false;

// A worker restart reuses the profile. Never put the pairing token in a URL,
// picker payload, panel state or content script.
const identity = (async () => {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { profile, token } = await chrome.storage.local.get(['profile', 'token']);
  const id = profile || crypto.randomUUID();
  if (!profile) await chrome.storage.local.set({ profile: id });
  return { profile: id, token: token || '' };
})();

function logFor(id: string): Transcript {
  if (!logs.has(id)) logs.set(id, { messages: [], activities: [] });
  return logs.get(id)!;
}

function snapshot(): State {
  return { slot: SLOT, connection, error, sessions: sessions.map(session => ({
    ...session, ...logFor(session.sessionId), ...connections.describe(session.sessionId),
  })) };
}

function changed() {
  void chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
}

function notify(frame: object) {
  if ('type' in frame && frame.type === 'diagnostic' && socket && socket.bufferedAmount > 64 * 1024) return;
  if (connection === 'ready' && socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify(frame));
}

const connections = new Connections(changed, notify);

function replaceSessions(list: Session[]) {
  sessions = list.map(({ sessionId, client, status, internal }) => ({ sessionId, client, status, internal }));
  const ids = new Set(sessions.map(item => item.sessionId));
  connections.retain(ids);
  for (const id of logs.keys()) if (!ids.has(id)) logs.delete(id);
  for (const item of sessions) {
    if (item.status === 'idle' || item.status === 'stopped') delete logFor(item.sessionId).question;
  }
}

async function receive(ws: WebSocket, frame: Frame) {
  if (ws !== socket || frame.type === 'pong') return;
  if (frame.type === 'error') {
    error = frame.message;
    if (frame.code === 'PAIR_REQUIRED') {
      needsCode = true;
      connection = 'pair';
      (await identity).token = '';
      void chrome.storage.local.remove('token');
      ws.close();
    }
  } else if (frame.type === 'ready' && connection === 'connecting') {
    const credentials = await identity;
    if (ws !== socket) return;
    if (frame.token) {
      credentials.token = frame.token;
      void chrome.storage.local.set({ token: frame.token });
    }
    connection = 'ready';
    failures = 0;
    error = undefined;
    replaceSessions(frame.sessions);
    keepalive = setInterval(() => notify({ type: 'ping' }), 20_000);
  } else if (connection === 'ready') {
    if (frame.type === 'sessions') replaceSessions(frame.sessions);
    else if (frame.type === 'pick') await connections.request(frame);
    else if (frame.type === 'message' || frame.type === 'activity' || frame.type === 'question')
      record(logFor(frame.sessionId), frame);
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
  const ws = socket = new WebSocket('ws://127.0.0.1:' + PORT + '/extension?profile=' + credentials.profile);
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
    replaceSessions([]);
    if (!error) error = 'Cannot reach WebGPT. Check that the local service is running.';
    changed();
    if (!needsCode) retry = setTimeout(() => void connect(), Math.min(30_000, 1000 * 2 ** failures++));
  };
}

type PanelAction = { type: string; code?: string; sessionId?: string; text?: string; id?: string };

async function panel({ type, code, sessionId, text, id }: PanelAction) {
  if (type === 'state') return snapshot();
  if (type === 'pair' && connection === 'pair' && code && /^\d{8}$/.test(code)) return connect(code);
  if (type === 'retry') return connect();
  if (connection !== 'ready' || socket?.readyState !== WebSocket.OPEN) throw new Error('Connect to WebGPT first.');
  const session = sessions.find(item => item.sessionId === sessionId);
  error = undefined;
  if (session && (type === 'disconnect' || type === 'stop')) connections.userAction(session.sessionId, type);
  if (type === 'disconnect' && session) {
    notify({ type, sessionId });
    connections.end(session.sessionId);
  } else if (type === 'stop' && session) {
    notify({ type, sessionId });
  } else if (type === 'answer' && session?.internal && id && id === logFor(session.sessionId).question?.id && text?.trim()) {
    notify({ type, sessionId, id, text });
    delete logFor(session.sessionId).question;
  } else if (type === 'chat' && text?.trim() && (!sessionId || session?.internal)) {
    notify({ type, text, sessionId });
  } else {
    throw new Error('This action is no longer available.');
  }
  changed();
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.frameId && sender.frameId !== 0) return;
  const result = sender.url === chrome.runtime.getURL('sidepanel.html') ? panel(message)
    : sender.url === chrome.runtime.getURL('connect.html') ? connections.fromPicker(sender, message.type, message.selection)
      : undefined;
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
