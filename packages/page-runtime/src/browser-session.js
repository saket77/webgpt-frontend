import {
  bindWorkflowStage, canonicalJson, checksFor, isReviewedContinuationInput, parseBrowserUrl, pathWithin,
  validateReviewedArtifact, validateReviewedTool,
} from "./reviewed-tool.js";

export { createWorkflowFrameDriver } from "./workflow-frame-driver.js";
export { readScopedCheck, runReviewedHandler } from "./reviewed-tool-page.js";
export { isReviewedContinuationInput, reviewedToolSha256, validateReviewedArtifact, validateReviewedTool } from "./reviewed-tool.js";

export const BROWSER_SESSION_REVISION = "webgpt.browser-session.1";
export const REVIEWED_WORKFLOW_REVISION = "webgpt.reviewed-workflow.1";

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function sameBinding(left, right) {
  return left && right && left.tabId === right.tabId &&
    left.documentId === right.documentId && left.url === right.url;
}

function frameIdentity(frame) {
  if (!frame) return null;
  const { url, rootUrl, frameId, loaderId, contextId, marker, documentId, tabId } = frame;
  return canonicalJson([tabId, documentId, rootUrl, frameId, loaderId, contextId, marker, url]);
}

function isCurrentFrame(left, right) {
  return Boolean(left && right && frameIdentity(left) === frameIdentity(right));
}

function checkedBinding(binding) {
  if (!binding || !["number", "string"].includes(typeof binding.tabId) ||
      typeof binding.documentId !== "string" || !binding.documentId || typeof binding.url !== "string") {
    throw fail("BROWSER_DOCUMENT_UNAVAILABLE", "The browser did not return a tab and document binding.");
  }
  return { tabId: binding.tabId, documentId: binding.documentId, url: binding.url };
}

function httpUrl(value, origin) {
  const url = parseBrowserUrl(value);
  return url && ["http:", "https:"].includes(url.protocol) && url.origin === origin &&
    !url.username && !url.password ? url : null;
}

function permitsLanding(navigation, before, after, artifact) {
  if (!navigation || !before || !after || before.tabId !== after.tabId || sameBinding(before, after)) return false;
  const from = httpUrl(before.url, artifact.origin);
  const to = httpUrl(after.url, artifact.origin);
  return Boolean(from && to && navigation.origin === artifact.origin &&
    (!navigation.expectedUrl || navigation.expectedUrl === to.href) && navigation.transitions?.some(rule =>
      (rule.fromUrl ? from.href === rule.fromUrl : pathWithin(from.pathname, rule.fromPathPrefix)) &&
      (rule.toUrl ? to.href === rule.toUrl : pathWithin(to.pathname, rule.toPathPrefix))));
}

function approvedObservation({ kind, equals }, reading) {
  if (!reading?.present) return false;
  if (kind === "visible") return true;
  return reading.value !== undefined && reading.value !== null && (equals === undefined || Object.is(reading.value, equals));
}

function checksBefore(check) {
  return ["empty", "committed", "unchanged"].includes(check.kind) || ["before", "both"].includes(check.phase);
}

function evidenceFor(checks, before, after) {
  return checks.map((check, index) => {
    const { kind, fieldKey, equals, phase } = check;
    const prior = before[index]?.reading;
    const current = after[index]?.reading;
    const hasCurrentValue = current?.present && current.value !== undefined && current.value !== null;
    let passed;
    switch (kind) {
      case "empty":
        passed = prior?.present && prior.value === "";
        break;
      case "unchanged":
        passed = prior?.present && current?.present && prior.value === current.value;
        break;
      case "committed":
        passed = prior?.present && hasCurrentValue && !Object.is(prior.value, equals) &&
          Object.is(current.value, equals);
        break;
      default:
        passed = (phase === "after" || phase === undefined || approvedObservation(check, prior)) &&
          (phase === "before" || approvedObservation(check, current));
    }
    return { kind, fieldKey, passed: passed === true };
  });
}

function stageNavigation(artifact, stage, next, binding) {
  if (stage.effect !== "navigate") return undefined;
  const current = httpUrl(binding.url, artifact.origin);
  if (!current) return undefined;
  const transitions = artifact.candidateNavigationTransitions.filter(rule => {
    if (!rule) return false;
    const landing = rule.toUrl ? httpUrl(rule.toUrl, artifact.origin)?.pathname : rule.toPathPrefix;
    return typeof landing === "string" &&
      (rule.fromUrl ? current.href === rule.fromUrl : pathWithin(current.pathname, rule.fromPathPrefix)) &&
      pathWithin(landing, next.pathPrefix);
  });
  return transitions.length ? { origin: artifact.origin, transitions } : undefined;
}

const choiceIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const recoverableStageChecks = new Set([
  "BROWSER_DOCUMENT_UNAVAILABLE", "FRAME_UNAVAILABLE", "FRAME_DOCUMENT_STALE", "REVIEWED_TOOL_PRECONDITION_FAILED",
  "FIELD_NOT_EMPTY", "FIELD_NOT_VISIBLE", "WRITE_TARGET_UNAVAILABLE", "ELEMENT_IDENTITIES_UNAVAILABLE",
]);

function validChoiceIds(value) {
  return value === undefined || (Array.isArray(value) && value.length <= 12 &&
    value.every(id => typeof id === "string" && choiceIdentifier.test(id)));
}

function workflowChoices(value, origin) {
  if (!Array.isArray(value) || !value.length || value.length > 24) return null;
  const showable = (text, length) => typeof text === "string" && text.trim() && text.length <= length &&
    !/[\u0000-\u001f\u007f]/u.test(text);
  const choices = new Map();
  for (const choice of value) {
    if (!choice || typeof choice.id !== "string" || !choiceIdentifier.test(choice.id) || choices.has(choice.id) ||
        !showable(choice.label, 300) || choice.description !== undefined && !showable(choice.description, 600)) return null;
    const url = choice.url === undefined ? undefined : httpUrl(choice.url, origin)?.href;
    if (choice.url !== undefined && (!url || url.length > 2_048)) return null;
    const { id, label, description } = choice;
    choices.set(id, { id, label, ...(description !== undefined && { description }), ...(url !== undefined && { url }) });
  }
  return choices;
}

function boundedWorkflowData(value) {
  try {
    const string = JSON.stringify(value);
    return string && string.length <= 16_000 ? JSON.parse(string) : undefined;
  } catch {
    return undefined;
  }
}

/** The drivers execute browser commands. This session binds, sequences and verifies operations. */
export function createBrowserSession() {
  let tail = Promise.resolve();
  let binding;
  let observation;
  let pending;
  let generation = 0;
  let closed = false;
  const journal = new Map();
  const continuations = new Map();

  function run(operation) {
    const next = tail.then(() => {
      if (closed) throw fail("BROWSER_SESSION_CLOSED", "The browser session has closed.");
      return operation();
    });
    tail = next.catch(() => {});
    return next;
  }

  function synchronize(next) {
    const current = checkedBinding(next);
    if (!sameBinding(binding, current)) {
      observation = undefined;
      generation += 1;
    }
    binding = current;
    return { ...current };
  }

  function invalidate({ type } = {}) {
    observation = undefined;
    generation += 1;
    if (type !== "history") binding = undefined;
  }

  function rememberObservation(next) {
    const current = synchronize(next);
    if (typeof next.observationId !== "string" || !next.observationId) {
      throw fail("OBSERVATION_REQUIRED", "The browser did not return an observation ID.");
    }
    observation = { ...current, observationId: next.observationId };
    return { ...observation };
  }

  function assertObservation(id, live = binding) {
    if (!id || observation?.observationId !== id || !sameBinding(observation, live)) {
      throw fail("BROWSER_OBSERVATION_STALE", "The browser observation is stale. Observe the current document.");
    }
    return { ...observation };
  }

  async function collect(operation, { before = false, landing = operation.binding } = {}) {
    const { checks, driver, witnessSalt } = operation;
    const frames = new Map();
    const readings = [];
    for (let index = 0; index < checks.length; index += 1) {
      const check = checks[index];
      const needed = before ? checksBefore(check) : check.kind !== "empty" && check.phase !== "before";
      if (!needed) continue;
      const key = canonicalJson(check.framePath || []);
      if (!frames.has(key)) frames.set(key, await driver.resolveFrame(check.framePath || [], "witness"));
      const frame = frames.get(key);
      const prior = operation.before?.[index]?.frame;
      if (!frame || (prior && sameBinding(landing, operation.binding) && !isCurrentFrame(frame, prior))) {
        throw fail("FRAME_DOCUMENT_STALE", "A verification frame changed during the operation.");
      }
      readings[index] = { frame, reading: await driver.readCheck(frame, check, witnessSalt) };
    }
    if (!sameBinding(landing, checkedBinding(await driver.readBinding()))) {
      throw fail("BROWSER_DOCUMENT_STALE", "The page changed during independent verification.");
    }
    return readings;
  }

  function receipt(operation, status, fields = {}) {
    return {
      ok: status === "verified", status, checks: [],
      browserBinding: { ...(operation.landing || operation.binding) },
      sourceSha256: operation.artifact.sha256, reviewedToolSha256: operation.artifact.reviewedToolSha256,
      browserSessionRevision: BROWSER_SESSION_REVISION, ...fields,
    };
  }

  async function prove(operation) {
    const { artifact, actionReceipt, driver, navigation, checks, before, tool } = operation;
    let evidence = [];
    try {
      const landing = checkedBinding(await driver.readBinding());
      const moved = !sameBinding(operation.binding, landing);
      if (operation.workflow && operation.landing && !sameBinding(operation.landing, landing)) {
        throw fail("BROWSER_DOCUMENT_STALE", "The reviewed workflow stage no longer has its verified document.");
      }
      if ((navigation && !permitsLanding(navigation, operation.binding, landing, artifact)) || (!navigation && moved)) {
        throw fail("BROWSER_NAVIGATION_UNVERIFIED", "The browser did not reach an approved landing.");
      }
      if (navigation && operation.transition &&
          (operation.transition.to?.url !== landing.url || operation.transition.to?.documentId !== landing.documentId)) {
        throw fail("BROWSER_NAVIGATION_UNVERIFIED", "The navigation receipt did not match the live landing.");
      }
      operation.landing = synchronize(landing);
      if (!moved) {
        const current = await driver.resolveFrame(tool.framePath || [], "execution");
        if (!isCurrentFrame(operation.frame, current)) {
          throw fail("FRAME_DOCUMENT_STALE", "The execution frame changed before verification.");
        }
      }
      const after = await collect(operation, { landing });
      evidence = evidenceFor(checks, before, after);
      const independentlyWitnessedWrite = checks.some(({ kind }) => kind === "committed");
      const observedControl = !operation.workflow || tool.effect !== "write" ||
        independentlyWitnessedWrite || actionReceipt?.dispatched === true;
      const dispatched = actionReceipt?.ok === true ||
        (!actionReceipt && (independentlyWitnessedWrite || moved));
      if (dispatched && observedControl && !actionReceipt?.attempts && evidence.every(check => check.passed)) {
        const data = checks.flatMap(({ kind, fieldKey, equals, phase }, index) => {
          if (kind !== "value" || equals !== undefined) return [];
          const observed = phase === "before" ? before[index] : after[index];
          return [{ fieldKey, value: observed.reading.value }];
        });
        return receipt(operation, "verified", {
          checks: evidence, actionReceipt, ...(data.length && { data }),
          ...(navigation && operation.workflow ? { navigation: { from: operation.binding, to: landing } } :
            operation.transition && { navigation: operation.transition }),
        });
      }
    } catch (error) {
      return receipt(operation, "uncertain", { checks: evidence, actionReceipt, code: error.code || "BROWSER_READBACK_UNAVAILABLE" });
    }
    return receipt(operation, "uncertain", { checks: evidence, actionReceipt, code: "REVIEWED_TOOL_EFFECT_UNVERIFIED" });
  }

  async function reconcile(operation) {
    const result = await prove(operation);
    operation.result = structuredClone(result);
    if (result.ok && pending === operation) pending = undefined;
    return result;
  }

  async function invoke({ artifact, input, authority, operationId, expectedBinding, navigation, driver }) {
    const tool = artifact?.reviewedTool;
    const identity = { artifact: artifact || {}, binding: binding || {} };
    const resume = Boolean(tool?.workflow && isReviewedContinuationInput(input));
    if (!tool || !input || !validateReviewedTool(tool, resume ? undefined : input) || !["preview", "active"].includes(authority?.mode) ||
        authority.sha256 !== artifact.sha256 || authority.reviewedToolSha256 !== artifact.reviewedToolSha256 ||
        (resume && authority.mode !== "active") ||
        (tool.workflow && !validChoiceIds(authority.choiceIds)) ||
        (authority.mode === "preview" && canonicalJson(input) !== canonicalJson(authority.input))) {
      return receipt(identity, "blocked", { code: "REVIEWED_TOOL_AUTHORITY_INVALID" });
    }
    if (!await validateReviewedArtifact(artifact)) {
      return receipt(identity, "blocked", { code: "REVIEWED_TOOL_HASH_MISMATCH" });
    }
    const artifactKey = canonicalJson([artifact.draftId, artifact.sha256, artifact.reviewedToolSha256]);
    const key = canonicalJson([artifactKey, authority.mode, input, navigation, tool.workflow && authority.choiceIds]);
    if (typeof operationId !== "string" || !operationId || operationId.length > 160) {
      return receipt(identity, "blocked", { code: "REVIEWED_TOOL_OPERATION_ID_REQUIRED" });
    }
    const previous = journal.get(operationId);
    if (previous) {
      if (previous.key !== key) return receipt(identity, "blocked", { code: "REVIEWED_TOOL_OPERATION_CONFLICT" });
      if (pending === previous) return reconcile(previous);
      if (previous.workflowRun && pending === previous.operation) return recoverWorkflow(previous);
      return structuredClone(previous.result);
    }
    if (pending && !(await reconcile(pending)).ok) {
      return receipt(identity, "blocked", { code: "BROWSER_WRITE_UNCERTAIN" });
    }
    if (journal.size >= 1024) return receipt(identity, "blocked", { code: "BROWSER_OPERATION_LIMIT" });
    if (tool.workflow) {
      return invokeWorkflow({ artifact, artifactKey, input, authority, operationId, key, expectedBinding, driver, resume });
    }
    const operation = {
      artifact, tool, key, navigation, driver,
      checks: checksFor(tool, input), witnessSalt: crypto.randomUUID(),
    };
    const result = await executeStage(operation, input, expectedBinding, () => journal.set(operationId, operation));
    return project(operation, result);
  }

  async function executeStage(operation, input, expectedBinding, onDispatch = () => {}) {
    const { artifact, tool, navigation, driver, workflow } = operation;
    try {
      const live = checkedBinding(await driver.readBinding());
      if (expectedBinding && !sameBinding(expectedBinding, live)) {
        throw fail("BROWSER_DOCUMENT_STALE", "The requested document is no longer bound.");
      }
      operation.binding = synchronize(live);
      const attachedGeneration = generation;
      const url = httpUrl(live.url, artifact.origin);
      if (!url || !pathWithin(url.pathname, artifact.pathPrefix) ||
          workflow && !pathWithin(url.pathname, tool.pathPrefix)) {
        throw fail("REVIEWED_TOOL_SCOPE_DENIED", "The current document is outside the reviewed adapter scope.");
      }
      if ((tool.effect === "navigate" && !navigation) || (navigation && (
        tool.effect === "read" || tool.framePath?.length || navigation.origin !== artifact.origin ||
        (navigation.expectedUrl !== undefined && !httpUrl(navigation.expectedUrl, artifact.origin)) ||
        !Array.isArray(navigation.transitions) || !navigation.transitions.length || !driver.navigate ||
        !navigation.transitions.every(rule => artifact.candidateNavigationTransitions?.some(approved =>
          canonicalJson(approved) === canonicalJson(rule)
        ))
      ))) {
        throw fail("BROWSER_NAVIGATION_UNAVAILABLE", "The reviewed invocation has no supported navigation authority.");
      }
      operation.frame = await driver.resolveFrame(tool.framePath || [], "execution");
      if (!operation.frame || !httpUrl(operation.frame.url, artifact.origin)) {
        throw fail("FRAME_UNAVAILABLE", "The execution frame is outside the reviewed same-origin scope.");
      }
      operation.before = await collect(operation, { before: true });
      for (const [index, check] of operation.checks.entries()) {
        const prior = operation.before[index]?.reading;
        if (["before", "both"].includes(check.phase) && !approvedObservation(check, prior)) {
          throw fail("REVIEWED_TOOL_PRECONDITION_FAILED", "The live page did not match a reviewed precondition.");
        }
        if (check.kind === "empty" && (!prior?.present || prior.value !== "")) {
          throw fail(prior?.present ? "FIELD_NOT_EMPTY" : "FIELD_NOT_VISIBLE", "The reviewed editor is unavailable or already filled.");
        }
        if (check.kind === "committed" && (!prior?.present || Object.is(prior.value, check.equals))) {
          throw fail("WRITE_TARGET_UNAVAILABLE", "The write target is missing, ambiguous, or already contains the requested value.");
        }
        if (check.kind === "unchanged" && (!prior?.present || typeof prior.value !== "string")) {
          throw fail("ELEMENT_IDENTITIES_UNAVAILABLE", "The browser could not capture the approved comparison baseline.");
        }
      }
      const currentFrame = await driver.resolveFrame(tool.framePath || [], "execution");
      if (closed || generation !== attachedGeneration || !isCurrentFrame(operation.frame, currentFrame)) {
        throw fail("FRAME_DOCUMENT_STALE", "The execution frame changed before dispatch.");
      }
    } catch (error) {
      return receipt(operation, "blocked", { code: error.code || "BROWSER_DOCUMENT_UNAVAILABLE" });
    }
    onDispatch();
    const dispatch = navigating => driver.invoke(operation.frame, {
      artifact, tool, input, checks: operation.checks, navigation, navigating, ...(workflow && { workflow }),
    });
    try {
      if (navigation) {
        const outcome = await driver.navigate(navigation, operation.binding, dispatch);
        operation.actionReceipt = outcome.result;
        operation.transition = outcome.navigation;
      } else {
        operation.actionReceipt = await dispatch(false);
      }
    } catch {
      // The handler can lose its execution context after changing the page.
      // Read back the approved effect before deciding whether any write may follow.
    }
    if (tool.effect !== "read") {
      observation = undefined;
      pending = operation;
    }
    return reconcile(operation);
  }

  async function project(operation, result) {
    const { driver } = operation;
    if (!result.ok || !driver.project) return result;
    try {
      const projected = await driver.project();
      if (projected?.binding && !sameBinding(projected.binding, result.browserBinding)) {
        result.postObservationUnavailable = true;
      } else {
        result.observation = projected;
      }
    } catch {
      result.postObservationUnavailable = true;
    }
    operation.result = structuredClone(result);
    return result;
  }

  function workflowReceipt(entry, result, fields = {}) {
    const { evidence } = entry.workflowRun;
    return {
      ...result,
      checks: evidence.flatMap(stage => stage.checks),
      workflow: {
        startIndex: entry.startIndex, stages: structuredClone(evidence),
        ...(entry.recovery && { recovery: entry.recovery }),
      },
      ...fields,
    };
  }

  function stageEvidence(stage, result) {
    return {
      id: stage.id, binding: result.browserBinding, checks: result.checks.map(check => ({ ...check, stageId: stage.id })),
      ...(result.navigation && { navigation: result.navigation }),
    };
  }

  function rememberWorkflowResult(entry, result) {
    entry.result = structuredClone(result);
    return result;
  }

  function recoverableWorkflowResult(entry, operation, result, kind, details) {
    const continuationId = crypto.randomUUID();
    const { workflowRun } = entry;
    continuations.set(continuationId, { workflowRun, binding: result.browserBinding, operation, recoveryKind: kind });
    return rememberWorkflowResult(entry, workflowReceipt(entry, result, {
      ok: true, status: "needs_recovery", continuationId, failedStage: operation.tool.id, ...details,
    }));
  }

  function carryStageData(run, actionReceipt) {
    if (actionReceipt?.invalidWorkflowResult) return false;
    if (!Object.hasOwn(actionReceipt || {}, "data")) return true;
    const data = boundedWorkflowData(actionReceipt.data);
    if (data === undefined) return false;
    run.data = data;
    return true;
  }

  async function invokeWorkflow({ artifact, artifactKey, input, authority, operationId, key, expectedBinding, driver, resume }) {
    const identity = { artifact, binding: binding || {} };
    const blocked = code => receipt(identity, "blocked", { code });
    let live;
    try {
      live = checkedBinding(await driver.readBinding());
    } catch {
      return blocked("BROWSER_DOCUMENT_UNAVAILABLE");
    }
    if (expectedBinding && !sameBinding(expectedBinding, live)) return blocked("BROWSER_DOCUMENT_STALE");
    identity.binding = live;
    let workflowRun;
    let continuation;
    if (resume) {
      continuation = continuations.get(input.continuationId);
      if (!continuation || continuation.workflowRun.artifactKey !== artifactKey) {
        return blocked("REVIEWED_WORKFLOW_CONTINUATION_UNKNOWN");
      }
      const chosen = continuation.choices?.get(input.choiceId);
      if ((continuation.choices ? !chosen : Object.hasOwn(input, "choiceId")) ||
          (continuation.choiceId && continuation.choiceId !== input.choiceId)) {
        return blocked("REVIEWED_WORKFLOW_CHOICE_INVALID");
      }
      if (continuation.entry) {
        const previous = continuation.entry.result;
        if (previous && sameBinding(live, previous.browserBinding)) {
          const cached = structuredClone(previous);
          cached.workflow.startIndex = cached.workflow.stages.length;
          delete cached.workflow.recovery;
          return cached;
        }
        return blocked("REVIEWED_WORKFLOW_CONTINUATION_STALE");
      }
      const mayRebind = continuation.recoveryKind === "preflight" &&
        live.tabId === continuation.binding.tabId && live.url === continuation.binding.url;
      if ((!mayRebind && !sameBinding(live, continuation.binding)) ||
          (continuation.choices && !(await prove({ ...continuation.operation, driver })).ok)) {
        return blocked("REVIEWED_WORKFLOW_CONTINUATION_STALE");
      }
      workflowRun = continuation.workflowRun;
      if (chosen) {
        workflowRun.choice = chosen;
        workflowRun.evidence.at(-1).pause.choiceId = chosen.id;
        continuation.choiceId = chosen.id;
      }
    } else {
      const { entry, stages } = artifact.reviewedTool.workflow;
      workflowRun = {
        artifactKey, stageId: entry, stages: new Map(stages.map(stage => [stage.id, stage])), input,
        previewChoices: authority.mode === "preview" ? authority.choiceIds || [] : undefined,
        choiceIndex: 0, evidence: [],
      };
    }
    const entry = { key, workflowRun, startIndex: workflowRun.evidence.length,
      ...(continuation?.recoveryKind && { recovery: {
        kind: continuation.recoveryKind, stageId: workflowRun.stageId, from: continuation.binding, to: live,
      } }) };
    if (continuation) continuation.entry = entry;
    journal.set(operationId, entry);
    return executeWorkflow(entry, artifact, driver, live);
  }

  async function executeWorkflow(entry, artifact, driver, live) {
    const run = entry.workflowRun;
    const preview = Boolean(run.previewChoices);
    const blocked = (code, failedStage = run.stageId) => rememberWorkflowResult(entry,
      workflowReceipt(entry, receipt({ artifact, binding: live }, "blocked", { code, failedStage })));
    while (run.stageId) {
      const stage = run.stages.get(run.stageId);
      const next = run.stages.get(stage.next);
      if (!next && preview && run.choiceIndex !== run.previewChoices.length) {
        return blocked("REVIEWED_WORKFLOW_PREVIEW_CHOICE_INVALID");
      }
      const workflow = { stageId: stage.id, data: run.data, choice: run.choice };
      const policy = bindWorkflowStage(stage, run.input, workflow);
      if (!policy) return blocked("REVIEWED_WORKFLOW_STAGE_INPUT_INVALID");
      const navigation = stageNavigation(artifact, stage, next, live);
      const tool = { ...stage, name: artifact.reviewedTool.name, controls: policy.controls };
      const operation = { artifact, tool, driver, navigation, workflow, checks: policy.checks, witnessSalt: crypto.randomUUID() };
      entry.operation = operation;
      const { navigation: verifiedNavigation, actionReceipt, ...result } = await executeStage(operation, run.input, live);
      if (!preview && run.evidence.length && result.status === "blocked" && recoverableStageChecks.has(result.code)) {
        return recoverableWorkflowResult(entry, operation, { ...result, browserBinding: live }, "preflight");
      }
      const evidence = stageEvidence(stage, { ...result, navigation: verifiedNavigation });
      run.evidence.push(evidence);
      if (!result.ok) return rememberWorkflowResult(entry, workflowReceipt(entry, result, { failedStage: stage.id }));
      live = result.browserBinding;
      if (!carryStageData(run, actionReceipt)) return blocked("REVIEWED_WORKFLOW_STAGE_RESULT_INVALID");
      run.stageId = stage.next;
      if (actionReceipt?.choices !== undefined && !stage.pause) return blocked("REVIEWED_WORKFLOW_STAGE_RESULT_INVALID", stage.id);
      if (stage.pause && actionReceipt?.choices !== undefined) {
        const choices = workflowChoices(actionReceipt.choices, artifact.origin);
        if (!choices) return blocked("REVIEWED_WORKFLOW_CHOICE_INVALID", stage.id);
        evidence.pause = { choiceIds: [...choices.keys()] };
        if (preview) {
          const selected = choices.get(run.previewChoices[run.choiceIndex]);
          if (!selected) return blocked("REVIEWED_WORKFLOW_PREVIEW_CHOICE_INVALID", stage.id);
          evidence.pause.choiceId = selected.id;
          run.choice = selected;
          run.choiceIndex += 1;
        } else {
          const continuationId = crypto.randomUUID();
          continuations.set(continuationId, { workflowRun: run, binding: live, operation, choices });
          return rememberWorkflowResult(entry, workflowReceipt(entry, result,
            { status: "needs_input", continuationId, choices: [...choices.values()] }));
        }
      }
      if (!next) {
        const verified = workflowReceipt(entry, result);
        return rememberWorkflowResult(entry, await project(operation, verified));
      }
    }
    return blocked("REVIEWED_WORKFLOW_STAGE_INVALID");
  }

  async function recoverWorkflow(entry, driver) {
    if (!entry.operation || entry.result?.status !== "uncertain") return structuredClone(entry.result);
    const operation = entry.operation;
    const { navigation, actionReceipt, ...result } = await reconcile(driver ? { ...operation, driver } : operation);
    if (result.ok && pending === operation) pending = undefined;
    const run = entry.workflowRun;
    const { id, next, effect } = operation.tool;
    run.evidence[run.evidence.length - 1] = stageEvidence(operation.tool, { ...result, navigation });
    if (!result.ok) return rememberWorkflowResult(entry, workflowReceipt(entry, result, { failedStage: id }));
    if (!next) return rememberWorkflowResult(entry, workflowReceipt(entry, result));
    if (!run.previewChoices && effect !== "read" && actionReceipt?.choices === undefined && carryStageData(run, actionReceipt)) {
      run.stageId = next;
      return recoverableWorkflowResult(entry, operation, result, "readback", {
        nextStage: next, code: "REVIEWED_WORKFLOW_STAGE_RECOVERED",
      });
    }
    return rememberWorkflowResult(entry, workflowReceipt(entry, result, {
      ok: false, status: "blocked", failedStage: id, code: "REVIEWED_WORKFLOW_INTERRUPTED",
    }));
  }

  return {
    run, synchronize, invalidate, rememberObservation, assertObservation,
    invokeReviewedTool(request) {
      // Snapshot authority and artifact before a queued operation can be changed by its caller.
      const { driver, ...data } = request;
      const snapshot = structuredClone(data);
      return run(() => invoke({ ...snapshot, driver }));
    },
    recover(operationId) {
      return run(() => {
        const operation = journal.get(operationId);
        if (!operation) return undefined;
        if (operation.workflowRun) return recoverWorkflow(operation);
        return pending === operation ? reconcile(operation) : structuredClone(operation.result);
      });
    },
    recheck(operationId, driver) {
      return run(async () => {
        const operation = journal.get(operationId);
        if (!operation?.result?.ok) return undefined;
        if (operation.workflowRun) {
          if (operation.result.status !== "verified") return undefined;
          const final = operation.operation;
          const { navigation, actionReceipt, ...result } = await prove(driver ? { ...final, driver } : final);
          const { workflow } = structuredClone(operation.result);
          workflow.stages[workflow.stages.length - 1] = stageEvidence(final.tool, { ...result, navigation });
          return { ...result, workflow, checks: workflow.stages.flatMap(stage => stage.checks) };
        }
        return prove(driver ? { ...operation, driver } : operation);
      });
    },
    lookup(operationId) {
      const result = journal.get(operationId)?.result;
      return result && structuredClone(result);
    },
    get hasUncertainWrite() { return Boolean(pending); },
    close() {
      closed = true;
      invalidate();
      pending = undefined;
      journal.clear();
      continuations.clear();
    },
  };
}
