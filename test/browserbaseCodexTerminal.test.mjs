import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { parseArgs, validateOptions } from "../apps/browserbase-host/src/cli.js";
import { runCodexTerminal } from "../apps/browserbase-host/src/runCodex.js";

const sink = { write() {} };

test("Browserbase CLI defaults to interactive Codex and supports one-turn cloud execution", () => {
  const args = ["--url", "https://example.test/", "--goal", "Read the page"];
  assert.equal(parseArgs(args).planner, "codex");
  const cloud = parseArgs([...args, "--planner", "cloud", "--json"]);
  assert.equal(cloud.planner, "cloud");
  assert.doesNotThrow(() => validateOptions(cloud));
  const codex = parseArgs([...args, "--planner", "codex"]);
  assert.equal(codex.planner, "codex");
  assert.doesNotThrow(() => validateOptions(codex));
  assert.throws(() => validateOptions({ ...codex, json: true }), /Interactive Codex/);
  assert.doesNotThrow(() => validateOptions({ ...codex, json: true, dryRun: true }));
  assert.throws(() => validateOptions({ ...codex, planner: "unknown" }), /--planner/);
  assert.throws(() => validateOptions({ ...codex, url: "http://example.test/" }), /selected HTTPS page/);
});

test("terminal answers the current prompt and opens a fresh chat for reuse", { timeout: 2_000 }, async () => {
  const input = new PassThrough();
  const prompt = Promise.withResolvers();
  const secondTurn = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const actions = [];
  const run = runCodexTerminal({
    goal: "Mint once", input, output: sink, logStream: sink,
    async openChat({ goal, signal, emit }) {
      actions.push(["open", goal]);
      return {
        conversation: {
          signal,
          async turn(text) {
            actions.push(["turn", text]);
            if (text === "Mint once") {
              emit({ type: "prompt", prompt: { id: "mint-question", message: "Ready?" } });
              prompt.resolve();
              await answer.promise;
            } else {
              secondTurn.resolve();
            }
          },
          answer(value) {
            actions.push(["answer", value]);
            answer.resolve();
          },
          async close() { actions.push(["thread closed"]); },
          trace: { finish(status) { actions.push(["finish", status]); return "timeline.md"; } },
        },
        async close() { actions.push(["page detached"]); },
      };
    },
  });

  await prompt.promise;
  input.write("Yes\n");
  await answer.promise;
  await setImmediate();
  input.write(":new\nUse the saved adapter\n");
  await secondTurn.promise;
  await setImmediate();
  input.end(":quit\n");
  await run;
  assert.deepEqual(actions, [
    ["open", "Mint once"], ["turn", "Mint once"],
    ["answer", { promptId: "mint-question", text: "Yes" }],
    ["thread closed"], ["finish", "completed"], ["page detached"],
    ["open", ""], ["turn", "Use the saved adapter"],
    ["thread closed"], ["finish", "completed"], ["page detached"],
  ]);
});

test("terminal finalizes an uncertain operation and closes the page binding", { timeout: 2_000 }, async () => {
  const input = new PassThrough();
  const actions = [];
  const error = Object.assign(new Error("The operation could not be confirmed."), { code: "BROWSERBASE_OPERATION_UNCERTAIN" });
  await assert.rejects(runCodexTerminal({
    goal: "Read", input, output: sink, logStream: sink,
    async openChat() {
      const controller = new AbortController();
      return {
        conversation: {
          signal: controller.signal,
          async turn() {
            controller.abort(error);
            throw error;
          },
          async close() { actions.push(["thread closed"]); },
          trace: { finish(status, details) { actions.push(["finish", status, details]); } },
        },
        async close() { actions.push(["page detached"]); },
      };
    },
  }), { code: "BROWSERBASE_OPERATION_UNCERTAIN" });
  assert.deepEqual(actions, [["thread closed"], ["finish", "failed", { uncertain: true }], ["page detached"]]);
  input.destroy();
});

test("operator cancellation aborts an active turn before detaching the page", { timeout: 2_000 }, async () => {
  const input = new PassThrough();
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const actions = [];
  const run = runCodexTerminal({
    goal: "Read", input, output: sink, logStream: sink, signal: controller.signal,
    async openChat({ signal }) {
      return {
        conversation: {
          signal,
          async turn() {
            started.resolve();
            return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
          },
          async close() { actions.push(["thread closed", signal.aborted]); },
          trace: { finish(status) { actions.push(["finish", status]); } },
        },
        async close() { actions.push(["page detached"]); },
      };
    },
  });
  await started.promise;
  controller.abort();
  await run;
  assert.deepEqual(actions, [["thread closed", true], ["finish", "stopped"], ["page detached"]]);
  input.destroy();
});
