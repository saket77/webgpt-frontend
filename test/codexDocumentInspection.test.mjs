import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { createCodexPageRuntime } from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";

function fixture(t, { failObservation = false, changeOnAccessibility = false, changeOnResolution = false,
  precedingControls = 0 } = {}) {
  const url = "https://example.test/results?q=person#results";
  const selected = { tabId: 4, frameId: "primary-frame", documentId: "current-document" };
  const { window } = new JSDOM(`
    <main><input id="search" placeholder="Search"><section id="open-host"></section><iframe id="child-frame"></iframe>
      <dialog open aria-label="Conversation with Person">
        <div id="editor" contenteditable="true" role="textbox" aria-label="Message">Private draft</div>
        <button id="dismiss" aria-label="Close dialog">Close</button>
        <input id="password" type="password" aria-label="Password" value="Private password">
        <button aria-hidden="true" aria-label="Hidden button"></button>
      </dialog>
    </main>`, { url, runScripts: "outside-only" });
  t.after(() => window.close());
  const rect = { left: 0, right: 50, top: 0, bottom: 20 };
  window.Element.prototype.getClientRects = () => [rect];
  window.Element.prototype.getBoundingClientRect = () => rect;
  window.document.querySelector("#open-host").attachShadow({ mode: "open" }).innerHTML =
    '<div role="textbox" contenteditable="true" id="shadow-editor" aria-label="Shadow message">Private shadow draft</div>';
  if (precedingControls) {
    const earlier = Array.from({ length: precedingControls }, (_, index) => `<button id="other-${index}">Earlier</button>`).join("");
    window.document.body.insertAdjacentHTML("afterbegin", earlier);
  }
  window.CSS = { escape: value => value.replace(/[^\w-]/gu, character => `\\${character}`) };
  window.TextEncoder = TextEncoder;
  Object.defineProperty(window.crypto, "subtle", { value: crypto.subtle });
  let current = { url, documentId: selected.documentId };
  let runtimeReads = 0;
  const calls = [];
  const runtime = createCodexPageRuntime({
    goal: "Inspect a visible composer", primary: selected, isStopped: () => false,
    requireDocument: () => current,
    readAsset: () => {
      runtimeReads += 1;
      if (failObservation) throw new Error("Synthetic structured runtime failure");
      return "void 0";
    },
    async sendCommand(target, method, params) {
      calls.push(method);
      assert.equal(target, selected);
      if (method === "Page.createIsolatedWorld") {
        assert.equal(params.frameId, selected.frameId);
        return { executionContextId: 1 };
      }
      if (method === "Runtime.evaluate") {
        const output = await window.eval(params.expression);
        if (changeOnResolution && params.expression.includes("function inspectVisibleDocument")) {
          current = { ...current, url: "https://example.test/feed" };
        }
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
  return { runtime, selected, url, calls, document: window.document, runtimeReads: () => runtimeReads };
}

test("an ambiguous action reads its scoped candidates once without exposing editable values", async t => {
  const { runtime, selected, url, document, calls, runtimeReads } = fixture(t);
  const shadowHosts = ["#open-host"];
  const shadow = document.querySelector(shadowHosts[0]).shadowRoot;
  const rows = Array.from({ length: 10 }, (_, i) => `<label id="row-${i}">
    <input class="duplicate" aria-label="Editor" value="Private value" ${i === 0 ? "disabled" : ""}>
  </label>`).join("");
  shadow.innerHTML += rows;
  const binding = { tabId: selected.tabId, documentId: selected.documentId, url };
  const dispatch = selector => runtime.handle("interact_browser", {
    binding, action: { type: "click", selector, shadowHosts },
  });
  const ambiguous = await dispatch(".duplicate");
  assert.equal(ambiguous.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
  assert.equal(ambiguous.targetResolution.selectorMatchCount, 10);
  assert.equal(ambiguous.targetResolution.truncated, true);
  assert.equal(ambiguous.targetResolution.candidates.length, 7);
  assert.ok(ambiguous.targetResolution.candidates.every(candidate =>
    candidate.shadowHosts[0] === shadowHosts[0] && shadow.querySelectorAll(candidate.selector).length === 1));
  assert.ok(!JSON.stringify(ambiguous).includes("Private value"));
  assert.deepEqual(calls, ["Page.createIsolatedWorld", "Runtime.evaluate", "Runtime.evaluate"]);
  assert.equal(runtimeReads(), 0);

  const missing = await dispatch(".missing");
  assert.equal(missing.execution.code, "BROWSER_INTERACTION_TARGET_MISSING");
  assert.equal(missing.targetResolution, undefined);
  const chosen = await dispatch(ambiguous.targetResolution.candidates[0].selector);
  assert.equal(chosen.execution.ok, true);
  assert.equal(chosen.targetResolution, undefined);
  assert.equal(calls.filter(method => method === "Runtime.evaluate").length, 4);
});

test("an ambiguous action omits suggestions if the document changes during the scoped read", async t => {
  const { runtime, selected, url, document, calls } = fixture(t, { changeOnResolution: true });
  document.querySelector("main").insertAdjacentHTML("beforeend", "<button class=duplicate>Open</button><button class=duplicate>Open</button>");
  const binding = { tabId: selected.tabId, documentId: selected.documentId, url };
  const result = await runtime.handle("interact_browser", {
    binding, action: { type: "click", selector: ".duplicate" },
  });
  assert.equal(result.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
  assert.equal(result.targetResolution, undefined);
  assert.deepEqual(calls, ["Page.createIsolatedWorld", "Runtime.evaluate", "Runtime.evaluate"]);
});

test("independent inspection sees the visible composer without loading extraction", async t => {
  const { runtime, selected, url, calls, runtimeReads } = fixture(t, { failObservation: true });
  await assert.rejects(runtime.handle("observe", { teaching: true }), /Unsupported Chrome host operation/u);
  const inspected = await runtime.handle("inspect_document", { query: "Message", accessibility: true });
  assert.equal(runtimeReads(), 0);
  assert.deepEqual(inspected.binding, { tabId: selected.tabId, documentId: selected.documentId, url });
  assert.deepEqual(inspected.accessibility, [{ role: "textbox", name: "Message", disabled: false, editable: true }]);
  assert.equal(inspected.elements, undefined);
  assert.deepEqual(calls, ["Accessibility.getFullAXTree"]);
  assert.ok(!JSON.stringify(inspected).includes("Private draft"));
  const dom = await runtime.handle("inspect_document", { query: "Message" });
  assert.equal(dom.elements.length, 1);
  assert.equal(dom.elements[0].selector, "#editor");
  assert.equal(dom.elements[0].editable, true);
  assert.equal(dom.elements[0].targetId, undefined);
  assert.equal(dom.accessibility, undefined);
  assert.deepEqual((await runtime.handle("inspect_document", { selector: "#password" })).elements, []);
});

test("selector inspection finds a current target beyond the first 500 controls", async t => {
  const { runtime, selected, url } = fixture(t, { precedingControls: 600 });
  const inspected = await runtime.handle("inspect_document", { selector: '#editor[role="textbox"]' });
  assert.deepEqual(inspected.binding, { tabId: selected.tabId, documentId: selected.documentId, url });
  assert.equal(inspected.elements[0].targetId, undefined);
  assert.equal(inspected.uniqueSelector, '#editor[role="textbox"]');
  assert.equal(inspected.selectorMatchCount, 1);
  assert.equal((await runtime.handle("inspect_document", { selector: "#editor,#search" })).uniqueSelector, undefined);
  await assert.rejects(runtime.handle("inspect_document", { selector: "[" }), /CSS selector is invalid/u);
  await assert.rejects(runtime.handle("inspect_document", { selector: "#editor", query: "message" }), /either query or selector/u);
  await assert.rejects(runtime.handle("inspect_document", { limit: 35 }), /inspection limit/u);
});

test("ambiguous controls have unique semantic selectors and context without a projected observation", async t => {
  const { runtime, document } = fixture(t, { failObservation: true });
  document.body.innerHTML = `
    <main id="primary" aria-label="Primary region"><div><button aria-label="Open">Open</button></div></main>
    <aside aria-label="Secondary region"><div><button aria-label="Open">Open</button></div></aside>
    <button aria-label="Open" aria-hidden="true">Hidden copy</button>`;
  const selector = 'button[aria-label="Open"]';
  const inspected = await runtime.handle("inspect_document", { selector });
  assert.equal(inspected.selectorMatchCount, 3);
  assert.equal(inspected.uniqueSelector, undefined);
  assert.equal(inspected.collectionSelector, undefined);
  assert.deepEqual(inspected.elements.map(({ selectorKind, context }) => ({ selectorKind, context })), [
    { selectorKind: "stable", context: [{ tag: "main", name: "Primary region", selector: "#primary" }] },
    { selectorKind: "stable", context: [{ tag: "aside", name: "Secondary region", selector: 'aside[aria-label="Secondary\\ region"]' }] },
  ]);
  assert.deepEqual(inspected.elements.map(element => [
    document.querySelectorAll(element.selector).length,
    document.querySelector(element.selector).closest("main,aside").localName,
    element.targetId,
  ]), [[1, "main", undefined], [1, "aside", undefined]]);

  let clicks = 0;
  document.querySelector("main button").addEventListener("click", () => { clicks += 1; });
  const rejected = await runtime.handle("interact_browser", { binding: inspected.binding, action: { type: "click", selector } });
  assert.equal(rejected.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
  assert.equal(clicks, 0);
  const exact = inspected.elements[0].selector;
  document.querySelector("main").prepend(document.createElement("div"));
  const done = await runtime.handle("interact_browser", { binding: inspected.binding, action: { type: "click", selector: exact } });
  assert.equal(done.execution.ok, true);
  assert.equal(clicks, 1);
});

test("independent inspection discards results if the bound tab changes URL", async t => {
  const { runtime } = fixture(t, { changeOnAccessibility: true });
  await assert.rejects(runtime.handle("inspect_document", { accessibility: true }), /document changed/u);
});

test("independent inspection discovers scope selectors and reads an open shadow root without field values", async t => {
  const { runtime } = fixture(t, { failObservation: true });
  const discovery = await runtime.handle("inspect_document", { includeScopes: true });
  assert.deepEqual(discovery.scopes, {
    frames: [{ selector: "#child-frame", selectorKind: "stable" }],
    shadowHosts: [{ selector: "#open-host", selectorKind: "stable" }], truncated: false,
  });
  const inspected = await runtime.handle("inspect_document", { shadowHosts: ["#open-host"], selector: "#shadow-editor" });
  assert.deepEqual(inspected.scope, { framePath: [], shadowHosts: ["#open-host"] });
  assert.equal(inspected.elements[0].name, "Shadow message");
  assert.ok(!JSON.stringify(inspected).includes("Private shadow draft"));
  await assert.rejects(runtime.handle("inspect_document", { shadowHosts: ["#closed-root"] }), /shadow root is unavailable/u);
});

test("effect inspection compares an exact scoped editor with surrounding state without returning values", async t => {
  const { runtime, selected, url, document, runtimeReads } = fixture(t, { failObservation: true });
  const shadow = document.querySelector("#open-host").shadowRoot;
  shadow.innerHTML = '<p id="history">Private history</p><textarea id="draft">Private draft</textarea>';
  const request = {
    operationId: "cell-operation-1",
    binding: { tabId: selected.tabId, documentId: selected.documentId, url },
    checks: [
      { kind: "value", selector: "#draft", shadowHosts: ["#open-host"], expectedValue: "" },
      { kind: "unchanged", selector: "#history", shadowHosts: ["#open-host"] },
    ],
  };
  const read = () => runtime.handle("inspect_browser_effect", request);
  const before = await read();
  assert.equal(before.operationId, request.operationId);
  assert.deepEqual(before.binding, request.binding);
  assert.equal(before.checks[0].matchesExpected, false);
  assert.equal(before.checks[0].focused, false);
  assert.deepEqual(before.checks[0].bounds, { left: 0, top: 0, right: 50, bottom: 20 });
  assert.equal(before.checks[1].bounds, undefined);
  assert.equal(before.checks[1].focused, undefined);
  assert.match(before.checks[0].fingerprint, /^[a-f0-9]{64}$/u);
  assert.match(before.checks[1].fingerprint, /^[a-f0-9]{64}$/u);
  assert.ok(!JSON.stringify(before).includes("Private"));

  const draft = shadow.querySelector("#draft");
  draft.focus();
  draft.value = "";
  const cleared = await read();
  assert.equal(cleared.checks[0].matchesExpected, true);
  assert.equal(cleared.checks[0].focused, true);
  assert.equal(cleared.checks[0].identity, before.checks[0].identity);
  assert.notEqual(cleared.checks[0].fingerprint, before.checks[0].fingerprint);
  assert.deepEqual(cleared.checks[1], before.checks[1]);

  const replacement = draft.cloneNode();
  replacement.value = "";
  draft.replaceWith(replacement);
  assert.notEqual((await read()).checks[0].identity, before.checks[0].identity);
  shadow.querySelector("#history").textContent = "Changed history";
  assert.notEqual((await read()).checks[1].fingerprint, before.checks[1].fingerprint);
  assert.equal(runtimeReads(), 0);
});

test("effect inspection rejects stale binding and cannot witness a password or ambiguous target", async t => {
  const { runtime, selected, url } = fixture(t);
  const request = {
    operationId: "cell-operation-2",
    binding: { tabId: selected.tabId, documentId: selected.documentId, url },
    checks: [
      { kind: "value", selector: "#password", expectedValue: "Private password" },
      { kind: "value", selector: "input", expectedValue: "" },
    ],
  };
  const result = await runtime.handle("inspect_browser_effect", request);
  assert.deepEqual(result.checks, [{ present: false }, { present: false }]);
  await assert.rejects(runtime.handle("inspect_browser_effect", {
    ...request, binding: { ...request.binding, documentId: "older-document" },
  }), /different browser document/u);
  await assert.rejects(runtime.handle("inspect_browser_effect", {
    ...request, operationId: "",
  }), /operation ID/u);
});
