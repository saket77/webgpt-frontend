import assert from "node:assert/strict";
import test from "node:test";
import { createWorkflowFrameDriver } from "../apps/extension-host/src/background/runtime/codexWorkflowFrameDriver.js";

const origin = "https://example.test";

function fixture() {
  const target = { tabId: 9, frameId: "main", origin };
  const root = { documentId: "chrome-root", url: `${origin}/search` };
  const child = { id: "editor", loaderId: "child-loader", url: `${origin}/compose` };
  const tree = { frame: { id: "main", loaderId: "root-loader", url: root.url }, childFrames: [
    { frame: { id: "other", loaderId: "other-loader", url: child.url } }, { frame: child },
  ] };
  const calls = [];
  let nextContext = 0;
  let afterExecute;
  const driver = createWorkflowFrameDriver({
    requireDocument: async () => ({ ...root }),
    async sendCommand(_target, method, params) {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: structuredClone(tree) };
      if (method === "Page.createIsolatedWorld") return { executionContextId: ++nextContext };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 12 } };
      if (method === "DOM.getFrameOwner") return { backendNodeId: params.frameId === child.id ? 12 : 13 };
      if (method === "Runtime.evaluate") {
        if (params.expression.startsWith("Object.defineProperty")) return { result: { value: true } };
        if (!params.returnByValue) return { result: { objectId: "iframe-selector" } };
        afterExecute?.();
        return { result: { value: { status: "ready" } } };
      }
      if (method === "Runtime.releaseObject") return {};
      throw new Error(`Unexpected ${method}`);
    },
  });
  return { ...driver, target, child, calls, thenExecute: hook => { afterExecute = hook; } };
}

const actionCall = ({ method, params }) => method === "Runtime.evaluate" && params.expression.includes("webgptStaleWorld");

test("same-URL child frames resolve by iframe owner and run in the selected isolated world", async () => {
  const run = fixture();
  const binding = await run.resolveFrame(run.target, [{ shadowHosts: ["#app"], selector: "iframe#messaging" }]);
  assert.equal(binding.frameId, "editor");
  assert.equal(binding.documentId, "chrome-root");
  assert.equal(binding.loaderId, "child-loader");
  assert.equal(binding.contextId, 2);
  assert.deepEqual(await run.evaluate(run.target, binding, "({status:'ready'})"), { status: "ready" });
  assert.equal(run.calls.find(actionCall)?.params.contextId, binding.contextId);
  assert.equal(run.calls.filter(({ method }) => method === "Page.createIsolatedWorld").length, 2);
  assert.match(run.calls.find(({ method, params }) => method === "Runtime.evaluate" && !params.returnByValue).params.expression, /#app.*iframe#messaging/u);
});

test("foreign and opaque child frames cannot obtain a runtime world", async () => {
  for (const change of [{ url: "https://other.test/compose" }, { securityOrigin: "://" }]) {
    const run = fixture();
    Object.assign(run.child, change);
    await assert.rejects(run.resolveFrame(run.target, [{ selector: "#frame" }]), { code: "FRAME_UNAVAILABLE" });
    assert.deepEqual(run.calls.filter(({ method }) => method === "Page.createIsolatedWorld").map(({ params }) => params.frameId), ["main"]);
  }
});

test("frame replacement invalidates inspection before and after the read", async () => {
  const run = fixture();
  const path = [{ selector: "#frame" }];
  const old = await run.resolveFrame(run.target, path);
  run.child.loaderId = "replacement-1";
  await assert.rejects(run.evaluate(run.target, old, "document.title"), { code: "FRAME_DOCUMENT_STALE" });
  assert.ok(!run.calls.some(actionCall));
  const current = await run.resolveFrame(run.target, path);
  run.thenExecute(() => { run.child.loaderId = "replacement-2"; });
  await assert.rejects(run.evaluate(run.target, current, "document.title"), { code: "FRAME_DOCUMENT_STALE" });
  assert.equal(run.calls.filter(actionCall).length, 1);
});

function nodeFixture() {
  const target = { tabId: 9, frameId: "main", origin };
  const root = { documentId: "chrome-root", url: `${origin}/compose` };
  const frame = { id: "main", loaderId: "root-loader", url: root.url };
  const calls = [];
  const result = {
    properties: [0, 1].map(index => ({ name: String(index), value: { objectId: `element-${index}` } })),
    scope: { value: "scoped" },
  };
  const driver = createWorkflowFrameDriver({
    requireDocument: async () => ({ ...root }),
    async sendCommand(_target, method, params) {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 17 };
      if (method === "Runtime.evaluate") {
        if (params.expression.startsWith("Object.defineProperty")) return { result: { value: true } };
        return { result: { subtype: "array", objectId: "array" } };
      }
      if (method === "Runtime.getProperties") return { result: result.properties };
      if (method === "DOM.describeNode") return { node: { nodeType: 1, backendNodeId: params.objectId === "element-0" ? 81 : 82 } };
      if (method === "DOM.resolveNode") return { object: { objectId: "scope" } };
      if (method === "Runtime.callFunctionOn") {
        result.onExecute?.();
        return { result: result.scope };
      }
      if (method === "Runtime.releaseObjectGroup") return {};
      throw new Error(`Unexpected ${method}`);
    },
  });
  return { ...driver, target, root, frame, calls, result };
}

test("workflow scopes resolve the same DOM node in the selected isolated world and release CDP objects", async () => {
  const run = nodeFixture();
  const binding = await run.resolveFrame(run.target, [], "witness");
  assert.deepEqual(await run.listNodeIds(run.target, binding, "[...document.querySelectorAll('.candidate')]"), [81, 82]);
  assert.equal(await run.evaluate(run.target, binding, "scopeRoot.getAttribute('role')", { scopeId: 81 }), "scoped");
  const list = run.calls.find(({ method, params }) => method === "Runtime.evaluate" && params.objectGroup);
  assert.equal(list.params.contextId, binding.contextId);
  assert.ok(list.params.expression.includes(binding.marker));
  assert.ok(list.params.expression.includes(binding.url));
  assert.deepEqual(run.calls.find(({ method }) => method === "DOM.resolveNode").params, {
    backendNodeId: 81, executionContextId: binding.contextId,
    objectGroup: run.calls.find(({ method }) => method === "Runtime.callFunctionOn").params.objectGroup,
  });
  const invoke = run.calls.find(({ method }) => method === "Runtime.callFunctionOn").params;
  assert.equal(invoke.objectId, "scope");
  assert.match(invoke.functionDeclaration, /!this.isConnected.*this.ownerDocument !== document/u);
  assert.match(invoke.functionDeclaration, /const scopeRoot = this/u);
  assert.deepEqual(run.calls.filter(({ method }) => method === "Runtime.releaseObjectGroup")
    .map(({ params }) => params.objectGroup), [list.params.objectGroup, invoke.objectGroup]);
});

test("workflow DOM scopes reject oversized node lists, disconnected nodes and stale bindings", async () => {
  const run = nodeFixture();
  const binding = await run.resolveFrame(run.target, [], "witness");
  run.result.properties = Array.from({ length: 33 }, (_, index) => ({
    name: String(index), value: { objectId: `element-${index}` },
  }));
  await assert.rejects(run.listNodeIds(run.target, binding, "[]"), { code: "FRAME_EVALUATION_FAILED" });
  assert.ok(!run.calls.some(({ method }) => method === "DOM.describeNode"));
  assert.equal(run.calls.at(-1).method, "Runtime.releaseObjectGroup");
  run.result.scope = { value: { webgptStaleScope: true } };
  await assert.rejects(run.evaluate(run.target, binding, "scopeRoot.localName", { scopeId: 81 }), {
    code: "FRAME_SCOPE_UNAVAILABLE",
  });
  assert.equal(run.calls.at(-1).method, "Runtime.releaseObjectGroup");
  run.result.scope = { value: "div" };
  run.result.onExecute = () => { run.root.documentId = "replacement"; };
  await assert.rejects(run.evaluate(run.target, binding, "scopeRoot.localName", { scopeId: 81 }), {
    code: "FRAME_DOCUMENT_STALE",
  });
});
