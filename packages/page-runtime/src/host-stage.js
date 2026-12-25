export const HOST_STAGE_FORMAT = "host-stage-js-v1";

const inputs = ["page", "input", "workflow"];
const methods = new Set(["read", "evaluate", "fill", "click", "press"]);
const propertiesDenied = new Set(["__proto__", "prototype", "constructor"]);
const maxNodes = 512;

function requireStage(condition) {
  if (!condition) throw new Error("Unsupported host stage JavaScript.");
}

function key(node) {
  const value = node?.name ?? node?.value;
  requireStage(typeof value === "string" && !propertiesDenied.has(value));
  return value;
}

// Interpret a small subset instead of loading authored modules into the host process.
// Browser capabilities enter only through the validated page calls below.
export function compileHostStage(source, parse) {
  requireStage(typeof source === "string" && source.length <= 24_000 && typeof parse === "function");
  const { body } = parse(source, { ecmaVersion: 2022, sourceType: "module" });
  requireStage(body.length === 1 && body[0].type === "ExportNamedDeclaration");
  const fn = body[0].declaration;
  requireStage(fn?.type === "FunctionDeclaration" && fn.async && !fn.generator &&
    fn.id.name === "runStage" && fn.params.length === 1 && fn.params[0]?.type === "ObjectPattern");
  const names = fn.params[0].properties.map(property => {
    requireStage(property.type === "Property" && property.shorthand && !property.computed);
    return key(property.key);
  });
  requireStage(names.length === inputs.length && inputs.every(name => names.includes(name)));

  let count = 0;
  function node() {
    requireStage(++count <= maxNodes);
  }
  function expression(expr, scope) {
    node();
    switch (expr?.type) {
      case "Literal":
        requireStage(expr.value === null || ["string", "boolean", "number"].includes(typeof expr.value));
        return;
      case "Identifier":
        requireStage(expr.name !== "page" && scope.has(expr.name));
        return;
      case "ObjectExpression":
        for (const property of expr.properties) {
          requireStage(property.type === "Property" && property.kind === "init" && !property.computed && !property.method);
          key(property.key);
          expression(property.value, scope);
        }
        return;
      case "ArrayExpression":
        return expr.elements.forEach(item => expression(item, scope));
      case "MemberExpression":
        requireStage(!expr.computed && !expr.optional);
        key(expr.property);
        return expression(expr.object, scope);
      case "AwaitExpression":
        return expression(expr.argument, scope);
      case "UnaryExpression":
        requireStage(expr.operator === "!");
        return expression(expr.argument, scope);
      case "ConditionalExpression":
        return [expr.test, expr.consequent, expr.alternate].forEach(part => expression(part, scope));
      case "BinaryExpression":
        requireStage(["===", "!==", "+"].includes(expr.operator));
        return [expr.left, expr.right].forEach(part => expression(part, scope));
      case "LogicalExpression":
        requireStage(["&&", "||", "??"].includes(expr.operator));
        return [expr.left, expr.right].forEach(part => expression(part, scope));
      case "CallExpression": {
        const callee = expr.callee;
        requireStage(!expr.optional && callee?.type === "MemberExpression" && !callee.computed && !callee.optional &&
          callee.object?.type === "Identifier" && callee.object.name === "page");
        const method = key(callee.property);
        requireStage(methods.has(method) && expr.arguments.length === (method === "fill" || method === "press" ? 2 : 1) &&
          expr.arguments[0]?.type === "Literal" && typeof expr.arguments[0].value === "string" &&
          Boolean(expr.arguments[0].value));
        return expr.arguments.forEach(arg => expression(arg, scope));
      }
      default:
        requireStage(false);
    }
  }
  function statement(stmt, scope) {
    node();
    switch (stmt?.type) {
      case "BlockStatement": {
        const local = new Set(scope);
        return stmt.body.forEach(line => statement(line, local));
      }
      case "IfStatement":
        expression(stmt.test, scope);
        requireStage(stmt.consequent.type === "BlockStatement" || stmt.consequent.type === "ReturnStatement");
        statement(stmt.consequent, new Set(scope));
        if (stmt.alternate) statement(stmt.alternate, new Set(scope));
        return;
      case "VariableDeclaration":
        requireStage(stmt.kind === "const" && stmt.declarations.length === 1);
        for (const decl of stmt.declarations) {
          requireStage(decl.id.type === "Identifier" && !scope.has(key(decl.id)));
          expression(decl.init, scope);
          scope.add(decl.id.name);
        }
        return;
      case "ExpressionStatement":
        return expression(stmt.expression, scope);
      case "ReturnStatement":
        return expression(stmt.argument, scope);
      default:
        requireStage(false);
    }
  }
  statement(fn.body, new Set(inputs));
  return fn.body;
}

async function execute(body, bindings, page) {
  async function expression(expr, env) {
    switch (expr.type) {
      case "Literal": return expr.value;
      case "Identifier": return env.get(expr.name);
      case "AwaitExpression": return expression(expr.argument, env);
      case "UnaryExpression": return !await expression(expr.argument, env);
      case "ObjectExpression": {
        const value = Object.create(null);
        for (const property of expr.properties) value[key(property.key)] = await expression(property.value, env);
        return value;
      }
      case "ArrayExpression": {
        const items = [];
        for (const item of expr.elements) items.push(await expression(item, env));
        return items;
      }
      case "MemberExpression": {
        const object = await expression(expr.object, env);
        return object == null ? undefined : Object.getOwnPropertyDescriptor(object, key(expr.property))?.value;
      }
      case "ConditionalExpression":
        return expression(await expression(expr.test, env) ? expr.consequent : expr.alternate, env);
      case "BinaryExpression": {
        const left = await expression(expr.left, env);
        const right = await expression(expr.right, env);
        if (expr.operator === "===") return left === right;
        if (expr.operator === "!==") return left !== right;
        requireStage(typeof left === "string" && typeof right === "string");
        requireStage(left.length + right.length <= 16_000);
        return left + right;
      }
      case "LogicalExpression": {
        const left = await expression(expr.left, env);
        const takeRight = expr.operator === "&&" ? Boolean(left) : expr.operator === "||" ? !left : left == null;
        return takeRight ? expression(expr.right, env) : left;
      }
      case "CallExpression": {
        const args = [];
        for (const arg of expr.arguments) args.push(await expression(arg, env));
        return page(key(expr.callee.property), ...args);
      }
      default: requireStage(false);
    }
  }
  async function statement(stmt, env) {
    switch (stmt.type) {
      case "BlockStatement": {
        const local = new Map(env);
        for (const line of stmt.body) {
          const result = await statement(line, local);
          if (result) return result;
        }
        return undefined;
      }
      case "IfStatement": {
        const branch = await expression(stmt.test, env) ? stmt.consequent : stmt.alternate;
        return branch && statement(branch, new Map(env));
      }
      case "VariableDeclaration":
        for (const decl of stmt.declarations) env.set(decl.id.name, await expression(decl.init, env));
        return undefined;
      case "ExpressionStatement":
        await expression(stmt.expression, env);
        return undefined;
      case "ReturnStatement":
        return { value: await expression(stmt.argument, env) };
      default: requireStage(false);
    }
  }
  return (await statement(body, new Map(Object.entries(bindings))))?.value;
}

export async function runHostStage(compiled, { input, workflow, tool, checks, operation }) {
  const writes = [];
  let dispatched = false;
  let reads = 0;
  try {
    const result = await execute(compiled, { input, workflow }, async (method, fieldKey, value) => {
      if (method === "read" || method === "evaluate") {
        const check = checks.find(item => item.fieldKey === fieldKey && ["visible", "value", "committed"].includes(item.kind));
        requireStage(check && ++reads <= 16);
        const reading = await operation("read", check);
        requireStage(reading?.present === true);
        return reading.value ?? null;
      }
      if (method === "fill") {
        const check = checks.find(item => item.fieldKey === fieldKey && item.kind === "committed" && item.equals === value);
        requireStage(tool.effect === "write" && check && typeof value === "string" && !writes.includes(fieldKey));
        dispatched = true;
        await operation("fill", check, value);
        writes.push(fieldKey);
        return;
      }
      const control = tool.controls?.find(item => item.fieldKey === fieldKey && item.kind === method &&
        (method !== "press" || item.key === value));
      requireStage(tool.effect !== "read" && control && !dispatched);
      dispatched = true;
      await operation(method, control, value);
    });
    requireStage(result?.ok === true && Object.keys(result).every(name => ["ok", "data", "choices"].includes(name)) &&
      JSON.stringify(result).length <= 16_000);
    return { ...result, writes, dispatched, attempts: 0 };
  } catch {
    return { ok: false, writes, dispatched, attempts: 1, code: "REVIEWED_HOST_STAGE_BLOCKED" };
  }
}
