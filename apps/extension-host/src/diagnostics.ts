// Only these locally defined values can cross the diagnostic boundary. Never
// pass exception text, CDP data, page identifiers, URLs or titles into a frame.
const events = [
  'picker_opened', 'picker_approved', 'picker_rejected', 'group_created', 'group_adopted',
  'tab_attached', 'tab_detached', 'tab_added', 'tab_removed', 'debugger_error',
  'connection_error', 'stop', 'disconnect',
] as const;
const reasons = [
  'user', 'picker_closed', 'picker_failed', 'relay_failed', 'relay_closed',
  'attach_failed', 'command_failed', 'debugger_detached', 'group_failed',
  'tab_closed', 'group_changed', 'client_closed',
] as const;
type Event = typeof events[number];
export type Reason = typeof reasons[number];
export type Report = (event: Event, reason?: Reason) => void;

export function diagnostics(sessionId: string, send: (frame: object) => void, tabCount: () => number): Report {
  let windowStart = performance.now();
  let sent = 0;
  let commandErrors = 0;
  return (event, reason) => {
    if (!events.includes(event) || (reason !== undefined && !reasons.includes(reason))) return;
    const now = performance.now();
    if (now - windowStart >= 60_000) {
      windowStart = now;
      sent = commandErrors = 0;
    }
    // Bound bursts per run. Reserve capacity for lifecycle and operator actions
    // when a noisy page or repeated CDP errors consume the regular budget.
    if (sent >= 64 || (sent >= 60 && event !== 'stop' && event !== 'disconnect')) return;
    if (reason === 'command_failed' && commandErrors++ >= 3) return;
    sent++;
    try {
      const count = tabCount();
      send({
        type: 'diagnostic', sessionId, event,
        ...(Number.isSafeInteger(count) && count >= 0 && { tabCount: Math.min(count, 1000) }),
        ...(reason && { reason }),
      });
    } catch {
      // A logging failure must never change an action or delay access revocation.
    }
  };
}
