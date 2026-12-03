import type { CodexActivity } from "../../controllers/useAgentRunController";

const sourceNames: Record<CodexActivity["source"], string> = {
  codex: "Codex",
  chrome: "Chrome",
  projection: "WebGPT backend",
  pomerado: "Pomerado",
  verification: "Verification",
};

const phaseNames: Record<CodexActivity["phase"], string> = {
  started: "Running",
  completed: "Completed",
  failed: "Failed",
  notice: "Update",
  interrupted: "Interrupted",
};

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

function activityTimestamp(entry: CodexActivity) {
  return entry.updatedAt || entry.at || "";
}

function ActivityEntry({ entry, terminal, summary = false }: { entry: CodexActivity; terminal: boolean; summary?: boolean }) {
  const timestamp = entry.at || entry.updatedAt || "";
  const date = new Date(timestamp);
  const phase = terminal && entry.phase === "started" ? "interrupted" : entry.phase;

  return (
    <span className="codex-activity-entry" data-phase={phase}>
      <span className="codex-activity-meta">
        <span>{sourceNames[entry.source]}</span>
        <span className="codex-activity-phase">{phaseNames[phase]}</span>
        {!summary && Number.isFinite(date.getTime()) && (
          <time dateTime={timestamp}>{clock.format(date)}</time>
        )}
      </span>
      <span className="codex-activity-label">{entry.label}</span>
      {entry.detail && <span className="codex-activity-detail">{entry.detail}</span>}
    </span>
  );
}

export function CodexActivityLog({ activities, terminal }: { activities: CodexActivity[]; terminal: boolean }) {
  const latest = activities.reduce<CodexActivity | undefined>((current, entry) =>
    !current || activityTimestamp(entry) >= activityTimestamp(current) ? entry : current, undefined);
  if (!latest) return null;

  return (
    <details className="codex-activity-log">
      <summary className="codex-activity-summary">
        <span className="codex-activity-heading">Run activity</span>
        <span className="codex-activity-current" role="status" aria-atomic="true">
          <ActivityEntry entry={latest} terminal={terminal} summary />
        </span>
      </summary>
      <ol aria-label="Recent run activity" className="codex-activity-list">
        {[...activities].reverse().map((entry) => (
          <li className="codex-activity-row" key={entry.id}>
            <ActivityEntry entry={entry} terminal={terminal} />
          </li>
        ))}
      </ol>
    </details>
  );
}
