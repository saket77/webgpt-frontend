import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createContext, runInContext } from "node:vm";
import { JSDOM } from "jsdom";
import { parse } from "acorn";
import { assertScopedAdapterSource } from "../apps/extension-host/src/background/runtime/codexArtifactPolicy.js";
import {
  createCodexPageRuntime, resolveAndMountAdapters, runtimeIdentity,
} from "../apps/extension-host/src/background/runtime/codexPageRuntime.js";
import {
  checkBlockers, checkEvidence, plannedWrites, readChecks, readData, runScopedTool,
} from "../apps/extension-host/src/background/runtime/codexVerification.js";

const runtimeRoot = new URL("../packages/page-runtime/src/", import.meta.url);
function mockPageRuntimeFileFetch(t) {
  t.mock.method(globalThis, "fetch", async file => ({
    ok: true, text: () => readFile(new URL(file, runtimeRoot), "utf8"),
  }));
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
  const candidate = {
    ...runtimeIdentity, source, sha256: createHash("sha256").update(source).digest("hex"),
    adapterId, requiredCapability, requiredToolName, allowedTools: [requiredToolName], allowedEffects: ["read"],
    origin: new URL(binding.url).origin, pathPrefix: "/catalog",
    draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f",
    executionPolicy: { checks: [{ kind: "visible", fieldKey: "catalog", selector: "main" }] },
  };
  const mounted = [];
  let adapters;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, registryUrl);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.authorization, "Bearer scoped-test-token");
    assert.deepEqual(JSON.parse(init.body), { host: "browserbase", browserContext: { ...document, runtimeIdentity } });
    return { ok: true, json: async () => ({ ok: true, adapters }) };
  });
  const resolve = mount => resolveAndMountAdapters({
    registryUrl, credential: "scoped-test-token", hostKind: "browserbase", binding, runtimeIdentity,
    mount: mount || (async approved => {
      mounted.push(approved);
      return { mounted: true, adapterSha256: approved.sha256 };
    }),
  });
  adapters = [candidate, { ...candidate, source: source + "\n" }];
  await assert.rejects(resolve, { code: "ADAPTER_SHA_MISMATCH" });
  adapters = [{ ...candidate, navigationTransitions: [{}] }];
  await assert.rejects(resolve, /incompatible adapter scope/u);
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

test("candidate preview distinguishes a pre-injection rejection, a Chrome eval failure, and a missing live tool", async t => {
  const url = "https://example.test/notes";
  const requiredToolName = "read_note";
  const requiredCapability = "notes.read";
  const scope = { origin: "https://example.test", pathPrefix: "/notes", adapterId: "example.notes",
    requiredToolName, requiredCapability, allowedTools: [requiredToolName], allowedEffects: ["read"] };
  const acceptance = { toolName: requiredToolName, requiredCapability, input: {},
    checks: [{ kind: "visible", fieldKey: "note", selector: "#note" }] };
  const attached = { tabId: 1, frameId: "frame", documentId: "document" };
  const runtime = createCodexPageRuntime({ goal: "Read note", primary: attached, isStopped: () => false,
    requireDocument: () => ({ url, documentId: attached.documentId }) });
  let nextContext = 0;
  let candidateMounts = 0;
  let canMount = false;
  let worldNames = [];
  mockPageRuntimeFileFetch(t);
  const originalChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { getURL: file => file },
    debugger: {
      async sendCommand(_target, method, { expression, worldName }) {
        if (method === "Page.createIsolatedWorld") {
          worldNames.push(worldName);
          return { executionContextId: ++nextContext };
        }
        if (/sourceURL=webgpt-codex:\/\/runtime\/candidate-[a-f0-9]{64}\.js/u.test(expression)) {
          candidateMounts += 1;
          return canMount ? {} : { exceptionDetails: { text: "Private raw eval message" } };
        }
        if (expression.includes("getAdapterProvides")) {
          return { result: { value: { state: { connectorTools: [] }, handlers: [requiredToolName],
            routes: {}, provides: { [requiredCapability]: requiredToolName } } } };
        }
        return { result: { value: { connectorTools: [] } } };
      },
    },
  };
  t.after(() => { globalThis.chrome = originalChrome; });
  const preview = async (source, declaration = scope) => {
    const { binding } = await runtime.handle("observe", { teaching: true });
    const candidate = { ...runtimeIdentity, ...declaration, source, sha256: createHash("sha256").update(source).digest("hex"),
      draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f" };
    const { verification } = await runtime.handle("verify_candidate", {
      scope: declaration, candidate, acceptance: { ...acceptance, requiredCapability: declaration.requiredCapability },
      observationId: binding.observationId });
    assert.equal(verification.passed, false);
    assert.deepEqual(verification.checks, []);
    return verification;
  };
  const validation = await preview(`(() => { document.body.click(); })();`);
  assert.equal(validation.stage, "validation");
  assert.equal(validation.code, "ADAPTER_SOURCE_POLICY_REJECTED");
  assert.equal(candidateMounts, 0);
  assert.equal(worldNames.length, 1);

  const malformedCapability = await preview(`(() => {})();`, { ...scope, requiredCapability: "notes.open_note.read" });
  assert.equal(malformedCapability.stage, "validation");
  assert.equal(malformedCapability.code, "ADAPTER_BINDING_INVALID");
  assert.equal(candidateMounts, 0);
  assert.equal(worldNames.length, 1);

  const mount = await preview(`(() => {})();`);
  assert.equal(mount.stage, "mount");
  assert.equal(mount.code, "ADAPTER_MOUNT_FAILED");
  assert.doesNotMatch(mount.observed, /Private raw eval message/u);
  assert.equal(candidateMounts, 1);

  canMount = true;
  const route = await preview(`(() => {})();`);
  assert.equal(route.stage, "route");
  assert.equal(route.code, "ADAPTER_TOOL_NOT_ADVERTISED");
  assert.match(route.observed, /did not advertise the reviewed tool/u);
  assert.equal(candidateMounts, 2);
});

test("injected browser transport verifies and reuses a reviewed adapter through actual runtime layers", async t => {
  const origin = "https://workspace.example.test";
  const url = origin + "/editor";
  const adapterId = "workspace.drafts";
  const requiredCapability = "workspace.open-note.draft-heading";
  const requiredToolName = "draft_workspace_heading";
  const scope = { origin, pathPrefix: "/editor", adapterId, requiredCapability, requiredToolName,
    allowedTools: [requiredToolName], allowedEffects: ["write"] };
  const draft = "Unpublished heading 🌱";
  const acceptance = { requiredCapability, toolName: requiredToolName, input: { fieldValues: { heading: draft } },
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
        const editor = document.querySelector("#heading");
        if (!editor || editor.value !== "") return [];
        return [{ schema: { name: "${requiredToolName}", description: "Draft a heading" },
          execution: { realm: "page", effect: "write" } }];
      }
    });
    window.WebGPTConnectorTools.register("${requiredToolName}", async (action, ctx) => {
      let editor;
      for (const element of document.querySelectorAll("#heading")) {
        if (!element.isConnected) continue;
        editor = element;
        break;
      }
      if (!editor) return { ok: false };
      await ctx.primitives.fillElement(editor, action.fieldValues.heading);
      return { ok: true };
    });
  })();`;
  const candidate = { ...scope, ...runtimeIdentity, source, sha256: createHash("sha256").update(source).digest("hex"),
    draftId: "draft_3468b058-64d6-4c58-9cba-1828e236c74f" };
  const documents = new Map();
  const documentIds = new Map();
  const worlds = new Map();
  const postObservationFailures = new Map();
  const postWitnessFailures = new Set();
  const lostWriteReceipts = new Set();
  const settledActions = new Set();
  const writeCounts = new Map();
  const addDocument = tabId => {
    const { window } = new JSDOM(`<!doctype html><title>Editor</title>
      <label for="heading">Heading</label><textarea id="heading"></textarea>
      <section class="published"><article>Existing record</article></section>`,
    { url, runScripts: "outside-only" });
    const rect = { x: 0, y: 0, left: 0, top: 0, width: 120, height: 64, right: 120, bottom: 64 };
    window.Element.prototype.getBoundingClientRect = () => rect;
    window.Element.prototype.getClientRects = () => [rect];
    window.Element.prototype.scrollIntoView = () => {};
    writeCounts.set(tabId, 0);
    window.document.querySelector("#heading").addEventListener("input", () => {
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
    const write = expression.includes("function runScopedTool");
    if (write && lostWriteReceipts.delete(tabId)) throw new Error("Synthetic lost write receipt.");
    if (settledActions.has(tabId) && expression.includes("function readChecks") && postWitnessFailures.delete(tabId)) {
      throw new Error("Synthetic failure reading the exact verification targets after the write.");
    }
    const remainingFailures = postObservationFailures.get(tabId);
    if (remainingFailures && expression.includes("state.connectorTools =") &&
        documents.get(tabId).document.querySelector("#heading").value) {
      postObservationFailures.set(tabId, remainingFailures - 1);
      throw new Error("Synthetic failure refreshing page state after a write.");
    }
    const value = await runInContext(expression, world.realm);
    if (write) settledActions.add(tabId);
    return { result: { value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) } };
  }

  const createRuntime = (primary, readAsset = readRuntimeAsset) => createCodexPageRuntime({
    goal: "Draft a heading", primary, isStopped: () => false,
    requireDocument: target => {
      if (documentIds.get(target.tabId) !== target.documentId) throw new Error("The selected tab navigated to a new document.");
      return { url, documentId: target.documentId };
    },
    openVerification: () => addDocument(2),
    sendCommand, readAsset,
  });
  const value = tabId => documents.get(tabId).document.querySelector("#heading").value;
  const runtime = createRuntime(addDocument(1));
  assert.deepEqual(await runtime.handle("check_candidate_source", {
    source, adapterId, requiredCapability, requiredToolName, fieldKeys: ["heading", "published"],
  }), { allowed: true });
  const heading = documents.get(1).document.querySelector("#heading");
  heading.value = "Existing draft";
  const invalidObservation = await runtime.handle("observe", { teaching: true });
  const blockerProbeSource = source.replace('if (!editor || editor.value !== "") return [];', 'if (!editor) return [];');
  const invalid = await runtime.handle("verify_candidate", {
    scope, candidate: { ...candidate, source: blockerProbeSource,
      sha256: createHash("sha256").update(blockerProbeSource).digest("hex"),
    }, observationId: invalidObservation.binding.observationId,
    acceptance: { ...acceptance, checks: acceptance.checks.map(check => check.kind === "unchanged"
      ? { ...check, selector: "[" } : check) },
  });
  assert.equal(invalid.verification.stage, "preconditions");
  assert.equal(invalid.verification.code, "ELEMENT_IDENTITIES_UNAVAILABLE");
  assert.equal(invalid.verification.fieldKey, "published");
  assert.match(invalid.verification.observed, /selector.*invalid/u);
  assert.equal(value(1), "Existing draft");
  heading.value = "";

  const scopeObservation = await runtime.handle("observe", { teaching: true });
  postObservationFailures.set(1, 1);
  const preview = await runtime.handle("verify_candidate", { scope, candidate, acceptance,
    observationId: scopeObservation.binding.observationId });
  assert.equal(preview.verification.passed, true, JSON.stringify(preview.verification));
  assert.deepEqual(preview.verification.invocation, {
    adapterId, capability: requiredCapability, toolName: requiredToolName,
    observationId: scopeObservation.binding.observationId,
  });
  assert.deepEqual(preview.mountedTools, []);
  assert.notEqual(preview.binding.observationId, scopeObservation.binding.observationId);
  assert.equal(postObservationFailures.get(1), 0);
  assert.equal(writeCounts.get(1), 1);
  assert.equal(value(1), draft);

  await runtime.handle("open_verification", { url, scope });
  assert.equal((await runtime.handle("inspect_verification", { candidate, acceptance })).ready, true);
  const fresh = await runtime.handle("load_adapter", { candidate, acceptance, verification: true });
  const action = { type: requiredToolName, ...acceptance.input };
  assert.deepEqual(fresh.mountedTools, [{ name: requiredToolName, sha256: candidate.sha256 }]);
  const applied = await runtime.handle("run_actions", { observationId: fresh.binding.observationId, actions: [action] });
  assert.equal(applied.execution.ok, true, JSON.stringify(applied.execution));
  assert.deepEqual(applied.mountedTools, []);
  const verified = await runtime.handle("verify_workflow", { candidate, acceptance });
  assert.equal(verified.verification.passed, true);
  const verifiedAgain = await runtime.handle("verify_workflow", { candidate, acceptance });
  assert.deepEqual(verifiedAgain.verification, verified.verification);
  assert.notEqual(verifiedAgain.binding.observationId, verified.binding.observationId);
  assert.equal(writeCounts.get(2), 1);
  assert.equal(value(2), draft);
  runtime.invalidate();
  await assert.rejects(() => runtime.handle("verify_workflow", { candidate, acceptance }), /no exact reviewed adapter action/u);

  const reuseAssetReads = new Map();
  const reused = createRuntime(addDocument(3), assetReader(reuseAssetReads));
  const approved = { ...candidate, executionPolicy: { checks: acceptance.checks } };
  const worldCount = worlds.size;
  const preparedMount = await reused.handle("load_adapter", { candidate: approved, mountOnly: true });
  assert.deepEqual(preparedMount, { mounted: true, adapterSha256: candidate.sha256 });
  assert.equal(worlds.size, worldCount + 1);
  await reused.handle("load_adapter", { candidate: approved, mountOnly: true });
  assert.equal(worlds.size, worldCount + 1);
  await assert.rejects(() => reused.handle("run_actions", { actions: [action] }), /fresh observation/u);
  const active = await reused.handle("observe");
  assert.equal(worlds.size, worldCount + 2);
  const replay = await reused.handle("run_actions", { observationId: active.binding.observationId,
    actions: [{ type: requiredToolName, fieldValues: { heading: "A different draft" } }] });
  assert.equal(replay.execution.ok, true, JSON.stringify(replay.execution));
  assert.equal(replay.execution.adapterSha256, candidate.sha256);
  assert.equal(value(3), "A different draft");
  assert.deepEqual(reuseAssetReads, assetReads);

  documentIds.set(3, "replacement-document");
  await assert.rejects(() => reused.handle("run_actions", { observationId: replay.binding.observationId, actions: [action] }),
    /tab navigated to a new document/u);
  assert.equal(writeCounts.get(3), 1);

  const unavailable = createRuntime(addDocument(4));
  const prior = await unavailable.handle("observe", { teaching: true });
  postObservationFailures.set(4, 2);
  const withoutSnapshot = await unavailable.handle("verify_candidate", { scope, candidate, acceptance,
    observationId: prior.binding.observationId });
  assert.equal(withoutSnapshot.postObservationUnavailable, true);
  assert.equal(withoutSnapshot.binding, undefined);
  assert.equal(withoutSnapshot.verification.passed, true);
  assert.equal(withoutSnapshot.verification.uncertain, undefined);
  assert.equal(withoutSnapshot.verification.invocation.observationId, prior.binding.observationId);
  assert.deepEqual(withoutSnapshot.verification.checks, preview.verification.checks);
  assert.equal(postObservationFailures.get(4), 0);
  assert.equal(writeCounts.get(4), 1);
  assert.equal(value(4), draft);

  const recovered = createRuntime(addDocument(5));
  const beforeRecovery = await recovered.handle("observe", { teaching: true });
  postWitnessFailures.add(5);
  const operationId = "preview-reconcile";
  const ambiguous = await recovered.handle("verify_candidate", { scope, candidate, acceptance, operationId,
    observationId: beforeRecovery.binding.observationId });
  assert.equal(ambiguous.verification.uncertain, true);
  assert.equal(ambiguous.verification.recoveryId, operationId);
  const receipt = await recovered.handle("recover_verification", { operationId });
  assert.equal(receipt.status, "confirmed");
  assert.equal(receipt.verification.passed, true);
  assert.equal(receipt.verification.invocation.observationId, beforeRecovery.binding.observationId);
  assert.equal(writeCounts.get(5), 1);
  assert.equal(value(5), draft);
  assert.deepEqual(await recovered.handle("capture_screenshot"), { data: "Y2hyb21lLWltYWdl", mimeType: "image/jpeg" });

  const noEffect = createRuntime(addDocument(6));
  const noEffectObserved = await noEffect.handle("observe", { teaching: true });
  const noEffectSource = source.replace("await ctx.primitives.fillElement(editor, action.fieldValues.heading);", "");
  const noEffectCandidate = { ...candidate, source: noEffectSource,
    sha256: createHash("sha256").update(noEffectSource).digest("hex") };
  const noEffectAcceptance = { ...acceptance,
    checks: [...acceptance.checks, { kind: "visible", fieldKey: "absent", selector: "#absent" }],
  };
  postWitnessFailures.add(6);
  const noEffectResult = await noEffect.handle("verify_candidate", { scope, candidate: noEffectCandidate,
    acceptance: noEffectAcceptance, operationId, observationId: noEffectObserved.binding.observationId });
  assert.equal(noEffectResult.verification.uncertain, true);
  const unchanged = await noEffect.handle("recover_verification", { operationId });
  assert.equal(unchanged.status, "unchanged");
  assert.equal(unchanged.baselineMatches, true);
  assert.equal(writeCounts.get(6), 0);
  documents.get(6).document.querySelector("#heading").value = "Manual change";
  assert.equal((await noEffect.handle("recover_verification", { operationId })).status, "unknown");
  documents.get(6).document.querySelector("#heading").value = "";
  assert.equal((await noEffect.handle("recover_verification", { operationId })).status, "unknown");

  const uncertain = createRuntime(addDocument(7));
  const beforeLoss = await uncertain.handle("observe", { teaching: true });
  lostWriteReceipts.add(7);
  const lost = await uncertain.handle("verify_candidate", { scope, candidate, acceptance, operationId,
    observationId: beforeLoss.binding.observationId });
  assert.equal(lost.verification.uncertain, true);
  const missingReceipt = await uncertain.handle("recover_verification", { operationId });
  assert.equal(missingReceipt.status, "unknown");
  assert.equal(missingReceipt.baselineMatches, true);
  assert.equal(writeCounts.get(7), 0);
  assert.equal((await uncertain.handle("recover_verification", { operationId: "different-operation" })).status, "unknown");

  const uncertainNamedAction = createRuntime(addDocument(8));
  const mounted = await uncertainNamedAction.handle("load_adapter", {
    candidate: { ...candidate, executionPolicy: { checks: acceptance.checks } },
  });
  postWitnessFailures.add(8);
  const namedResult = await uncertainNamedAction.handle("run_actions", { observationId: mounted.binding.observationId,
    actions: [action], operationId });
  assert.equal(namedResult.execution.uncertain, true);
  assert.equal(namedResult.execution.recoveryId, operationId);
  const namedReceipt = await uncertainNamedAction.handle("recover_verification", { operationId });
  assert.equal(namedReceipt.status, "confirmed");
  assert.equal(namedReceipt.execution.ok, true);
  assert.equal(namedReceipt.execution.adapterSha256, candidate.sha256);
  assert.equal(writeCounts.get(8), 1);
  assert.ok(assetReads.size > 0 && [...assetReads.values()].every(count => count === 1));
});

test("verified read-only reuse returns only independently scoped values", () => {
  const checks = [
    { kind: "visible", fieldKey: "list", selector: "main" },
    { kind: "value", fieldKey: "total", selector: "#total" },
    { kind: "unchanged", fieldKey: "records", selector: "article" },
  ];
  const observed = [
    { visible: true }, { visible: true, value: "24" }, { identities: ["private DOM identifier"] },
  ];
  assert.ok(checkEvidence(checks, observed, observed, [], true).every(check => check.passed));
  assert.deepEqual(readData(checks, observed), [{ fieldKey: "list", value: true }, { fieldKey: "total", value: "24" }]);
  assert.equal(checkEvidence(checks, observed, observed, []).find(check => check.kind === "value").passed, false);
});

test("scoped field writes expire between invocations and settle before returning a receipt", async t => {
  const { window } = new JSDOM('<textarea id="heading"></textarea>', {
    url: "https://example.test/notes", runScripts: "outside-only",
  });
  t.after(() => window.close());
  window.Element.prototype.getClientRects = () => [{ width: 1 }];
  const editor = window.document.querySelector("#heading");
  const writeStarted = Promise.withResolvers();
  const writeMayFinish = Promise.withResolvers();
  const attemptedValues = [];
  window.WebGPTRunnerModules = { primitives: {
    async fillElement(element, value) {
      attemptedValues.push(value);
      if (value === "Latest draft") {
        writeStarted.resolve();
        await writeMayFinish.promise;
      }
      element.value = value;
    },
  } };
  let earlierFill;
  let rejectedExpiredWrite = false;
  window.WebGPTConnectorTools = {
    async run(_name, action, { primitives }) {
      const { heading } = action.fieldValues;
      if (heading === "Earlier draft") {
        earlierFill = primitives.fillElement;
      } else {
        try {
          await earlierFill(editor, "Earlier draft");
        } catch {
          rejectedExpiredWrite = true;
        }
        void primitives.fillElement(editor, heading).catch(() => {});
      }
      return { ok: true };
    },
  };
  const run = heading => {
    const input = { fieldValues: { heading } };
    const writes = plannedWrites(input, [{ kind: "committed", fieldKey: "heading", selector: "#heading", equals: heading }]);
    return window.eval(`(${runScopedTool})({},${JSON.stringify({ type: "draft_note", ...input })},${JSON.stringify(writes)})`);
  };
  const earlier = await run("Earlier draft");
  assert.equal(earlier.writes.length, 0);
  const latest = run("Latest draft");
  try {
    await Promise.race([writeStarted.promise, latest.then(() => assert.fail("Receipt returned before the approved write started"))]);
    const returned = await Promise.race([latest.then(() => true), setImmediate(false)]);
    assert.equal(returned, false);
    assert.equal(rejectedExpiredWrite, true);
    assert.deepEqual(attemptedValues, ["Latest draft"]);
    assert.equal(editor.value, "");
  } finally {
    writeMayFinish.resolve();
    await latest;
  }
  const receipt = await latest;
  assert.equal(receipt.ok, true);
  assert.deepEqual([...receipt.writes], ["heading"]);
  assert.equal(editor.value, "Latest draft");
});

test("independent checks verify an exact new draft, the empty starting field, and stable record identities", async () => {
  const dom = new JSDOM(`
    <section id="notes"><article data-id="first"></article></section>
    <div id="editor" contenteditable="true" role="textbox"><p><br></p></div>
    <textarea id="other"></textarea>
  `, { url: "https://example.test/page-2", runScripts: "outside-only" });
  const { window } = dom;
  try {
    window.TextEncoder = TextEncoder;
    Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
    window.Element.prototype.getClientRects = () => [{ width: 1 }];
    const editor = window.document.querySelector("#editor");
    Object.defineProperty(editor, "isContentEditable", { value: true });
    const message = "Example draft\n\nExact 👋";
    const checks = [
      { kind: "visible", fieldKey: "editor", selector: "#editor" },
      { kind: "empty", fieldKey: "note.body", selector: "#editor" },
      { kind: "committed", fieldKey: "note.body", selector: "#editor", equals: message },
      { kind: "unchanged", fieldKey: "published", selector: "#notes article" },
    ];
    const input = { fieldValues: { "note.body": message } };
    const read = () => window.eval(`(${readChecks})(${JSON.stringify(checks)}, "fixture-salt")`);
    const before = await read();
    assert.deepEqual(checkBlockers(checks, before), []);
    assert.throws(() => plannedWrites({ fieldValues: { "note.body": "different" } }, checks), /exact value check/);
    let primitiveCalls = 0;
    window.WebGPTRunnerModules = { primitives: {
      async fillElement(target, value, options) {
        primitiveCalls += 1;
        assert.equal(target, editor);
        assert.equal(options.nativeLineBreaks, true);
        target.textContent = value;
      },
    } };
    window.WebGPTConnectorTools = {
      async run(_name, action, context) {
        await context.primitives.fillElement(editor, action.fieldValues["note.body"]);
        return { ok: true };
      },
    };
    const run = () => window.eval(`(${runScopedTool})({},${JSON.stringify({ type: "draft_note", ...input })},
      ${JSON.stringify(plannedWrites(input, checks))})`);
    const applied = await run();
    assert.equal(applied.ok, true);
    assert.equal(applied.attempts, 0);
    assert.equal(primitiveCalls, 1);
    assert.ok(checkEvidence(checks, before, await read(), applied.writes).every(check => check.passed));
    assert.equal(checkEvidence(checks, before, await read(), []).find(check => check.kind === "committed").passed, false);
    assert.equal((await run()).ok, false);
    assert.equal(primitiveCalls, 1);
    assert.equal(checkBlockers(checks, await read())[0].code, "FIELD_NOT_EMPTY");

    const first = window.document.querySelector("article");
    const next = first.cloneNode(true);
    first.after(next);
    assert.equal(checkEvidence(checks, before, await read(), applied.writes).find(check => check.kind === "unchanged").passed, false);

    next.setAttribute("data-id", "next");
    assert.equal(checkEvidence(checks, before, await read(), applied.writes).find(check => check.kind === "unchanged").passed, false);
  } finally {
    window.close();
  }
});

test("unchanged checks compare an anonymous container and non-unique rows without returning private text", async t => {
  function fixture() {
    const { window } = new JSDOM(`<section class="history">
      <article data-id="same">Private old content</article><article data-id="same">Private old content</article>
      <p data-id="stable">Stable content</p>
    </section><textarea></textarea>`, { url: "https://example.test/notes", runScripts: "outside-only" });
    window.TextEncoder = TextEncoder;
    Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
    window.Element.prototype.getClientRects = () => [{ width: 1 }];
    t.after(() => window.close());
    return window;
  }
  const checks = [".history", ".history article", ".history p", ".absent"].map((selector, index) => ({
    kind: "unchanged", fieldKey: `record-${index}`, selector,
  }));
  const read = window => window.eval(`(${readChecks})(${JSON.stringify(checks)}, "fixture-salt")`);
  const compare = (before, after) => checkEvidence(checks, before, after, []).map(check => check.passed);
  const window = fixture();
  const before = await read(window);
  assert.deepEqual(checkBlockers(checks, before), []);
  assert.doesNotMatch(JSON.stringify(before), /Private old content|Stable content|same/u);
  assert.deepEqual(compare(before, await read(fixture())), [false, false, true, true]);

  window.document.querySelector("textarea").value = "Separate draft";
  assert.deepEqual(compare(before, await read(window)), [true, true, true, true]);

  const history = window.document.querySelector(".history");
  const [first, second] = history.querySelectorAll("article");
  first.replaceWith(first.cloneNode(true));
  assert.deepEqual(compare(before, await read(window)), [false, false, true, true]);
  history.firstElementChild.replaceWith(first);
  second.textContent = "New record";
  assert.deepEqual(compare(before, await read(window)), [false, false, true, true]);
  second.textContent = first.textContent;
  assert.deepEqual(compare(before, await read(window)), [true, true, true, true]);

  history.append(first.cloneNode(true));
  assert.deepEqual(compare(before, await read(window)), [false, false, true, true]);
});
