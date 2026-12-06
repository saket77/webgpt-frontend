import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setImmediate, setTimeout } from "node:timers/promises";
import test from "node:test";
import { reviewedToolSha256 } from "@webgpt-mundhada/page-runtime/browser-session";
import {
  codexBrowserSocketUrl,
  interruptCodexTurn,
  preloadHostedRegistry,
  registerCodexBrowserHandlers,
  resetCodexBrowserRun,
  restoreCodexBrowserSession,
  sendCodexChat,
  startCodexBrowserRun,
  stopCodexBrowserRun,
} from "../apps/extension-host/src/background/runtime/codexBrowser.js";
import { chromeRuntimeIdentity, runtimeIdentity } from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";
import { DEFAULT_API_BASE_URL, STORAGE_KEY } from "../apps/extension-host/src/background/config.js";
import { getEmptySession, getSession, replaceSession } from "../apps/extension-host/src/background/state/sessionStore.js";

function chromeEvent() {
  let listener;
  return {
    addListener(callback) { listener = callback; },
    fire(...args) { listener(...args); },
  };
}

function simulateChrome(t, { evaluate, registryGrant, resolveRegistry, socketCredential, canInterruptTurn } = {}) {
  const tabId = 8;
  const frame = { documentId: "chrome-document-1", url: "https://example.test/demo" };
  const calls = [];
  const notifications = [];
  const storage = {};
  const admission = [];
  const registry = [];
  const preload = [];
  const chromeApi = {
    debugger: {
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      async attach(target, version) { calls.push(["attach", target, version]); },
      async detach(target) { calls.push(["detach", target]); },
      async sendCommand(target, method, params) {
        calls.push([method, target, params]);
        if (method === "Target.getTargetInfo") {
          return { targetInfo: {
            targetId: "target-8", url: frame.url, title: "Demo", type: "page",
          } };
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: frame.frameId || "page-frame" }, childFrames: [{}] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: calls.length };
        if (method === "Runtime.evaluate" && evaluate) {
          return { result: { value: await evaluate({ params, target, frame, chromeApi }) } };
        }
        return {};
      },
    },
    tabs: {
      onCreated: chromeEvent(),
      onRemoved: chromeEvent(),
      async get(id) { return { id, active: true, status: "complete" }; },
      async query() { return [{ id: tabId }]; },
    },
    webNavigation: {
      onBeforeNavigate: chromeEvent(),
      onCommitted: chromeEvent(),
      onHistoryStateUpdated: chromeEvent(),
      onReferenceFragmentUpdated: chromeEvent(),
      async getFrame() { return { ...frame }; },
    },
    runtime: {
      getURL(file) { return "chrome-extension://fixture/" + file; },
      async sendMessage(message) { notifications.push(message); },
    },
    storage: {
      session: {
        async get(key) { return { [key]: storage[key] }; },
        async set(updates) { Object.assign(storage, updates); },
      },
      local: {
        async get(key) { return { [key]: storage[key] }; },
        async set(updates) { Object.assign(storage, updates); },
      },
    },
  };

  class FakeWebSocket {
    static OPEN = 1;
    static last;
    listeners = new Map();
    sent = [];
    readyState = 0;

    constructor(url) {
      this.url = url;
      FakeWebSocket.last = this;
      calls.push(["socket", url]);
    }
    addEventListener(type, callback) { this.listeners.set(type, callback); }
    open() {
      this.readyState = FakeWebSocket.OPEN;
      this.listeners.get("open")();
    }
    close() {
      this.readyState = 3;
      this.listeners.get("close")();
    }
    receive(message) { this.listeners.get("message")({ data: JSON.stringify(message) }); }
    send(value) { this.sent.push(JSON.parse(value)); }
  }

  const previousChrome = globalThis.chrome;
  const previousSocket = globalThis.WebSocket;
  const previousFetch = globalThis.fetch;
  globalThis.WebSocket = FakeWebSocket;
  globalThis.chrome = chromeApi;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("chrome-extension://fixture/")) return new Response("void 0");
    if (String(url).endsWith("/adapter-registry/preload")) {
      preload.push({ url: String(url), options, body: JSON.parse(options.body) });
      return Response.json({ ok: true, adapters: [] });
    }
    if (String(url).endsWith("/adapter-registry/resolve")) {
      const request = { url: String(url), options, body: JSON.parse(options.body) };
      registry.push(request);
      calls.push(["registry", request.url]);
      return resolveRegistry ? resolveRegistry(request) : Response.json({ ok: true, adapters: [] });
    }
    admission.push({ url, request: JSON.parse(options.body) });
    return Response.json({
      ok: true, runId: "codex_fixture", plannerClient: "codex",
      command: { type: "attach_chrome", path: "/codex-browser", registryGrant, socketCredential, canInterruptTurn },
    });
  };
  t.after(async () => {
    try {
      if (FakeWebSocket.last?.readyState === FakeWebSocket.OPEN) await stopCodexBrowserRun(tabId);
    } finally {
      globalThis.chrome = previousChrome;
      globalThis.WebSocket = previousSocket;
      globalThis.fetch = previousFetch;
    }
  });
  registerCodexBrowserHandlers();
  return { tabId, frame, calls, notifications, chromeApi, FakeWebSocket, admission, registry, preload };
}

test("Codex uses same-origin WSS for the configured hosted service and adjacent ports on loopback", () => {
  assert.equal(codexBrowserSocketUrl("http://localhost:3000"), "ws://127.0.0.1:3001/codex-browser");
  assert.equal(codexBrowserSocketUrl("http://127.0.0.1:3110"), "ws://127.0.0.1:3111/codex-browser");
  assert.equal(codexBrowserSocketUrl("http://127.0.0.1:65535"), null);
  assert.equal(codexBrowserSocketUrl("https://planner.example.test"), null);
  assert.equal(codexBrowserSocketUrl("http://localhost:3000/backend"), null);
  assert.equal(codexBrowserSocketUrl(DEFAULT_API_BASE_URL),
    "wss://webgpt-backend-production.up.railway.app/codex-browser");
  assert.equal(codexBrowserSocketUrl(DEFAULT_API_BASE_URL + "/other"), null);
  assert.equal(codexBrowserSocketUrl(DEFAULT_API_BASE_URL + ".example.test"), null);
});

const localBackendUrl = "http://localhost:3000";
const registryGrant = { registryUrl: "/adapter-registry/resolve", credential: "b".repeat(64) };
const registryCandidateSource = `(() => {
  window.WebGPTContentAdapters.register({
    id: "example.results", provides: { "results.read": "read_results" },
    match() { return true; }, enhanceState({ state }) { return state; },
    provideTools() { return [{ schema: { name: "read_results" }, execution: { realm: "page", effect: "read" } }]; }
  });
  window.WebGPTConnectorTools.register("read_results", () => ({ ok: true }));
})();`;
const reviewedTool = {
  name: "read_results", description: "Read the results", effect: "read", inputSchema: { type: "object" },
  checks: [{ kind: "visible", selector: "#results", fieldKey: "results" }],
};
const registrySourceSha = createHash("sha256").update(registryCandidateSource).digest("hex");
const registryCandidate = {
  ...chromeRuntimeIdentity, origin: "https://example.test", pathPrefix: "/demo", adapterId: "example.results",
  requiredToolName: "read_results", requiredCapability: "results.read", allowedTools: ["read_results"],
  allowedEffects: ["read"], reviewedTool, reviewedToolSha256: await reviewedToolSha256(registrySourceSha, reviewedTool),
  source: registryCandidateSource, sha256: registrySourceSha, draftId: "draft_a0f3e145-f487-40f0-9ba3-962261cd65a5",
};

async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await condition()) return;
    await setTimeout(5);
  }
  assert.fail("The expected Chrome startup transition did not occur.");
}

test("hosted startup preloads metadata without attaching, then uses scoped registry resolution and typed browser commands", async t => {
  const socketCredential = "a".repeat(64);
  const { tabId, frame, calls, FakeWebSocket, admission, registry, preload } = simulateChrome(t, {
    socketCredential, registryGrant,
    resolveRegistry: () => Response.json({ ok: true, adapters: [registryCandidate] }),
  });
  frame.url += "?session=private#private";
  await preloadHostedRegistry();
  assert.equal(preload[0].url, DEFAULT_API_BASE_URL + "/adapter-registry/preload");
  assert.equal(preload[0].options.headers.authorization, undefined);
  assert.equal(preload[0].body.browserContext.url, "https://example.test/demo");
  assert.match(preload[0].body.profileId, /^[a-f0-9]{64}$/u);
  assert.deepEqual(calls, []);

  await startCodexBrowserRun(tabId, "Read the results", DEFAULT_API_BASE_URL);
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  await until(() => socket.sent.length);
  assert.equal(admission[0].request.browserContext.profileId, preload[0].body.profileId);
  assert.equal(registry[0].body.browserContext.url, frame.url);
  assert.equal(socket.url, "wss://webgpt-backend-production.up.railway.app/codex-browser");
  assert.equal(socket.sent[0].socketCredential, socketCredential);
  assert.deepEqual(socket.sent[0].preparedAdapters, [{ draftId: registryCandidate.draftId, sha256: registryCandidate.sha256,
    reviewedToolSha256: registryCandidate.reviewedToolSha256 }]);
  const browserCommandCount = calls.length;
  socket.receive({ type: "cdp", id: 1, method: "Runtime.evaluate", params: { expression: "1" } });
  await until(() => socket.sent.length > 1);
  assert.deepEqual(socket.sent[1], { type: "cdp_result", id: 1, error: "This browser operation requires the WebGPT host.", dispatched: false });
  assert.equal(calls.length, browserCommandCount);

  socket.receive({ type: "host", id: 2, method: "verify_candidate", params: {} });
  await until(() => socket.sent.some(message => message.id === 2));
  assert.deepEqual(socket.sent.find(message => message.id === 2), {
    type: "host_result", id: 2, errorCode: "ADAPTER_PREVIEW_SCOPE_MISMATCH",
    error: "The reviewed candidate does not match the approved mint scope.",
  });
  assert.equal(calls.length, browserCommandCount);
});

test("hosted Chrome checks the connection grant before attaching", async t => {
  const { tabId, calls, FakeWebSocket } = simulateChrome(t);
  await assert.rejects(startCodexBrowserRun(tabId, "Read results", DEFAULT_API_BASE_URL), /did not admit/);
  assert.deepEqual(calls, []);
  assert.equal(FakeWebSocket.last, undefined);
});

test("hosted startup queries the registry when Chrome has no web document", async t => {
  const { frame, calls, preload } = simulateChrome(t);
  frame.url = "chrome://newtab/";
  await preloadHostedRegistry();
  assert.equal(preload.length, 1);
  assert.equal(preload[0].body.browserContext, undefined);
  assert.deepEqual(preload[0].body.runtimeIdentity, chromeRuntimeIdentity);
  assert.deepEqual(calls, []);
});

test("Chrome mounts the admitted registry bundle before opening Codex and sends only exact references", async t => {
  for (const adapters of [[registryCandidate], []]) {
    await t.test(adapters.length ? "with a saved adapter" : "with an empty registry", async context => {
      const { tabId, frame, calls, FakeWebSocket, admission, registry } = simulateChrome(context, {
        registryGrant, resolveRegistry: () => Response.json({ ok: true, adapters }),
      });
      await startCodexBrowserRun(tabId, "Read the results", localBackendUrl);
      await until(() => FakeWebSocket.last);
      assert.deepEqual(registry.map(({ url, body }) => ({ url, body })), [{
        url: localBackendUrl + registryGrant.registryUrl,
        body: { host: "chrome", browserContext: { tabId, documentId: frame.documentId, url: frame.url,
          runtimeIdentity: admission[0].request.browserContext.runtimeIdentity } },
      }]);
      assert.equal(registry[0].options.headers.authorization, `Bearer ${registryGrant.credential}`);
      const methods = calls.map(([method]) => method);
      assert.ok(methods.indexOf("attach") < methods.indexOf("registry"));
      assert.equal(methods.at(-1), "socket");
      assert.equal(calls.some(([method]) => method === "Runtime.evaluate"), false);

      const socket = FakeWebSocket.last;
      socket.open();
      await until(() => socket.sent.length);
      assert.deepEqual(socket.sent[0].preparedAdapters, adapters.map(({ draftId, sha256, reviewedToolSha256 }) =>
        ({ draftId, sha256, reviewedToolSha256 })));
      assert.doesNotMatch(JSON.stringify(socket.sent[0]), new RegExp(registryGrant.credential, "u"));
    });
  }
});

test("Chrome startup detaches without opening Codex when registry startup fails or is interrupted", async t => {
  await t.test("foreign registry origin", async context => {
    const { tabId, calls, FakeWebSocket, registry } = simulateChrome(context, {
      registryGrant: { ...registryGrant, registryUrl: "https://other.test/adapter-registry/resolve" },
    });
    await startCodexBrowserRun(tabId, "Read the results", localBackendUrl);
    await until(async () => (await getSession(tabId)).codexStatus === "failed");
    assert.equal(registry.length, 0);
    assert.equal(FakeWebSocket.last, undefined);
    assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
  });

  await t.test("reviewed metadata mismatches", async context => {
    const { tabId, calls, FakeWebSocket } = simulateChrome(context, {
      registryGrant, resolveRegistry: () => Response.json({ ok: true, adapters: [
        { ...registryCandidate, reviewedToolSha256: "0".repeat(64) },
      ] }),
    });
    await startCodexBrowserRun(tabId, "Read the results", localBackendUrl);
    await until(async () => (await getSession(tabId)).codexStatus === "failed");
    assert.equal(FakeWebSocket.last, undefined);
    assert.equal(calls.some(([method]) => method === "Runtime.evaluate"), false);
    assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
  });

  for (const interruption of ["Stop", "same-document navigation"]) {
    await t.test(interruption, async context => {
      const response = Promise.withResolvers();
      const { tabId, frame, calls, chromeApi, FakeWebSocket, registry } = simulateChrome(context, {
        registryGrant, resolveRegistry: () => response.promise,
      });
      await startCodexBrowserRun(tabId, "Read the results", localBackendUrl);
      await until(() => registry.length);
      if (interruption === "Stop") {
        assert.equal((await stopCodexBrowserRun(tabId)).codexStatus, "stopped");
      } else {
        frame.url = "https://example.test/demo/next";
        chromeApi.webNavigation.onHistoryStateUpdated.fire({ tabId, frameId: 0, ...frame });
        await until(async () => (await getSession(tabId)).codexStatus === "failed");
      }
      assert.ok(registry[0].options.signal.aborted);
      response.resolve(Response.json({ ok: true, adapters: [registryCandidate] }));
      await setImmediate();
      assert.equal(FakeWebSocket.last, undefined);
      assert.equal(calls.some(([method]) => method === "Runtime.evaluate"), false);
      assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
    });
  }
});

test("Codex persists structured activity, correlates phases and retains text-only updates", async t => {
  const { tabId, chromeApi, notifications, FakeWebSocket } = simulateChrome(t);
  const { runId } = await startCodexBrowserRun(tabId, "Inspect this page", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();

  const activity = (id, source, phase, label, detail) => socket.receive({
    type: "activity", activity: { id, source, phase, label, detail },
  });
  activity("scope-1", "pomerado", "started", "  Validating scope  ");
  await setImmediate();
  const [started] = (await getSession(tabId)).codexActivity;
  assert.equal(started.label, "Validating scope");
  assert.equal(started.phase, "started");
  assert.deepEqual(started.afterMessage, { role: "user", id: `${runId}:initial` });

  socket.receive({ type: "chat", message: { role: "assistant", id: "commentary-1", text: "I will check Chrome." } });
  activity("observe-1", "chrome", "notice", "Checking the selected tab");
  activity("scope-1", "pomerado", "failed", "Validating scope", "  Scope\nrejected  ");
  activity("scope-1", "pomerado", "failed", "Validating scope", "Scope rejected");
  activity("scope-1", "pomerado", "started", "Old update");
  activity("invalid-1", "unknown", "started", "Invalid event");
  socket.receive({ type: "activity", message: "Waiting for the browser." });
  await setImmediate();

  const rows = (await getSession(tabId)).codexActivity;
  assert.deepEqual(rows.map(({ id, phase, detail }) => [id, phase, detail]), [
    ["scope-1", "failed", "Scope rejected"], ["observe-1", "notice", undefined],
  ]);
  assert.equal(rows[0].at, started.at);
  assert.deepEqual(rows[0].afterMessage, started.afterMessage);
  assert.deepEqual(rows[1].afterMessage, { role: "assistant", id: "commentary-1" });
  assert.ok(Date.parse(rows[0].updatedAt) >= Date.parse(started.at));
  const persisted = (await chromeApi.storage.session.get(STORAGE_KEY))[STORAGE_KEY];
  assert.deepEqual(Object.values(persisted).find(session => session.runId === runId).codexActivity, rows);
  assert.deepEqual(notifications.map(({ event }) => event.activity?.phase).filter(Boolean), ["started", "notice", "failed"]);
  assert.equal(notifications.at(-1).event.message, "Waiting for the browser.");
  assert.equal(notifications.at(-1).event.runId, runId);

  for (let i = 0; i < 100; i++) activity(`notice-${i}`, "codex", "notice", "x".repeat(161), "x".repeat(401));
  await setImmediate();
  const bounded = (await getSession(tabId)).codexActivity;
  assert.equal(bounded.length, 100);
  assert.equal(bounded[0].id, "notice-0");
  assert.equal(bounded[0].label.length, 160);
  assert.equal(bounded[0].detail.length, 400);
});

test("Stop dismisses a question and keeps the established Codex chat ready for the next message", async t => {
  const { tabId, calls, FakeWebSocket } = simulateChrome(t, { canInterruptTurn: true });
  const goal = "Inspect this page";
  const { runId } = await startCodexBrowserRun(tabId, goal, "http://localhost:3000");
  const messageId = `${runId}:initial`;
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexCanInterrupt, false);
  socket.receive({ type: "chat", status: "running", message: { role: "user", id: messageId, text: goal } });
  socket.receive({ type: "activity", activity: { id: "read-1", source: "chrome", phase: "started", label: "Read the tab" } });
  socket.receive({ type: "prompt", prompt: { id: "question-1", message: "Which item?" } });
  await until(async () => (await getSession(tabId)).codexStatus === "awaiting_user");
  assert.equal((await getSession(tabId)).codexCanInterrupt, true);
  await assert.rejects(interruptCodexTurn(tabId, "stale-run"), /no longer connected/);

  const requests = await Promise.all([interruptCodexTurn(tabId, runId), interruptCodexTurn(tabId, runId)]);
  assert.ok(requests.every(response => response.codexStatus === "stopping"));
  assert.deepEqual(socket.sent.filter(message => message.type === "interrupt_turn"), [{ type: "interrupt_turn", messageId }]);
  await assert.rejects(sendCodexChat(tabId, runId, { promptId: "question-1", text: "The first" }), /stopping/);
  assert.equal((await getSession(tabId)).codexCanInterrupt, false);

  const ack = { type: "turn_interrupted", status: "idle", interrupted: true, writePaused: false };
  socket.receive({ ...ack, messageId: "wrong-message" });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "stopping");
  socket.receive({ ...ack, messageId });
  await until(async () => (await getSession(tabId)).codexStatus === "idle");
  const session = await getSession(tabId);
  assert.equal(session.codexPrompt, null);
  assert.equal(session.finalResult, null);
  assert.deepEqual(session.codexMessages.map(message => message.text), [goal, "Which item?"]);
  assert.deepEqual(session.codexActivity.map(({ label, phase, afterMessage }) => [label, phase, afterMessage]), [
    ["Read the tab", "interrupted", { role: "user", id: messageId }],
    ["Stopped", "notice", { role: "assistant", id: "question-1" }],
  ]);
  assert.equal(session.codexActivity.at(-1).kind, "turn_interrupted");
  assert.equal(socket.readyState, FakeWebSocket.OPEN);
  assert.equal(calls.some(([method]) => method === "detach"), false);

  await sendCodexChat(tabId, runId, { text: "Check the second item instead", messageId: "follow-up" });
  assert.deepEqual(socket.sent.at(-1), { type: "message", text: "Check the second item instead", messageId: "follow-up" });
  assert.equal((await getSession(tabId)).runId, runId);
  assert.equal((await getSession(tabId)).codexCanInterrupt, false);
  socket.receive({ type: "chat", status: "running", message: { role: "user", id: "follow-up", text: "Check the second item instead" } });
  await until(async () => (await getSession(tabId)).codexCanInterrupt);
  await resetCodexBrowserRun(tabId);
  assert.equal(socket.sent.at(-1).type, "stop");
  assert.equal(socket.readyState, 3);
  assert.equal((await getSession(tabId)).runId, "");
});

test("A turn that finishes before Stop retains its reply and has no interruption notice", async t => {
  const { tabId, FakeWebSocket } = simulateChrome(t, { canInterruptTurn: true });
  const goal = "Read the title";
  const { runId } = await startCodexBrowserRun(tabId, goal, "http://localhost:3000");
  const messageId = `${runId}:initial`;
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "chat", status: "running", message: { role: "user", id: messageId, text: goal } });
  await until(async () => (await getSession(tabId)).codexCanInterrupt);
  await interruptCodexTurn(tabId, runId);
  socket.receive({ type: "chat", message: { role: "assistant", id: "reply", text: "Title: Example" } });
  socket.receive({ type: "run", status: "idle" });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "stopping");
  socket.receive({ type: "turn_interrupted", messageId, status: "idle", interrupted: false, writePaused: false });
  await until(async () => (await getSession(tabId)).codexStatus === "idle");
  const session = await getSession(tabId);
  assert.deepEqual(session.codexMessages.map(message => message.text), [goal, "Title: Example"]);
  assert.deepEqual(session.codexActivity, []);
});

test("Stop fences new Chrome commands, preserves the in-flight receipt, and retains read-only mode", async t => {
  const { tabId, calls, chromeApi, FakeWebSocket } = simulateChrome(t, { canInterruptTurn: true });
  const goal = "Use the selected page";
  const { runId } = await startCodexBrowserRun(tabId, goal, "http://localhost:3000");
  const messageId = `${runId}:initial`;
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "chat", status: "running", message: { role: "user", id: messageId, text: goal } });
  await until(async () => (await getSession(tabId)).codexCanInterrupt);

  const command = chromeApi.debugger.sendCommand;
  const write = Promise.withResolvers();
  chromeApi.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchMouseEvent") {
      calls.push([method, target, params]);
      return write.promise;
    }
    return command(target, method, params);
  };
  socket.receive({ type: "cdp", id: 1, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 5, y: 5 } });
  await until(() => calls.some(([method]) => method === "Input.dispatchMouseEvent"));
  await interruptCodexTurn(tabId, runId);
  socket.receive({ type: "cdp", id: 2, method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 5, y: 5 } });
  const blocked = await hostReceipt(socket, 3, "observe", {});
  assert.match(blocked.error, /stopping/);
  assert.match(socket.sent.find(message => message.id === 2)?.error, /stopping/);
  assert.equal(calls.filter(([method]) => method === "Input.dispatchMouseEvent").length, 1);

  write.resolve({});
  await until(() => socket.sent.find(message => message.id === 1)?.result);
  socket.receive({ type: "turn_interrupted", messageId, status: "paused_read_only", interrupted: true,
    writePaused: true, uncertain: true, message: "Check the previous browser action." });
  await until(async () => (await getSession(tabId)).codexStatus === "paused_read_only");
  assert.equal((await getSession(tabId)).codexWritePaused, true);
  assert.equal((await getSession(tabId)).codexPauseMessage, "Check the previous browser action.");
  assert.equal((await getSession(tabId)).codexActivity.at(-1).detail, "Check the previous browser action.");
  socket.receive({ type: "cdp", id: 4, method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: 5, y: 5 } });
  await until(() => socket.sent.find(message => message.id === 4));
  assert.match(socket.sent.find(message => message.id === 4)?.error, /read-only mode/);
});

test("Codex concludes unfinished activity when the run ends", async t => {
  for (const end of ["backend failure", "socket disconnect"]) {
    await t.test(end, async context => {
      const { tabId, FakeWebSocket, chromeApi } = simulateChrome(context);
      const { runId } = await startCodexBrowserRun(tabId, "Verify this candidate", "http://localhost:3000");
      await setImmediate();
      const socket = FakeWebSocket.last;
      socket.open();
      socket.receive({ type: "activity", activity: {
        id: "review-1", source: "pomerado", phase: "completed", label: "Review the adapter source",
      } });
      socket.receive({ type: "activity", activity: {
        id: "preview-1", source: "verification", phase: "started", label: "Preview the candidate in Chrome",
        detail: "verify_candidate",
      } });
      await setImmediate();
      const [review, preview] = (await getSession(tabId)).codexActivity;
      assert.equal(preview.phase, "started");

      if (end === "backend failure") {
        socket.receive({ type: "run", status: "failed", message: "Preview verification was not confirmed.",
          errorCode: "responseStreamDisconnected", uncertain: true });
      } else {
        socket.close();
      }
      await setImmediate();

      const session = await getSession(tabId);
      assert.equal(session.codexStatus, "failed");
      const [observedReview, interrupted] = session.codexActivity;
      assert.deepEqual(observedReview, review);
      assert.deepEqual(interrupted, { ...preview, phase: "interrupted", updatedAt: interrupted.updatedAt });
      assert.ok(Date.parse(interrupted.updatedAt) >= Date.parse(preview.updatedAt));
      const persisted = (await chromeApi.storage.session.get(STORAGE_KEY))[STORAGE_KEY];
      const persistedSession = Object.values(persisted).find(item => item.runId === runId);
      assert.deepEqual(persistedSession.codexActivity, session.codexActivity);
      assert.deepEqual(persistedSession.finalResult, end === "backend failure" ? {
        summary: "Preview verification was not confirmed.", errorCode: "responseStreamDisconnected",
      } : { summary: "The connection to the Codex browser service closed." });
      assert.equal(persistedSession.events.at(-1).errorCode, persistedSession.finalResult.errorCode);
    });
  }
  await t.test("restored session", async context => {
    const { tabId } = simulateChrome(context);
    const at = new Date().toISOString();
    await replaceSession(tabId, {
      ...getEmptySession(tabId), runId: "codex_orphan", runKind: "codex", codexStatus: "running",
      running: true, codexActivity: [{ id: "preview-1", source: "verification", phase: "started",
        label: "Preview the candidate in Chrome", at, updatedAt: at }],
    });
    await restoreCodexBrowserSession(tabId);
    const session = await getSession(tabId);
    assert.equal(session.codexStatus, "failed");
    assert.equal(session.codexActivity[0].phase, "interrupted");
    assert.equal(session.codexActivity[0].at, at);
  });
});

test("Codex sends receipts for the selected document and ends on full navigation", async t => {
  const { tabId, frame, calls, notifications, chromeApi, FakeWebSocket, admission } = simulateChrome(t);
  const { runId } = await startCodexBrowserRun(tabId, "Inspect this page", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });
  await setImmediate();

  assert.equal(admission[0].url, "http://localhost:3000/runs/start-command");
  assert.equal(admission[0].request.host, "chrome");
  assert.equal(admission[0].request.plannerClient, undefined);
  assert.deepEqual(socket.sent[0], {
    type: "start",
    runId,
    goal: "Inspect this page",
    tabId,
    documentId: "chrome-document-1",
    origin: "https://example.test",
    userAgent: globalThis.navigator?.userAgent,
    profileId: admission[0].request.browserContext.profileId,
    runtimeIdentity: admission[0].request.browserContext.runtimeIdentity,
    target: {
      targetId: "target-8",
      type: "page",
      url: frame.url,
      title: "Demo",
      browserContextId: runId,
    },
  });
  assert.equal((await getSession(tabId)).codexStatus, "running");
  assert.deepEqual(notifications.map(({ event }) => event.kind), ["codex_started", "codex_activity"]);
  socket.receive({ type: "chat", message: { role: "user", id: `${runId}:initial`, text: "Inspect this page" } });
  socket.receive({ type: "prompt", prompt: { id: "question-1", message: "Ready?" } });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "awaiting_user");
  await assert.rejects(sendCodexChat(tabId, runId, { promptId: "wrong", text: "Ready" }), /no longer active/);
  await sendCodexChat(tabId, runId, { promptId: "question-1", text: "Ready" });
  assert.deepEqual(socket.sent.at(-1), { type: "answer", promptId: "question-1", text: "Ready" });
  socket.receive({ type: "chat", message: { role: "assistant", id: "reply-1", text: "Done" } });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "running");
  socket.receive({ type: "run", status: "idle" });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "idle");
  assert.deepEqual((await getSession(tabId)).codexMessages.map(item => item.text),
    ["Inspect this page", "Ready?", "Ready", "Done"]);
  await sendCodexChat(tabId, runId, { messageId: "follow-up-1", text: "Continue" });
  assert.deepEqual(socket.sent.at(-1), { type: "message", messageId: "follow-up-1", text: "Continue" });

  chromeApi.debugger.onEvent.fire({ tabId: 99 }, "Runtime.executionContextCreated", {
    context: { id: 99, auxData: { frameId: "page-frame", isDefault: true } },
  });
  chromeApi.debugger.onEvent.fire({ tabId }, "Runtime.executionContextCreated", {
    context: { id: 9, auxData: { frameId: "other-frame", isDefault: true } },
  });
  chromeApi.debugger.onEvent.fire({ tabId }, "Runtime.executionContextCreated", {
    context: { id: 8, name: "another-extension", auxData: { frameId: "page-frame", isDefault: false } },
  });
  chromeApi.debugger.onEvent.fire({ tabId }, "Runtime.executionContextCreated", {
    context: { id: 4, auxData: { frameId: "page-frame", isDefault: true } },
  });

  socket.receive({ type: "cdp", id: 1, method: "Page.getFrameTree" });
  socket.receive({ type: "cdp", id: 2, method: "Storage.getCookies" });
  socket.receive({ type: "cdp", id: 3, method: "Runtime.evaluate", params: { contextId: 9 } });
  await setImmediate();
  assert.deepEqual(socket.sent.find(({ id }) => id === 1).result, { frameTree: { frame: { id: "page-frame" } } });
  assert.match(socket.sent.find(({ id }) => id === 2).error, /Unsupported browser command/);
  assert.match(socket.sent.find(({ id }) => id === 3).error, /unapproved execution context/);
  assert.equal(socket.sent.filter(({ type }) => type === "cdp_event").length, 1);

  frame.url += "#same-document";
  socket.receive({ type: "cdp", id: 4, method: "Input.dispatchMouseEvent", params: { x: 5, y: 10 } });
  await setImmediate();
  assert.equal(calls.filter(([method]) => method === "Input.dispatchMouseEvent").length, 1);
  assert.deepEqual(socket.sent.find(({ id }) => id === 4).result, {});

  frame.documentId = "chrome-document-2";
  socket.receive({ type: "cdp", id: 5, method: "Input.dispatchMouseEvent" });
  await setImmediate();
  assert.equal(calls.filter(([method]) => method === "Input.dispatchMouseEvent").length, 1);
  assert.deepEqual(socket.sent.at(-1), { type: "end", reason: "document_changed" });
  assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
  assert.equal((await getSession(tabId)).codexStatus, "failed");
  assert.equal(notifications.at(-1).event.uncertain, true);
  assert.equal((await stopCodexBrowserRun(tabId)).codexStatus, "failed");
});

test("An idle chat reattaches only through an explicit same-origin follow-up", async t => {
  const { tabId, frame, calls, chromeApi, FakeWebSocket } = simulateChrome(t);
  const { runId } = await startCodexBrowserRun(tabId, "Read this page", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "idle" });
  await setImmediate();

  chromeApi.webNavigation.onBeforeNavigate.fire({ tabId, frameId: 0 });
  await setImmediate();
  assert.deepEqual(socket.sent.at(-1), { type: "binding_lost", reason: "document_changed" });
  assert.equal((await getSession(tabId)).codexStatus, "idle");
  assert.equal((await getSession(tabId)).codexBindingLost, true);
  assert.equal(calls.filter(([method]) => method === "attach").length, 1);

  frame.url = "https://other.test/";
  frame.documentId = "chrome-document-2";
  await assert.rejects(sendCodexChat(tabId, runId, { messageId: "other", text: "Read" }), /approved origin/);
  assert.equal(calls.filter(([method]) => method === "attach").length, 1);

  frame.url = "https://example.test/next";
  frame.documentId = "chrome-document-3";
  await sendCodexChat(tabId, runId, { messageId: "same", text: "Read this new document" });
  assert.deepEqual(socket.sent.at(-1), {
    type: "rebind", tabId, documentId: "chrome-document-3", origin: "https://example.test",
    target: { targetId: "target-8", type: "page", url: frame.url, title: "Demo", browserContextId: runId },
    userAgent: globalThis.navigator?.userAgent, messageId: "same", text: "Read this new document",
  });
  assert.equal(calls.filter(([method]) => method === "attach").length, 2);
  assert.equal((await getSession(tabId)).codexBindingLost, false);
  await stopCodexBrowserRun(tabId);
});

test("A connected read-only pause allows inspection and follow-ups while fencing browser writes", async t => {
  const { tabId, calls, FakeWebSocket } = simulateChrome(t);
  const { runId } = await startCodexBrowserRun(tabId, "Check the outcome of a draft action", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running", writePaused: true, uncertain: true, message: "Checking the previous action." });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexWritePaused, true);
  assert.equal((await getSession(tabId)).codexPauseMessage, "Checking the previous action.");
  await assert.rejects(sendCodexChat(tabId, runId, { messageId: "early", text: "Inspect" }), /Wait for Codex/);

  socket.receive({ type: "run", status: "paused_read_only", message: "Browser writes are paused." });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexStatus, "paused_read_only");
  assert.equal((await getSession(tabId)).running, false);
  assert.equal(socket.readyState, FakeWebSocket.OPEN);
  assert.equal(calls.some(([method]) => method === "detach"), false);
  await sendCodexChat(tabId, runId, { messageId: "inspect", text: "Inspect the page again" });
  assert.deepEqual(socket.sent.at(-1), { type: "message", messageId: "inspect", text: "Inspect the page again" });
  // An ordinary turn status does not unlock the write fence.
  socket.receive({ type: "run", status: "idle" });
  for (const [id, method] of [[1, "Input.dispatchMouseEvent"], [2, "Runtime.evaluate"], [3, "Runtime.callFunctionOn"],
    [9, "Input.dispatchKeyEvent"]]) {
    socket.receive({ type: "cdp", id, method });
  }
  socket.receive({ type: "host", id: 4, method: "verify_candidate" });
  socket.receive({ type: "host", id: 5, method: "run_actions" });
  socket.receive({ type: "cdp", id: 6, method: "Page.captureScreenshot" });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexWritePaused, true);
  for (const id of [1, 2, 3, 4, 5, 9]) {
    const receipt = socket.sent.find(message => message.id === id);
    assert.match(receipt?.error, /read-only mode/);
    if (receipt.type === "cdp_result") assert.equal(receipt.dispatched, false);
  }
  assert.deepEqual(socket.sent.find(message => message.id === 6)?.result, {});
  assert.equal(calls.some(([method]) => method.startsWith("Input.")), false);
  socket.receive({ type: "host", id: 8, method: "verify_workflow" });
  await setImmediate();
  assert.match(socket.sent.find(message => message.id === 8)?.error, /no exact reviewed adapter action/);

  socket.receive({ type: "run", status: "running", writePaused: false });
  await setImmediate();
  assert.equal((await getSession(tabId)).codexWritePaused, false);
  assert.equal((await getSession(tabId)).codexPauseMessage, null);
  const key = { type: "rawKeyDown", key: "Backspace", code: "Backspace" };
  socket.receive({ type: "cdp", id: 7, method: "Input.dispatchKeyEvent", params: key });
  await setImmediate();
  assert.deepEqual(socket.sent.find(message => message.id === 7)?.result, {});
  assert.deepEqual(calls.find(([method]) => method === "Input.dispatchKeyEvent"), ["Input.dispatchKeyEvent", { tabId }, key]);
  await stopCodexBrowserRun(tabId);
  assert.equal(socket.sent.at(-1)?.type, "stop");
  assert.equal((await getSession(tabId)).codexStatus, "stopped");
  assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
});

test("Stop and connection loss end a read-only pause", async t => {
  for (const cause of ["Stop", "socket close", "Chrome detach"]) {
    await t.test(cause, async t => {
      const { tabId, calls, chromeApi, FakeWebSocket } = simulateChrome(t);
      await startCodexBrowserRun(tabId, "Check the outcome of a draft action", "http://localhost:3000");
      await setImmediate();
      const socket = FakeWebSocket.last;
      socket.open();
      socket.receive({ type: "run", status: "paused_read_only", uncertain: true });
      await setImmediate();
      if (cause === "Stop") await stopCodexBrowserRun(tabId);
      else if (cause === "socket close") socket.close();
      else chromeApi.debugger.onDetach.fire({ tabId }, "canceled_by_user");

      await setImmediate();
      const session = await getSession(tabId);
      assert.equal(session.codexStatus, cause === "Stop" ? "stopped" : "failed");
      assert.equal(session.codexWritePaused, false);
      assert.notEqual(socket.readyState, FakeWebSocket.OPEN);
      if (cause !== "Chrome detach") assert.deepEqual(calls.at(-1), ["detach", { tabId }]);
      if (cause === "Stop") assert.equal(socket.sent.at(-1)?.type, "stop");
    });
  }
});

test("A confirmed browser cell clears stale input uncertainty before Stop", async t => {
  const { tabId, FakeWebSocket, notifications } = simulateChrome(t);
  await startCodexBrowserRun(tabId, "Click once", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });
  socket.receive({ type: "cdp", id: 1, method: "Input.dispatchMouseEvent", params: { x: 5, y: 10 } });
  await setImmediate();
  assert.deepEqual(socket.sent.find(({ id }) => id === 1).result, {});
  socket.receive({ type: "browser_cell_settled" });
  await setImmediate();
  await stopCodexBrowserRun(tabId);
  assert.equal(notifications.at(-1).event.kind, "codex_stopped");
  assert.equal(notifications.at(-1).event.uncertain, undefined);
});

test("A Chrome keyboard failure after dispatch reports a potentially changed page", async t => {
  const { chromeApi, tabId, FakeWebSocket } = simulateChrome(t);
  const sendCommand = chromeApi.debugger.sendCommand;
  chromeApi.debugger.sendCommand = async (target, method, params) => {
    if (method === "Input.dispatchKeyEvent") throw new Error("Chrome lost the keyboard response.");
    return sendCommand(target, method, params);
  };
  await startCodexBrowserRun(tabId, "Edit the fixture", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });

  socket.receive({ type: "cdp", id: 1, method: "Input.dispatchKeyEvent", params: { type: "rawKeyDown", key: "Backspace" } });
  await setImmediate();
  assert.deepEqual(socket.sent.find(({ id }) => id === 1), {
    type: "cdp_result", id: 1, error: "Chrome lost the keyboard response.", dispatched: true,
  });
});

async function hostReceipt(socket, id, method, params) {
  socket.receive({ type: "host", id, method, params });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const receipt = socket.sent.find(row => row.type === "host_result" && row.id === id);
    if (receipt) return receipt;
    await setTimeout(15);
  }
  assert.fail(`No host receipt for ${method}`);
}

test("Chrome resets browser JavaScript contexts on the same binding and preserves inspection errors", async t => {
  const { tabId, frame, calls, FakeWebSocket } = simulateChrome(t);
  await startCodexBrowserRun(tabId, "Inspect and reconnect", "http://localhost:3000");
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "cdp", id: 1, method: "Page.createIsolatedWorld",
    params: { frameId: "page-frame", worldName: "__playwright_utility_world_first" } });
  await until(() => socket.sent.find(({ id, result }) => id === 1 && result?.executionContextId));
  const rejected = await hostReceipt(socket, 2, "inspect_document", { limit: 99 });
  assert.equal(rejected.errorCode, "BROWSER_INSPECTION_INVALID_LIMIT");
  const reset = await hostReceipt(socket, 3, "reset_browser_js", {});
  assert.deepEqual(reset.result.binding, { tabId, documentId: frame.documentId, url: frame.url });
  assert.ok(calls.some(([name]) => name === "Runtime.disable"));
  socket.receive({ type: "cdp", id: 4, method: "Page.createIsolatedWorld",
    params: { frameId: "page-frame", worldName: "__playwright_utility_world_second" } });
  await until(() => socket.sent.find(({ id, result }) => id === 4 && result?.executionContextId));
  await stopCodexBrowserRun(tabId);
});

test("Scoped teaching carries the Chrome binding across full and same-document navigation", async t => {
  const origin = "https://example.test";
  const startUrl = origin + "/demo";
  const formUrl = origin + "/form";
  const resultUrl = origin + "/result";
  const nextUrl = origin + "/complete";
  let navigationCount = 0;
  const { tabId, calls, chromeApi, FakeWebSocket } = simulateChrome(t, {
    evaluate({ params, target, frame }) {
      const script = params.expression;
      if (script.includes("WebGPTExtractState")) {
        return { url: frame.url, title: "Demo", platform: "browser",
          controls: [{ id: "c_next", label: "Continue", selector: "#continue", tag: "a", type: "link" }],
          connectorTools: [] };
      }
      if (script.includes("function dispatchNavigation")) {
        navigationCount += 1;
        const event = { tabId: target.tabId, frameId: 0, url: [formUrl, resultUrl, nextUrl][navigationCount - 1] };
        if (navigationCount === 1) {
          chromeApi.webNavigation.onBeforeNavigate.fire(event);
          frame.documentId = "chrome-document-2";
          frame.frameId = "page-frame-2";
          frame.url = event.url;
          chromeApi.webNavigation.onCommitted.fire({ ...event, documentId: frame.documentId });
        } else if (navigationCount === 2) {
          frame.url = event.url;
          chromeApi.webNavigation.onHistoryStateUpdated.fire({ ...event, documentId: frame.documentId });
        } else {
          chromeApi.webNavigation.onBeforeNavigate.fire(event);
          chromeApi.webNavigation.onCommitted.fire({ ...event, url: "https://offscope.test/" });
        }
        return { ok: true, results: [{ action: { type: "click", targetId: "c_next" }, result: { ok: true } }] };
      }
      return { href: frame.url === startUrl ? formUrl : frame.url === formUrl ? resultUrl : nextUrl,
        external: false, exactVisibleAnchor: true };
    },
  });
  await startCodexBrowserRun(tabId, "Learn this multi-page workflow", "http://localhost:3000");
  await setImmediate();
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });
  await setImmediate();
  const initial = await hostReceipt(socket, 1, "observe", {});
  assert.equal(initial.error, undefined);
  assert.equal(initial.result.binding.url, startUrl);
  const move = (id, from, fromPathPrefix, toPathPrefix) => hostReceipt(socket, id, "run_actions", {
    observationId: from.observationId,
    actions: [{ type: "click", targetId: "c_next", expectNavigation: true }],
    navigation: { origin, transitions: [{ fromPathPrefix, toPathPrefix }],
      from: { url: from.url, documentId: from.documentId, observationId: from.observationId } },
  });
  const full = await move(2, initial.result.binding, "/demo", "/form");
  assert.equal(full.error, undefined);
  assert.deepEqual(full.result.navigation.to, { url: formUrl, documentId: "chrome-document-2" });
  assert.equal(full.result.binding.documentId, "chrome-document-2");
  assert.equal(full.result.target.url, formUrl);
  const stale = await move(3, initial.result.binding, "/demo", "/form");
  assert.ok(stale.error);
  assert.equal(navigationCount, 1);
  const same = await move(4, full.result.binding, "/form", "/result");
  assert.equal(same.error, undefined);
  assert.deepEqual(same.result.navigation.to, { url: resultUrl, documentId: "chrome-document-2" });
  assert.equal(same.result.binding.url, resultUrl);
  assert.equal(same.result.target, undefined);
  assert.equal(navigationCount, 2);
  assert.equal(calls.filter(([method]) => method === "attach").length, 1);
  assert.equal(socket.sent.filter(({ type }) => type === "end").length, 0);

  const from = same.result.binding;
  socket.receive({ type: "host", id: 5, method: "run_actions", params: {
    observationId: from.observationId,
    actions: [{ type: "click", targetId: "c_next", expectNavigation: true }],
    navigation: { origin, transitions: [{ fromPathPrefix: "/result", toPathPrefix: "/complete" }],
      from: { url: from.url, documentId: from.documentId, observationId: from.observationId } },
  } });
  await setImmediate();
  assert.deepEqual(socket.sent.at(-1), { type: "end", reason: "document_changed" });
  assert.equal((await getSession(tabId)).codexStatus, "failed");
});

test("Teaching follows the live same-origin landing and keeps the Chrome chat after projection fails", async t => {
  const origin = "https://example.test";
  const entryUrl = origin + "/demo";
  const landingUrl = origin + "/discovery";
  const sectionUrl = landingUrl + "?section=details";
  let navigationCount = 0;
  let failProjection = false;
  const { tabId, calls, FakeWebSocket } = simulateChrome(t, {
    evaluate({ params, target, frame, chromeApi }) {
      const script = params.expression;
      if (script.includes("WebGPTExtractState")) {
        if (failProjection) {
          failProjection = false;
          throw new Error("Fixture extraction is temporarily unavailable.");
        }
        return { url: frame.url, title: "Demo", platform: "browser",
          controls: [{ id: "c_next", label: "Continue", selector: "#continue", tag: "a", type: "link" }],
          connectorTools: [] };
      }
      if (script.includes("function dispatchNavigation")) {
        navigationCount += 1;
        const event = { tabId: target.tabId, frameId: 0 };
        if (navigationCount === 3) {
          assert.match(script, /"type":"goto"/u);
          chromeApi.webNavigation.onBeforeNavigate.fire({ ...event, url: entryUrl });
          frame.documentId = "chrome-document-3";
          frame.frameId = "page-frame-3";
          frame.url = entryUrl;
          chromeApi.webNavigation.onCommitted.fire({ ...event, url: entryUrl, documentId: frame.documentId });
          failProjection = true;
          return { ok: true, results: [{ action: { type: "goto" }, result: { ok: true } }] };
        }
        assert.match(script, /"mode":"exploration"/u);
        if (navigationCount === 1) {
          chromeApi.webNavigation.onBeforeNavigate.fire({ ...event, url: origin + "/redirect" });
          frame.documentId = "chrome-document-2";
          frame.frameId = "page-frame-2";
          frame.url = landingUrl;
          chromeApi.webNavigation.onCommitted.fire({ ...event, url: frame.url, documentId: frame.documentId });
          failProjection = true;
          throw new Error("Execution context was destroyed.");
        } else {
          frame.url = sectionUrl;
          chromeApi.webNavigation.onHistoryStateUpdated.fire({ ...event, url: frame.url, documentId: frame.documentId });
        }
        return { ok: true, results: [{ action: { type: "click", targetId: "c_next" }, result: { ok: true } }] };
      }
    },
  });
  const { runId } = await startCodexBrowserRun(tabId, "Learn this multi-page workflow", localBackendUrl);
  await until(() => FakeWebSocket.last);
  const socket = FakeWebSocket.last;
  socket.open();
  socket.receive({ type: "run", status: "running" });
  const initial = await hostReceipt(socket, 1, "observe", { teaching: true });
  const move = (id, { url, documentId, observationId }, from = { url, documentId, observationId }) =>
    hostReceipt(socket, id, "run_actions", {
      teaching: true, observationId, actions: [{ type: "click", targetId: "c_next", expectNavigation: true }],
      navigation: { mode: "exploration", origin, from },
    });
  const before = initial.result.binding;
  const denied = await move(2, before, { ...before, url: origin + "/stale" });
  assert.match(denied.error, /current observed click/u);
  assert.equal(navigationCount, 0);

  const observed = await hostReceipt(socket, 3, "observe", { teaching: true });
  const full = await move(4, observed.result.binding);
  const landing = { url: landingUrl, documentId: "chrome-document-2" };
  assert.equal(full.error, undefined);
  assert.equal(full.result.execution.ok, true);
  assert.equal(full.uncertain, undefined);
  assert.equal(full.result.state, undefined);
  assert.deepEqual(full.result.projection, { status: "failed" });
  assert.deepEqual(full.result.navigation.to, landing);
  assert.deepEqual(full.result.binding, { tabId, ...landing });
  assert.equal(full.result.target.url, landingUrl);
  assert.match((await move(5, observed.result.binding)).error, /fresh observation/u);

  const recovered = await hostReceipt(socket, 6, "observe", { teaching: true });
  assert.equal(recovered.result.binding.url, landingUrl);
  const same = await move(7, recovered.result.binding);
  assert.equal(same.error, undefined);
  assert.deepEqual(same.result.navigation.to, { ...landing, url: sectionUrl });
  assert.equal(same.result.binding.url, sectionUrl);
  assert.equal(same.result.target, undefined);

  const returned = await hostReceipt(socket, 8, "run_actions", {
    teaching: true, observationId: same.result.binding.observationId, actions: [{ type: "goto", url: entryUrl }],
    navigation: { origin, from: same.result.binding, transitions: [{ fromUrl: sectionUrl, toUrl: entryUrl }] },
  });
  assert.equal(returned.error, undefined);
  assert.equal(returned.result.execution.ok, true);
  assert.deepEqual(returned.result.projection, { status: "failed" });
  assert.deepEqual(returned.result.binding, { tabId, url: entryUrl, documentId: "chrome-document-3" });
  assert.equal(navigationCount, 3);
  assert.equal(calls.filter(([method]) => method === "attach").length, 1);
  assert.equal(calls.some(([method]) => method === "detach"), false);
  assert.equal(socket.sent.some(({ type }) => type === "end"), false);

  socket.receive({ type: "run", status: "idle" });
  await until(async () => (await getSession(tabId)).codexStatus === "idle");
  await sendCodexChat(tabId, runId, { messageId: "next", text: "Keep exploring from here" });
  assert.deepEqual(socket.sent.at(-1), { type: "message", messageId: "next", text: "Keep exploring from here" });
});
