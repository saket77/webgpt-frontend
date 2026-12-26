export type Session = {
  sessionId: string;
  client: string;
  internal: boolean;
  status: 'connecting' | 'idle' | 'running' | 'awaiting_user' | 'stopped';
};

export type ChatFile = { id: string; name: string; size: number };
export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  files?: ChatFile[];
  fileError?: boolean;
};
export type IncomingFile = { name: string; size: number; base64: string };
export type Activity = {
  id: string;
  afterMessage?: string;
  at: string;
  phase: string;
  source: string;
  label: string;
};
export type Transcript = {
  messages: ChatMessage[];
  activities: Activity[];
  question?: { id: string; text: string };
};
export type SessionView = Session & Transcript & { runId: string; route: State['slot'] | 'local'; tabIds: number[]; color?: string };
export type State = {
  slot: 'dev' | 'qa' | 'hosted';
  hostedHost?: string;
  connection: 'pair' | 'connecting' | 'offline' | 'ready';
  sessions: SessionView[];
  error?: string;
};
export type Pick = {
  type: 'pick';
  sessionId: string;
  client: string;
  relayUrl: string;
  internal?: boolean;
};
export type Frame =
  | Pick
  | { type: 'ready'; token?: string; sessions: Session[] }
  | { type: 'sessions'; sessions: Session[] }
  | { type: 'error'; message: string; code?: string; sessionId?: string }
  | { type: 'activity'; sessionId: string; label: string; phase: string; source: string }
  | { type: 'message'; sessionId: string; text: string; role: 'assistant' | 'user'; files?: IncomingFile[] }
  | { type: 'question'; sessionId: string; id: string; text: string }
  | { type: 'pong' };

export function validRelay(url: string, wsOrigin: string): boolean {
  const prefix = wsOrigin + '/relay/';
  return typeof url === 'string' && url.startsWith(prefix) && /^[a-zA-Z0-9_-]+$/.test(url.slice(prefix.length));
}

export function record(log: Transcript, frame: Extract<Frame, {type: 'message' | 'question' | 'activity'}>) {
  if (frame.type === 'message') {
    const message: ChatMessage = { id: crypto.randomUUID(), role: frame.role, text: frame.text };
    log.messages.push(message);
    return message;
  } else if (frame.type === 'question') {
    log.question = { id: frame.id, text: frame.text };
  } else {
    const afterMessage = log.messages.at(-1)?.id;
    const prior = log.activities.findLast(entry => entry.afterMessage === afterMessage &&
      entry.source === frame.source && entry.label === frame.label && entry.phase === 'started');
    if (prior && frame.phase !== 'started') prior.phase = frame.phase;
    else log.activities.push({
      id: crypto.randomUUID(), at: new Date().toISOString(), afterMessage,
      label: frame.label, source: frame.source, phase: frame.phase,
    });
  }
}
