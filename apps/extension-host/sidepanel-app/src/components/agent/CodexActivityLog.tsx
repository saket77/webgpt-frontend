import type { CodexActivity } from "../../controllers/useAgentRunController";

const sourceNames: Record<string, string> = {
  codex: "Codex", chrome: "Chrome", pomerado: "Pomerado", verification: "Verification",
};
const phaseNames: Record<string, string> = {
  started: "Running", completed: "Completed", failed: "Failed", notice: "Update", interrupted: "Interrupted",
};
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

export function CodexActivityLog({ activities, terminal }: { activities: CodexActivity[]; terminal: boolean }) {
  const latest = activities.at(-1);
  if (!latest) return null;
  function phaseOf(entry: CodexActivity) {
    return terminal && entry.phase === "started" ? "interrupted" : entry.phase;
  }
  return (
    <details className="codex-activity-log">
      <summary className="codex-activity-summary" data-phase={phaseOf(latest)}>
        <span className="codex-activity-summary-label">{latest.label}</span>
        <span className="codex-activity-phase">{phaseNames[phaseOf(latest)]}</span>
      </summary>
      <ol aria-label="Activity details" className="codex-activity-list">
        {activities.map(entry => (
          <li className="codex-activity-row" key={entry.id}>
            <span className="codex-activity-entry" data-phase={phaseOf(entry)}>
              <span className="codex-activity-meta">
                <span>{sourceNames[entry.source] ?? entry.source}</span>
                <span className="codex-activity-phase">{phaseNames[phaseOf(entry)]}</span>
                <time dateTime={entry.at}>{clock.format(new Date(entry.at))}</time>
              </span>
              <span className="codex-activity-label">{entry.label}</span>
            </span>
          </li>
        ))}
      </ol>
    </details>
  );
}
