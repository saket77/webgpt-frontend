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
