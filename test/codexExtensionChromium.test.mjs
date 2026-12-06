import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BACKEND_BASE_URL_STORAGE_KEY } from "../apps/extension-host/src/background/config.js";
import { BROWSER_SESSION_REVISION } from "@webgpt-mundhada/page-runtime/browser-session";
import { reviewedFixture } from "./fixtures/reviewed-browser-session.mjs";
import { stagedReviewedFixture } from "./fixtures/staged-reviewed-browser-session.mjs";
import {
  runReviewedMintFixture, runStagedReviewedMintFixture, mintFixtureEntryPath, mintFixtureLookupPath, mintFixtureDiscoveryPath,
} from "./fixtures/chrome-reviewed-mint.mjs";

const enabled = process.env.WEBGPT_TEST_EXTENSION_CHROMIUM === "1";
const extension = fileURLToPath(new URL("../apps/extension-host/dist-extension", import.meta.url));
const keyboardPath = "/fixture/keyboard";
const { toolName } = reviewedFixture;

function pageMarkup(url) {
  if (url.pathname.startsWith(stagedReviewedFixture.scopePath + "/")) return stagedReviewedFixture.markup(url);
  const mode = url.searchParams.get("mode");
  if (url.pathname === keyboardPath) {
    return `<form id="record-form">
      <label>Draft <textarea id="draft">Exploratory text</textarea></label>
      <button type="submit">Finalize</button>
    </form>
    <p id="history">Existing record</p>
    <script>
      window.keyboardFixture = { clicks: 0, edits: 0, submissions: 0 };
      document.querySelector("#draft").addEventListener("click", event => {
        if (event.isTrusted) keyboardFixture.clicks += 1;
      });
      document.querySelector("#draft").addEventListener("input", event => {
        if (event.isTrusted) keyboardFixture.edits += 1;
      });
      document.querySelector("#record-form").addEventListener("submit", event => {
        event.preventDefault();
        keyboardFixture.submissions += 1;
      });
    </script>`;
  }
  if (url.pathname === mintFixtureEntryPath) {
    const links = Array.from({ length: 550 }, (_, index) =>
      `<a href="/fixture/record/${index}">Record ${index}</a>`).join(" ");
    const outsideOrigin = new URL("/fixture/outside", url);
    outsideOrigin.hostname = "localhost";
    return `${links}<p><button type="button" id="discover-editor">Inspect editor</button></p>
      <div id="open-live-panel">Open the detail panel</div>
      <p><a id="outside-site" href="${outsideOrigin.href}">Open a different site</a></p>
      <script>
        document.addEventListener("click", event => {
          if (event.target.id === "discover-editor" || event.target.id === "open-live-panel") {
            location.assign(${JSON.stringify(mintFixtureLookupPath)});
          }
        });
      </script>${reviewedFixture.markup(url)}`;
  }
  if (url.pathname === mintFixtureDiscoveryPath) {
    return `<a id="review-details" href="${mintFixtureDiscoveryPath}?view=details">Review details</a>
      <script>document.querySelector("#review-details").addEventListener("click", event => {
        event.preventDefault(); history.pushState({}, "", event.currentTarget.href);
      });</script>${reviewedFixture.markup(url)}`;
  }
  if (url.pathname.startsWith(reviewedFixture.path) || url.pathname === reviewedFixture.scopePath && !mode) return reviewedFixture.markup(url);
  if (url.pathname === "/fixture/inspect" && mode !== "shadow") {
    return `<iframe id="fixture-frame" src="/fixture/scope?mode=${mode}" width="640" height="420"></iframe>`;
  }
  const editor = '<div class="editor" contenteditable="true" role="textbox" aria-label="Fixture editor">Private fixture value</div>';
  return mode === "frame" ? editor :
    `<section id="fixture-host"><template shadowrootmode="open">${editor}</template></section>`;
}

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server.address().port);
    });
  });
}

function json(response, body) {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return JSON.parse(body);
}

test("built Chrome extension explores same-origin navigation, mints through the backend and reuses the reviewed adapter", {
  skip: !enabled && "Run after npm run build with WEBGPT_TEST_EXTENSION_CHROMIUM=1.", timeout: 120_000,
}, async t => {
  const [{ chromium }, { WebSocketServer }] = await Promise.all([import("playwright-core"), import("ws")]);
  const queue = [];
  let candidate;
  let published = false;
  let resolveMintFixtureAdapters;
  let preloadCount = 0;
  let runNumber = 0;
  const api = createServer(async (request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-headers", "content-type, authorization");
    if (request.method === "OPTIONS") return response.end();
    const url = new URL(request.url, origin);
    if (url.pathname === "/runs/start-command") {
      const body = await readJson(request);
      candidate ??= reviewedFixture.candidateFor(origin, body.browserContext.runtimeIdentity);
      return json(response, { ok: true, plannerClient: "codex", runId: `codex_${String(++runNumber).padStart(24, "0")}`, command: {
        type: "attach_chrome", path: "/codex-browser", registryGrant: { registryUrl: `${origin}/adapter-registry/resolve`, credential: "fixture" },
      } });
    }
    if (url.pathname === "/adapter-registry/resolve") {
      const { browserContext } = await readJson(request);
      preloadCount += 1;
      const pathname = new URL(browserContext.url).pathname;
      if (pathname.startsWith(mintFixtureEntryPath) || pathname.startsWith(stagedReviewedFixture.scopePath + "/")) {
        return json(response, { ok: true, adapters: resolveMintFixtureAdapters?.(browserContext) ?? [] });
      }
      return json(response, { ok: true, adapters: published ? [candidate] : [] });
    }
    if (url.pathname === mintFixtureLookupPath) {
      response.writeHead(302, { location: mintFixtureDiscoveryPath });
      return response.end();
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(`<!doctype html><meta charset="utf-8"><title>Local extension fixture</title>${pageMarkup(url)}`);
  });
  const port = await listen(api);
  const origin = `http://127.0.0.1:${port}`;
  t.after(() => { api.closeAllConnections(); api.close(); });
  const socketHttp = createServer();
  await listen(socketHttp, port + 1);
  const sockets = new WebSocketServer({ server: socketHttp, path: "/codex-browser" });
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    socketHttp.close();
  });
  sockets.on("connection", socket => {
    socket.on("message", raw => {
      const message = JSON.parse(raw);
      if (message.type === "start") socket.send(JSON.stringify({ type: "run", status: "running" }));
      queue.push({ socket, message });
    });
  });

  const profile = await mkdtemp(join(tmpdir(), "webgpt-extension-chromium-"));
  let browser;
  t.after(async () => { try { await browser?.close(); } finally { await rm(profile, { recursive: true, force: true }); } });
  browser = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true,
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || undefined,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent("serviceworker");
  await worker.evaluate(([key, base]) => chrome.storage.local.set({ [key]: base }), [BACKEND_BASE_URL_STORAGE_KEY, origin]);
  const panel = await browser.newPage();
  await panel.goto(new URL("/sidepanel.html", worker.url()).href);

  async function receive(predicate) {
    for (let i = 0; i < 500; i += 1) {
      const index = queue.findIndex(predicate);
      if (index !== -1) return queue.splice(index, 1)[0];
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`Expected a browser bridge response. Received: ${JSON.stringify(queue.map(row => row.message))}`);
  }

  async function start(page, plannerClient = "codex") {
    await page.bringToFront();
    const result = await panel.evaluate(async plannerClient => {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return chrome.runtime.sendMessage({ type: "WEBGPT_START_AGENT", tabId: active.id, goal: "Run local extension fixture", surface: "browser_dom", plannerClient });
    }, plannerClient);
    assert.equal(result.ok, true, JSON.stringify(result));
    return receive(({ message }) => message.type === "start" && message.runId === result.result.runId);
  }

  let commandId = 0;
  async function receipt(socket, method, params = {}, type = "host") {
    const id = ++commandId;
    socket.send(JSON.stringify({ type, id, method, params }));
    const { message } = await receive(row => row.socket === socket && row.message.type === `${type}_result` && row.message.id === id);
    return message;
  }

  async function call(socket, method, params, type) {
    const message = await receipt(socket, method, params, type);
    assert.ok(!message.error, JSON.stringify(message));
    return message.result;
  }

  async function disableExtraction() {
    await worker.evaluate(() => {
      const bridge = chrome.debugger.sendCommand.bind(chrome.debugger);
      chrome.debugger.sendCommand = (target, method, params) => {
        if (method === "Runtime.evaluate" && params?.expression?.includes("const state = globalThis.WebGPTExtractState(")) {
          return Promise.resolve({ exceptionDetails: { text: "Fixture extraction unavailable" } });
        }
        return bridge(target, method, params);
      };
      globalThis.restoreFixtureExtraction = () => { chrome.debugger.sendCommand = bridge; };
    });
    return () => worker.evaluate(() => globalThis.restoreFixtureExtraction());
  }

  await t.test("raw Playwright clears a draft in the bound tab through both CDP bridges", async () => {
    const require = createRequire(import.meta.url);
    const backend = resolve(process.env.WEBGPT_TEST_BACKEND_ROOT ?? fileURLToPath(new URL(
      "../../webgpt-backend/web-agent-chrome-extension/BackEnd/planner-server", import.meta.url,
    )));
    const { startCdpBridge } = require(join(backend, "src/codexBrowser/cdpBridge.js"));
    const { createBrowserRepl } = require(join(backend, "src/codexBrowser/workerProcess.js"));
    const page = await browser.newPage();
    const url = origin + keyboardPath;
    await page.goto(url);
    const { message: attached, socket } = await start(page);
    assert.equal(attached.target.url, url);
    const editor = page.locator("#draft");
    assert.equal(await editor.inputValue(), "Exploratory text");
    const bounds = await editor.boundingBox();
    assert.ok(bounds, "The fixture editor is visible and ready for mouse input.");
    const binding = { tabId: attached.tabId, documentId: attached.documentId, url };
    const operationId = "fixture-keyboard-clear";
    const readEffect = () => call(socket, "inspect_browser_effect", {
      operationId, binding,
      checks: [
        { kind: "value", selector: "#draft", expectedValue: "" },
        { kind: "unchanged", selector: "#history" },
      ],
    });
    const baseline = await readEffect();
    assert.equal(baseline.operationId, operationId);
    assert.deepEqual(baseline.binding, binding);
    assert.equal(baseline.checks[0].matchesExpected, false);
    assert.equal(baseline.checks[0].focused, false);
    const { left, top, right, bottom } = baseline.checks[0].bounds;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    assert.ok(left < x && x < right && top < y && y < bottom, "The click is inside the verified editor bounds.");
    assert.ok(!JSON.stringify(baseline).includes("Exploratory text"));
    const commands = [];
    const bridge = await startCdpBridge({
      target: attached.target, userAgent: attached.userAgent, signal: new AbortController().signal,
      request(method, params) {
        commands.push({ method, params });
        return call(socket, method, params, "cdp");
      },
    });
    const forwardEvent = raw => {
      const event = JSON.parse(raw);
      if (event.type === "cdp_event") bridge.event(event.method, event.params);
    };
    socket.on("message", forwardEvent);
    let repl;
    try {
      const boundBrowser = await chromium.connectOverCDP(bridge.endpoint, { timeout: 8_000, noDefaults: true });
      const boundPages = boundBrowser.contexts().flatMap(context => context.pages());
      assert.equal(boundPages.length, 1);
      repl = createBrowserRepl(boundPages[0]);
      const result = await repl.runCell(`await page.mouse.click(${x}, ${y});
        await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await page.keyboard.press("Backspace");`);
      assert.equal(result.success, true, JSON.stringify(result.contentItems));
      assert.ok(commands.some(command => command.method === "Input.dispatchMouseEvent"));
      const selectAll = commands.find(command => command.method === "Input.dispatchKeyEvent" &&
        command.params.code === "KeyA" && command.params.type !== "keyUp");
      assert.ok(selectAll, "The select-all keystroke is forwarded through Chrome.");
      if (process.platform === "darwin") assert.deepEqual(selectAll.params.commands, ["selectAll"]);
      assert.ok(commands.some(command => command.method === "Input.dispatchKeyEvent" && command.params.key === "Backspace"));
      socket.send(JSON.stringify({ type: "browser_cell_settled" }));
      socket.send(JSON.stringify({ type: "run", status: "paused_read_only", writePaused: true, uncertain: true }));
      const blockedInput = await receipt(socket, "Input.dispatchKeyEvent", { type: "keyDown", key: "x" }, "cdp");
      assert.match(blockedInput.error, /read-only mode/u);
      const after = await readEffect();
      assert.equal(after.operationId, operationId);
      assert.deepEqual(after.binding, binding);
      assert.equal(after.checks[0].matchesExpected, true);
      assert.equal(after.checks[0].focused, true);
      assert.equal(after.checks[0].identity, baseline.checks[0].identity);
      assert.notEqual(after.checks[0].fingerprint, baseline.checks[0].fingerprint);
      assert.deepEqual(after.checks[1], baseline.checks[1]);
      assert.ok(!JSON.stringify(after).includes("Existing record"));
      socket.send(JSON.stringify({ type: "run", status: "running", writePaused: false }));
    } finally {
      repl?.close();
      socket.off("message", forwardEvent);
      bridge.close();
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    }
    assert.equal(await editor.inputValue(), "");
    assert.equal(await page.locator("#history").textContent(), "Existing record");
    assert.deepEqual(await page.evaluate(() => window.keyboardFixture), { clicks: 1, edits: 1, submissions: 0 });
  });

  for (const mode of ["shadow", "frame", "frame-shadow"]) {
    const page = await browser.newPage();
    const url = `${origin}/fixture/inspect?mode=${mode}`;
    await page.goto(url);
    const { socket } = await start(page, mode === "shadow" ? "classic" : "codex");
    if (mode === "shadow") {
      const { frameTree } = await call(socket, "Page.getFrameTree", {}, "cdp");
      const frameId = frameTree.frame.id;
      await call(socket, "Page.createIsolatedWorld", { frameId, worldName: "__playwright_utility_world_fixture_old" }, "cdp");
      assert.equal((await call(socket, "reset_browser_js")).binding.url, url);
      await call(socket, "Page.createIsolatedWorld", { frameId, worldName: "__playwright_utility_world_fixture_new" }, "cdp");
      const invalid = await receipt(socket, "inspect_document", { selector: "[" });
      assert.equal(invalid.errorCode, "BROWSER_INSPECTION_INVALID_SELECTOR");
    }
    const framePath = mode === "shadow" ? [] : [{ selector: "#fixture-frame" }];
    const shadowHosts = mode === "frame" ? [] : ["#fixture-host"];
    const scopes = await call(socket, "inspect_document", { includeScopes: true });
    const discovered = mode === "shadow" ? scopes.scopes.shadowHosts : scopes.scopes.frames;
    assert.equal(discovered[0]?.selector, mode === "shadow" ? "#fixture-host" : "#fixture-frame");
    const inspected = await call(socket, "inspect_document", { framePath, shadowHosts, selector: ".editor", accessibility: true });
    assert.deepEqual(inspected.scope, { framePath, shadowHosts });
    assert.equal(inspected.elements[0]?.editable, true);
    assert.equal(inspected.elements[0]?.targetId, undefined);
    assert.ok(inspected.accessibility.some(node => node.role === "textbox" && node.name === "Fixture editor"));
    assert.ok(!JSON.stringify(inspected).includes("Private fixture value"));

    const editor = mode === "shadow" ? page.locator(".editor") : page.frameLocator("#fixture-frame").locator(".editor");
    await editor.evaluate(node => node.addEventListener("click", () => { node.dataset.clicked = "true"; }));
    const interact = (action, protection) => call(socket, "interact_browser", {
      binding: inspected.binding, operationId: `fixture-interaction-${++commandId}`, ...protection,
      action: { ...action, selector: ".editor", framePath, shadowHosts },
    });
    const clicked = await interact({ type: "click" });
    assert.equal(clicked.execution.ok, true, JSON.stringify(clicked));
    assert.equal(clicked.state, undefined);
    assert.equal(await editor.getAttribute("data-clicked"), "true");
    const blocked = await interact({ type: "fill", value: "Unapproved value" }, { teaching: true, protectedFields: [".editor"] });
    assert.equal(blocked.execution.code, "TEACHING_VERIFICATION_FIELD_PROTECTED");
    assert.equal(await editor.textContent(), "Private fixture value");
    const filled = await interact({ type: "fill", value: "Exact scoped input" });
    assert.equal(filled.execution.committed, true, JSON.stringify(filled));
    assert.equal(await editor.textContent(), "Exact scoped input");
    if (mode === "shadow") {
      await page.evaluate(() => {
        const root = document.querySelector("#fixture-host").shadowRoot;
        root.querySelector(".editor").insertAdjacentHTML("afterend", `
          <main><button aria-label="Open record">Open</button></main>
          <aside><button aria-label="Open record">Open</button></aside>
        `);
        for (const button of root.querySelectorAll("button")) {
          button.addEventListener("click", () => { button.dataset.clicked = "yes"; });
        }
      });
      const dispatch = selector => call(socket, "interact_browser", {
        binding: inspected.binding, operationId: `fixture-resolve-${++commandId}`,
        action: { type: "click", selector, framePath, shadowHosts },
      });
      const ambiguous = await dispatch('button[aria-label="Open record"]');
      assert.equal(ambiguous.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
      assert.equal(ambiguous.targetResolution.selectorMatchCount, 2);
      assert.equal(ambiguous.targetResolution.candidates.length, 2);
      assert.equal(await page.locator("button[data-clicked=yes]").count(), 0);
      const intended = ambiguous.targetResolution.candidates.find(candidate => candidate.context?.some(item => item.tag === "main"));
      assert.ok(intended, JSON.stringify(ambiguous.targetResolution));
      assert.equal((await dispatch(intended.selector)).execution.ok, true);
      assert.equal(await page.locator("main button[data-clicked=yes]").count(), 1);
      assert.equal(await page.locator("aside button[data-clicked=yes]").count(), 0);
    }
    socket.send(JSON.stringify({ type: "run", status: "completed" }));
  }

  const fixtureUrl = `${origin}${reviewedFixture.path}`;
  const page = await browser.newPage();
  await page.goto(fixtureUrl);
  const { socket } = await start(page);
  const title = "Verified fixture title";
  const acceptance = reviewedFixture.acceptance(title);
  const { draftId, sha256, reviewedToolSha256 } = candidate;
  const reviewedArtifact = { draftId, sha256, reviewedToolSha256 };
  const expected = (text, writes = 1) => ({ title: text, decoy: "Unchanged decoy", published: "Existing record", writes, submissions: 0 });
  const preview = await call(socket, "verify_candidate", {
    candidate, scope: candidate, acceptance, operationId: "verify-preview", teaching: true,
  });
  assert.equal(preview.verification?.passed, true, JSON.stringify(preview));
  assert.equal(preview.verification.sha256, sha256);
  assert.equal(preview.verification.reviewedToolSha256, reviewedToolSha256);
  assert.equal(preview.verification.browserSessionRevision, BROWSER_SESSION_REVISION);
  assert.deepEqual(await reviewedFixture.inspect(page), expected(title));
  assert.equal((await call(socket, "settle_adapter_verification", { operationId: "verify-preview", outcome: "activated" })).settled, true);
  await page.locator("#history").click();
  const sameTab = await call(socket, "list_site_tools");
  assert.equal(sameTab.binding.url, `${fixtureUrl}?state=history`);
  assert.equal(sameTab.binding.documentId, preview.binding.documentId);
  assert.equal(sameTab.mountedTools[0]?.reviewedToolSha256, reviewedToolSha256);

  const fresh = await call(socket, "open_verification", { url: fixtureUrl, scope: candidate });
  assert.notEqual(fresh.binding.tabId, preview.binding.tabId);
  const freshPage = browser.pages().find(tab => tab !== page && tab.url() === fixtureUrl);
  assert.ok(freshPage);
  assert.equal((await call(socket, "inspect_verification", { candidate, acceptance })).ready, true);
  const ready = await call(socket, "load_adapter", { candidate, acceptance, verification: true });
  assert.equal(ready.binding.observationId, undefined);
  const freshCommand = {
    binding: fresh.binding, operationId: "verify-fresh", reviewedArtifact,
    actions: [{ ...acceptance.input, type: toolName }],
  };
  const ran = await call(socket, "run_actions", freshCommand);
  assert.equal(ran.execution?.ok, true, JSON.stringify(ran));
  assert.equal((await call(socket, "run_actions", freshCommand)).execution?.ok, true);
  const verified = await call(socket, "verify_workflow", { candidate, acceptance });
  assert.equal(verified.verification?.passed, true, JSON.stringify(verified));
  assert.deepEqual(await reviewedFixture.inspect(freshPage), expected(title));
  assert.equal((await call(socket, "settle_adapter_verification", { operationId: "verify-preview", outcome: "activated" })).settled, true);
  await freshPage.locator("#history").click();
  const afterActivation = await call(socket, "list_site_tools");
  assert.equal(afterActivation.binding.url, `${fixtureUrl}?state=history`);
  assert.equal(afterActivation.binding.documentId, verified.binding.documentId);
  socket.send(JSON.stringify({ type: "run", status: "completed" }));

  published = true;
  const reused = await browser.newPage();
  await reused.goto(fixtureUrl);
  const preloaded = await start(reused);
  assert.deepEqual(preloaded.message.preparedAdapters, [reviewedArtifact]);
  assert.equal(preloaded.message.runtimeIdentity.browserSessionRevision, BROWSER_SESSION_REVISION);
  const catalog = await call(preloaded.socket, "list_site_tools");
  assert.equal(catalog.binding.observationId, undefined);
  assert.equal(catalog.mountedTools[0].name, toolName);
  const unreviewed = await receipt(preloaded.socket, "run_actions", {
    binding: catalog.binding, reviewedArtifact, operationId: "unreviewed-navigation",
    actions: [{ type: toolName, fieldValues: { title: "Must not write" } }],
    navigation: { mode: "exploration", origin, from: catalog.binding },
  });
  assert.match(unreviewed.error, /Reviewed tools require their approved navigation transitions/u);
  assert.deepEqual(await reviewedFixture.inspect(reused), expected("", 0));
  const restoreExtraction = await disableExtraction();
  const unavailable = await receipt(preloaded.socket, "observe");
  assert.match(unavailable.error || "", /page runtime failed/u);
  const record = reused.frameLocator("#fixture-frame").locator("#record");
  await record.evaluate(node => { node.textContent = "Different record"; });
  const wrongRecord = await call(preloaded.socket, "run_actions", {
    binding: catalog.binding, reviewedArtifact, operationId: "wrong-record",
    actions: [{ type: toolName, fieldValues: { title: "Must not write" } }],
  });
  assert.equal(wrongRecord.execution?.code, "REVIEWED_TOOL_PRECONDITION_FAILED");
  assert.deepEqual(await reviewedFixture.inspect(reused), expected("", 0));
  await record.evaluate(node => { node.textContent = "Fixture record"; });
  const newTitle = "Reused fixture title";
  const invoked = await call(preloaded.socket, "run_actions", {
    binding: catalog.binding, reviewedArtifact, operationId: "reuse-title",
    actions: [{ type: toolName, fieldValues: { title: newTitle } }],
  });
  assert.equal(invoked.execution?.ok, true, JSON.stringify(invoked));
  assert.equal(invoked.execution.adapterSha256, sha256);
  assert.equal(invoked.postObservationUnavailable, true);
  assert.equal(invoked.binding.observationId, undefined);
  assert.deepEqual(await reviewedFixture.inspect(reused), expected(newTitle));

  await restoreExtraction();
  const observed = await call(preloaded.socket, "observe");
  const historyControl = observed.state.controls.find(control => control.label === "History change" || control.selector === "#history");
  assert.ok(historyControl, "The fixture history link is available for typed navigation.");
  const historyUrl = `${fixtureUrl}?state=history`;
  const sameDocument = await call(preloaded.socket, "run_actions", {
    observationId: observed.binding.observationId, operationId: "fixture-history",
    actions: [{ type: "click", targetId: historyControl.id }],
    navigation: { origin, transitions: [{ fromUrl: observed.binding.url, toUrl: historyUrl }] },
  });
  const { binding } = sameDocument;
  assert.equal(binding.url, historyUrl);
  assert.equal(binding.documentId, observed.binding.documentId);
  assert.deepEqual(await reviewedFixture.inspect(reused), expected(newTitle));
  const toUrl = `${fixtureUrl}/next`;
  const transitioned = await call(preloaded.socket, "run_actions", {
    observationId: binding.observationId, operationId: "goto-next",
    actions: [{ type: "goto", url: toUrl }], navigation: { origin, transitions: [{ fromUrl: binding.url, toUrl }] },
  });
  assert.equal(transitioned.binding.url, toUrl);
  assert.notEqual(transitioned.binding.documentId, binding.documentId);
  const stale = await call(preloaded.socket, "run_actions", {
    binding, reviewedArtifact, operationId: "stale-title",
    actions: [{ type: toolName, fieldValues: { title: "Stale write" } }],
  });
  assert.equal(stale.execution?.ok, false);
  assert.equal(stale.execution.code, "BROWSER_DOCUMENT_STALE");
  assert.equal((await reviewedFixture.inspect(reused)).writes, 0);
  const oldFrame = await reused.locator("#fixture-frame").elementHandle();
  await reused.evaluate(() => window.replaceFixtureFrame());
  assert.equal(await oldFrame.evaluate(frame => frame.isConnected), false);
  const afterNavigation = await call(preloaded.socket, "run_actions", {
    binding: transitioned.binding, reviewedArtifact, operationId: "reuse-after-navigation",
    actions: [{ type: toolName, fieldValues: { title: "Reused after navigation" } }],
  });
  assert.equal(afterNavigation.execution?.ok, true, JSON.stringify(afterNavigation));
  assert.deepEqual(await reviewedFixture.inspect(reused), expected("Reused after navigation"));
  preloaded.socket.send(JSON.stringify({ type: "run", status: "completed" }));
  assert.equal(preloadCount, 6);
  await runReviewedMintFixture({
    t, origin, browser, start, call, disableExtraction,
    setRegistryResolver(resolve) { resolveMintFixtureAdapters = resolve; },
  });
  await t.test("mint and reuse one staged tool across a history change and a new document", async t => {
    await runStagedReviewedMintFixture({
      t, origin, browser, start, call,
      setRegistryResolver(resolve) { resolveMintFixtureAdapters = resolve; },
    });
  });

  await t.test("the side panel displays the terminal Codex error message and code", async () => {
    const page = await browser.newPage();
    await page.goto(fixtureUrl);
    const { socket } = await start(page);
    const message = "The Codex response stream disconnected before the turn completed.";
    const errorCode = "-32602";
    socket.send(JSON.stringify({ type: "run", status: "failed", message, errorCode }));

    const chat = panel.getByRole("log", { name: "Codex chat" });
    await chat.getByText(message, { exact: true }).waitFor();
    await chat.getByText(errorCode, { exact: true }).waitFor();
    assert.equal(await chat.getByText(message, { exact: true }).count(), 1);
  });
});
