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

const toolLabels = new Map([
  ["Call webgpt.inspect_browser", "Inspect the browser"],
  ["Call webgpt.observe", "Read the page"],
  ["Call webgpt.run_actions", "Run browser actions"],
  ["Call webgpt.browser_js", "Work in the browser"],
  ["Call webgpt.mint", "Teach Pomerado the workflow"],
  ["Call webgpt.verify_adapter", "Verify the adapter"],
  ["Call webgpt.ask_user", "Ask for input"],
]);

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
});

function activityTimestamp(entry: CodexActivity) {
  return entry.updatedAt || entry.at || "";
}

function activityPhase(entry: CodexActivity, terminal: boolean) {
  return terminal && entry.phase === "started" ? "interrupted" : entry.phase;
}

function ActivityEntry({ entry, terminal }: { entry: CodexActivity; terminal: boolean }) {
  const timestamp = entry.at || entry.updatedAt || "";
  const date = new Date(timestamp);
  const phase = activityPhase(entry, terminal);

  return (
    <span className="codex-activity-entry" data-phase={phase}>
      <span className="codex-activity-meta">
        <span>{sourceNames[entry.source]}</span>
        <span className="codex-activity-phase">{phaseNames[phase]}</span>
        {Number.isFinite(date.getTime()) && (
          <time dateTime={timestamp}>{clock.format(date)}</time>
        )}
      </span>
      <span className="codex-activity-label">{entry.label}</span>
      {entry.detail && <span className="codex-activity-detail">{entry.detail}</span>}
    </span>
  );
}

export function CodexActivityLog({ activities, terminal, earlier = false }: {
  activities: CodexActivity[];
  terminal: boolean;
  earlier?: boolean;
}) {
  const interruptions = activities.filter((entry) => entry.kind === "turn_interrupted");
  const entries = interruptions.length ? activities.filter((entry) => entry.kind !== "turn_interrupted") : activities;
  const latest = entries.reduce<CodexActivity | undefined>((current, entry) =>
    !current || activityTimestamp(entry) >= activityTimestamp(current) ? entry : current, undefined);
  const phase = latest && activityPhase(latest, terminal);

  return (
    <>
      {latest && phase && (
        <details className="codex-activity-log">
          <summary className="codex-activity-summary" data-phase={earlier ? undefined : phase}>
            <span className="codex-activity-summary-label">
              {earlier ? "Earlier activity" : toolLabels.get(latest.label) ?? latest.label}
            </span>
            {!earlier && phase !== "notice" && <span className="codex-activity-phase">{phaseNames[phase]}</span>}
          </summary>
          <ol aria-label="Activity details" className="codex-activity-list">
            {entries.map((entry) => (
              <li className="codex-activity-row" key={entry.id}>
                <ActivityEntry entry={entry} terminal={terminal} />
              </li>
            ))}
          </ol>
        </details>
      )}
      {interruptions.map((entry) => (
        <div className="codex-transcript-status" key={entry.id}>{entry.label}</div>
      ))}
    </>
  );
}
