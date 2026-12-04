import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createCodexPageRuntime } from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";

function fixture(t, { failObservation = false, changeOnAccessibility = false } = {}) {
  const url = "https://example.test/results?q=person#results";
  const selected = { tabId: 4, frameId: "primary-frame", documentId: "current-document" };
  const { window } = new JSDOM(`
    <main><input id="search" placeholder="Search">
      <dialog open aria-label="Conversation with Person">
        <div id="editor" contenteditable="true" role="textbox" aria-label="Message">Private draft</div>
        <button id="dismiss" aria-label="Close dialog">Close</button>
        <input id="password" type="password" aria-label="Password">
        <button aria-hidden="true" aria-label="Hidden button"></button>
      </dialog>
    </main>`, { url, runScripts: "outside-only" });
  t.after(() => window.close());
  const rect = { left: 0, right: 50, top: 0, bottom: 20 };
  window.Element.prototype.getClientRects = () => [rect];
  window.Element.prototype.getBoundingClientRect = () => rect;
  const controls = [{ id: "el_9", selector: "#editor" }];
  window.CSS = { escape: value => value.replace(/[^\w-]/gu, character => `\\${character}`) };
  let current = { url, documentId: selected.documentId };
  let runtimeReads = 0;
  const calls = [];
  const runtime = createCodexPageRuntime({
    goal: "Inspect a visible composer", primary: selected, isStopped: () => false,
    requireDocument: () => current,
    readAsset: () => {
      runtimeReads += 1;
      if (failObservation) throw new Error("Synthetic structured runtime failure");
      return `globalThis.WebGPTExtractState = () => ({ controls: ${JSON.stringify(controls)}, connectorTools: [] });
        globalThis.WebGPTContentAdapters = { getPrivateToolRoutes: () => ({}) };`;
    },
    sendCommand(target, method, params) {
      calls.push(method);
      assert.equal(target, selected);
      if (method === "Page.createIsolatedWorld") {
        assert.equal(params.frameId, selected.frameId);
        return { executionContextId: 1 };
      }
      if (method === "Runtime.evaluate") {
        const output = window.eval(params.expression);
        return { result: { value: output === undefined ? undefined : JSON.parse(JSON.stringify(output)) } };
      }
      if (method === "Accessibility.getFullAXTree") {
        assert.deepEqual(params, { frameId: selected.frameId });
        if (changeOnAccessibility) current = { ...current, url: "https://example.test/feed" };
        return { nodes: [
          { role: { value: "textbox" }, name: { value: "Message" }, value: { value: "Private draft" } },
          { ignored: true, role: { value: "button" }, name: { value: "Hidden button" } },
        ] };
      }
      throw new Error("Unexpected debugger command");
    },
  });
  return { runtime, selected, url, calls, runtimeReads: () => runtimeReads };
}

test("independent inspection sees the visible composer when structured extraction fails", async t => {
  const { runtime, selected, url, calls, runtimeReads } = fixture(t, { failObservation: true });
  await assert.rejects(runtime.handle("observe", { teaching: true }), /Synthetic structured runtime failure/u);
  const before = runtimeReads();
  const inspected = await runtime.handle("inspect_document", { query: "Message", accessibility: true });
  assert.equal(runtimeReads(), before);
  assert.deepEqual(inspected.binding, { tabId: selected.tabId, documentId: selected.documentId, url });
  assert.equal(inspected.elements.length, 1);
  assert.equal(inspected.elements[0].selector, "#editor");
  assert.equal(inspected.elements[0].editable, true);
  assert.equal(inspected.elements[0].targetId, undefined);
  assert.deepEqual(inspected.accessibility, [{ role: "textbox", name: "Message", disabled: false, editable: true }]);
  assert.ok(!JSON.stringify(inspected).includes("Private draft"));
  assert.deepEqual((await runtime.handle("inspect_document", { selector: "#password" })).elements, []);
  assert.ok(calls.includes("Accessibility.getFullAXTree"));
});

test("selector inspection can identify a fresh standard target without changing its observation", async t => {
  const { runtime } = fixture(t);
  const fresh = await runtime.handle("observe");
  const inspected = await runtime.handle("inspect_document", { selector: '#editor[role="textbox"]' });
  assert.deepEqual(inspected.binding, fresh.binding);
  assert.equal(inspected.elements[0].targetId, "el_9");
  await assert.rejects(runtime.handle("inspect_document", { selector: "[" }), /CSS selector is invalid/u);
  await assert.rejects(runtime.handle("inspect_document", { selector: "#editor", query: "message" }), /bounded document inspection/u);
});

test("independent inspection discards results if the bound tab changes URL", async t => {
  const { runtime } = fixture(t, { changeOnAccessibility: true });
  await assert.rejects(runtime.handle("inspect_document", { accessibility: true }), /document changed/u);
});
