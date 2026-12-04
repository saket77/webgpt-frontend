import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindBrowserbaseCodexHost, loadCodexPageRuntime } from "../apps/browserbase-host/src/codexHost.js";
import { prepareBrowserbaseAdapters } from "../apps/browserbase-host/src/runCodex.js";
import { resolveAndMountAdapters, runtimeIdentity } from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";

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
      export const PAGE_RUNTIME_ADAPTER_SCRIPT_FILES = { sample: "adapter.js" };
      export const PAGE_RUNTIME_TAIL_SCRIPT_FILES = ["tail.js"];
      export const PAGE_RUNTIME_VERSION = "1.2.3";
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
    if (method === "load_adapter") return { mountedTools: [{ name: "read_product", sha256: "a".repeat(64) }] };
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
  await bound.host("load_adapter", { candidate: { allowedEffects: ["read"] } });
  await bound.host("run_actions", { actions: [{ type: "read_product" }] });
  assert.deepEqual(calls, ["load_adapter", "run_actions"]);
  await bound.close();
  await bound.close();
  assert.equal(fixture.commands.filter(command => command.method === "detach").length, 1);
});

test("Browserbase resolves and mounts the exact approved adapter before observing", async t => {
  const calls = [];
  const { browser } = browserFixture();
  const source = `(() => {
    window.WebGPTContentAdapters.register({ id: "example.catalog", match() {}, enhanceState() {}, provideTools() {},
      provides: { "example.catalog.read": "read_catalog" } });
    window.WebGPTConnectorTools.register("read_catalog", () => ({ ok: true }));
  })();`;
  const candidate = {
    ...runtimeIdentity, source, sha256: createHash("sha256").update(source).digest("hex"),
    draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f",
    adapterId: "example.catalog", requiredCapability: "example.catalog.read", requiredToolName: "read_catalog",
    allowedTools: ["read_catalog"], allowedEffects: ["read"], origin: new URL(url).origin, pathPrefix: "/products",
    executionPolicy: { checks: [{ kind: "visible", fieldKey: "catalog", selector: "main" }] },
  };
  const runtime = {
    ...runtimeFixture((_options, method, params) => {
      calls.push(method);
      if (method === "load_adapter") {
        assert.deepEqual(params, { mountOnly: true, candidate });
        return { mounted: true, adapterSha256: candidate.sha256 };
      }
      return { mountedTools: [{ name: candidate.requiredToolName, sha256: candidate.sha256 }] };
    }),
    resolveAndMountAdapters, runtimeIdentity,
  };
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(bound.close);
  const registryId = "a".repeat(64);
  const registryUrl = "http://127.0.0.1:3000/adapter-registry/resolve";
  const request = t.mock.method(globalThis, "fetch", async (endpoint, options) => {
    assert.equal(endpoint.href, registryUrl);
    assert.equal(options.headers["x-webgpt-registry-id"], registryId);
    assert.deepEqual(JSON.parse(options.body), {
      host: "browserbase", browserContext: { tabId: 0, documentId: "document_1", url, runtimeIdentity },
    });
    return new Response(JSON.stringify({ ok: true, adapters: [candidate] }));
  });
  assert.deepEqual(await prepareBrowserbaseAdapters({ registryUrl, registryId, credential: "test", runtime, bound }), [candidate]);
  assert.deepEqual(calls, ["load_adapter"]);
  await assert.rejects(bound.host("run_actions", { actions: [{ type: "read_catalog" }] }), /read-only/u);
  await bound.host("observe");
  await bound.host("run_actions", { actions: [{ type: "read_catalog" }] });
  assert.deepEqual(calls, ["load_adapter", "observe", "run_actions"]);
  assert.equal(request.mock.callCount(), 1);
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

test("Browserbase reports an uncertain receipt and preserves verification checks if the document moves", async t => {
  const { browser, frame, cdp } = browserFixture();
  const checks = [{ kind: "visible", passed: true }];
  const runtime = runtimeFixture(() => {
    cdp.emit("Page.navigatedWithinDocument", { frameId: frame.id, url: `${url}#next` });
    return { verification: { passed: true, status: "passed", checks, sha256: "sha" } };
  });
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(bound.close);
  const receipt = await bound.host("verify_candidate", { scope: { allowedEffects: ["read"] }, operationId: "preview_1" });
  assert.deepEqual(receipt.verification, { passed: false, status: "uncertain", uncertain: true,
    reason: "BROWSERBASE_DOCUMENT_CHANGED", checks, sha256: "sha" });
  await assert.rejects(bound.host("observe"), { code: "BROWSERBASE_DOCUMENT_CHANGED", uncertain: true });
});

test("Browserbase marks a dispatched verification uncertain if its CDP session stops responding", async t => {
  const fixture = browserFixture();
  const runtime = runtimeFixture(async ({ primary, sendCommand }) => {
    fixture.cdp.send = async () => { throw new Error("wss://secret-endpoint.invalid/"); };
    return sendCommand(primary, "Runtime.evaluate", { expression: "document.title" });
  });
  const bound = await bindBrowserbaseCodexHost({ browser: fixture.browser, url, runtime });
  t.after(bound.close);
  await assert.rejects(bound.host("verify_candidate", { scope: { allowedEffects: ["read"] } }), {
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
