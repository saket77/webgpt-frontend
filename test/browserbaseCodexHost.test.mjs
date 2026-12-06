import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindBrowserbaseCodexHost, loadCodexPageRuntime } from "../apps/browserbase-host/src/codexHost.js";

const url = "https://example.test/products";

function browserFixture({ pageUrl = url } = {}) {
  const commands = [];
  const frame = { id: "frame_1", loaderId: "document_1", url: pageUrl };
  const cdp = Object.assign(new EventEmitter(), {
    async send(method, params) {
      commands.push({ method, params });
      return method === "Page.getFrameTree" ? { frameTree: { frame: { ...frame } } } : {};
    },
    async detach() { commands.push({ method: "detach" }); },
  });
  const page = { url: () => frame.url, context: () => context };
  const pages = [page];
  const context = {
    pages: () => pages,
    async newCDPSession(selected) {
      assert.equal(selected, page);
      return cdp;
    },
  };
  return { browser: { contexts: () => [context] }, frame, cdp, commands, pages };
}

function runtimeFixture(handle) {
  return { createCodexPageRuntime: options => ({ handle: (...args) => handle(options, ...args) }) };
}

test("Browserbase preflights and snapshots the exact Chrome build assets", async t => {
  const extensionDir = await mkdtemp(join(tmpdir(), "codex-build-"));
  t.after(() => rm(extensionDir, { force: true, recursive: true }));
  const modules = join(extensionDir, "background", "runtime");
  await mkdir(modules, { recursive: true });
  const digest = createHash("sha256").update("one\n;\ntwo\n;\nthree").digest("hex");
  await Promise.all([
    writeFile(join(extensionDir, "package.json"), '{"type":"module"}'),
    writeFile(join(extensionDir, "prelude.js"), "one"),
    writeFile(join(extensionDir, "adapter.js"), "two"),
    writeFile(join(extensionDir, "tail.js"), "three"),
    writeFile(join(modules, "contentScriptFiles.js"), `
      export const PAGE_RUNTIME_PRELUDE_SCRIPT_FILES = ["prelude.js"];
      export const PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES = { sample: "adapter.js" };
      export const PAGE_RUNTIME_ADAPTER_SCRIPT_FILES = { sample: "adapter.js", selective: "selective.js" };
      export const PAGE_RUNTIME_TAIL_SCRIPT_FILES = ["tail.js"];
      export const PAGE_RUNTIME_VERSION = "1.2.4";
      export const PAGE_RUNTIME_IDENTITY_VERSION = "1.2.3";
      export const PAGE_RUNTIME_DIGEST = "${digest}";
    `),
    writeFile(join(modules, "codexPageRuntime.js"), `
      export const codexHostTransportVersion = 1;
      export const runtimeIdentity = {
        runtimeAbi: "webgpt-page-runtime-iife-v1", runtimeVersion: "1.2.3", runtimeDigest: "${digest}"
      };
      export function createCodexPageRuntime() {}
    `),
  ]);

  const runtime = await loadCodexPageRuntime({ extensionDir });
  assert.equal(runtime.runtimeIdentity.runtimeDigest, digest);
  assert.equal(runtime.runtimeIdentity.runtimeVersion, "1.2.3");
  await writeFile(join(extensionDir, "adapter.js"), "changed");
  assert.equal(runtime.readAsset("adapter.js"), "two");
  assert.throws(() => runtime.readAsset("package.json"), /not verified/);
  await assert.rejects(loadCodexPageRuntime({ extensionDir }), /runtime digest or identity does not match/);
});

test("Browserbase binds one exact page and only dispatches read-only tools", async t => {
  const fixture = browserFixture();
  fixture.pages.push({ url: () => "https://other.test/" });
  const calls = [];
  const runtime = runtimeFixture(async ({ sendCommand, primary }, method) => {
    calls.push(method);
    await sendCommand(primary, "Runtime.evaluate", { expression: "document.title" });
    return { execution: { ok: true } };
  });
  await assert.rejects(bindBrowserbaseCodexHost({ browser: fixture.browser, runtime }), /More than one/);
  const bound = await bindBrowserbaseCodexHost({ browser: fixture.browser, url, runtime });
  t.after(bound.close);
  assert.deepEqual(bound.binding, { tabId: 0, frameId: "frame_1", documentId: "document_1", origin: "https://example.test", url });
  await assert.rejects(bound.host("run_actions", { actions: [{ type: "click" }] }), /read-only/);
  await assert.rejects(bound.host("run_actions", { actions: [{ type: "read_product" }] }), /read-only/);
  await assert.rejects(bound.host("verify_candidate", { scope: { allowedEffects: ["write"] } }), /read-only/);
  await assert.rejects(bound.host("load_adapter", { candidate: { allowedEffects: ["read"], candidateNavigationTransitions: [{}] } }), /read-only/);
  await assert.rejects(bound.host("load_adapter", { candidate: { allowedEffects: ["read"] } }), /read-only/u);
  await bound.host("observe");
  await bound.host("run_actions", { actions: [{ type: "extract" }] });
  assert.deepEqual(calls, ["observe", "run_actions"]);
  await bound.close();
  await bound.close();
  assert.equal(fixture.commands.filter(command => command.method === "detach").length, 1);
});

test("Browserbase rejects stale bindings before dispatch and binds the fresh document on New chat", async t => {
  const { browser, frame, cdp } = browserFixture();
  let callCount = 0;
  const runtime = runtimeFixture(() => { ++callCount; return {}; });
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(bound.close);
  frame.loaderId = "document_2";
  cdp.emit("Page.frameNavigated", { frame });
  await assert.rejects(bound.host("observe"), error => {
    assert.equal(error.code, "BROWSERBASE_DOCUMENT_CHANGED");
    assert.equal(error.uncertain, undefined);
    return true;
  });
  assert.equal(callCount, 0);
  await bound.close();

  const next = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(next.close);
  assert.equal(next.binding.documentId, "document_2");
  await next.host("observe");
  assert.equal(callCount, 1);
});

test("Browserbase reports an uncertain extraction receipt if the document moves", async t => {
  const { browser, frame, cdp } = browserFixture();
  const results = [{ action: { type: "extract" }, result: { ok: true } }];
  const runtime = runtimeFixture(() => {
    cdp.emit("Page.navigatedWithinDocument", { frameId: frame.id, url: `${url}#next` });
    return { execution: { ok: true, results } };
  });
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(bound.close);
  const receipt = await bound.host("run_actions", { actions: [{ type: "extract" }] });
  assert.deepEqual(receipt.execution, { ok: false, uncertain: true, code: "BROWSERBASE_DOCUMENT_CHANGED", results });
  await assert.rejects(bound.host("observe"), { code: "BROWSERBASE_DOCUMENT_CHANGED", uncertain: true });
});

test("Browserbase marks a dispatched extraction uncertain if its CDP session stops responding", async t => {
  const fixture = browserFixture();
  const runtime = runtimeFixture(async ({ primary, sendCommand }) => {
    fixture.cdp.send = async () => { throw new Error("wss://secret-endpoint.invalid/"); };
    return sendCommand(primary, "Runtime.evaluate", { expression: "document.title" });
  });
  const bound = await bindBrowserbaseCodexHost({ browser: fixture.browser, url, runtime });
  t.after(bound.close);
  await assert.rejects(bound.host("run_actions", { actions: [{ type: "extract" }] }), {
    code: "BROWSERBASE_DOCUMENT_UNAVAILABLE", uncertain: true,
    message: "The selected Browserbase document is no longer available.",
  });
});

test("Browserbase cancellation detaches its session and CDP errors omit the connection endpoint", async () => {
  const fixture = browserFixture();
  const controller = new AbortController();
  const bound = await bindBrowserbaseCodexHost({ browser: fixture.browser, url, runtime: runtimeFixture(() => ({})), signal: controller.signal });
  controller.abort(new Error("Stopped by the user"));
  await assert.rejects(bound.host("observe"), /Stopped by the user/);
  await bound.close();
  assert.equal(fixture.commands.at(-1).method, "detach");

  fixture.cdp.send = async () => { throw new Error("wss://secret-endpoint.invalid/"); };
  await assert.rejects(bindBrowserbaseCodexHost({ browser: fixture.browser, url, runtime: {} }), {
    code: "BROWSERBASE_DOCUMENT_UNAVAILABLE", message: "The selected Browserbase document is no longer available.",
  });
});
