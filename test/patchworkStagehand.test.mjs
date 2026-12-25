import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { parse } from "acorn";
import { createBrowserSession, reviewedToolSha256 } from "../packages/page-runtime/src/browser-session.js";
import { createHostStageCdpDriver } from "../packages/page-runtime/src/host-stage-cdp.js";
import { sha256 } from "../packages/page-runtime/src/reviewed-tool.js";
import { loadPageTools } from "../apps/browserbase-host/src/pageTools.js";
import { portableReviewedFixture as portable } from "./fixtures/portable-reviewed-artifact.mjs";

const stagehandModule = process.env.WEBGPT_TEST_STAGEHAND_ENTRY;
const executablePath = process.env.WEBGPT_TEST_CHROME_PATH;
const fixture = {
  "/record/start": '<a id="search" href="/record/results">Search</a>',
  "/record/results": '<a id="record" href="/record/editor">Fixture record</a>',
  "/record/editor": '<textarea id="draft"></textarea><p id="submitted">Unsent</p>',
};

const source = `export async function runStage({ page, input, workflow }) {
  if (workflow.stageId === "search") {
    await page.click("search");
    return { ok: true };
  }
  if (workflow.stageId === "choose") {
    return { ok: true, choices: [{ id: "fixture", label: await page.evaluate("record_name") }] };
  }
  if (workflow.stageId === "open") {
    await page.click("record");
    return { ok: true };
  }
  await page.fill("draft", input.message);
  return { ok: true };
}`;

test("an independent Stagehand page executes reviewed stages with local readback", {
  skip: !stagehandModule || !executablePath,
  timeout: 30_000,
}, async t => {
  const server = createServer((req, res) => {
    res.writeHead(Object.hasOwn(fixture, req.url) ? 200 : 404, { "content-type": "text/html" });
    res.end(fixture[req.url] ?? "");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { Stagehand } = await import(pathToFileURL(resolve(stagehandModule)).href);
  const stagehand = new Stagehand({
    env: "LOCAL", disablePino: true, verbose: 0,
    localBrowserLaunchOptions: { executablePath, headless: true, args: ["--disable-background-networking"] },
  });
  t.after(() => stagehand.close());
  await stagehand.init();
  const [page] = stagehand.context.pages();
  assert.ok(page);
  await page.goto(origin + "/record/start");

  const reviewedTool = {
    executionFormat: "host-stage-js-v1",
    name: "fixture_draft", effect: "write", description: "Find a fixture record and prepare an unsent draft.",
    inputSchema: { type: "object", properties: { message: { type: "string" } },
      required: ["message"], additionalProperties: false },
    checks: [],
    workflow: { entry: "search", stages: [
      { id: "search", pathPrefix: "/record/start", effect: "navigate", next: "choose",
        controls: [{ kind: "click", fieldKey: "search", selector: "#search" }],
        checks: [{ kind: "visible", fieldKey: "result", selector: "#record", phase: "after" }] },
      { id: "choose", pathPrefix: "/record/results", effect: "read", pause: true, next: "open",
        checks: [{ kind: "value", fieldKey: "record_name", selector: "#record", equals: "Fixture record" }] },
      { id: "open", pathPrefix: "/record/results", effect: "navigate", next: "edit",
        controls: [{ kind: "click", fieldKey: "record", selector: "#record" }],
        checks: [{ kind: "visible", fieldKey: "editor", selector: "#draft", phase: "after" }] },
      { id: "edit", pathPrefix: "/record/editor", effect: "write", checks: [
        { kind: "empty", fieldKey: "draft", selector: "#draft" },
        { kind: "committed", fieldKey: "draft", selector: "#draft", inputPath: ["message"] },
        { kind: "unchanged", fieldKey: "submitted", selector: "#submitted" },
      ] },
    ] },
  };
  const sourceHash = await sha256(source);
  const contractHash = await reviewedToolSha256(sourceHash, reviewedTool);
  const artifact = {
    draftId: "stagehand-fixture", origin, pathPrefix: "/record", source, sha256: sourceHash,
    allowedEffects: ["write"], requiredToolName: reviewedTool.name, reviewedTool, reviewedToolSha256: contractHash,
    candidateNavigationTransitions: [
      { fromPathPrefix: "/record/start", toPathPrefix: "/record/results" },
      { fromPathPrefix: "/record/results", toPathPrefix: "/record/editor" },
    ],
  };
  const driver = createHostStageCdpDriver({ send: (method, params) => page.sendCDP(method, params), tabId: "stagehand", parse });
  const session = createBrowserSession();
  const authority = { mode: "active", sha256: sourceHash, reviewedToolSha256: contractHash };
  const request = { artifact, driver, authority, operationId: "start", input: { message: "Synthetic draft" } };
  const paused = await session.invokeReviewedTool(request);
  assert.equal(paused.status, "needs_input", JSON.stringify(paused));
  assert.equal(paused.choices[0].label, "Fixture record");
  const resume = { ...request, operationId: "choice", input: { continuationId: paused.continuationId, choiceId: "fixture" } };
  const result = await session.invokeReviewedTool(resume);
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.equal(result.sourceSha256, sourceHash);
  assert.equal(result.reviewedToolSha256, contractHash);
  assert.ok(result.checks.every(check => check.passed));
  assert.deepEqual(await session.invokeReviewedTool(resume), result);
  assert.deepEqual(await page.evaluate(() => [document.querySelector("#draft").value,
    document.querySelector("#submitted").textContent]), ["Synthetic draft", "Unsent"]);

  await t.test("shared portable artifact verifies and only writes once", async () => {
    // Serve the exact same synthetic origin as the other hosts without a DNS or network request.
    const target = await stagehand.context.newPage();
    const cdp = target.getSessionForFrame(target.mainFrameId());
    cdp.on("Fetch.requestPaused", ({ requestId, request }) => cdp.send("Fetch.fulfillRequest", {
      requestId, responseCode: request.url === portable.url ? 200 : 404,
      responseHeaders: [{ name: "Content-Type", value: "text/html" }],
      body: Buffer.from(request.url === portable.url ? portable.body : "").toString("base64"),
    }));
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: new URL(portable.url).origin + "/*" }] });
    await target.goto(portable.url);

    const { runtimeIdentity } = await loadPageTools();
    assert.equal(runtimeIdentity.runtimeDigest, portable.runtimeDigest);
    const artifact = portable.candidateFor(runtimeIdentity);
    const driver = createHostStageCdpDriver({ send: (method, params) => target.sendCDP(method, params),
      tabId: "stagehand-portable", parse });
    const session = createBrowserSession();
    const request = { artifact, driver, input: portable.input, operationId: "fixture-write",
      authority: { mode: "active", sha256: artifact.sha256, reviewedToolSha256: artifact.reviewedToolSha256 } };
    const proof = await session.invokeReviewedTool(request);
    assert.equal(proof.status, "verified", JSON.stringify(proof));
    assert.equal(proof.checks.length, 4);
    assert.ok(proof.checks.every(check => check.passed));
    assert.equal(proof.sourceSha256, portable.sha256);
    assert.equal(proof.reviewedToolSha256, portable.reviewedToolSha256);
    assert.deepEqual(await session.invokeReviewedTool(request), proof);
    assert.deepEqual(await target.evaluate(portable.readDocument), portable.expectedDocument);
  });
});
