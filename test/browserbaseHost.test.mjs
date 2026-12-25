import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createCloudEventSink } from "../apps/browserbase-host/src/eventSink.js";
import {
  parseArgs,
  printSessionReady,
  validateOptions,
} from "../apps/browserbase-host/src/cli.js";
test("browserbase CLI validates a caller-specified dry run", () => {
  const options = parseArgs(["--url", "https://example.test/", "--goal", "Read this page", "--dry-run", "--planner", "cloud", "--project-id", "project_123"]);
  validateOptions(options);
  assert.equal(options.planner, "cloud");

  assert.equal(options.dryRun, true);
  assert.equal(options.projectId, "project_123");
  assert.equal(options.url, "https://example.test/");
  assert.equal(options.goal, "Read this page");
});

test("browserbase CLI prints session URLs through the provided stream", () => {
  let output = "";
  const stream = {
    write(chunk) {
      output += chunk;
    },
  };

  printSessionReady(
    {
      browserbaseSessionId: "session_123",
      liveViewUrl: "https://browserbase.test/live",
      sessionUrl: "https://browserbase.test/sessions/session_123",
    },
    { stream },
  );

  assert.match(output, /Browserbase session started/);
  assert.match(output, /Browserbase session: session_123/);
  assert.match(output, /Live View: https:\/\/browserbase\.test\/live/);
  assert.match(output, /Session: https:\/\/browserbase\.test\/sessions\/session_123/);
});

test("browserbase event sink emits structured progress callbacks while streaming log lines", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "webgpt-cloud-events-"));
  const events = [];
  let output = "";

  try {
    const { eventSink, eventLogPath } = await createCloudEventSink({
      logsDir: dir,
      runLabel: "test",
      stream: {
        write(chunk) {
          output += chunk;
        },
      },
      onEvent(event) {
        events.push(event);
      },
    });

    await eventSink.addEvent(1, {
      kind: "browser_activity",
      message: "Codex opened the selected tab",
    });

    assert.match(output, /\[cloud:browser_activity\] Codex opened the selected tab/);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "browser_activity");
    assert.equal(events[0].message, "Codex opened the selected tab");
    assert.equal(fs.existsSync(eventLogPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
