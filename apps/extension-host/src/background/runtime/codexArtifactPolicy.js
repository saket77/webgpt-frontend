const globals = new Set([
  "document", "location", "undefined", "Array", "Object", "String", "Boolean", "Number", "URL", "Error",
]);

const readableMembers = new Set([
  "WebGPTContentAdapters", "WebGPTConnectorTools", "register",
  "URL", "href", "origin", "protocol", "hostname", "port", "pathname",
  "querySelector", "querySelectorAll", "getAttribute", "hasAttribute", "matches", "closest",
  "isConnected", "isContentEditable", "textContent", "innerText", "tagName", "nodeType", "nodeName",
  "children", "childNodes", "firstChild", "getClientRects", "ownerDocument", "value", "checked", "selected", "disabled",
  "length", "trim", "trimEnd", "trimStart", "startsWith", "endsWith", "includes", "toLowerCase", "toUpperCase",
  "map", "filter", "find", "some", "every", "from", "isArray", "keys", "entries", "isFinite", "isInteger", "test", "split", "join",
  "state", "controls", "id", "selector", "role", "label", "ariaLabel", "type", "tag", "controlType",
  "visible", "enabled", "fieldKey", "currentValue", "fieldValues", "message",
  "primitives", "fillElement", "clickElement", "pressElement", "resolveElement", "domUtils", "isVisible", "isEnabled",
  "workflow", "stageId", "data", "choice", "choices", "description",
  "ok", "code", "detail", "committed", "sent", "reason", "url", "document",
]);

const forbiddenKeys = new Set(["constructor", "prototype", "__proto__"]);
const constructorNames = new Set(["URL", "Error"]);
const browserRoots = new Set(["window", "globalThis"]);
const registryNames = new Set(["WebGPTContentAdapters", "WebGPTConnectorTools"]);
const adapterIdPattern = /^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/u;
// Keep the capability map format aligned with the bundled page-runtime registry.
const capabilityIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;
const operationNamePattern = /^[a-z][a-z0-9_]{0,127}$/u;
const namedBlockedMembers = new Set([
  "append", "assign", "click", "cookie", "defaultView", "dispatchEvent", "focus", "innerHTML", "localStorage",
  "outerHTML", "replaceChildren", "sendBeacon", "sessionStorage", "setAttribute", "submit",
]);
const pureSyntax = new Set([
  "ExpressionStatement", "IfStatement", "ReturnStatement", "ThrowStatement", "TryStatement",
  "BinaryExpression", "LogicalExpression", "ConditionalExpression",
  "ArrayExpression", "ObjectExpression", "SpreadElement", "TemplateLiteral", "TemplateElement",
  "ChainExpression", "EmptyStatement", "CatchClause",
]);

function policyError(code, problem, position) {
  const where = Number.isInteger(position?.line) ? ` at line ${position.line}` : "";
  return Object.assign(new Error(`The scoped browser execution policy rejected ${problem}${where}.`), { code });
}

function check(condition, node, problem) {
  if (!condition) throw policyError("ADAPTER_SOURCE_POLICY_REJECTED", problem || node?.type || "the adapter wrapper",
    node?.loc?.start);
}

export function validAdapterId(value) {
  return typeof value === "string" && value.length <= 100 && adapterIdPattern.test(value);
}

export function validCapabilityId(value) {
  return typeof value === "string" && value.length <= 128 && capabilityIdPattern.test(value);
}

export function validOperationName(value) {
  return typeof value === "string" && operationNamePattern.test(value);
}

function propertyName(node) {
  if (node.type === "Identifier") return node.name;
  check(node.type === "Literal" && typeof node.value === "string", node);
  return node.value;
}

function bindings(node, scope, mutable = false) {
  if (node.type === "Identifier") {
    check(!forbiddenKeys.has(node.name) && !browserRoots.has(node.name), node, "a restricted variable binding");
    scope.set(node.name, mutable);
  } else if (node.type === "ObjectPattern") {
    for (const slot of node.properties) {
      check(slot.type === "Property" && !slot.computed && readableMembers.has(propertyName(slot.key)), slot,
        "a restricted destructured property");
      bindings(slot.value, scope, mutable);
    }
  } else {
    check(false, node);
  }
}

function declareVariables(node, scope) {
  check(node.kind === "const" || node.kind === "let", node, "a variable declaration other than const or let");
  for (const declaration of node.declarations) bindings(declaration.id, scope, node.kind === "let");
}

function block(node, outer, context) {
  const inner = new Map(outer);
  for (const statement of node.body) {
    if (statement.type === "VariableDeclaration") {
      declareVariables(statement, inner);
    } else if (statement.type === "FunctionDeclaration") {
      bindings(statement.id, inner);
    }
  }
  for (const statement of node.body) visit(statement, inner, context);
}

function checkLocalWrite(target, scope, expression) {
  check(target.type === "Identifier" && scope.get(target.name) === true, expression,
    "assignment syntax that does not target a local let binding");
}

function visit(node, scope, context) {
  if (!node) return;
  switch (node.type) {
    case "Identifier":
      check(scope.has(node.name) || globals.has(node.name), node, "an unavailable variable or browser global");
      return;
    case "Literal":
      return;
    case "Program":
    case "BlockStatement":
      block(node, scope, context);
      return;
    case "VariableDeclaration":
      for (const declaration of node.declarations) visit(declaration.init, scope, context);
      return;
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression": {
      check(!node.generator, node, "a generator function");
      const inner = new Map(scope);
      if (node.id) bindings(node.id, inner);
      for (const parameter of node.params) bindings(parameter, inner);
      visit(node.body, inner, context);
      return;
    }
    case "AssignmentExpression":
      checkLocalWrite(node.left, scope, node);
      visit(node.right, scope, context);
      return;
    case "UpdateExpression":
      checkLocalWrite(node.argument, scope, node);
      return;
    case "ForStatement":
    case "ForOfStatement":
    case "WhileStatement":
    case "DoWhileStatement": {
      const loop = { ...context, inLoop: true };
      const header = node.init ?? node.left;
      const inner = new Map(scope);
      if (header?.type === "VariableDeclaration") declareVariables(header, inner);
      if (node.type === "ForOfStatement") {
        check(!node.await, node, "a for-await loop");
        if (header.type !== "VariableDeclaration") checkLocalWrite(header, scope, node);
      }
      visit(header, inner, loop);
      visit(node.right, inner, loop);
      visit(node.test, inner, loop);
      visit(node.update, inner, loop);
      visit(node.body, inner, loop);
      return;
    }
    case "BreakStatement":
    case "ContinueStatement":
      check(context.inLoop && !node.label, node, "a break or continue outside a supported loop");
      return;
    case "AwaitExpression":
      check(!context.inLoop, node, "await inside a synchronous loop");
      visit(node.argument, scope, context);
      return;
    case "MemberExpression": {
      const isField = !node.object.computed && node.object.type === "MemberExpression" &&
        node.object.property.name === "fieldValues";
      const scopedField = isField && (node.property.type === "Identifier" ||
        node.property.type === "Literal" && typeof node.property.value === "string") &&
        context.fields.has(propertyName(node.property));
      if (node.computed) {
        check(node.property.type === "Literal" && (scopedField ||
          Number.isSafeInteger(node.property.value) && node.property.value >= 0), node, "a restricted computed property");
      } else {
        const name = node.property.name;
        check(node.property.type === "Identifier" && (scopedField || readableMembers.has(name)), node,
          namedBlockedMembers.has(name) ? `the restricted property .${name}` : "a property outside the adapter API");
      }
      if (node.object.type === "Identifier" && browserRoots.has(node.object.name)) {
        check(!node.computed && registryNames.has(node.property.name), node, "a restricted browser-global property");
      } else {
        visit(node.object, scope, context);
      }
      return;
    }
    case "Property":
      check(!node.computed && node.kind === "init" && !forbiddenKeys.has(propertyName(node.key)), node);
      visit(node.value, scope, context);
      return;
    case "UnaryExpression":
      check(["!", "+", "-", "typeof", "void"].includes(node.operator), node);
      visit(node.argument, scope, context);
      return;
    case "CallExpression":
      visit(node.callee, scope, context);
      for (const arg of node.arguments) visit(arg, scope, context);
      return;
    case "NewExpression":
      check(node.callee.type === "Identifier" && constructorNames.has(node.callee.name), node, "a restricted constructor");
      for (const arg of node.arguments) visit(arg, scope, context);
      return;
    default:
      check(pureSyntax.has(node.type), node);
      for (const [key, child] of Object.entries(node)) {
        if (node.type === "CatchClause" && (key === "param" || key === "body")) continue;
        if (Array.isArray(child)) child.forEach(item => item?.type && visit(item, scope, context));
        else if (child?.type) visit(child, scope, context);
      }
      if (node.type === "CatchClause") {
        const inner = new Map(scope);
        if (node.param) bindings(node.param, inner);
        visit(node.body, inner, context);
      }
  }
}

function resolveConstant(node, constants) {
  return node?.type === "Identifier" ? constants.get(node.name) : node;
}

function declaredValue(node, constants) {
  const value = resolveConstant(node, constants);
  return value?.type === "Literal" ? value.value : undefined;
}

function literalProperty(object, name) {
  if (object?.type !== "ObjectExpression") return;
  for (let index = object.properties.length - 1; index >= 0; --index) {
    const property = object.properties[index];
    // A later spread could override the property with an arbitrary value.
    if (property.type === "SpreadElement") return;
    if (propertyName(property.key) === name) return property.value;
  }
}

function declarationError(message, node) {
  const line = node?.loc?.start.line;
  return Object.assign(new Error(line ? `${message} See line ${line}.` : message), {
    code: "ADAPTER_DECLARATION_INVALID",
  });
}

function assertAdapterDeclaration(wrapper, { adapterId, requiredCapability, requiredToolName }) {
  const constants = new Map();
  let foundAdapter = false;
  for (const statement of wrapper.callee.body.body || []) {
    if (statement.type === "VariableDeclaration" && statement.kind === "const") {
      for (const declaration of statement.declarations) {
        if (declaration.id.type === "Identifier") {
          constants.set(declaration.id.name, resolveConstant(declaration.init, constants));
        }
      }
      continue;
    }
    const call = statement.expression;
    if (call?.type !== "CallExpression" || call.callee.type !== "MemberExpression" ||
        call.callee.computed || call.callee.property.name !== "register") continue;
    const receiver = resolveConstant(call.callee.object, constants);
    if (receiver?.type !== "MemberExpression" || receiver.computed ||
        receiver.object.type !== "Identifier" || !browserRoots.has(receiver.object.name) ||
        receiver.property.name !== "WebGPTContentAdapters") continue;
    const adapter = resolveConstant(call.arguments[0], constants);
    if (foundAdapter || call.arguments.length !== 1 || declaredValue(literalProperty(adapter, "id"), constants) !== adapterId) {
      throw declarationError(`Declare one adapter with ID "${adapterId}" in a top-level WebGPTContentAdapters.register({ ... }) call.`, call);
    }
    const provides = resolveConstant(literalProperty(adapter, "provides"), constants);
    const expected = `Declare provides: { "${requiredCapability}": "${requiredToolName}" } on the registered adapter.`;
    if (provides?.type !== "ObjectExpression" || provides.properties.length > 32) {
      throw declarationError(expected, provides || call);
    }
    const capabilities = new Map();
    for (const entry of provides.properties) {
      const capability = entry.type === "Property" ? propertyName(entry.key) : undefined;
      const operation = entry.type === "Property" && declaredValue(entry.value, constants);
      if (!validCapabilityId(capability) || !validOperationName(operation) || capabilities.has(capability)) {
        throw declarationError(`${expected} All capability IDs must use lowercase, dot-separated segments and valid operation names.`, entry);
      }
      capabilities.set(capability, operation);
    }
    if (capabilities.get(requiredCapability) !== requiredToolName) throw declarationError(expected, provides);
    foundAdapter = true;
  }
  if (!foundAdapter) throw declarationError("Declare the adapter and its provides map in a top-level WebGPTContentAdapters.register({ ... }) call.");
}

export function assertScopedAdapterSource(source, parse, fieldKeys = [], contract) {
  let syntax;
  try {
    syntax = parse(source, { ecmaVersion: "latest", sourceType: "script", locations: true });
  } catch (error) {
    throw policyError("ADAPTER_SOURCE_SYNTAX_INVALID", "invalid JavaScript syntax", error.loc);
  }
  check(syntax.body.length === 1 && syntax.body[0].type === "ExpressionStatement", syntax, "the adapter wrapper");
  const wrapper = syntax.body[0].expression;
  check(wrapper.type === "CallExpression" && wrapper.arguments.length === 0 &&
    ["FunctionExpression", "ArrowFunctionExpression"].includes(wrapper.callee.type) &&
    wrapper.callee.params.length === 0 && !wrapper.callee.async, wrapper, "the adapter wrapper");
  const fields = new Set(fieldKeys.filter(key => !forbiddenKeys.has(key)));
  visit(syntax, new Map(), { fields, inLoop: false });
  if (contract) assertAdapterDeclaration(wrapper, contract);
}
