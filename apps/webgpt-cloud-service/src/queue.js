function nonOkError(result) {
  const status = result?.status ? ` (${result.status})` : "";
  return new Error(`Cloud run returned a non-ok result${status}.`);
}

function progressMessageFromEvent(event = {}) {
  return (
    event.message ||
    event.summary ||
    event.error ||
    event.reason ||
    event.kind ||
    "Cloud runtime progress updated."
  );
}

export function createCloudRunQueue({
  store,
  runner,
  config,
  logStream = process.stderr,
} = {}) {
  if (!store) throw new Error("createCloudRunQueue requires store.");
  if (typeof runner !== "function") {
    throw new Error("createCloudRunQueue requires runner.");
  }

  let active = false;
  let closed = false;

  async function runOne(row) {
    store.markRunning(row.id);

    try {
      const request = JSON.parse(row.request_json);
      // Never turn a queued retired workflow into a billable browser session.
      if ((request.type !== undefined && request.type !== "cloud_run") || request.templateId) {
        throw new Error("Unsupported saved workflow. Create a new cloud_run instead.");
      }
      store.recordProgressEvent(row.id, {
        kind: "browserbase_starting",
        message: "Starting Browserbase session.",
      });

      const result = await runner({
        url: row.url,
        goal: row.goal,
        plannerRoot: config.plannerRoot,
        projectId: config.projectId,
        logsDir: config.logsDir,
        timeoutMs: request.timeoutMs || config.timeoutMs,
        logStream,
        onEvent(event) {
          store.recordProgressEvent(row.id, {
            kind: event.kind || "event",
            message: progressMessageFromEvent(event),
            event,
            createdAt: event.timestamp || undefined,
          });
        },
        onEventLogReady(eventLog) {
          store.markEventLogReady(row.id, eventLog);
        },
        onSessionReady(session) {
          store.markSessionReady(row.id, session);
        },
      });

      if (result?.ok) {
        store.markCompleted(row.id, result);
      } else {
        store.markFailed(row.id, nonOkError(result), result);
      }
    } catch (error) {
      store.markFailed(row.id, error);
    }
  }

  async function pump() {
    if (active || closed) return;
    active = true;

    try {
      while (!closed) {
        const row = store.getNextQueuedRun();
        if (!row) break;
        await runOne(row);
      }
    } finally {
      active = false;
      if (!closed && store.hasQueuedRuns()) {
        queueMicrotask(() => {
          void pump();
        });
      }
    }
  }

  return {
    enqueue() {
      queueMicrotask(() => {
        void pump();
      });
    },
    start() {
      this.enqueue();
    },
    close() {
      closed = true;
    },
    get active() {
      return active;
    },
  };
}
