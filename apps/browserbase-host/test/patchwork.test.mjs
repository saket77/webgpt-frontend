import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import test from "node:test";
import { chromium } from "playwright-core";
import { reviewedFixture } from "../../../test/fixtures/reviewed-browser-session.mjs";
import { portableReviewedFixture as fixture } from "../../../test/fixtures/portable-reviewed-artifact.mjs";
import { bindBrowserbaseCodexHost } from "../src/codexHost.js";
import { loadPageTools } from "../src/pageTools.js";
import { loadLocalRunner } from "../src/runCodex.js";

const { url } = fixture;

test("a stopped Browserbase binding detaches once and keeps upstream endpoint details private", async () => {
  const controller = new AbortController();
  let detaches = 0;
  const cdp = Object.assign(new EventEmitter(), {
    async send(method) {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", loaderId: "document", url } } };
      return {};
    },
    async detach() { detaches++; },
  });
  const page = { url: () => url, context: () => context };
  const context = { pages: () => [page], newCDPSession: async () => cdp };
  const browser = { contexts: () => [context] };
  const runtime = {
    createCodexPageRuntime: () => ({ close() {}, handle() { assert.fail("A stopped host must not dispatch."); } }),
  };
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime, signal: controller.signal });
  controller.abort(new Error("Fixture stopped."));
  await assert.rejects(bound.host("inspect_document", {}), /Fixture stopped/u);
  await bound.close();
  assert.equal(detaches, 1);

  context.newCDPSession = async () => { throw new Error("wss://fixture-secret.invalid"); };
  await assert.rejects(bindBrowserbaseCodexHost({ browser, url, runtime }), {
    code: "BROWSERBASE_DOCUMENT_UNAVAILABLE", message: "The selected Browserbase document is no longer available.",
  });
});

test("the selected Browserbase attachment exposes direct binding and refuses Classic actions", async t => {
  const frame = { id: "frame", loaderId: "document", url };
  const calls = [];
  const cdp = Object.assign(new EventEmitter(), {
    async send(method) {
      calls.push(method);
      return method === "Page.getFrameTree" ? { frameTree: { frame } } : {};
    },
    async detach() { calls.push("detach"); },
  });
  const page = { url: () => frame.url, context: () => context };
  const context = { pages: () => [page], newCDPSession: async () => cdp };
  const browser = { contexts: () => [context] };
  const runtime = {
    runtimeIdentity: { runtimeDigest: "1".repeat(64) },
    createCodexPageRuntime: () => ({ close() {}, handle(method) { assert.fail(`Unexpected method ${method}`); } }),
  };
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime });
  t.after(bound.close);
  assert.deepEqual(await bound.host("read_binding"), { binding: { tabId: 0, frameId: "frame", documentId: "document",
    origin: "https://example.test", url }, runtimeIdentity: runtime.runtimeIdentity });
  await assert.rejects(bound.host("run_actions", {}), /unavailable/);
  await assert.rejects(bound.host("observe", {}), /unavailable/);
  frame.loaderId = "later";
  cdp.emit("Page.frameNavigated", { frame });
  await assert.rejects(bound.host("read_binding"), { code: "BROWSERBASE_DOCUMENT_CHANGED" });
  await bound.close();
  assert.equal(calls.at(-1), "detach");
});

test("Browserbase accessibility requests read the AX tree without a DOM evaluation", async t => {
  const frame = { id: "frame", loaderId: "document", url };
  const methods = [];
  const cdp = Object.assign(new EventEmitter(), {
    async send(method) {
      methods.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame } };
      if (method === "Page.enable") return {};
      assert.equal(method, "Accessibility.getFullAXTree");
      return { nodes: [{ role: { value: "heading" }, name: { value: "Record" } }] };
    },
    async detach() {},
  });
  const page = { url: () => url, context: () => context };
  const context = { pages: () => [page], newCDPSession: async () => cdp };
  const browser = { contexts: () => [context] };
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime: await loadPageTools() });
  t.after(bound.close);
  const result = await bound.host("inspect_document", { accessibility: true });
  assert.deepEqual(result.accessibility, [{ role: "heading", name: "Record", disabled: false, editable: false }]);
  assert.equal(result.elements, undefined);
  assert.equal(methods.filter(method => method === "Accessibility.getFullAXTree").length, 1);
  assert.ok(!methods.includes("Runtime.evaluate"));
});

test("Browserbase portable site tool independently verifies a staged write and deduplicates its operation", async t => {
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH || (existsSync(macChrome) ? macChrome : undefined);
  let browser;
  try { browser = await chromium.launch({ executablePath, headless: true }); }
  catch (error) {
    if (!/Executable doesn't exist|sandbox|EPERM|Operation not permitted|Permission denied|bootstrap_check_in/iu.test(error.message)) throw error;
    t.skip("A local Chromium process is unavailable in this environment.");
    return;
  }
  t.after(() => browser.close());
  const runtime = await loadPageTools();
  assert.equal(runtime.runtimeIdentity.runtimeDigest, fixture.runtimeDigest);
  const page = await browser.newPage();
  await page.route(new URL(url).origin + "/**", route => route.request().url() === url
    ? route.fulfill({ contentType: "text/html", body: fixture.body }) : route.abort());
  await page.goto(url);
  const bound = await bindBrowserbaseCodexHost({ browser, url, runtime, workerRuntime: loadLocalRunner() });
  t.after(bound.close);
  const candidate = fixture.candidateFor(runtime.runtimeIdentity);
  await bound.host("load_adapter", { candidate });
  const { binding } = await bound.host("read_binding", {});
  const action = { binding, name: candidate.requiredToolName, input: fixture.input, operationId: "fixture-write",
    reviewedArtifact: { draftId: candidate.draftId, sha256: candidate.sha256, reviewedToolSha256: candidate.reviewedToolSha256 } };
  const first = await bound.host("run_reviewed_tool", action, { write: true });
  assert.equal(first.execution.ok, true, JSON.stringify(first));
  assert.equal(first.execution.checks.length, 4);
  assert.ok(first.execution.checks.every(check => check.passed));
  assert.equal(first.execution.adapterSha256, fixture.sha256);
  assert.equal(first.execution.reviewedToolSha256, fixture.reviewedToolSha256);
  assert.deepEqual(await bound.host("run_reviewed_tool", action, { write: true }), first);
  assert.deepEqual(await page.evaluate(fixture.readDocument), fixture.expectedDocument);
  if (bound.runBrowserCell) {
    const firstCell = await bound.runBrowserCell({ code: 'const title = await page.locator("h1").textContent(); console.log(title)' });
    assert.deepEqual(firstCell, { success: true, contentItems: [{ type: "inputText", text: "Record" }] });
    const secondCell = await bound.runBrowserCell({ code: 'console.log(title)' });
    assert.deepEqual(secondCell, firstCell);
  }

  await t.test("runs only the legacy reviewed adapter and retains separate evidence", async legacyTest => {
    const origin = "https://legacy-fixture.test";
    const entry = origin + reviewedFixture.path;
    const legacyPage = await browser.newPage();
    legacyTest.after(() => legacyPage.close());
    await legacyPage.route(origin + "/**", route => {
      const selected = new URL(route.request().url());
      return route.fulfill({ contentType: "text/html", body: reviewedFixture.markup(selected) });
    });
    await legacyPage.goto(entry);
    const legacy = await bindBrowserbaseCodexHost({ browser, url: entry, runtime });
    legacyTest.after(legacy.close);
    const adapter = reviewedFixture.candidateFor(origin, runtime.runtimeIdentity);
    await assert.rejects(legacy.host("load_adapter", { candidate: { ...adapter, source: adapter.source + " " } }), /incompatible/);
    await legacy.host("load_adapter", { candidate: adapter });
    const { binding: legacyBinding } = await legacy.host("read_binding", {});
    const value = "Reviewed legacy title";
    const legacyCall = { binding: legacyBinding, name: adapter.requiredToolName, operationId: "legacy-reviewed-write",
      input: reviewedFixture.acceptance(value).input, reviewedArtifact: {
        draftId: adapter.draftId, sha256: adapter.sha256, reviewedToolSha256: adapter.reviewedToolSha256,
      } };
    const receipt = await legacy.host("run_reviewed_tool", legacyCall, { write: true });
    assert.equal(receipt.execution.ok, true, JSON.stringify(receipt));
    assert.equal(receipt.execution.checks.length, 5);
    assert.ok(receipt.execution.checks.every(check => check.passed));
    assert.deepEqual(await legacy.host("run_reviewed_tool", legacyCall, { write: true }), receipt);
    assert.deepEqual(await reviewedFixture.inspect(legacyPage), {
      title: value, decoy: "Unchanged decoy", published: "Existing record", writes: 1, submissions: 0,
    });
  });

  await t.test("returns scoped click matches and waits for an exact retry", async ambiguityTest => {
    const origin = "https://ambiguity-fixture.test";
    const entry = origin + "/catalog";
    const ambiguousPage = await browser.newPage();
    ambiguityTest.after(() => ambiguousPage.close());
    const choices = Array.from({ length: 10 }, (_, index) => {
      const id = String.fromCharCode(97 + index);
      return `<button id="choice-${id}" class="choice" type="button">Record ${id.toUpperCase()}</button>`;
    });
    await ambiguousPage.route(origin + "/**", route => route.fulfill({
      contentType: "text/html",
      body: route.request().url() === entry
        ? '<button class="choice" id="decoy">Parent decoy</button><iframe id="records" src="/records"></iframe>'
        : `<section id="record-list"><template shadowrootmode="open">${choices.join("")}</template></section>
          <script>
            window.clicked = [];
            document.querySelector("#record-list").shadowRoot.addEventListener("click", event => {
              window.clicked.push(event.target.id);
            });
          </script>`,
    }));
    await ambiguousPage.goto(entry);
    const attached = await bindBrowserbaseCodexHost({ browser, url: entry, runtime });
    ambiguityTest.after(attached.close);
    const { binding } = await attached.host("read_binding", {});
    const framePath = [{ selector: "#records" }];
    const shadowHosts = ["#record-list"];
    const action = { type: "click", selector: ".choice", framePath, shadowHosts };
    const firstClick = await attached.host("interact_browser", { action, binding, operationId: "ambiguous-record" }, { write: true });
    assert.equal(firstClick.execution.ok, false);
    assert.equal(firstClick.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
    assert.equal(firstClick.targetResolution.selectorMatchCount, 10);
    assert.equal(firstClick.targetResolution.truncated, true);
    assert.equal(firstClick.targetResolution.candidates.length, 8);
    const selected = firstClick.targetResolution.candidates.find(({ selector }) => selector === "#choice-b");
    assert.deepEqual(selected, { selector: "#choice-b", selectorKind: "stable", tag: "button", role: undefined, name: "Record B",
      context: undefined, inViewport: true, framePath, shadowHosts });
    const frame = ambiguousPage.frames().find(item => item.url() === origin + "/records");
    assert.deepEqual(await frame.evaluate(() => window.clicked), []);
    const secondClick = await attached.host("interact_browser", {
      action: { ...action, selector: selected.selector }, binding, operationId: "selected-record",
    }, { write: true });
    assert.equal(secondClick.execution.ok, true);
    assert.equal(secondClick.targetResolution, undefined);
    assert.deepEqual(await frame.evaluate(() => window.clicked), ["choice-b"]);
  });
});
