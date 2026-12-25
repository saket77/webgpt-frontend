import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  BROWSER_SESSION_REVISION, createBrowserSession, reviewedToolSha256, validateReviewedTool,
} from "../src/browser-session.js";

async function fixture() {
  const session = createBrowserSession();
  const source = "/* reviewed fixture */";
  const sha256 = createHash("sha256").update(source).digest("hex");
  const framePath = [{ selector: "#frame" }];
  const meta = { selector: "#input", shadowHosts: ["#host"], fieldKey: "record", framePath };
  const reviewedTool = {
    name: "fixture_fill", description: "Fill the fixture record", effect: "write", framePath,
    inputSchema: {
      type: "object", properties: { value: { type: "string", minLength: 1 } },
      required: ["value"], additionalProperties: false,
    },
    checks: [
      { kind: "value", fieldKey: "identity", selector: "#identity", phase: "both", equals: "Approved target" },
      { kind: "empty", ...meta },
      { kind: "committed", ...meta, inputPath: ["value"] },
      { kind: "unchanged", selector: "#published", fieldKey: "baseline", framePath: [] },
    ],
  };
  const origin = "https://fixture.test";
  const url = origin + "/editor";
  const artifact = {
    origin, pathPrefix: "/", source, sha256, reviewedTool, requiredToolName: reviewedTool.name,
    allowedEffects: ["write"], reviewedToolSha256: await reviewedToolSha256(sha256, reviewedTool),
  };
  const state = {
    root: { tabId: 7, documentId: "one", url },
    loaderId: "frame-one", record: "", baseline: "published", identity: "Approved target", writes: 0, dispatches: 0,
  };
  const driver = {
    async readBinding() { return { ...state.root }; },
    async resolveFrame(path, realm) {
      return {
        ...state.root, frameId: path.length ? "child" : "root", loaderId: path.length ? state.loaderId : state.root.documentId,
        contextId: realm === "execution" ? 12 : 24, rootUrl: state.root.url, url: path.length ? origin + "/frame" : state.root.url,
      };
    },
    async readCheck(_frame, check) {
      if (state.writes && state.failedRead) throw new Error("Witness unavailable");
      const value = check.fieldKey === "identity" ? state.identity : check.kind === "unchanged" ? state.baseline : state.record;
      return { present: true, value };
    },
    async invoke(_frame, { input }) {
      state.dispatches += 1;
      state.writes += 1;
      state.record = input.value;
      if (state.loseReceipt) throw new Error("Execution context disconnected");
      return { ok: true, writes: ["record"], attempts: 0 };
    },
  };
  const request = {
    artifact, driver, operationId: "operation-a", input: { value: "exact input" },
    authority: { mode: "active", sha256, reviewedToolSha256: artifact.reviewedToolSha256 },
  };
  return { state, session, artifact, request, driver };
}

test("reviewed tools verify independently of extraction and retain proof when projection fails", async () => {
  const { session, request, driver, state } = await fixture();
  driver.project = async () => { throw new Error("Projection unavailable"); };
  const receipt = await session.invokeReviewedTool(request);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.browserSessionRevision, BROWSER_SESSION_REVISION);
  assert.deepEqual(receipt.checks.map(check => check.passed), [true, true, true, true]);
  assert.equal(receipt.postObservationUnavailable, true);
  assert.deepEqual(await session.invokeReviewedTool(request), receipt);
  assert.equal((await session.recheck(request.operationId)).ok, true);
  state.record = "changed";
  assert.equal((await session.recheck(request.operationId)).ok, false);
  assert.equal(state.writes, 1);
});

test("source, review metadata, exact preview input and current document are checked before dispatch", async () => {
  const { session, artifact, request, state } = await fixture();
  const wrongSource = { ...artifact, source: "alternate" };
  assert.equal((await session.invokeReviewedTool({ ...request, artifact: wrongSource })).code, "REVIEWED_TOOL_HASH_MISMATCH");
  const wrongTool = { ...artifact, reviewedTool: { ...artifact.reviewedTool, description: "different reviewed metadata" } };
  assert.equal((await session.invokeReviewedTool({ ...request, artifact: wrongTool })).code, "REVIEWED_TOOL_HASH_MISMATCH");
  const wrongInput = { ...request.authority, mode: "preview", input: { value: "different" } };
  assert.equal((await session.invokeReviewedTool({ ...request, authority: wrongInput })).code, "REVIEWED_TOOL_AUTHORITY_INVALID");
  assert.equal((await session.invokeReviewedTool({ ...request, input: { value: "ok", extra: true } })).code, "REVIEWED_TOOL_AUTHORITY_INVALID");
  const expectedBinding = { ...state.root, documentId: "old" };
  assert.equal((await session.invokeReviewedTool({ ...request, expectedBinding })).code, "BROWSER_DOCUMENT_STALE");
  state.identity = "Wrong target";
  assert.equal((await session.invokeReviewedTool(request)).code, "REVIEWED_TOOL_PRECONDITION_FAILED");
  state.identity = "Approved target";
  state.record = "existing";
  assert.equal((await session.invokeReviewedTool(request)).code, "FIELD_NOT_EMPTY");
  assert.equal(state.dispatches, 0);
});

test("a lost receipt with unavailable readback pauses both new requests and retries", async () => {
  const { session, request, state } = await fixture();
  state.loseReceipt = true;
  state.failedRead = true;
  assert.equal((await session.invokeReviewedTool(request)).status, "uncertain");
  assert.equal((await session.invokeReviewedTool({ ...request, operationId: "operation-b" })).code, "BROWSER_WRITE_UNCERTAIN");
  assert.equal((await session.invokeReviewedTool(request)).status, "uncertain");
  assert.equal(state.writes, 1);
  state.failedRead = false;
  assert.equal((await session.recover(request.operationId)).ok, true);
  assert.equal((await session.invokeReviewedTool(request)).ok, true);
  assert.equal(state.writes, 1);
});

test("iframe replacement before dispatch and history changes invalidate stale work", async () => {
  const { session, request, driver, state } = await fixture();
  session.rememberObservation({ ...state.root, observationId: "old" });
  session.invalidate({ type: "history" });
  assert.throws(() => session.assertObservation("old"), { code: "BROWSER_OBSERVATION_STALE" });
  const readCheck = driver.readCheck;
  driver.readCheck = async (...args) => {
    state.loaderId = "replacement";
    return readCheck(...args);
  };
  assert.equal((await session.invokeReviewedTool(request)).code, "FRAME_DOCUMENT_STALE");
  assert.equal(state.writes, 0);
});

test("a navigation lease is registered before dispatch and the live landing is confirmed", async () => {
  const { session, driver, state, request, artifact } = await fixture();
  const reviewedTool = {
    ...artifact.reviewedTool, effect: "navigate", framePath: [],
    checks: [{ kind: "visible", fieldKey: "landing", selector: "#ready" }],
  };
  artifact.reviewedTool = reviewedTool;
  artifact.allowedEffects = ["write"];
  artifact.reviewedToolSha256 = await reviewedToolSha256(artifact.sha256, reviewedTool);
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;
  const fromPathPrefix = "/editor";
  const toPathPrefix = "/next";
  let lease = false;
  driver.navigate = async (_navigation, binding, dispatch) => {
    lease = true;
    const result = await dispatch(true);
    return { result, navigation: { from: binding, to: { ...state.root } } };
  };
  driver.invoke = async (_frame, { navigating }) => {
    assert.equal(lease && navigating, true);
    state.root.documentId = "next-document";
    state.root.url = artifact.origin + toPathPrefix;
    session.invalidate({ type: "document" });
    return { ok: true, dispatched: true };
  };
  artifact.candidateNavigationTransitions = [{ fromPathPrefix, toPathPrefix }];
  const navigation = { origin: artifact.origin, transitions: artifact.candidateNavigationTransitions };
  assert.equal((await session.invokeReviewedTool({ ...request, navigation })).ok, true);
  assert.equal(session.lookup(request.operationId).browserBinding.documentId, "next-document");
});

async function stagedFixture() {
  const { session, driver, state, request, artifact } = await fixture();
  const framePath = [{ selector: "#frame" }];
  const field = { fieldKey: "record", selector: "#input", shadowHosts: ["#host"] };
  const selection = { fieldKey: "identity", kind: "value", selector: "#identity", framePath: [],
    inputPath: ["$workflow", "choice", "id"] };
  const readResults = { kind: "visible", fieldKey: "results", selector: "#results" };
  const reviewedTool = {
    ...artifact.reviewedTool, framePath: undefined, checks: [],
    workflow: { entry: "find", stages: [
      { id: "find", pathPrefix: "/editor", effect: "navigate", next: "choose", checks: [readResults],
        controls: [{ fieldKey: "go", selector: "#go", kind: "click" }] },
      { id: "choose", pathPrefix: "/results", effect: "read", checks: [readResults], pause: true, next: "open" },
      { id: "open", pathPrefix: "/results", effect: "navigate", next: "prepare", checks: [selection],
        controls: [{ fieldKey: "chosenLink", selector: ".record", kind: "click", inputPath: ["$workflow", "choice", "url"] }] },
      { id: "prepare", pathPrefix: "/record", effect: "write", next: "fill",
        controls: [{ fieldKey: "openEditor", selector: "#open", kind: "click" }],
        checks: [{ kind: "visible", fieldKey: "editor-ready", selector: "#editor" }] },
      { id: "fill", pathPrefix: "/record", effect: "write", framePath, checks: [
        { ...selection, phase: "both" }, { kind: "empty", ...field },
        { kind: "committed", ...field, inputPath: ["value"] },
        { kind: "unchanged", fieldKey: "baseline", selector: "#published", framePath: [] },
      ] },
    ] },
  };
  Object.assign(artifact, {
    reviewedTool, reviewedToolSha256: await reviewedToolSha256(artifact.sha256, reviewedTool),
    candidateNavigationTransitions: [{ fromPathPrefix: "/editor", toPathPrefix: "/results" },
      { fromPathPrefix: "/results", toPathPrefix: "/record" },
      { fromPathPrefix: "/results", toPathPrefix: "/outside" }],
  });
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;
  const choices = [
    { id: "first", label: "First fixture record", url: artifact.origin + "/record/first" },
    { id: "second", label: "Second fixture record", description: "Secondary result", url: artifact.origin + "/record/second" },
  ];
  const calls = [];
  const navigations = [];
  driver.navigate = async (policy, from, dispatch) => {
    navigations.push(policy.transitions);
    const result = await dispatch(true);
    // Chrome receives the tab from the established binding, not its event payload.
    const { documentId, url } = state.root;
    return { result, navigation: { from, to: { documentId, url } } };
  };
  driver.readCheck = async (_frame, check) => {
    if (state.editorOpen && check.fieldKey === "editor-ready" && state.editorReadUnavailable) {
      throw new Error("Editor witness unavailable");
    }
    if (check.fieldKey === "record" && state.recordUnavailable) return { present: false };
    if (check.kind === "visible") return { present: check.fieldKey === "results" || state.editorOpen };
    if (state.writes && state.failedRead) throw new Error("Witness unavailable");
    const value = check.fieldKey === "identity" ? state.identity : check.kind === "unchanged" ? state.baseline : state.record;
    return { present: true, value };
  };
  driver.invoke = async (frame, { input, tool, workflow, navigating }) => {
    calls.push(workflow.stageId);
    assert.deepEqual(input, request.input);
    if (workflow.stageId === "find") {
      assert.equal(navigating, true);
      state.root = { ...state.root, documentId: "results-document", url: artifact.origin + "/results" };
      return { ok: true, dispatched: true, data: { query: input.value } };
    }
    assert.deepEqual(workflow.data, { query: input.value });
    if (workflow.stageId === "choose") return { ok: true, choices };
    assert.equal(workflow.choice.id, "second");
    if (workflow.stageId === "open") {
      assert.equal(navigating, true);
      assert.equal(tool.controls[0].equals, choices[1].url);
      state.root = { ...state.root, documentId: "record-document", url: workflow.choice.url };
      state.identity = workflow.choice.id;
      return { ok: true, dispatched: true };
    }
    if (workflow.stageId === "prepare") {
      state.editorOpen = true;
      return { ok: true, dispatched: true };
    }
    assert.equal(workflow.stageId, "fill");
    assert.equal(frame.frameId, "child");
    state.record = input.value;
    state.writes += 1;
    if (state.loseReceipt) throw new Error("Lost the final stage receipt");
    return { ok: true, writes: ["record"], attempts: 0 };
  };
  return { session, driver, request, artifact, state, calls, navigations, choices };
}

test("one reviewed tool navigates, pauses, resumes in a frame and cannot write twice", async () => {
  const { session, request, artifact, state, calls, navigations, choices } = await stagedFixture();
  const paused = await session.invokeReviewedTool(request);
  assert.equal(paused.status, "needs_input");
  assert.equal(paused.ok, true);
  assert.deepEqual(paused.choices, choices);
  assert.deepEqual(calls, ["find", "choose"]);
  assert.equal(state.writes, 0);
  assert.deepEqual(paused.workflow.stages[0].navigation, {
    from: { tabId: 7, documentId: "one", url: artifact.origin + "/editor" },
    to: { tabId: 7, documentId: "results-document", url: artifact.origin + "/results" },
  });
  assert.equal(await session.recheck(request.operationId), undefined);
  const input = { continuationId: paused.continuationId, choiceId: "second" };
  const resumed = { ...request, input, operationId: "resume" };
  assert.equal((await session.invokeReviewedTool({ ...resumed, input: { ...input, choiceId: "stranger" } })).code,
    "REVIEWED_WORKFLOW_CHOICE_INVALID");
  const result = await session.invokeReviewedTool(resumed);
  assert.equal(result.status, "verified");
  assert.equal(result.workflow.startIndex, 2);
  assert.equal(result.navigation, undefined);
  assert.deepEqual(result.workflow.stages.map(stage => stage.id), ["find", "choose", "open", "prepare", "fill"]);
  assert.deepEqual(result.workflow.stages[2].binding, state.root);
  assert.equal(result.checks.length, 8);
  assert.ok(result.checks.every(check => check.passed && check.stageId));
  assert.equal(state.writes, 1);
  assert.deepEqual(navigations, [[artifact.candidateNavigationTransitions[0]], [artifact.candidateNavigationTransitions[1]]]);
  assert.deepEqual(await session.invokeReviewedTool(resumed), result);
  const duplicate = await session.invokeReviewedTool({ ...resumed, operationId: "another-resume" });
  assert.equal(duplicate.status, "verified");
  assert.equal(duplicate.workflow.startIndex, duplicate.workflow.stages.length);
  assert.equal(state.writes, 1);
  assert.equal((await session.recheck("resume")).ok, true);
  state.record = "Replaced";
  assert.equal((await session.recheck("resume")).ok, false);
});

test("a continuation rejects a replaced document instead of running later stages", async () => {
  const { session, request, state, calls } = await stagedFixture();
  const paused = await session.invokeReviewedTool(request);
  state.root = { ...state.root, documentId: "replacement" };
  assert.equal((await session.invokeReviewedTool({ ...request, operationId: "resume", input: {
    continuationId: paused.continuationId, choiceId: "second",
  } })).code, "REVIEWED_WORKFLOW_CONTINUATION_STALE");
  assert.deepEqual(calls, ["find", "choose"]);
  assert.equal(state.writes, 0);
});

test("an active preflight stop resumes only the blocked stage after Codex repairs live state", async () => {
  const { session, request, state, calls } = await stagedFixture();
  const choice = await session.invokeReviewedTool(request);
  assert.equal((await session.invokeReviewedTool({ ...request, operationId: "no-choice", input: {
    continuationId: choice.continuationId,
  } })).code, "REVIEWED_WORKFLOW_CHOICE_INVALID");
  state.recordUnavailable = true;
  const stopped = await session.invokeReviewedTool({ ...request, operationId: "selected", input: {
    continuationId: choice.continuationId, choiceId: "second",
  } });
  assert.equal(stopped.status, "needs_recovery");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.failedStage, "fill");
  assert.equal(stopped.code, "FIELD_NOT_VISIBLE");
  assert.deepEqual(stopped.workflow.stages.map(stage => stage.id), ["find", "choose", "open", "prepare"]);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
  assert.equal(state.writes, 0);
  const input = { continuationId: stopped.continuationId };
  const retry = { ...request, operationId: "recover-stage", input };
  assert.equal((await session.invokeReviewedTool({ ...retry, input: { ...input, choiceId: "second" } })).code,
    "REVIEWED_WORKFLOW_CHOICE_INVALID");
  state.recordUnavailable = false;
  const complete = await session.invokeReviewedTool(retry);
  assert.equal(complete.status, "verified");
  assert.equal(complete.workflow.startIndex, 4);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(state.writes, 1);
  assert.equal((await session.invokeReviewedTool({ ...retry, operationId: "duplicate-stage-resume" })).ok, true);
  assert.equal(state.writes, 1);
});

test("opening a closed composer verifies the recipient before a guarded draft can dispatch", async () => {
  const { session, driver, request, artifact, state, calls, navigations } = await stagedFixture();
  const { reviewedTool } = artifact;
  const prepare = reviewedTool.workflow.stages.find(stage => stage.id === "prepare");
  const fill = reviewedTool.workflow.stages.find(stage => stage.id === "fill");
  prepare.checks.push({ ...fill.checks.find(check => check.fieldKey === "identity"), phase: "after" });
  artifact.reviewedToolSha256 = await reviewedToolSha256(artifact.sha256, reviewedTool);
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;

  const readCheck = driver.readCheck;
  driver.readCheck = async (frame, check) => {
    if (check.fieldKey === "record") {
      assert.equal(state.editorOpen, true, "Read the draft only after opening its composer");
    }
    return readCheck(frame, check);
  };
  const invoke = driver.invoke;
  driver.invoke = async (frame, args) => {
    if (args.workflow.stageId !== "prepare") return invoke(frame, args);
    assert.equal(Boolean(state.editorOpen), false);
    const result = await invoke(frame, args);
    state.record = "An existing draft became visible";
    return result;
  };

  const choice = await session.invokeReviewedTool(request);
  const stopped = await session.invokeReviewedTool({ ...request, operationId: "open-composer", input: {
    continuationId: choice.continuationId, choiceId: "second",
  } });
  assert.equal(stopped.status, "needs_recovery");
  assert.equal(stopped.failedStage, "fill");
  assert.equal(stopped.code, "FIELD_NOT_EMPTY");
  assert.deepEqual(stopped.workflow.stages.at(-1).checks, [
    { kind: "visible", fieldKey: "editor-ready", passed: true, stageId: "prepare" },
    { kind: "value", fieldKey: "identity", passed: true, stageId: "prepare" },
  ]);
  assert.equal(state.writes, 0);

  // Model-side interaction can change the draft in the same document while
  // retaining the reviewed workflow's continuation and verified prefix.
  await session.run(() => {
    session.invalidate();
    state.record = "";
  });
  const complete = await session.invokeReviewedTool({ ...request, operationId: "write-draft", input: {
    continuationId: stopped.continuationId,
  } });
  assert.equal(complete.status, "verified");
  assert.equal(complete.workflow.startIndex, 4);
  assert.deepEqual(complete.workflow.stages.slice(0, 4), stopped.workflow.stages);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(navigations.length, 2);
  assert.equal(state.writes, 1);
  assert.equal(state.record, request.input.value);
  assert.equal(state.baseline, "published");
});

test("a reviewed alternate stage binds the exact record URL and verifies only its executed suffix", async () => {
  const { session, driver, request, artifact, state, calls, navigations } = await stagedFixture();
  const { reviewedTool } = artifact;
  const prepare = reviewedTool.workflow.stages.find(stage => stage.id === "prepare");
  const fill = reviewedTool.workflow.stages.find(stage => stage.id === "fill");
  prepare.entryUrlInputPath = ["recordUrl"];
  fill.checks.find(check => check.fieldKey === "identity").inputPath = ["recipient"];
  const recordUrl = artifact.origin + "/record/second/";
  for (const key of ["recordUrl", "recipient"]) reviewedTool.inputSchema.properties[key] = { type: "string" };
  request.input = { ...request.input, recordUrl, recipient: "second" };
  artifact.reviewedToolSha256 = await reviewedToolSha256(artifact.sha256, reviewedTool);
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;
  request.startStage = "prepare";
  driver.invoke = async (_frame, { workflow }) => {
    calls.push(workflow.stageId);
    if (workflow.stageId === "prepare") state.editorOpen = true;
    else {
      assert.equal(state.editorOpen, true);
      state.record = request.input.value;
      state.writes += 1;
    }
    return { ok: true, dispatched: true };
  };
  state.root = { ...state.root, documentId: "record", url: artifact.origin + "/record/first" };
  const wrong = await session.invokeReviewedTool(request);
  assert.equal(wrong.code, "REVIEWED_WORKFLOW_ENTRY_MISMATCH");
  assert.deepEqual(calls, []);

  state.root.url = recordUrl.slice(0, -1);
  state.identity = "second";
  const unapproved = await session.invokeReviewedTool({ ...request, startStage: "fill", operationId: "unapproved" });
  assert.equal(unapproved.code, "REVIEWED_WORKFLOW_ENTRY_DENIED");

  const result = await session.invokeReviewedTool({ ...request, operationId: "profile-start" });
  assert.equal(result.status, "verified");
  assert.equal(result.workflow.entryStage, "prepare");
  assert.deepEqual(result.workflow.stages.map(stage => stage.id), ["prepare", "fill"]);
  assert.deepEqual(calls, ["prepare", "fill"]);
  assert.deepEqual(navigations, []);
  assert.equal(state.writes, 1);
});

async function scopedStageFixture() {
  const fixture = await stagedFixture();
  const { driver, artifact, state, request } = fixture;
  const { reviewedTool } = artifact;
  reviewedTool.executionFormat = "host-stage-js-v1";
  const opener = reviewedTool.workflow.stages.find(stage => stage.id === "prepare");
  const writer = reviewedTool.workflow.stages.find(stage => stage.id === "fill");
  opener.framePath = writer.framePath;
  opener.openScope = { selector: ".dialog", shadowHosts: ["#shell"] };
  opener.checks.push({ kind: "value", fieldKey: "identity", selector: "#identity",
    inputPath: ["$workflow", "choice", "id"] });
  writer.useScope = true;
  writer.checks = writer.checks.map(({ framePath, shadowHosts, ...check }) => check);
  artifact.reviewedToolSha256 = await reviewedToolSha256(artifact.sha256, reviewedTool);
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;

  state.scopeIds = [21];
  state.openedIds = [34];
  state.scopeWrites = [];
  state.scopeReads = [];
  const invoke = driver.invoke;
  driver.invoke = async (frame, args) => {
    if (args.workflow.stageId === opener.id) {
      assert.equal(args.scopeId, undefined);
      assert.deepEqual(state.scopeIds, [21]);
      state.scopeIds.push(...state.openedIds);
    }
    if (args.workflow.stageId === writer.id) {
      assert.ok(state.scopeIds.includes(args.scopeId));
      state.scopeWrites.push(args.scopeId);
    }
    return invoke(frame, args);
  };
  driver.listScopes = async (frame, descriptor) => {
    assert.equal(frame.frameId, "child");
    assert.equal(frame.contextId, 24);
    assert.deepEqual(descriptor, opener.openScope);
    return [...state.scopeIds];
  };
  const readCheck = driver.readCheck;
  driver.readCheck = async (frame, check, salt, scopeId) => {
    if (scopeId !== undefined) {
      assert.equal(frame.frameId, "child");
      assert.ok(state.scopeIds.includes(scopeId));
      state.scopeReads.push(scopeId);
    }
    return readCheck(frame, check, salt);
  };
  return fixture;
}

async function openScopedFixture({ session, request }) {
  const choice = await session.invokeReviewedTool(request);
  return session.invokeReviewedTool({ ...request, operationId: "open-scoped", input: {
    continuationId: choice.continuationId, choiceId: "second",
  } });
}

test("a scoped opener binds the uniquely opened dialog among duplicates", async () => {
  const fixture = await scopedStageFixture();
  const { state, calls } = fixture;
  const result = await openScopedFixture(fixture);
  assert.equal(result.status, "verified");
  assert.deepEqual(state.scopeIds, [21, 34]);
  assert.deepEqual(state.scopeWrites, [34]);
  assert.ok(state.scopeReads.length > 0);
  assert.ok(state.scopeReads.every(id => id === 34));
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(state.writes, 1);
});

test("a previously visible dialog is not selected while the new dialog is opening", async () => {
  const fixture = await scopedStageFixture();
  const { driver, state } = fixture;
  state.openedIds = [];
  const listScopes = driver.listScopes;
  let samples = 0;
  driver.listScopes = async (...args) => {
    const visible = await listScopes(...args);
    if (++samples === 2) state.scopeIds.push(34);
    return visible;
  };
  const result = await openScopedFixture(fixture);
  assert.equal(result.status, "verified");
  assert.deepEqual(state.scopeWrites, [34]);
  assert.ok(state.scopeReads.every(id => id === 34));
});

test("explicit disambiguation may bind the sole remaining preexisting dialog after an ambiguous click", async () => {
  const fixture = await scopedStageFixture();
  const { session, request, state, calls } = fixture;
  state.openedIds = [34, 55];
  const unclear = await openScopedFixture(fixture);
  assert.equal(unclear.code, "REVIEWED_SCOPE_AMBIGUOUS");
  assert.deepEqual(state.scopeReads, []);

  state.scopeIds = [21];
  const stillAmbiguous = await session.recover("open-scoped");
  assert.equal(stillAmbiguous.code, "REVIEWED_SCOPE_AMBIGUOUS");
  assert.deepEqual(state.scopeReads, []);
  state.identity = "wrong recipient";
  const wrong = await session.recover("open-scoped", { scopeConfirmed: true });
  assert.equal(wrong.status, "uncertain");
  assert.equal(wrong.checks.find(check => check.fieldKey === "identity" && check.stageId === "prepare").passed, false);
  assert.deepEqual(state.scopeWrites, []);
  state.identity = "second";
  const recovered = await session.recover("open-scoped");
  assert.equal(recovered.status, "needs_recovery");
  assert.equal(recovered.nextStage, "fill");
  const done = await session.invokeReviewedTool({ ...request, operationId: "continue-scoped",
    input: { continuationId: recovered.continuationId } });
  assert.equal(done.status, "verified");
  assert.deepEqual(state.scopeWrites, [21]);
  assert.ok(state.scopeReads.every(id => id === 21));
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
});

test("multiple new scopes require human disambiguation before continuing the same workflow", async () => {
  const fixture = await scopedStageFixture();
  const { session, request, state, calls } = fixture;
  state.openedIds = [34, 55];
  const unclear = await openScopedFixture(fixture);
  assert.equal(unclear.status, "uncertain");
  assert.equal(unclear.code, "REVIEWED_SCOPE_AMBIGUOUS");
  assert.deepEqual(state.scopeReads, []);
  assert.equal(state.writes, 0);

  state.scopeIds = [21, 55];
  const recovered = await session.recover("open-scoped");
  assert.equal(recovered.status, "needs_recovery");
  assert.equal(recovered.nextStage, "fill");
  const done = await session.invokeReviewedTool({ ...request, operationId: "continue-scoped",
    input: { continuationId: recovered.continuationId } });
  assert.equal(done.status, "verified");
  assert.deepEqual(state.scopeWrites, [55]);
  assert.ok(state.scopeReads.every(id => id === 55));
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(state.writes, 1);
});

test("recovery cannot silently rebind a verified scope to a replacement dialog or frame", async () => {
  for (const [scopeIds, changedFrame] of [[[55], false], [[21, 34], true]]) {
    const fixture = await scopedStageFixture();
    const { session, request, state, calls } = fixture;
    state.recordUnavailable = true;
    const stopped = await openScopedFixture(fixture);
    assert.equal(stopped.status, "needs_recovery");
    assert.equal(stopped.failedStage, "fill");
    state.scopeIds = scopeIds;
    state.recordUnavailable = false;
    if (changedFrame) state.loaderId = "replacement";
    const result = await session.invokeReviewedTool({ ...request, operationId: "stale-scope",
      input: { continuationId: stopped.continuationId } });
    assert.equal(result.code, "REVIEWED_WORKFLOW_SCOPE_STALE");
    assert.deepEqual(state.scopeWrites, []);
    assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
    assert.equal(state.writes, 0);
  }
});

test("an ambiguous visible witness in an older staged artifact surfaces the scope blocker", async () => {
  const fixture = await stagedFixture();
  const { driver, state, calls } = fixture;
  const readCheck = driver.readCheck;
  driver.readCheck = async (frame, check, salt) => {
    if (state.editorOpen && check.fieldKey === "editor-ready") return { present: false, issue: "ambiguous" };
    return readCheck(frame, check, salt);
  };
  const stopped = await openScopedFixture(fixture);
  assert.equal(stopped.status, "uncertain");
  assert.equal(stopped.code, "REVIEWED_SCOPE_AMBIGUOUS");
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
  assert.equal(state.writes, 0);
});

test("a preflight continuation survives an exact same-tab reload and checks the recipient again", async () => {
  const { session, request, state, calls } = await stagedFixture();
  const choice = await session.invokeReviewedTool(request);
  state.recordUnavailable = true;
  const stopped = await session.invokeReviewedTool({ ...request, operationId: "selected", input: {
    continuationId: choice.continuationId, choiceId: "second",
  } });
  assert.equal(stopped.status, "needs_recovery");
  const prior = { ...state.root };
  const resume = { ...request, operationId: "after-reload", input: { continuationId: stopped.continuationId } };
  state.root = { ...prior, tabId: 99, documentId: "new-tab" };
  assert.equal((await session.invokeReviewedTool(resume)).code, "REVIEWED_WORKFLOW_CONTINUATION_STALE");
  state.root = { ...prior, documentId: "otherwise-reloaded", url: prior.url + "?different=1" };
  assert.equal((await session.invokeReviewedTool(resume)).code, "REVIEWED_WORKFLOW_CONTINUATION_STALE");

  state.root = { ...prior, documentId: "exact-reload" };
  state.recordUnavailable = false;
  state.identity = "Different recipient";
  const mismatch = await session.invokeReviewedTool({ ...resume, expectedBinding: { ...state.root } });
  assert.equal(mismatch.status, "needs_recovery");
  assert.equal(mismatch.code, "REVIEWED_TOOL_PRECONDITION_FAILED");
  assert.deepEqual(mismatch.workflow.recovery, { kind: "preflight", stageId: "fill", from: prior, to: state.root });
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
  assert.equal(state.writes, 0);

  state.identity = "second";
  const result = await session.invokeReviewedTool({ ...request, operationId: "fixed-recipient",
    input: { continuationId: mismatch.continuationId }, expectedBinding: { ...state.root } });
  assert.equal(result.status, "verified");
  assert.equal(result.workflow.startIndex, 4);
  assert.deepEqual(result.workflow.recovery, { kind: "preflight", stageId: "fill", from: state.root, to: state.root });
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(state.writes, 1);
});

test("independent readback of an uncertain earlier action yields a continuation after the action", async () => {
  const { session, request, state, calls } = await stagedFixture();
  const choice = await session.invokeReviewedTool(request);
  state.editorReadUnavailable = true;
  const selected = { ...request, operationId: "selected", input: { continuationId: choice.continuationId, choiceId: "second" } };
  const uncertain = await session.invokeReviewedTool(selected);
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.failedStage, "prepare");
  assert.equal(uncertain.continuationId, undefined);
  assert.equal(session.hasUncertainWrite, true);
  assert.equal((await session.recover(selected.operationId)).status, "uncertain");
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);

  state.editorReadUnavailable = false;
  const recovered = await session.recover(selected.operationId);
  assert.equal(recovered.status, "needs_recovery");
  assert.equal(recovered.failedStage, "prepare");
  assert.equal(recovered.nextStage, "fill");
  assert.equal(recovered.code, "REVIEWED_WORKFLOW_STAGE_RECOVERED");
  assert.equal(session.hasUncertainWrite, false);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
  const resume = { ...request, operationId: "recover-after-action", input: { continuationId: recovered.continuationId } };
  const prior = state.root;
  state.root = { ...prior, documentId: "reloaded-after-write" };
  assert.equal((await session.invokeReviewedTool(resume)).code, "REVIEWED_WORKFLOW_CONTINUATION_STALE");
  state.root = prior;
  const complete = await session.invokeReviewedTool(resume);
  assert.equal(complete.status, "verified");
  assert.equal(complete.workflow.startIndex, 4);
  assert.deepEqual(complete.workflow.recovery, { kind: "readback", stageId: "fill", from: state.root, to: state.root });
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(state.writes, 1);
});

test("preview names its failed stage and never issues a recovery continuation", async () => {
  const { session, request, state, calls } = await stagedFixture();
  state.recordUnavailable = true;
  const result = await session.invokeReviewedTool({ ...request, authority: { ...request.authority,
    mode: "preview", input: request.input, choiceIds: ["second"] } });
  assert.equal(result.status, "blocked");
  assert.equal(result.failedStage, "fill");
  assert.equal(result.continuationId, undefined);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare"]);
  assert.equal(state.writes, 0);
});

test("preview follows its approved choice and recovers a terminal stage by readback", async () => {
  const { session, request, state, calls, driver } = await stagedFixture();
  state.loseReceipt = true;
  state.failedRead = true;
  driver.project = async () => { throw new Error("Projection unavailable"); };
  const preview = { ...request, authority: { ...request.authority, mode: "preview", input: request.input, choiceIds: ["second"] } };
  const uncertain = await session.invokeReviewedTool(preview);
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.workflow.stages[1].pause.choiceId, "second");
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  state.failedRead = false;
  const recovered = await session.recover(request.operationId);
  assert.equal(recovered.status, "verified");
  assert.equal(recovered.workflow.stages.length, 5);
  assert.ok(recovered.checks.every(check => check.passed));
  assert.equal(state.writes, 1);
});

test("preview blocks an undeclared choice and validation rejects cycles and reserved inputs", async () => {
  const { session, request, artifact, state, calls } = await stagedFixture();
  const reviewedTool = artifact.reviewedTool;
  assert.equal(validateReviewedTool(reviewedTool, { ...request.input, $workflow: { choice: { id: "second" } } }), false);
  const cyclic = structuredClone(reviewedTool);
  cyclic.workflow.stages.at(-1).next = cyclic.workflow.entry;
  assert.equal(validateReviewedTool(cyclic), false);
  const result = await session.invokeReviewedTool({ ...request, authority: { ...request.authority,
    mode: "preview", input: request.input, choiceIds: ["made-up"] } });
  assert.equal(result.code, "REVIEWED_WORKFLOW_PREVIEW_CHOICE_INVALID");
  assert.deepEqual(calls, ["find", "choose"]);
  assert.equal(state.writes, 0);
});

async function landingVisibilityFixture() {
  const result = await stagedFixture();
  const { artifact, request } = result;
  artifact.reviewedTool.workflow.stages[1].checks.unshift({
    kind: "visible", fieldKey: "landed-control", selector: "#landed-control", phase: "before",
  });
  artifact.reviewedToolSha256 = await reviewedToolSha256(artifact.sha256, artifact.reviewedTool);
  request.authority.reviewedToolSha256 = artifact.reviewedToolSha256;
  return result;
}

test("a delayed before-visible check can settle after verified navigation without replaying the action", async () => {
  const { session, request, driver, state, calls, navigations } = await landingVisibilityFixture();
  const readCheck = driver.readCheck;
  let scopedReads = 0;
  driver.readCheck = async (frame, check) => check.fieldKey === "landed-control"
    ? { present: ++scopedReads >= 3 } : readCheck(frame, check);
  const result = await session.invokeReviewedTool(request);
  assert.equal(result.status, "needs_input");
  assert.equal(result.checks.find(check => check.fieldKey === "landed-control").passed, true);
  assert.deepEqual(calls, ["find", "choose"]);
  assert.equal(navigations.length, 1);
  assert.equal(scopedReads, 4);
  assert.equal(state.writes, 0);
});

test("a new document during readiness never dispatches the next stage", async () => {
  const { session, request, driver, state, calls, navigations } = await landingVisibilityFixture();
  const readCheck = driver.readCheck;
  let scopedReads = 0;
  driver.readCheck = async (frame, check) => {
    if (check.fieldKey !== "landed-control") return readCheck(frame, check);
    if (++scopedReads === 2) state.root = { ...state.root, documentId: "unexpected-document" };
    return { present: scopedReads > 1 };
  };
  const result = await session.invokeReviewedTool({ ...request, authority: { ...request.authority,
    mode: "preview", input: request.input, choiceIds: ["second"] } });
  assert.equal(result.status, "blocked");
  assert.equal(result.code, "FRAME_DOCUMENT_STALE");
  assert.equal(result.failedStage, "choose");
  assert.deepEqual(calls, ["find"]);
  assert.equal(navigations.length, 1);
  assert.equal(state.writes, 0);
});

test("a delayed after-visible check can verify the approved landing without redispatching", async () => {
  const { session, request, driver, state, calls, navigations } = await stagedFixture();
  const readCheck = driver.readCheck;
  let scopedReads = 0;
  driver.readCheck = async (frame, check) => calls.length === 1 && check.fieldKey === "results"
    ? { present: ++scopedReads >= 3 } : readCheck(frame, check);
  const result = await session.invokeReviewedTool(request);
  assert.equal(result.status, "needs_input");
  assert.equal(result.checks.find(check => check.fieldKey === "results").passed, true);
  assert.deepEqual(calls, ["find", "choose"]);
  assert.equal(navigations.length, 1);
  assert.equal(scopedReads, 4);
  assert.equal(state.writes, 0);
});

test("after-visible readiness remains on the same overlay and never dispatches a second click", async () => {
  const { session, request, driver, state, calls, navigations } = await stagedFixture();
  const readCheck = driver.readCheck;
  let scopedReads = 0;
  driver.readCheck = async (frame, check) => state.editorOpen && check.fieldKey === "editor-ready"
    ? { present: ++scopedReads >= 2 } : readCheck(frame, check);
  const result = await session.invokeReviewedTool({ ...request,
    authority: { ...request.authority, mode: "preview", input: request.input, choiceIds: ["second"] } });
  assert.equal(result.ok, true);
  assert.equal(result.checks.find(check => check.fieldKey === "editor-ready").passed, true);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(navigations.length, 2);
  assert.equal(scopedReads, 3);
  assert.equal(state.writes, 1);
});

test("preview keeps polling when a positive scoped poll loses visibility in the full recheck", async () => {
  const { session, request, driver, state, calls, navigations } = await landingVisibilityFixture();
  const readCheck = driver.readCheck;
  const samples = [false, true, false, true, true];
  let reads = 0;
  driver.readCheck = async (frame, check) => check.fieldKey === "landed-control"
    ? { present: samples[reads++] ?? true } : readCheck(frame, check);
  const proof = await session.invokeReviewedTool({ ...request, authority: { ...request.authority,
    mode: "preview", input: request.input, choiceIds: ["second"] } });
  assert.equal(proof.status, "verified");
  assert.equal(proof.checks.find(check => check.fieldKey === "landed-control").passed, true);
  assert.equal(reads, 5);
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(navigations.length, 2);
  assert.equal(state.writes, 1);
});

test("an opted-in preview resumes a blocked visibility check in the same document without replaying any stage", async () => {
  const { session, request, driver, state, artifact, calls, navigations } = await landingVisibilityFixture();
  const readCheck = driver.readCheck;
  let ready = false;
  driver.readCheck = async (frame, check) => check.fieldKey === "landed-control"
    ? ready ? { present: true } : { present: false, issue: "ambiguous" } : readCheck(frame, check);
  const preview = { ...request, allowPreviewResume: true,
    authority: { ...request.authority, mode: "preview", input: request.input, choiceIds: ["second"] } };
  const blocked = await session.invokeReviewedTool(preview);
  assert.equal(blocked.status, "preflight_retry");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.failedStage, "choose");
  assert.deepEqual(blocked.failedCheck, { kind: "visible", fieldKey: "landed-control", issue: "ambiguous" });
  assert.deepEqual(blocked.workflow.stages.map(stage => stage.id), ["find"]);
  assert.deepEqual(calls, ["find"]);
  assert.equal(navigations.length, 1);
  assert.equal(state.writes, 0);

  ready = true;
  assert.deepEqual(await session.invokeReviewedTool(preview), blocked);
  const onLanding = { ...state.root };
  const resume = { ...preview, resumePreflight: true, expectedBinding: onLanding };
  const otherScope = { ...artifact, candidateNavigationTransitions: artifact.candidateNavigationTransitions.slice(0, 2) };
  assert.equal((await session.invokeReviewedTool({ ...resume, artifact: otherScope })).code, "REVIEWED_TOOL_OPERATION_CONFLICT");
  state.root = { ...onLanding, documentId: "replaced-document" };
  assert.equal((await session.invokeReviewedTool(resume)).code, "REVIEWED_WORKFLOW_CONTINUATION_STALE");
  assert.deepEqual(calls, ["find"]);
  state.root = onLanding;
  const proof = await session.invokeReviewedTool(resume);
  assert.equal(proof.status, "verified");
  assert.equal(proof.workflow.startIndex, 1);
  assert.deepEqual(proof.workflow.stages[0], blocked.workflow.stages[0]);
  assert.ok(proof.checks.every(check => check.passed));
  assert.deepEqual(calls, ["find", "choose", "open", "prepare", "fill"]);
  assert.equal(navigations.length, 2);
  assert.equal(state.writes, 1);

  assert.equal((await session.invokeReviewedTool(resume)).code, "REVIEWED_PREVIEW_RETRY_UNAVAILABLE");
  assert.equal(state.writes, 1);
});
