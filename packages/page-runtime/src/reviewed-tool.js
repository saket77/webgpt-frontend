import { HOST_STAGE_FORMAT } from "./host-stage.js";

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const digest = /^[a-f0-9]{64}$/u;
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const scalar = value => value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value);
const closed = (value, keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const selector = value => typeof value === "string" && Boolean(value.trim()) && value.length <= 1_000;
const shadowPath = value => value === undefined || (Array.isArray(value) && value.length <= 8 && value.every(selector));
const framePath = value => value === undefined || (Array.isArray(value) && value.length <= 8 &&
  value.every(step => closed(step, ["selector", "shadowHosts"]) && selector(step.selector) && shadowPath(step.shadowHosts)));
const valuePath = value => Array.isArray(value) && value.length > 0 && value.length <= 8 &&
  value.every(key => typeof key === "string" && key.length > 0 && key.length <= 128);
const workflowKeys = ["$workflow", "continuationId", "choiceId"];
const effects = ["read", "write", "navigate"];

export function canonicalJson(value) {
  if (value === undefined) return "undefined";
  return JSON.stringify(value, (_key, current) => record(current)
    ? Object.fromEntries(Object.keys(current).sort().map(key => [key, current[key]]))
    : current);
}

export async function sha256(data) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(hash), part => part.toString(16).padStart(2, "0")).join("");
}

export function reviewedToolSha256(sourceSha256, reviewedTool) {
  return sha256(canonicalJson({ sourceSha256, reviewedTool }));
}

const typeChecks = {
  object: record,
  array: Array.isArray,
  string: value => typeof value === "string",
  number: Number.isFinite,
  integer: Number.isSafeInteger,
  boolean: value => typeof value === "boolean",
  null: value => value === null,
};

const schemaKeys = [
  "type", "description", "title", "default", "properties", "additionalProperties", "required", "items",
  "enum", "const", "anyOf", "oneOf", "allOf", "minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum",
];
const integerLimits = ["minLength", "maxLength", "minItems", "maxItems"];
const numberLimits = ["minimum", "maximum"];

function validSchema(schema, depth = 0) {
  if (typeof schema === "boolean") return true;
  if (depth > 12 || !closed(schema, schemaKeys)) return false;
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || !types.every(type => typeof type === "string" && Object.hasOwn(typeChecks, type))) return false;
  }
  if (schema.properties !== undefined && (!record(schema.properties) ||
      !Object.values(schema.properties).every(child => validSchema(child, depth + 1)))) return false;
  if (schema.required !== undefined && (!Array.isArray(schema.required) ||
      !schema.required.every(name => typeof name === "string"))) return false;
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) return false;
  if (["items", "additionalProperties"].some(key => schema[key] !== undefined && !validSchema(schema[key], depth + 1))) return false;
  if (["anyOf", "oneOf", "allOf"].some(key => schema[key] !== undefined &&
    (!Array.isArray(schema[key]) || !schema[key].length || !schema[key].every(child => validSchema(child, depth + 1))))) return false;
  return integerLimits.every(key => schema[key] === undefined || (Number.isSafeInteger(schema[key]) && schema[key] >= 0)) &&
    numberLimits.every(key => schema[key] === undefined || Number.isFinite(schema[key]));
}

function accepts(schema, value) {
  if (typeof schema === "boolean") return schema;
  if (schema.type !== undefined && ![schema.type].flat().some(type => typeChecks[type](value))) return false;
  if (Object.hasOwn(schema, "const") && canonicalJson(schema.const) !== canonicalJson(value)) return false;
  if (schema.enum && !schema.enum.some(choice => canonicalJson(choice) === canonicalJson(value))) return false;
  if (schema.anyOf && !schema.anyOf.some(child => accepts(child, value))) return false;
  if (schema.oneOf && schema.oneOf.filter(child => accepts(child, value)).length !== 1) return false;
  if (schema.allOf && !schema.allOf.every(child => accepts(child, value))) return false;
  if (record(value)) {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    for (const [key, item] of Object.entries(value)) {
      const child = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : schema.additionalProperties;
      if (child !== undefined && !accepts(child, item)) return false;
    }
  } else if (Array.isArray(value)) {
    if (value.length < schema.minItems || value.length > schema.maxItems ||
        (schema.items !== undefined && !value.every(item => accepts(schema.items, item)))) return false;
  } else if (typeof value === "string") {
    const length = [...value].length;
    if (length < schema.minLength || length > schema.maxLength) return false;
  } else if (typeof value === "number" && (value < schema.minimum || value > schema.maximum)) {
    return false;
  }
  return true;
}

function valueAt(input, path) {
  let current = input;
  for (const key of path) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function validCheck(check, tool) {
  if (!closed(check, ["kind", "fieldKey", "selector", "framePath", "shadowHosts", "equals", "inputPath", "phase"]) ||
      !["visible", "value", "committed", "empty", "unchanged"].includes(check.kind) ||
      typeof check.fieldKey !== "string" || !check.fieldKey.trim() || check.fieldKey.length > 160 ||
      !selector(check.selector) || !framePath(check.framePath) || !shadowPath(check.shadowHosts)) return false;
  if (check.phase !== undefined && (!["value", "visible"].includes(check.kind) ||
      !["before", "after", "both"].includes(check.phase))) return false;
  if (!["value", "committed"].includes(check.kind)) return !Object.hasOwn(check, "equals") && check.inputPath === undefined;
  if (check.inputPath !== undefined && (!valuePath(check.inputPath) || Object.hasOwn(check, "equals"))) return false;
  if (Object.hasOwn(check, "equals") && !scalar(check.equals)) return false;
  if (check.kind === "value") return true;
  return tool.effect === "write" && (check.inputPath !== undefined || typeof check.equals === "string") &&
    canonicalJson(check.framePath ?? tool.framePath ?? []) === canonicalJson(tool.framePath ?? []);
}

function validChecks(tool, { allowControlWrite = false } = {}) {
  const { checks, effect } = tool;
  if (!Array.isArray(checks) || !checks.length || checks.length > 40 ||
      !checks.every(check => validCheck(check, tool))) return false;
  const key = ({ kind, fieldKey }) => canonicalJson([kind, fieldKey]);
  if (new Set(checks.map(key)).size !== checks.length) return false;
  return effect !== "write" || checks.some(check => check.kind === "committed") ||
    (allowControlWrite && checks.some(check => ["value", "visible"].includes(check.kind) && check.phase !== "before"));
}

function validControls(controls, effect) {
  if (controls === undefined) return true;
  if (effect === "read" || !Array.isArray(controls) || !controls.length || controls.length > 16) return false;
  return new Set(controls.map(control => control?.fieldKey)).size === controls.length && controls.every(control =>
    closed(control, ["fieldKey", "selector", "shadowHosts", "kind", "key", "inputPath"]) &&
    typeof control.fieldKey === "string" && Boolean(control.fieldKey.trim()) && control.fieldKey.length <= 160 &&
    selector(control.selector) && shadowPath(control.shadowHosts) &&
    (control.kind === "click" && control.key === undefined ||
      control.kind === "press" && ["Enter", " ", "ArrowDown", "ArrowUp", "Escape", "Tab"].includes(control.key)) &&
    (control.inputPath === undefined || effect === "navigate" && control.kind === "click" && valuePath(control.inputPath)));
}

function validStageScope(stage, executionFormat) {
  const { openScope, useScope, effect, checks, controls } = stage;
  if (openScope === undefined && useScope === undefined) return true;
  if (executionFormat !== HOST_STAGE_FORMAT || effect === "navigate" ||
      checks.some(check => check.shadowHosts?.length ||
        canonicalJson(check.framePath ?? stage.framePath ?? []) !== canonicalJson(stage.framePath ?? []))) return false;
  if (openScope !== undefined) {
    return useScope === undefined && effect === "write" &&
      closed(openScope, ["selector", "shadowHosts"]) && selector(openScope.selector) && shadowPath(openScope.shadowHosts) &&
      controls?.some(control => control.kind === "click") &&
      checks.every(({ kind, phase }) => ["visible", "value"].includes(kind) && (phase === undefined || phase === "after"));
  }
  return useScope === true && stage.entryUrlInputPath === undefined && !controls?.some(control => control.shadowHosts?.length);
}

function reviewedStages(tool) {
  const { workflow, effect, checks } = tool;
  if (!closed(workflow, ["entry", "stages"]) || typeof workflow.entry !== "string" || !identifier.test(workflow.entry) ||
      !Array.isArray(workflow.stages) || !workflow.stages.length || workflow.stages.length > 12 ||
      !Array.isArray(checks) || checks.length || tool.framePath !== undefined) return null;
  const stages = new Map();
  for (const stage of workflow.stages) {
    if (!closed(stage, ["id", "pathPrefix", "effect", "checks", "framePath", "next", "pause", "controls", "entryUrlInputPath", "openScope", "useScope"]) ||
        typeof stage.id !== "string" || !identifier.test(stage.id) || stages.has(stage.id) ||
        !pathWithin(stage.pathPrefix, stage.pathPrefix) || !effects.includes(stage.effect) || !framePath(stage.framePath) ||
        stage.next !== undefined && (typeof stage.next !== "string" || !identifier.test(stage.next)) ||
        stage.pause !== undefined && (stage.pause !== true || stage.effect !== "read" || !stage.next) ||
        stage.effect === "navigate" && (!stage.next || stage.framePath?.length) ||
        stage.entryUrlInputPath !== undefined && (!valuePath(stage.entryUrlInputPath) || stage.entryUrlInputPath[0] === "$workflow") ||
        !validControls(stage.controls, stage.effect) || !validChecks(stage, { allowControlWrite: Boolean(stage.controls?.length) }) ||
        !validStageScope(stage, tool.executionFormat)) return null;
    stages.set(stage.id, stage);
  }
  const chain = [];
  const visited = new Set();
  for (let id = workflow.entry; id; id = stages.get(id).next) {
    if (!stages.has(id) || visited.has(id)) return null;
    const stage = stages.get(id);
    const previous = chain.at(-1);
    if (stage.useScope && (!(previous?.openScope || previous?.useScope) ||
        canonicalJson(stage.framePath ?? []) !== canonicalJson(previous.framePath ?? []))) return null;
    visited.add(id);
    chain.push(stage);
  }
  const strongest = chain.some(stage => stage.effect === "write") ? "write" : chain.some(stage => stage.effect === "navigate") ? "navigate" : "read";
  return visited.size === stages.size && strongest === effect && chain.reduce((total, stage) => total + stage.checks.length, 0) <= 32
    ? chain : null;
}

function validCheckInput(check) {
  if (check.kind === "committed") return typeof check.equals === "string" && check.equals.length <= 12_000;
  return !check.inputPath || (scalar(check.equals) && (typeof check.equals !== "string" || check.equals.length <= 12_000));
}

export function validateReviewedTool(tool, input) {
  try {
    if (!closed(tool, ["name", "description", "inputSchema", "effect", "framePath", "checks", "workflow", "executionFormat"]) ||
        typeof tool.name !== "string" || !identifier.test(tool.name) ||
        typeof tool.description !== "string" || !tool.description.trim() || tool.description.length > 2400 ||
        !effects.includes(tool.effect) || !framePath(tool.framePath) ||
        !record(tool.inputSchema) || tool.inputSchema.type !== "object" ||
        Object.hasOwn(tool.inputSchema.properties || {}, "type") ||
        canonicalJson(tool).length > 32_000 || !validSchema(tool.inputSchema)) return false;
    const staged = tool.workflow !== undefined;
    if (tool.executionFormat !== undefined && (tool.executionFormat !== HOST_STAGE_FORMAT || !staged)) return false;
    const stages = staged ? reviewedStages(tool) : [tool];
    if (!stages || (!staged && !validChecks(tool)) ||
        (staged && workflowKeys.some(key => Object.hasOwn(tool.inputSchema.properties || {}, key)))) return false;
    if (input === undefined) return true;
    return record(input) && canonicalJson(input).length <= 64_000 && accepts(tool.inputSchema, input) &&
      (!staged || workflowKeys.every(key => !Object.hasOwn(input, key))) &&
      stages.every(stage => checksFor(stage, input).every(check =>
        (staged && check.inputPath?.[0] === "$workflow") || validCheckInput(check)));
  } catch {
    return false;
  }
}

function resolvedValue(input, path, workflow) {
  return path[0] === "$workflow" && workflow ? valueAt(workflow, path.slice(1)) : valueAt(input, path);
}

export function checksFor(tool, input, workflow) {
  return tool.checks.map(check => ({
    ...check,
    framePath: check.framePath ?? tool.framePath ?? [],
    ...(check.inputPath && { equals: resolvedValue(input, check.inputPath, workflow) }),
  }));
}

export function bindWorkflowStage(stage, input, workflow) {
  const checks = checksFor(stage, input, workflow);
  const controls = stage.controls?.map(control => ({ ...control, ...(control.inputPath &&
    { equals: resolvedValue(input, control.inputPath, workflow) }) }));
  if (!checks.every(validCheckInput) || controls?.some(control => control.inputPath &&
      (typeof control.equals !== "string" || !control.equals || control.equals.length > 2_048))) return null;
  const entryUrl = stage.entryUrlInputPath && valueAt(input, stage.entryUrlInputPath);
  if (stage.entryUrlInputPath && (typeof entryUrl !== "string" || !entryUrl || entryUrl.length > 2_048)) return null;
  return { checks, controls, entryUrl };
}

export function isReviewedContinuationInput(input) {
  return closed(input, ["continuationId", "choiceId"]) &&
    typeof input.continuationId === "string" && identifier.test(input.continuationId) &&
    (!Object.hasOwn(input, "choiceId") || typeof input.choiceId === "string" && identifier.test(input.choiceId));
}
export function parseBrowserUrl(value) {
  try { return new URL(value); } catch { return null; }
}

export function pathWithin(pathname, prefix) {
  if (typeof prefix !== "string" || !prefix.startsWith("/") || /^\/\/|[?#\\\s]/u.test(prefix)) return false;
  const root = prefix.replace(/\/+$/u, "") || "/";
  return root === "/" || pathname === root || pathname.startsWith(root + "/");
}

export async function validateReviewedArtifact(artifact) {
  const tool = artifact?.reviewedTool;
  if (!validateReviewedTool(tool) || tool.name !== artifact.requiredToolName ||
      !Array.isArray(artifact.allowedEffects) || !artifact.allowedEffects.includes(tool.effect === "navigate" ? "write" : tool.effect) ||
      ((tool.effect === "navigate" || tool.workflow?.stages.some(stage => stage.effect === "navigate")) &&
        (!Array.isArray(artifact.candidateNavigationTransitions) ||
        !artifact.candidateNavigationTransitions.length)) ||
      tool.workflow?.stages.some(stage => !pathWithin(stage.pathPrefix, artifact.pathPrefix)) ||
      (artifact.allowedTools && !artifact.allowedTools.includes(tool.name)) ||
      !pathWithin(artifact.pathPrefix, artifact.pathPrefix) ||
      typeof artifact.origin !== "string" || parseBrowserUrl(artifact.origin)?.origin !== artifact.origin ||
      !["http:", "https:"].includes(parseBrowserUrl(artifact.origin)?.protocol) ||
      !digest.test(artifact.sha256 || "") || !digest.test(artifact.reviewedToolSha256 || "") ||
      typeof artifact.source !== "string" || !artifact.source.trim() || artifact.source.length > 160_000) return false;
  return await sha256(artifact.source) === artifact.sha256 &&
    await reviewedToolSha256(artifact.sha256, tool) === artifact.reviewedToolSha256;
}
