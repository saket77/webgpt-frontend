import type { Connections } from './connections.js';
import { record, type Frame, type Session, type SessionView, type State, type Transcript } from './protocol.js';

type Entry = Session & Transcript & { runId: string };
type Source = State['slot'] | 'local';
export type Owner = { source: Source; origin: string; send: (frame: object) => void };

// Session IDs belong to the process that created them. A local process must
// never be able to remove, impersonate or receive events for a hosted run.
export class Route {
  readonly sessions = new Map<string, Entry>();
  private prefix: string;

  constructor(readonly owner: Owner, private connections: Connections) {
    this.prefix = owner.source === 'local' ? crypto.randomUUID() + '/' : '';
  }

  views(): SessionView[] {
    return [...this.sessions.values()].map(entry => ({
      ...entry, route: this.owner.source, ...this.connections.describe(entry.sessionId),
    }));
  }

  replace(list: Session[]) {
    const seen = new Set<string>();
    if (!Array.isArray(list) || (this.prefix && list.length > 1)) throw new Error('Invalid session list.');
    for (const item of list) {
      if (typeof item.sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(item.sessionId) ||
          typeof item.client !== 'string' || item.client.length > 156 ||
          !['connecting', 'idle', 'running', 'awaiting_user', 'stopped'].includes(item.status) ||
          (this.prefix && item.internal)) throw new Error('Invalid browser session.');
      const id = this.prefix + item.sessionId;
      if (seen.has(id)) throw new Error('Duplicate browser session.');
      seen.add(id);
      const current = this.sessions.get(id);
      const entry: Entry = {
        messages: [], activities: [], ...current,
        sessionId: id, runId: item.sessionId, client: item.client,
        internal: item.internal === true, status: item.status,
      };
      if (item.status === 'idle' || item.status === 'stopped') delete entry.question;
      this.sessions.set(id, entry);
    }
    for (const id of this.sessions.keys()) {
      if (seen.has(id)) continue;
      this.sessions.delete(id);
      this.connections.end(id);
    }
  }

  async receive(frame: Frame) {
    if (frame.type === 'sessions') return this.replace(frame.sessions);
    if (frame.type === 'pong') return;
    if (frame.type === 'error' || frame.type === 'ready') throw new Error('Unexpected control frame.');
    if (typeof frame.sessionId !== 'string') throw new Error('Missing browser session.');
    const entry = this.sessions.get(this.prefix + frame.sessionId);
    if (!entry) return;
    if (frame.type === 'pick') {
      if (Boolean(frame.internal) !== entry.internal || typeof frame.client !== 'string' || frame.client.length > 156)
        throw new Error('Invalid tab request.');
      // Keep the private view key in the extension. The backend and the
      // diagnostics log always use the original run ID.
      await this.connections.request({ ...frame, sessionId: entry.sessionId }, {
        source: this.owner.source, origin: this.owner.origin,
        send: data => this.owner.send({ ...data, sessionId: entry.runId }),
      });
    } else if (frame.type === 'activity' || (entry.internal && (frame.type === 'message' || frame.type === 'question'))) {
      if (frame.type === 'activity' && ![frame.label, frame.source, frame.phase].every(field => typeof field === 'string'))
        throw new Error('Invalid activity.');
      record(entry, frame);
      // External clients display only their latest activity in the panel.
      if (!entry.internal && entry.activities.length > 1) entry.activities.splice(0, entry.activities.length - 1);
    }
  }

  action(id: string, type: 'stop' | 'disconnect') {
    const entry = this.sessions.get(id);
    if (!entry) throw new Error('This session is no longer available.');
    this.connections.userAction(id, type);
    this.owner.send({ type, sessionId: entry.runId });
    if (type === 'disconnect') this.connections.end(id);
  }
}

export function localEndpoint(fragment: unknown) {
  const match = typeof fragment === 'string' && /^#([1-9][0-9]{3,4})\.([A-Za-z0-9_-]{43})$/.exec(fragment);
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535) throw new Error('Invalid local connection request.');
  const origin = 'ws://127.0.0.1:' + match[1];
  return { origin, endpoint: origin + '/local/' + match[2] };
}
