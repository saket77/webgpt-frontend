import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createContext, runInContext } from "node:vm";
import { JSDOM } from "jsdom";
import { parse } from "acorn";
import { assertScopedAdapterSource } from "../apps/extension-host/src/background/runtime/codexArtifactPolicy.js";
import {
  chromeRuntimeIdentity as runtimeIdentity, createCodexPageRuntime, resolveAndMountAdapters,
} from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";
import { reviewedToolSha256 } from "@webgpt-mundhada/page-runtime/browser-session";

const runtimeRoot = new URL("../packages/page-runtime/src/", import.meta.url);

async function reviewedCandidate(candidate, reviewedTool) {
  const sha256 = createHash("sha256").update(candidate.source).digest("hex");
  return { ...runtimeIdentity, ...candidate, sha256, reviewedTool,
    reviewedToolSha256: await reviewedToolSha256(sha256, reviewedTool) };
}

test("the startup registry validates every exact candidate before mounting", async t => {
  const registryUrl = "http://127.0.0.1:3000/adapter-registry/resolve";
  const document = { tabId: 1, documentId: "doc_1", url: "https://workspace.example.test/catalog" };
  const binding = { ...document, frameId: "frame_1", origin: "https://workspace.example.test" };
  const adapterId = "workspace.catalog";
  const requiredCapability = "workspace.catalog.read";
  const requiredToolName = "read_catalog";
  const source = `(() => {
    window.WebGPTContentAdapters.register({ id: "${adapterId}", match() {}, enhanceState() {}, provideTools() {},
      provides: { "${requiredCapability}": "${requiredToolName}" } });
    window.WebGPTConnectorTools.register("${requiredToolName}", () => ({ ok: true }));
  })();`;
  const checks = [{ kind: "visible", fieldKey: "catalog", selector: "main" }];
  const candidate = await reviewedCandidate({
    source, adapterId, requiredCapability, requiredToolName, allowedTools: [requiredToolName], allowedEffects: ["read"],
    origin: new URL(binding.url).origin, pathPrefix: "/catalog",
    draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f",
  }, { name: requiredToolName, description: "Read a catalog", effect: "read", inputSchema: { type: "object" }, checks });
  const mounted = [];
  let adapters;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, registryUrl);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.authorization, "Bearer scoped-test-token");
    assert.deepEqual(JSON.parse(init.body), { host: "chrome", browserContext: { ...document, runtimeIdentity } });
    return { ok: true, json: async () => ({ ok: true, adapters }) };
  });
  const resolve = mount => resolveAndMountAdapters({
    registryUrl, credential: "scoped-test-token", hostKind: "chrome", binding, runtimeIdentity,
    mount: mount || (async approved => {
      mounted.push(approved);
      return { mounted: true, adapterSha256: approved.sha256 };
    }),
  });
  adapters = [candidate, { ...candidate, source: source + "\n" }];
  await assert.rejects(resolve, { code: "ADAPTER_SHA_MISMATCH" });
  const { reviewedTool, ...legacy } = candidate;
  adapters = [legacy];
  await assert.rejects(resolve, { code: "ADAPTER_REVIEW_REQUIRED" });
  assert.deepEqual(mounted, []);

  adapters = [candidate];
  await assert.rejects(() => resolve(() => ({ mounted: true, adapterSha256: "a".repeat(64) })), /confirm the approved adapter mount/u);
  assert.deepEqual(await resolve(), [candidate]);
  assert.deepEqual(mounted, [candidate]);
});

test("reviewed code can pass scoped input to host primitives without accessing arbitrary browser APIs", () => {
  const wrap = code => `(function() { ${code} })();`;
  assert.doesNotThrow(() => assertScopedAdapterSource(wrap(`
    const adapterId = "example.editor";
    const tool = "draft_note";
    const registry = window.WebGPTContentAdapters;
    const connectors = globalThis.WebGPTConnectorTools;
    const selector = "#editor";
    connectors.register(tool, async (action, context) => {
      const editor = document.querySelector(selector);
      if (!editor?.isContentEditable) return { ok: false };
      await context.primitives.fillElement(editor, action.fieldValues["note.body"]);
      return { ok: true };
    });
    registry.register({
      id: adapterId, provides: { "draft.note": tool },
      match({ url, document: doc }) { return url.startsWith("https://example.test/") && Boolean(doc.querySelector(selector)); },
      enhanceState({ state }) { return state; },
      provideTools() { return [{ schema: { name: tool }, execution: { realm: "page", effect: "write" } }]; }
    });
  `), parse, ["note.body"]));

  for (const source of [
    "document.querySelector('button').click()",
    "document.querySelector('button')['click']()",
    "document.querySelector('button').dispatchEvent(event)",
    "const { defaultView: view } = document; view.fetch('https://other.test')",
    "const { click } = document.querySelector('button'); click()",
    "window.fetch('https://other.test')",
    "const send = fetch; send('https://other.test')",
    "globalThis['fe' + 'tch']('https://other.test')",
    "window.WebGPTConnectorTools.register('x', function() { return localStorage; })",
    "document.querySelector('footer').textContent = 'mutated'",
    "Object.defineProperty(document, 'cookie', { value: 'mutated' })",
    "const leak = () => { const fetch = 1; }; fetch('https://other.test')",
    "const action = {}; action.fieldValues['constructor']('return globalThis')()",
  ]) {
    assert.throws(() => assertScopedAdapterSource(wrap(source), parse, ["note.body", "constructor"]), /execution policy/, source);
  }
});

test("minted adapters can compute with local variables and synchronous loops", () => {
  const source = `(() => {
    let count = 0;
    for (let index = 0; index < 4; index++) {
      if (index === 1) continue;
      count += index;
      if (count > 3) break;
    }
    for (const amount of [1, 2]) count += amount;
    let step;
    for (step of [1, 2]) count += step;
    while (count > 1) count--;
    do { count = count + 1; } while (count < 2);
    function total() {
      let count = 2;
      count *= 2;
      return count;
    }
    return count + total();
  })();`;
  assert.doesNotThrow(() => assertScopedAdapterSource(source, parse));
  assert.equal(runInContext(source, createContext({})), 6);
});

test("local assignments and loops cannot change page properties or access async iteration", () => {
  const wrap = code => `(() => { ${code} })();`;
  for (const source of [
    'let editor = document.querySelector("#editor"); editor.textContent = "draft";',
    'let node = document.querySelector("#editor"); let editor = node; editor.value += "draft";',
    'let settings = { value: 1 }; settings.value++;',
    "let values = []; values[0] = 1;",
    "let values = []; for (values[0] of [1]) {}",
    "document = null;",
    "unknown = 1;",
    "const amount = 1; amount++;",
    "let amount = 1; { const amount = 2; amount += 1; }",
    "for (const amount of [1]) amount++;",
    "for (let index = 0; index < 1; index++) {} index = 1;",
    "let amount; ({ value: amount } = { value: 1 });",
    "async function work() { while (true) await Boolean(true); }",
    "async function work() { for await (const amount of [1]) Boolean(amount); }",
  ]) {
    assert.throws(() => assertScopedAdapterSource(wrap(source), parse), /execution policy/u, source);
  }
});

test("candidate source check runs without using the page and reports safe syntax diagnostics", async () => {
  const runtime = createCodexPageRuntime({
    requireDocument: () => assert.fail("Source check must not access the document"),
  });
  const check = source => runtime.handle("check_candidate_source", { source, fieldKeys: ["note.body"] });
  assert.deepEqual(await check(`(function () {
    const url = new URL(document.URL);
    const editor = document.querySelector("#editor");
    return url.port === "" && Array.from(editor.children).map(node => node.nodeName).join(",");
  })();`), { allowed: true });
  assert.deepEqual(await check(`(function () {
    document.querySelector("#private-element").click();
  })();`), {
    allowed: false,
    code: "ADAPTER_SOURCE_POLICY_REJECTED",
    reason: "The scoped browser execution policy rejected the restricted property .click at line 2.",
  });
  assert.deepEqual(await check(`(function () {
    let allowed = false; allowed = true;
  })();`), { allowed: true });
  const directWrite = await check(`(function () {
    document.querySelector("#private-element").textContent = "draft";
  })();`);
  assert.equal(directWrite.allowed, false);
  assert.equal(directWrite.code, "ADAPTER_SOURCE_POLICY_REJECTED");
  assert.match(directWrite.reason, /assignment syntax.*line 2/u);
  assert.deepEqual(await check(`(function () {
    const value = ;
  })();`), {
    allowed: false,
    code: "ADAPTER_SOURCE_SYNTAX_INVALID",
    reason: "The scoped browser execution policy rejected invalid JavaScript syntax at line 2.",
  });
});

test("candidate preflight requires the exact publishable capability and tool without using the page", async () => {
  const runtime = createCodexPageRuntime({
    requireDocument: () => assert.fail("Source preflight must not access the document"),
  });
  const adapterId = "workspace.editor";
  const requiredCapability = "workspace.open-note.draft-heading";
  const requiredToolName = "draft_workspace_heading";
  const source = `(() => {
    const id = "${adapterId}";
    const tool = "${requiredToolName}";
    window.WebGPTContentAdapters.register({
      id, provides: { "${requiredCapability}": tool },
      match() { return true; }, enhanceState({ state }) { return state; }, provideTools() { return []; }
    });
    window.WebGPTConnectorTools.register(tool, () => ({ ok: true }));
  })();`;
  const request = { source, fieldKeys: [], adapterId, requiredCapability, requiredToolName };
  assert.deepEqual(await runtime.handle("check_candidate_source", request), { allowed: true });
  const checkRejected = async (changes, expectedCode) => {
    const response = await runtime.handle("check_candidate_source", { ...request, ...changes });
    assert.equal(response.allowed, false);
    assert.equal(response.code, expectedCode);
  };
  await checkRejected({ requiredCapability: "workspace.open_note.draft_heading" }, "ADAPTER_DECLARATION_CONTRACT_INVALID");
  await checkRejected({ requiredCapability: "workspace.note.draft" }, "ADAPTER_DECLARATION_INVALID");
  await checkRejected({ source: source.replace(`provides: { "${requiredCapability}": tool },`, "") }, "ADAPTER_DECLARATION_INVALID");
  await checkRejected({ requiredToolName: "different_tool" }, "ADAPTER_DECLARATION_INVALID");
});

test("the Chrome host rejects legacy candidates before any injection", async () => {
  const origin = "https://workspace.example.test";
  const url = origin + "/editor";
  const primary = { tabId: 1, documentId: "document-1" };
  const runtime = createCodexPageRuntime({
    primary, isStopped: () => false,
    requireDocument: () => ({ url, documentId: primary.documentId }),
    frameInspectionDriver: {}, sendCommand: () => assert.fail("Do not inject legacy source"),
  });
  const candidate = { origin, adapterId: "workspace.editor", pathPrefix: "/editor",
    requiredCapability: "workspace.editor.read", requiredToolName: "read_editor",
    source: "(() => {})();" };
  await assert.rejects(runtime.handle("load_adapter", { candidate }), { code: "ADAPTER_REVIEW_REQUIRED" });
  const report = await runtime.handle("verify_candidate", {
    candidate, scope: candidate, acceptance: { requiredCapability: candidate.requiredCapability,
      toolName: candidate.requiredToolName, input: {} },
    operationId: "legacy-preview",
  });
  assert.equal(report.verification.code, "ADAPTER_REVIEW_REQUIRED");
  assert.equal(report.verification.passed, false);
  assert.deepEqual((await runtime.handle("list_site_tools")).mountedTools, []);
});

test("the Chrome host verifies and reuses a named tool even when page extraction fails", async t => {
  const origin = "https://workspace.example.test";
  const url = origin + "/editor";
  const adapterId = "workspace.drafts";
  const requiredCapability = "workspace.open-note.draft-heading";
  const requiredToolName = "draft_workspace_heading";
  const scope = { origin, pathPrefix: "/editor", adapterId, requiredCapability, requiredToolName,
    allowedTools: [requiredToolName], allowedEffects: ["write"] };
  const draft = "Unpublished heading 🌱";
  const acceptance = { requiredCapability, toolName: requiredToolName, input: { heading: draft },
    checks: [
      { kind: "empty", fieldKey: "heading", selector: "#heading" },
      { kind: "committed", fieldKey: "heading", selector: "#heading", equals: draft },
      { kind: "unchanged", fieldKey: "published", selector: ".published" },
    ] };
  const source = `(() => {
    window.WebGPTContentAdapters.register({
      id: ${JSON.stringify(adapterId)},
      provides: { "${requiredCapability}": "${requiredToolName}" },
      match({ url, document }) {
        return url === "${url}" && Boolean(document.querySelector("#heading"));
      },
      enhanceState({ state }) { return state; },
      provideTools({ document }) {
        return [];
      }
    });
    window.WebGPTConnectorTools.register("${requiredToolName}", async (action, ctx) => {
      const editor = ctx.primitives.resolveElement("heading");
      const entry = Object.entries(action).find(item => item[0] === "heading");
      if (!editor || !entry) return { ok: false };
      await ctx.primitives.fillElement(editor, entry[1]);
      return { ok: true };
    });
  })();`;
  const candidate = await reviewedCandidate({ ...scope, source, draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f" }, {
    name: requiredToolName, description: "Draft a heading", effect: "write",
    inputSchema: { type: "object", required: ["heading"], properties: { heading: { type: "string" } } },
    checks: acceptance.checks.map(({ equals, ...check }) => {
      if (check.fieldKey !== "heading") return check;
      return { ...check, shadowHosts: ["#editor"],
        ...(check.kind === "committed" && { inputPath: ["heading"] }) };
    }),
  });
  const documents = new Map();
  const documentIds = new Map();
  const worlds = new Map();
  const postObservationFailures = new Map();
  const postWitnessFailures = new Set();
  const settledActions = new Set();
  const writeCounts = new Map();
  const addDocument = tabId => {
    const { window } = new JSDOM(`<!doctype html><title>Editor</title>
      <section id="editor"></section>
      <section class="published"><article>Existing record</article></section>`,
    { url, runScripts: "outside-only" });
    window.document.querySelector("#editor").attachShadow({ mode: "open" }).innerHTML =
      '<label for="heading">Heading</label><textarea id="heading"></textarea>';
    const rect = { x: 0, y: 0, left: 0, top: 0, width: 120, height: 64, right: 120, bottom: 64 };
    window.Element.prototype.getBoundingClientRect = () => rect;
    window.Element.prototype.getClientRects = () => [rect];
    window.Element.prototype.scrollIntoView = () => {};
    writeCounts.set(tabId, 0);
    window.document.querySelector("#editor").shadowRoot.querySelector("#heading").addEventListener("input", () => {
      writeCounts.set(tabId, writeCounts.get(tabId) + 1);
    });
    documents.set(tabId, window);
    t.after(() => window.close());
    const documentId = `document-${tabId}`;
    documentIds.set(tabId, documentId);
    return { tabId, frameId: `frame-${tabId}`, documentId };
  };

  const assetReads = new Map();
  const assetReader = reads => file => {
    reads.set(file, (reads.get(file) ?? 0) + 1);
    return readFile(new URL(file, runtimeRoot), "utf8");
  };
  const readRuntimeAsset = assetReader(assetReads);
  async function sendCommand(target, method, { contextId, expression, frameId } = {}) {
    const { tabId } = target;
    assert.equal(target.documentId, documentIds.get(tabId));
    if (method === "Page.captureScreenshot") return { data: "Y2hyb21lLWltYWdl" };
    if (method === "Page.createIsolatedWorld") {
      assert.equal(frameId, target.frameId);
      const window = documents.get(tabId);
      const globals = ["document", "location", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement",
        "HTMLSelectElement", "HTMLAnchorElement", "Node", "Event", "InputEvent", "getComputedStyle", "innerWidth",
        "innerHeight", "scrollX", "scrollY", "URL", "addEventListener", "removeEventListener"];
      const realm = createContext(Object.fromEntries(globals.map(name => [name,
        ["getComputedStyle", "addEventListener", "removeEventListener"].includes(name) ? window[name].bind(window) : window[name],
      ])));
      Object.assign(realm, { crypto: webcrypto, TextEncoder });
      runInContext("globalThis.window = globalThis;", realm);
      const executionContextId = worlds.size + 1;
      worlds.set(executionContextId, { realm, target });
      return { executionContextId };
    }
    assert.equal(method, "Runtime.evaluate");
    const world = worlds.get(contextId);
    assert.equal(world.target, target);
    const write = expression.includes("function runReviewedHandler");
    if (settledActions.has(tabId) && expression.includes("function readScopedCheck") && postWitnessFailures.delete(tabId)) {
      throw new Error("Synthetic failure reading the exact verification targets after the write.");
    }
    const remainingFailures = postObservationFailures.get(tabId);
    if (remainingFailures && expression.includes("state.connectorTools =") &&
        documents.get(tabId).document.querySelector("#editor").shadowRoot.querySelector("#heading").value) {
      postObservationFailures.set(tabId, remainingFailures - 1);
      throw new Error("Synthetic failure refreshing page state after a write.");
    }
    const value = await runInContext(expression, world.realm);
    if (write) settledActions.add(tabId);
    return { result: { value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) } };
  }

  const frames = new Map();
  const frameInspectionDriver = {
    async resolveFrame(target, framePath, realm) {
      assert.deepEqual(framePath, []);
      const key = target.documentId + ":" + realm;
      if (!frames.has(key)) {
        const { executionContextId: contextId } = await sendCommand(target, "Page.createIsolatedWorld", { frameId: target.frameId });
        frames.set(key, { ...target, contextId, url });
      }
      return frames.get(key);
    },
    async evaluate(target, frame, expression) {
      return (await sendCommand(target, "Runtime.evaluate", { contextId: frame.contextId, expression })).result.value;
    },
  };
  const createRuntime = (primary, readAsset = readRuntimeAsset) => createCodexPageRuntime({
    goal: "Draft a heading", primary, isStopped: () => false,
    requireDocument: target => {
      if (documentIds.get(target.tabId) !== target.documentId) throw new Error("The selected tab navigated to a new document.");
      return { url, documentId: target.documentId };
    },
    openVerification: () => addDocument(2),
    sendCommand, readAsset, frameInspectionDriver,
  });
  const value = tabId => documents.get(tabId).document.querySelector("#editor").shadowRoot.querySelector("#heading").value;
  const runtime = createRuntime(addDocument(1));
  assert.deepEqual(await runtime.handle("check_candidate_source", {
    source, adapterId, requiredCapability, requiredToolName, fieldKeys: ["heading", "published"],
  }), { allowed: true });
  const heading = documents.get(1).document.querySelector("#editor").shadowRoot.querySelector("#heading");
  heading.value = "Existing draft";
  const blocked = await runtime.handle("verify_candidate", { scope, candidate, acceptance, operationId: "existing-draft" });
  assert.equal(blocked.verification.code, "FIELD_NOT_EMPTY");
  assert.equal(value(1), "Existing draft");
  heading.value = "";

  postObservationFailures.set(1, 1);
  const preview = await runtime.handle("verify_candidate", { scope, candidate, acceptance, operationId: "preview" });
  assert.equal(preview.verification.passed, true, JSON.stringify(preview.verification));
  assert.equal(preview.postObservationUnavailable, true);
  assert.equal(preview.binding.documentId, "document-1");
  assert.equal(writeCounts.get(1), 1);
  assert.equal(value(1), draft);

  await runtime.handle("open_verification", { url, scope });
  assert.equal((await runtime.handle("inspect_verification", { candidate, acceptance })).ready, true);
  const fresh = await runtime.handle("load_adapter", { candidate, acceptance, verification: true });
  const action = { type: requiredToolName, ...acceptance.input };
  assert.equal(fresh.mountedTools[0].reviewedToolSha256, candidate.reviewedToolSha256);
  assert.equal(fresh.binding.observationId, undefined);
  const applied = await runtime.handle("run_actions", { actions: [action], operationId: "fresh" });
  assert.equal(applied.execution.ok, true, JSON.stringify(applied.execution));
  const verified = await runtime.handle("verify_workflow", { candidate, acceptance });
  assert.equal(verified.verification.passed, true);
  const verifiedAgain = await runtime.handle("verify_workflow", { candidate, acceptance });
  assert.deepEqual(verifiedAgain.verification, verified.verification);
  assert.equal(writeCounts.get(2), 1);
  assert.equal(value(2), draft);
  runtime.invalidate();
  await assert.rejects(runtime.handle("verify_workflow", { candidate, acceptance }), /no exact reviewed adapter action/u);

  const reused = createRuntime(addDocument(3));
  assert.deepEqual(await reused.handle("load_adapter", { candidate, mountOnly: true }), {
    mounted: true, adapterSha256: candidate.sha256,
  });
  const replay = await reused.handle("run_actions", { operationId: "new-heading",
    actions: [{ type: requiredToolName, heading: "A different draft" }] });
  assert.equal(replay.execution.ok, true, JSON.stringify(replay.execution));
  assert.equal(replay.execution.adapterSha256, candidate.sha256);
  assert.equal(value(3), "A different draft");
  documentIds.set(3, "replacement-document");
  await assert.rejects(reused.handle("run_actions", { operationId: "stale-heading", actions: [action] }),
    /tab navigated to a new document/u);
  assert.equal(writeCounts.get(3), 1);

  const recovered = createRuntime(addDocument(4));
  const operationId = "preview-reconcile";
  postWitnessFailures.add(4);
  const ambiguous = await recovered.handle("verify_candidate", { scope, candidate, acceptance, operationId });
  assert.equal(ambiguous.verification.uncertain, true);
  assert.equal(ambiguous.verification.recoveryId, operationId);
  const receipt = await recovered.handle("recover_verification", { operationId });
  assert.equal(receipt.status, "confirmed");
  assert.equal(receipt.verification.passed, true);
  assert.equal(writeCounts.get(4), 1);
  assert.equal(value(4), draft);
  assert.deepEqual(await recovered.handle("capture_screenshot"), { data: "Y2hyb21lLWltYWdl", mimeType: "image/jpeg" });
  assert.ok(assetReads.size > 0 && [...assetReads.values()].every(count => count === 1));
});
