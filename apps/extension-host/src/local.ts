import type { Connections } from './connections.js';
import type { Frame } from './protocol.js';
import { Route, localEndpoint } from './routes.js';

// Local control uses fresh short-lived listeners, one per client. It never
// receives the service's pairing secret or handles messages for panel chat.
export class LocalClients {
  readonly active = new Map<string, Route>();

  constructor(private connections: Connections, private changed: () => void) {}

  async open(fragment: unknown, profile: string) {
    const { endpoint, origin } = localEndpoint(fragment);
    if (this.active.has(origin) || this.active.size >= 16) throw new Error('A client is already using this port or too many clients are connected.');
    const ws = new WebSocket(endpoint);
    const send = (data: object) => {
      if ('type' in data && data.type === 'diagnostic' && ws.bufferedAmount > 64 * 1024) return;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
    };
    const route = new Route({ source: 'local', origin, send }, this.connections);
    this.active.set(origin, route);
    return new Promise<{ ready: true }>((resolve, reject) => {
      let keepalive: ReturnType<typeof setInterval> | undefined;
      let ready = false;
      const failed = () => {
        if (this.active.get(origin) !== route) return;
        this.active.delete(origin);
        clearTimeout(deadline);
        clearInterval(keepalive);
        route.replace([]);
        ws.close();
        this.changed();
        reject(new Error('Local WebGPT connection closed.'));
      };
      const deadline = setTimeout(failed, 10_000);
      ws.onerror = ws.onclose = failed;
      ws.onopen = () => send({ type: 'hello', profile });
      ws.onmessage = event => {
        if (this.active.get(origin) !== route) return;
        try {
          if (typeof event.data !== 'string' || event.data.length > 64_000) throw new Error();
          const frame: Frame = JSON.parse(event.data);
          if (!ready) {
            if (frame.type !== 'ready' || frame.token !== undefined || !Array.isArray(frame.sessions) || frame.sessions.length) throw new Error();
            route.replace(frame.sessions);
            clearTimeout(deadline);
            keepalive = setInterval(() => send({ type: 'ping' }), 20_000);
            ready = true;
            this.changed();
            resolve({ ready });
          } else if (frame.type !== 'pong') {
            void route.receive(frame).then(this.changed, failed);
          }
        } catch {
          failed();
        }
      };
    });
  }
}
