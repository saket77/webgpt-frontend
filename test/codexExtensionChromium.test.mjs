import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { reviewedToolSha256 } from "@webgpt-mundhada/page-runtime/browser-session";
import { BACKEND_BASE_URL_STORAGE_KEY } from "../apps/extension-host/src/background/config.js";
import { portableReviewedFixture as portable } from "./fixtures/portable-reviewed-artifact.mjs";
import { stagedReviewedFixture as fixture } from "./fixtures/staged-reviewed-browser-session.mjs";

const enabled = process.env.WEBGPT_TEST_EXTENSION_CHROMIUM === "1";
const extension = fileURLToPath(new URL("../apps/extension-host/dist-extension", import.meta.url));

async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

async function receive(queue, matches) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const index = queue.findIndex(matches);
    if (index !== -1) return queue.splice(index, 1)[0];
    await setTimeout(25);
  }
  assert.fail("The Chrome relay did not return the expected receipt.");
}

async function portableCandidate(origin, runtimeIdentity) {
  const source = `export async function runStage({ page, input, workflow }) {
  if (workflow.stageId === "set_query") {
    await page.fill("query", input.fieldValues.query);
  } else if (workflow.stageId === "search") {
    await page.click("search");
  } else if (workflow.stageId === "find") {
    return {ok:true,choices:[
      {id:"alpha",label:"Fixture alpha",url:${JSON.stringify(origin + fixture.landingPath + "?record=alpha")}},
      {id:"beta",label:"Fixture beta",url:${JSON.stringify(origin + fixture.landingPath + "?record=beta")}}
    ]};
  } else if (workflow.stageId === "open") {
    await page.click("selection");
  } else if (workflow.stageId === "edit") {
    await page.fill("title", input.fieldValues.title);
  }
  return {ok:true};
}`;
  const candidate = fixture.candidateFor(origin, runtimeIdentity);
  const reviewedTool = structuredClone(candidate.reviewedTool);
  reviewedTool.executionFormat = "host-stage-js-v1";
  reviewedTool.workflow.stages.find(stage => stage.id === "search").controls = [
    { kind: "click", fieldKey: "search", selector: "#search" },
  ];
  const sha256 = createHash("sha256").update(source).digest("hex");
  return { ...candidate, source, sha256, reviewedTool, reviewedToolSha256: await reviewedToolSha256(sha256, reviewedTool) };
}

test("Patchwork runs legacy and portable reviewed stages through the actual Chrome extension", {
  skip: !enabled && "Build the extension and set WEBGPT_TEST_EXTENSION_CHROMIUM=1.",
  timeout: 75_000,
}, async t => {
  const [{ chromium }, { WebSocketServer }] = await Promise.all([import("playwright-core"), import("ws")]);
  const profile = await mkdtemp(join(tmpdir(), "patchwork-extension-"));
  let browser;
  let origin;
  let runNumber = 0;
  const forbidden = [];
  const queue = [];
  const api = createServer((request, response) => {
    const url = new URL(request.url, origin);
    if (url.pathname === "/runs/start-command") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        ok: true, plannerClient: "codex", runId: `codex_patchwork_fixture_${++runNumber}`,
        command: { type: "attach_chrome", path: "/codex-browser" },
      }));
      return;
    }
    if (!url.pathname.startsWith(fixture.scopePath + "/")) {
      if (url.pathname !== "/favicon.ico") forbidden.push(url.pathname);
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><title>Patchwork fixture</title>${fixture.markup(url)}`);
  });
  const port = await listen(api);
  origin = `http://127.0.0.1:${port}`;
  const http = createServer();
  await listen(http, port + 1);
  const wss = new WebSocketServer({ server: http, path: "/codex-browser" });
  wss.on("connection", socket => {
    socket.on("message", data => queue.push({ socket, message: JSON.parse(data) }));
  });
  t.after(async () => {
    await browser?.close();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    http.closeAllConnections();
    api.closeAllConnections();
    http.close();
    api.close();
    await rm(profile, { recursive: true, force: true });
  });

  browser = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true,
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || undefined,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent("serviceworker");
  await worker.evaluate(([key, url]) => chrome.storage.local.set({ [key]: url }), [BACKEND_BASE_URL_STORAGE_KEY, origin]);
  const panel = await browser.newPage();
  await panel.goto(new URL("/sidepanel.html", worker.url()).href);

  let id = 0;
  async function send(socket, method, params = {}) {
    const commandId = ++id;
    socket.send(JSON.stringify({ type: "host", id: commandId, method, params }));
    const { message } = await receive(queue, frame =>
      frame.socket === socket && frame.message.type === "host_result" && frame.message.id === commandId);
    assert.equal(message.error, undefined, `${method}: ${JSON.stringify(message)}`);
    return message.result;
  }

  async function start(page, url = origin + fixture.path) {
    await page.goto(url);
    await page.bringToFront();
    const started = await panel.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return chrome.runtime.sendMessage({ type: "WEBGPT_START_AGENT", tabId: tab.id, goal: "Work on a fixture record." });
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const { socket, message } = await receive(queue, item =>
      item.message.type === "start" && item.message.runId === started.result.runId);
    assert.equal(message.target.url, page.url());
    assert.equal(message.preparedAdapters, undefined);
    socket.send(JSON.stringify({ type: "run", status: "running" }));
    return { socket, message };
  }

  await t.test("structured DOM and accessibility inspection works on the initial attachment", async () => {
    const page = await browser.newPage();
    try {
      const { socket } = await start(page);
      const dom = await send(socket, "inspect_document", { selector: "#query", limit: 8 });
      assert.equal(dom.uniqueSelector, "#query");
      const ax = await send(socket, "inspect_document", { accessibility: true });
      assert.ok(ax.accessibility?.some(entry => entry.role === "textbox"), JSON.stringify(ax));
      assert.deepEqual(dom.binding, ax.binding);
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    } finally {
      await page.close();
    }
  });

  for (const format of ["legacy", "portable"]) {
    await t.test(format, async () => {
      const page = await browser.newPage();
      try {
        const { socket } = await start(page);
        const initial = await send(socket, "read_binding");
        const candidate = format === "portable"
          ? await portableCandidate(origin, initial.runtimeIdentity)
          : fixture.candidateFor(origin, initial.runtimeIdentity);
        const loaded = await send(socket, "load_adapter", { candidate });
        assert.deepEqual(loaded.binding, initial.binding);
        const ref = { draftId: candidate.draftId, sha256: candidate.sha256, reviewedToolSha256: candidate.reviewedToolSha256 };
        const title = `Patchwork ${format} draft`;
        const first = await send(socket, "run_reviewed_tool", { name: fixture.toolName, reviewedArtifact: ref,
          binding: initial.binding, input: fixture.input(title), operationId: "find-record" });
        assert.equal(first.execution.status, "needs_input", JSON.stringify(first));
        assert.ok(first.binding.url.startsWith(origin + fixture.resultsPath));
        assert.deepEqual(first.execution.choices.map(choice => choice.id), fixture.choiceIds);
        const resumed = { name: fixture.toolName, reviewedArtifact: ref, operationId: "write-record", binding: first.binding,
          input: { continuationId: first.execution.continuationId, choiceId: "beta" } };
        const result = await send(socket, "run_reviewed_tool", resumed);
        assert.equal(result.execution.ok, true, JSON.stringify(result));
        assert.ok(result.binding.url.startsWith(origin + fixture.landingPath));
        assert.ok(result.execution.checks.every(check => check.passed));
        assert.equal(result.execution.adapterSha256, candidate.sha256);
        assert.equal(result.state, undefined);
        assert.deepEqual(await fixture.inspect(page), {
          decoy: "Untouched", record: "beta", text: title, history: "Published title", writes: 1, submissions: 0,
        });
        const duplicate = await send(socket, "run_reviewed_tool", { ...resumed, binding: result.binding });
        assert.equal(duplicate.execution.ok, true, JSON.stringify(duplicate));
        assert.equal((await fixture.inspect(page)).writes, 1);
        socket.send(JSON.stringify({ type: "run", status: "completed" }));
      } finally {
        await page.close();
      }
    });
  }

  await t.test("preview preflight settles a late same-document URL and resumes without replay", async () => {
    const page = await browser.newPage();
    try {
      const { socket } = await start(page);
      const { binding, runtimeIdentity } = await send(socket, "read_binding");
      const candidate = await portableCandidate(origin, runtimeIdentity);
      const readiness = { kind: "visible", fieldKey: "preview_ready", selector: "#preview-ready", phase: "before" };
      candidate.reviewedTool.workflow.stages.find(stage => stage.id === "find").checks.push(readiness);
      candidate.reviewedToolSha256 = await reviewedToolSha256(candidate.sha256, candidate.reviewedTool);
      const title = "Resumed Chrome preview draft";
      const acceptance = fixture.acceptance(title, "beta");
      const nextCheck = acceptance.checks.findIndex(check => check.stageId === "open");
      acceptance.checks.splice(nextCheck, 0, { ...readiness, stageId: "find" });
      const scope = {
        origin, adapterId: candidate.adapterId, requiredCapability: candidate.requiredCapability,
        requiredToolName: candidate.requiredToolName, pathPrefix: candidate.pathPrefix, startPath: candidate.startPath,
        allowedTools: candidate.allowedTools, allowedEffects: candidate.allowedEffects,
      };
      await page.evaluate(() => {
        function count(key) {
          sessionStorage.setItem(key, String(Number(sessionStorage.getItem(key) || 0) + 1));
        }
        document.querySelector("#query").addEventListener("input", () => count("fixture-query-writes"));
        document.querySelector("#search").addEventListener("click", () => {
          count("fixture-search-navigations");
          window.setTimeout(() => {
            const canonical = new URL(location.href);
            canonical.searchParams.set("settled", "1");
            history.replaceState({}, "", canonical);
            count("fixture-query-canonicalizations");
          }, 750);
        });
      });

      const params = { candidate, scope, acceptance, operationId: "preview-preflight-retry", allowPreviewResume: true };
      const first = await send(socket, "verify_candidate", { ...params, binding });
      assert.equal(first.verification.status, "preflight_retry", JSON.stringify(first.verification));
      assert.equal(first.verification.failedStage, "find");
      assert.deepEqual(first.verification.failedCheck, { kind: "visible", fieldKey: "preview_ready", issue: "missing" });
      assert.deepEqual(first.workflow.stages.map(({ id }) => id), ["set_query", "search"]);
      assert.equal(first.workflow.startIndex, 0);
      const canonicalUrl = new URL(fixture.resultsPath, origin);
      canonicalUrl.searchParams.set("q", acceptance.input.fieldValues.query);
      canonicalUrl.searchParams.set("settled", "1");
      assert.equal(first.binding.url, canonicalUrl.href);
      assert.equal(first.binding.documentId, binding.documentId);
      assert.deepEqual(first.workflow.stages[1].binding, first.binding);
      assert.deepEqual(first.workflow.stages[1].navigation.to, first.binding);
      assert.deepEqual(await page.evaluate(() => {
        return ["fixture-query-writes", "fixture-search-navigations", "fixture-query-canonicalizations"].map(key => Number(sessionStorage.getItem(key)));
      }), [1, 1, 1]);

      await page.evaluate(() => {
        const ready = document.createElement("p");
        ready.id = "preview-ready";
        ready.textContent = "The delayed fixture results are ready.";
        document.querySelector("#matches").append(ready);
      });
      const { binding: retryBinding } = await send(socket, "read_binding");
      assert.deepEqual(retryBinding, first.binding);
      const resumed = await send(socket, "verify_candidate", { ...params, binding: retryBinding, resumePreflight: true });
      assert.equal(resumed.verification.passed, true, JSON.stringify(resumed.verification));
      assert.equal(resumed.verification.sha256, candidate.sha256);
      assert.equal(resumed.verification.reviewedToolSha256, candidate.reviewedToolSha256);
      assert.equal(resumed.workflow.startIndex, 2);
      assert.deepEqual(resumed.workflow.stages.map(({ id }) => id), ["set_query", "search", "find", "open", "edit"]);
      assert.deepEqual(resumed.workflow.stages.slice(0, 2), first.workflow.stages);
      assert.ok(resumed.verification.checks.every(({ passed }) => passed));
      assert.ok(resumed.binding.url.startsWith(origin + fixture.landingPath));
      assert.deepEqual(await page.evaluate(() => {
        return ["fixture-query-writes", "fixture-search-navigations", "fixture-query-canonicalizations"].map(key => Number(sessionStorage.getItem(key)));
      }), [1, 1, 1]);
      assert.deepEqual(await fixture.inspect(page), {
        decoy: "Untouched", record: "beta", text: title, history: "Published title", writes: 1, submissions: 0,
      });
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    } finally {
      await page.close();
    }
  });
  await t.test("shared portable artifact verifies and only writes once", async () => {
    const page = await browser.newPage();
    try {
      await page.route(new URL(portable.url).origin + "/**", route => route.request().url() === portable.url
        ? route.fulfill({ contentType: "text/html", body: portable.body }) : route.abort());
      const { socket } = await start(page, portable.url);
      const { binding, runtimeIdentity } = await send(socket, "read_binding");
      assert.equal(runtimeIdentity.runtimeDigest, portable.runtimeDigest);
      const candidate = portable.candidateFor(runtimeIdentity);
      await send(socket, "load_adapter", { candidate });
      const reviewedArtifact = { draftId: candidate.draftId, sha256: candidate.sha256,
        reviewedToolSha256: candidate.reviewedToolSha256 };
      const request = { binding, name: candidate.requiredToolName, input: portable.input, operationId: "fixture-write",
        reviewedArtifact };
      const result = await send(socket, "run_reviewed_tool", request);
      assert.equal(result.execution.ok, true, JSON.stringify(result));
      assert.equal(result.execution.checks.length, 4);
      assert.ok(result.execution.checks.every(check => check.passed));
      assert.equal(result.execution.adapterSha256, portable.sha256);
      assert.equal(result.execution.reviewedToolSha256, portable.reviewedToolSha256);
      assert.deepEqual((await send(socket, "run_reviewed_tool", request)).execution, result.execution);
      assert.deepEqual(await page.evaluate(portable.readDocument), portable.expectedDocument);
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    } finally {
      await page.close();
    }
  });
  await t.test("generic navigation requires a matching operation ID", async () => {
    const page = await browser.newPage();
    try {
      const { socket } = await start(page);
      const { binding } = await send(socket, "read_binding");
      const operationId = "follow-search-link";
      const navigation = { mode: "exploration", from: { ...binding, operationId }, origin };
      const action = { type: "click", selector: "#search", expectNavigation: true };
      await assert.rejects(send(socket, "interact_browser", {
        action, binding, navigation, operationId: "wrong-operation-id",
      }), /no matching live navigation approval/u);
      assert.equal(page.url(), binding.url);
      const result = await send(socket, "interact_browser", { action, binding, navigation, operationId });
      assert.equal(result.execution.ok, true, JSON.stringify(result));
      assert.ok(result.binding.url.startsWith(origin + fixture.resultsPath));
      assert.equal(result.binding.documentId, binding.documentId);
      assert.equal(result.observation, undefined);
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    } finally {
      await page.close();
    }
  });
  await t.test("an ambiguous action returns exact candidates inside its iframe and open shadow scope", async () => {
    const page = await browser.newPage();
    try {
      const { socket } = await start(page, origin + fixture.landingPath);
      const { binding } = await send(socket, "read_binding");
      const editor = page.frameLocator("#record-frame").locator("#editor-host");
      await editor.evaluate(host => {
        host.shadowRoot.querySelector("form").insertAdjacentHTML("afterend", `
          <main><button aria-label="Open record">Open</button></main>
          <aside><button aria-label="Open record">Open</button></aside>`);
        for (const button of host.shadowRoot.querySelectorAll("main button, aside button")) {
          button.addEventListener("click", () => { button.dataset.clicked = "yes"; });
        }
      });
      const framePath = [{ selector: "#record-frame" }];
      const shadowHosts = ["#editor-host"];
      const dispatch = (selector, operationId) => send(socket, "interact_browser", {
        binding, operationId, action: { type: "click", selector, framePath, shadowHosts },
      });
      const result = await dispatch('button[aria-label="Open record"]', "ambiguous-record");
      assert.equal(result.execution.code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
      assert.equal(result.targetResolution.selectorMatchCount, 2);
      assert.equal(result.targetResolution.candidates.length, 2);
      assert.equal(await editor.locator("button[data-clicked=yes]").count(), 0);
      const intended = result.targetResolution.candidates.find(candidate => candidate.context?.some(item => item.tag === "main"));
      assert.ok(intended, JSON.stringify(result.targetResolution));
      assert.deepEqual(intended.framePath, framePath);
      assert.deepEqual(intended.shadowHosts, shadowHosts);
      const resolved = await dispatch(intended.selector, "selected-record");
      assert.equal(resolved.execution.ok, true);
      assert.equal(resolved.targetResolution, undefined);
      assert.equal(await editor.locator("main button[data-clicked=yes]").count(), 1);
      assert.equal(await editor.locator("aside button[data-clicked=yes]").count(), 0);
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    } finally {
      await page.close();
    }
  });
  assert.deepEqual(forbidden, []);
});
