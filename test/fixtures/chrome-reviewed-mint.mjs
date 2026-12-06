import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewedFixture } from "./reviewed-browser-session.mjs";
import { stagedReviewedFixture } from "./staged-reviewed-browser-session.mjs";

export const mintFixtureEntryPath = reviewedFixture.path + "/preflight";
export const mintFixtureLookupPath = mintFixtureEntryPath + "/lookup";
export const mintFixtureDiscoveryPath = reviewedFixture.path + "/discovery";

function fixtureBackend() {
  const backend = resolve(process.env.WEBGPT_TEST_BACKEND_ROOT ?? fileURLToPath(new URL(
    "../../../webgpt-backend/web-agent-chrome-extension/BackEnd/planner-server", import.meta.url,
  )));
  const require = createRequire(import.meta.url);
  return file => require(join(backend, "src", file));
}

export async function runReviewedMintFixture({ t, origin, browser, start, call, disableExtraction, setRegistryResolver }) {
  const backend = fixtureBackend();
  const { createConversation } = backend("codexBrowser/conversation.js");
  const { createCodexTrace } = backend("codexBrowser/trace.js");
  const { createCodexRegistry, resolveRegistryAdapters } = backend("codexBrowser/registry.js");
  const { createMintPlanner } = backend("teaching/teachingRuns.js");
  const artifactsRoot = await mkdtemp(join(tmpdir(), "webgpt-chromium-mint-"));
  t.after(() => rm(artifactsRoot, { recursive: true, force: true }));
  const profileId = "chromium-reviewed-mint";
  const registry = createCodexRegistry(artifactsRoot, profileId);
  setRegistryResolver(context =>
    resolveRegistryAdapters(artifactsRoot, profileId, context.runtimeIdentity, context.url, "chrome"));

  const entryUrl = origin + mintFixtureEntryPath;
  const discoveryUrl = origin + mintFixtureDiscoveryPath;
  const detailsUrl = discoveryUrl + "?view=details";
  const updatedGuidanceUrl = discoveryUrl + "?view=details&sort=recent";
  const title = "Verified fixture label";
  const reuseTitle = "Verified in a new chat";
  const sha256 = createHash("sha256").update(reviewedFixture.source).digest("hex");
  const { adapterId, reviewedTool } = reviewedFixture.candidateFor(origin, {});
  const request = {
    goal: "Write the agreed label into the fixture editor.",
    adapterId, sourceName: "fixture.js", workflow: "fixture-editor",
    pathPrefix: reviewedFixture.path,
    requiredCapability: reviewedFixture.capability,
    tools: [{ name: reviewedTool.name, description: reviewedTool.description }],
    allowedEffects: ["write"], reviewedTool,
    acceptance: { input: { fieldValues: { title } } },
  };
  const expected = (text, writes = 1) => ({
    title: text, decoy: "Unchanged decoy", published: "Existing record", writes, submissions: 0,
  });
  let minterStarts = 0;
  let sourceReviews = 0;
  const mintPlanner = createMintPlanner({
    artifactsRoot,
    async reviewDraft(draft) {
      sourceReviews += 1;
      assert.equal(draft.sha256, sha256);
      assert.deepEqual(draft.reviewedTool, reviewedTool);
      return { allowed: true, reviewId: "chromium-fixture-review" };
    },
    async runMinter({ host, reviewedTool: declaration }) {
      minterStarts += 1;
      assert.deepEqual(declaration, reviewedTool);
      const guidance = await host.requestInput("Inspect the nested fixture editor before teaching.");
      assert.match(guidance.hint, /nested fixture editor/u);
      assert.equal(guidance.observation, undefined, "Guidance should reach Pomerado while structured extraction is unavailable.");
      assert.deepEqual(guidance.evidence, {
        version: 1,
        source: "chrome_dom",
        locators: [{ selector: "#title", framePath: reviewedTool.framePath, shadowHosts: ["#fixture-host"],
          tag: "textarea", editable: true, disabled: false }],
      });
      host.sealExploration();
      await host.saveDraft({ source: reviewedFixture.source, entrypoint: "src/fixture.js" });
    },
  });

  async function open(page, ...turns) {
    await page.goto(entryUrl);
    const { message: attached, socket } = await start(page);
    const { runId, runtimeIdentity, tabId, documentId, target } = attached;
    const hostCalls = [];
    let sessionStarts = 0;
    const trace = createCodexTrace({ runId, artifactsRoot });
    const run = createConversation({
      runId, profileId, artifactsRoot, mintPlanner, trace, boundRuntimeIdentity: runtimeIdentity,
      signal: new AbortController().signal,
      original: { tabId, documentId, url: target.url, origin, goal: request.goal },
      emit() {},
      async host(method, params) {
        hostCalls.push({ method, params });
        return call(socket, method, params);
      },
      async projection({ snapshot }) {
        return { observationId: snapshot.binding.observationId, controls: snapshot.state.controls, tools: snapshot.tools };
      },
      async startSession({ handleTool }) {
        sessionStarts += 1;
        return {
          async turn() {
            await turns.shift()({ hostCalls, async use(name, args = {}, success = true) {
              const response = await handleTool(name, args);
              assert.equal(response.success, success, response.contentItems[0].text);
              return JSON.parse(response.contentItems[0].text);
            } });
            return "Fixture complete";
          },
          async close() {},
        };
      },
    });
    try {
      await run.turn(request.goal);
      while (turns.length) await run.turn("Continue in the same fixture chat.");
      assert.equal(sessionStarts, 1);
    } finally {
      await run.close();
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    }
    return attached;
  }

  function navigationAction(observation, selector) {
    const target = observation.controls.find(control => control.selector === selector);
    assert(target && target.enabled !== false, `Missing enabled fixture control ${selector}`);
    return { observationId: observation.observationId, actions: [{ type: "click", targetId: target.id, expectNavigation: true }] };
  }

  const page = await browser.newPage();
  await open(page, async ({ use, hostCalls }) => {
    const { entry } = await use("mint", { action: "prepare" });
    assert.equal(entry.url, entryUrl);
    const missing = await use("mint", { action: "start", request }, false);
    assert.equal(missing.code, "MINT_EVIDENCE_REQUIRED");
    assert(missing.details.missing.some(check => check.fieldKey === "title"));
    const { reviewedTool: _removedDeclaration, ...legacyRequest } = request;
    const legacy = await use("mint", { action: "start", request: legacyRequest }, false);
    assert.equal(legacy.code, "MINT_REVIEWED_TOOL_REQUIRED");
    assert.equal(minterStarts, 0, "Rejected declarations and missing evidence must stop before Pomerado.");
    assert.equal(sourceReviews, 0);

    const initial = await use("observe");
    const guessed = await use("run_actions", {
      observationId: initial.observationId, actions: [{ type: "goto", url: discoveryUrl }],
    }, false);
    assert.equal(guessed.code, "MINT_EXPLORATION_RETURN_DENIED");
    assert.equal(page.url(), entryUrl);
    const outside = await use("run_actions", navigationAction(initial, "#outside-site"));
    assert.equal(outside.receipt.ok, false);
    assert.equal(outside.receipt.results[0].code, "BROWSER_NAVIGATION_CONTROL_RESTRICTED");
    assert.equal(page.url(), entryUrl);

    const observation = await use("observe");
    assert(observation.controls.findIndex(control => control.selector === "#discover-editor") > 500);
    const inspectedLink = await use("inspect_browser", { structured: false, selector: "#discover-editor" });
    assert.equal(inspectedLink.inspection.uniqueSelector, "#discover-editor");
    const enter = navigationAction(observation, "#discover-editor");
    assert.equal(inspectedLink.inspection.elements[0].targetId, enter.actions[0].targetId);

    const detailControl = { type: "click", selector: "#open-live-panel", expectNavigation: true };
    const direct = await use("inspect_browser", { structured: false, selector: detailControl.selector });
    assert.equal(direct.inspection.uniqueSelector, detailControl.selector);
    assert.equal(direct.inspection.elements[0].targetId, undefined);
    const navigated = await use("interact_browser", detailControl);
    assert.equal(navigated.receipt.ok, true);
    assert.equal(navigated.navigated, true);
    assert.equal(page.url(), discoveryUrl);
    const stale = await use("run_actions", enter, false);
    assert.equal(stale.code, "ACTION_OBSERVATION_STALE");

    const beforeHistory = await use("inspect_browser", { structured: false, selector: "#review-details" });
    assert.notEqual(beforeHistory.inspection.binding.documentId, entry.documentId);
    const afterDiscovery = await use("observe");
    assert.notEqual(afterDiscovery.observationId, observation.observationId);
    const history = await use("run_actions", navigationAction(afterDiscovery, "#review-details"));
    assert.equal(history.receipt.ok, true);
    assert.equal(page.url(), detailsUrl);
    assert.notEqual(history.observation.observationId, afterDiscovery.observationId);

    for (const check of reviewedTool.checks) {
      const framePath = check.framePath ?? reviewedTool.framePath;
      const inspection = await use("inspect_browser", { structured: false, selector: check.selector,
        framePath, ...(check.shadowHosts && { shadowHosts: check.shadowHosts }) });
      assert.equal(inspection.inspection.binding.url, detailsUrl);
      assert.equal(inspection.inspection.binding.documentId, beforeHistory.inspection.binding.documentId);
      assert.equal(inspection.inspection.uniqueSelector, check.selector);
      if (framePath.length) assert(inspection.inspection.scopeBinding?.loaderId);
    }

    const returned = await use("run_actions", {
      observationId: history.observation.observationId, actions: [{ type: "goto", url: entryUrl }],
    });
    assert.equal(page.url(), entryUrl);
    assert.notEqual(returned.observation.observationId, history.observation.observationId);
    const paused = await use("mint", { action: "start", request });
    assert.equal(paused.outcome, "needs_guidance");
    assert.equal(minterStarts, 1);

    // The page rewrites its URL after the guidance navigation receipt is already settled.
    await use("interact_browser", detailControl);
    assert.equal(page.url(), discoveryUrl);
    const previousGuidanceAction = navigationAction(await use("observe"), "#review-details");
    const beforeRewrite = await use("inspect_browser", { structured: false, selector: "#review-details" });
    assert.equal(beforeRewrite.inspection.uniqueSelector, "#review-details");
    assert.equal(beforeRewrite.inspection.binding.url, discoveryUrl);
    assert.equal(await page.evaluate(url => {
      history.replaceState({}, "", url);
      return location.href;
    }, updatedGuidanceUrl), updatedGuidanceUrl);

    let awaitingEntry;
    const restoreExtraction = await disableExtraction();
    try {
      const verified = await use("inspect_browser", { structured: false, selector: "#title",
        framePath: reviewedTool.framePath, shadowHosts: ["#fixture-host"] });
      assert.equal(verified.inspection.uniqueSelector, "#title", JSON.stringify(verified.inspection));
      assert.equal(verified.inspection.binding.url, updatedGuidanceUrl);
      assert.equal(verified.inspection.binding.documentId, beforeRewrite.inspection.binding.documentId);
      assert.ok(verified.inspection.scopeBinding.loaderId);
      const staleGuidanceAction = await use("run_actions", previousGuidanceAction, false);
      assert.equal(staleGuidanceAction.code, "ACTION_OBSERVATION_STALE");
      awaitingEntry = await use("mint", {
        action: "continue", checkpointId: paused.checkpoint.id, feedback: "Confirmed the nested fixture editor and surrounding state.",
      });
    } finally {
      await restoreExtraction();
    }
    assert.equal(awaitingEntry.outcome, "needs_guidance");
    assert.notEqual(awaitingEntry.checkpoint.id, paused.checkpoint.id);
    assert.match(awaitingEntry.checkpoint.question, /recorded workflow entry page/u);
    const atDetails = await use("observe");
    const denied = await use("run_actions", {
      observationId: atDetails.observationId, actions: [{ type: "goto", url: origin + "/fixture/unvisited" }],
    }, false);
    assert.equal(denied.code, "TEACHING_RETURN_NOT_APPROVED");
    assert.equal(page.url(), updatedGuidanceUrl);
    await use("run_actions", { observationId: atDetails.observationId, actions: [{ type: "goto", url: entryUrl }] });
    assert.equal(page.url(), entryUrl);

    const preview = await use("mint", {
      action: "continue", checkpointId: awaitingEntry.checkpoint.id, feedback: "Returned to the recorded entry after inspecting the editor.",
    });
    assert.equal(preview.checkpoint.reason, "candidate_passed", JSON.stringify(preview));
    const activated = await use("mint", { action: "accept", checkpointId: preview.checkpoint.id });
    assert.equal(activated.activated, true);
    assert.equal(activated.sha256, sha256);
    assert.equal(sourceReviews, 1);
    assert.deepEqual(await reviewedFixture.inspect(page), expected(title));
    const typedNavigation = hostCalls.filter(({ method, params }) => ["interact_browser", "run_actions"].includes(method) && params.navigation);
    assert.deepEqual(typedNavigation.map(({ params }) => params.navigation.mode ?? "reviewed"),
      ["exploration", "exploration", "exploration", "reviewed", "exploration", "reviewed"]);
    assert(typedNavigation.every(({ params }) => params.teaching === true));
    assert.equal(typedNavigation.filter(({ method }) => method === "interact_browser").length, 2);
  }, async ({ use }) => {
    const { tools } = await use("list_site_tools");
    assert.deepEqual(tools.map(tool => tool.name), [reviewedTool.name]);
  });

  const fresh = await browser.newPage();
  const attached = await open(fresh, async ({ use, hostCalls }) => {
    const { tools } = await use("list_site_tools");
    assert.deepEqual(tools.map(tool => tool.name), [reviewedTool.name]);
    const result = await use("run_actions", { actions: [{ type: reviewedTool.name, fieldValues: { title: reuseTitle } }] });
    assert.equal(result.receipt.ok, true);
    assert.equal(result.receipt.sha256, sha256);
    assert.deepEqual(await reviewedFixture.inspect(fresh), expected(reuseTitle));
    assert(!hostCalls.some(({ method }) => method === "observe"), "Reviewed reuse must work without a prior observation.");
  });
  assert.equal(registry.active(attached.runtimeIdentity, entryUrl)[0].sha256, sha256);
  assert.equal(attached.preparedAdapters[0].sha256, sha256);
}

export async function runStagedReviewedMintFixture({ t, origin, browser, start, call, setRegistryResolver }) {
  const fixture = stagedReviewedFixture;
  const backend = fixtureBackend();
  const { createConversation } = backend("codexBrowser/conversation.js");
  const { createCodexTrace } = backend("codexBrowser/trace.js");
  const { resolveRegistryAdapters } = backend("codexBrowser/registry.js");
  const { createMintPlanner } = backend("teaching/teachingRuns.js");
  const artifactsRoot = await mkdtemp(join(tmpdir(), "webgpt-chromium-staged-mint-"));
  t.after(() => rm(artifactsRoot, { recursive: true, force: true }));
  const profileId = "chromium-staged-reviewed-mint";
  setRegistryResolver(context =>
    resolveRegistryAdapters(artifactsRoot, profileId, context.runtimeIdentity, context.url, "chrome"));
  const entryUrl = origin + fixture.path;
  const acceptance = fixture.acceptance("Preview title");
  const { adapterId, sha256 } = fixture.candidateFor(origin, {});
  const request = {
    goal: "Find a record, ask which to edit if needed, and write the requested title without publishing.",
    adapterId, sourceName: "staged-fixture.js", workflow: "catalog-record",
    pathPrefix: fixture.scopePath, requiredCapability: fixture.capability,
    tools: [{ name: fixture.toolName, description: fixture.reviewedTool.description }],
    allowedEffects: ["read", "write"], reviewedTool: fixture.reviewedTool,
    candidateNavigationTransitions: fixture.navigationTransitions,
    acceptance: { input: acceptance.input, choiceIds: acceptance.choiceIds },
  };
  let reviews = 0;
  const mintPlanner = createMintPlanner({
    artifactsRoot,
    async reviewDraft(draft) {
      reviews += 1;
      assert.equal(draft.sha256, sha256);
      assert.deepEqual(draft.reviewedTool, fixture.reviewedTool);
      return { allowed: true, reviewId: "staged-fixture-source-review" };
    },
    async runMinter({ host, reviewedTool }) {
      assert.deepEqual(reviewedTool, fixture.reviewedTool);
      host.sealExploration();
      return host.saveDraft({ source: fixture.source, entrypoint: "src/staged-fixture.js" });
    },
  });

  async function open(page, ...turns) {
    await page.goto(entryUrl);
    const { message: attached, socket } = await start(page);
    const { runId, runtimeIdentity, tabId, documentId, target } = attached;
    const preparedAdapters = resolveRegistryAdapters(artifactsRoot, profileId, runtimeIdentity, target.url, "chrome");
    assert.deepEqual(attached.preparedAdapters?.map(adapter => adapter.sha256) ?? [], preparedAdapters.map(adapter => adapter.sha256));
    const trace = createCodexTrace({ runId, artifactsRoot });
    const run = createConversation({
      runId, profileId, artifactsRoot, mintPlanner, trace, boundRuntimeIdentity: runtimeIdentity, preparedAdapters,
      signal: new AbortController().signal, original: { tabId, documentId, url: target.url, origin, goal: request.goal },
      emit() {},
      host: (method, params) => call(socket, method, params),
      async projection({ snapshot }) { return { observationId: snapshot.binding.observationId }; },
      async startSession({ handleTool }) {
        return {
          async turn() {
            await turns.shift()(async (name, args, success = true) => {
              const response = await handleTool(name, args);
              assert.equal(response.success, success, response.contentItems[0].text);
              return JSON.parse(response.contentItems[0].text);
            });
          },
          async close() {},
        };
      },
    });
    try {
      while (turns.length) await run.turn(request.goal);
    } finally {
      await run.close();
      socket.send(JSON.stringify({ type: "run", status: "completed" }));
    }
    return attached;
  }

  const previewPage = await browser.newPage();
  await open(previewPage, async use => {
    await use("mint", { action: "prepare" });
    const inspect = check => use("inspect_browser", { structured: false, selector: check.selector,
      framePath: check.framePath, shadowHosts: check.shadowHosts });
    for (const check of acceptance.checks.filter(check => ["set_query", "search"].includes(check.stageId) && check.phase !== "after")) {
      await inspect(check);
    }
    await use("interact_browser", { type: "click", selector: "#search", expectNavigation: true });
    await inspect({ selector: "#matches" });
    await inspect({ selector: "#matches a" });
    await use("interact_browser", { type: "click", selector: "#matches a[data-record='alpha']", expectNavigation: true });
    for (const check of acceptance.checks.filter(check => check.stageId === "edit" || check.fieldKey === "record_frame")) {
      await inspect(check);
    }
    const observed = await use("observe", {});
    await use("run_actions", { observationId: observed.observationId, actions: [{ type: "goto", url: entryUrl }] });
    const preview = await use("mint", { action: "start", request });
    assert.equal(preview.checkpoint?.reason, "candidate_passed", JSON.stringify(preview));
    const activated = await use("mint", { action: "accept", checkpointId: preview.checkpoint.id });
    assert.equal(activated.activated, true, JSON.stringify(activated));
    assert.equal(activated.sha256, sha256);
    assert.deepEqual(await fixture.inspect(previewPage), {
      record: "alpha", text: "Preview title", writes: 1, submissions: 0, history: "Published title", decoy: "Untouched",
    });
    const before = new Set(browser.pages());
    const fresh = await use("verify_adapter", { action: "start" });
    assert.equal(fresh.status, "started", JSON.stringify(fresh));
    const verified = await use("run_actions", { actions: [{ type: fixture.toolName, ...fresh.input }] });
    assert.equal(verified.receipt.ok, true, JSON.stringify(verified));
    const published = await use("verify_adapter", { action: "finish" });
    assert.equal(published.activated, true, JSON.stringify(published));
    assert.equal(published.sha256, sha256);
    const freshPage = browser.pages().find(page => !before.has(page));
    assert.ok(freshPage, "Chrome should verify in a fresh tab.");
    assert.deepEqual(await fixture.inspect(freshPage), await fixture.inspect(previewPage));
  });
  assert.equal(reviews, 1);

  const reusePage = await browser.newPage();
  await reusePage.addInitScript(() => { window.fixtureHoldEditor = true; });
  let continuationId;
  const reused = await open(reusePage, async use => {
    const catalog = await use("list_site_tools", {});
    assert.deepEqual(catalog.tools.map(tool => tool.name), [fixture.toolName]);
    const paused = await use("run_actions", { actions: [{ type: fixture.toolName, ...fixture.input("Reuse title") }] });
    assert.equal(paused.status, "needs_input", JSON.stringify(paused));
    assert.deepEqual(paused.choices.map(choice => choice.id), fixture.choiceIds);
    assert.equal(new URL(reusePage.url()).pathname, fixture.resultsPath);
    continuationId = paused.continuationId;
  }, async use => {
    const actions = [{ type: fixture.toolName, continuationId, choiceId: "beta" }];
    const stopped = await use("run_actions", { actions });
    assert.equal(stopped.status, "needs_recovery", JSON.stringify(stopped));
    assert.equal(stopped.failedStage, "edit");
    assert.equal((await fixture.inspect(reusePage)).writes, 0);
    const blocker = await use("inspect_browser", { structured: false, selector: "#dismiss", framePath: [{ selector: "#record-frame" }] });
    assert.equal(blocker.inspection.uniqueSelector, "#dismiss");
    const dismissed = await use("interact_browser", { type: "click", selector: "#dismiss", framePath: [{ selector: "#record-frame" }] });
    assert.equal(dismissed.receipt.ok, true, JSON.stringify(dismissed));
    const resume = { actions: [{ type: fixture.toolName, continuationId: stopped.continuationId }] };
    const resumed = await use("run_actions", resume);
    assert.equal(resumed.receipt.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.receipt.sha256, sha256);
    const duplicate = await use("run_actions", resume, false);
    assert.match(duplicate.error, /continuation/i);
    assert.deepEqual(await fixture.inspect(reusePage), {
      record: "beta", text: "Reuse title", writes: 1, submissions: 0, history: "Published title", decoy: "Untouched",
    });
  });
  assert.equal(reused.preparedAdapters[0].sha256, sha256);
  const { reviewedWorkflowRevision: _workflow, ...olderHost } = reused.runtimeIdentity;
  assert.deepEqual(resolveRegistryAdapters(artifactsRoot, profileId, olderHost, entryUrl, "chrome"), []);
}
