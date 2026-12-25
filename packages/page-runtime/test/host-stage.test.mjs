import assert from "node:assert/strict";
import test from "node:test";
import { parse } from "acorn";
import { compileHostStage, runHostStage, validateReviewedTool } from "../src/browser-session.js";

const moduleSource = body => "export async function runStage({ page, input, workflow }) {" + body + "}";
const draft = { fieldKey: "draft", kind: "committed", selector: "#draft", equals: "test message" };

test("host-stage branches on the bound workflow and issues only the requested operation", async () => {
  const compiled = compileHostStage(moduleSource(`
    if (workflow.stageId === "edit") {
      await page.fill("draft", input.message);
      return { ok: true };
    }
    return { ok: true, data: await page.evaluate("title") };
  `), parse);
  const calls = [];
  const operation = async (...args) => {
    calls.push(args);
    return { present: true, value: "title" };
  };
  const receipt = await runHostStage(compiled, {
    input: { message: "test message" }, workflow: { stageId: "edit" },
    tool: { effect: "write" }, checks: [draft], operation,
  });
  assert.deepEqual(receipt, { ok: true, writes: ["draft"], dispatched: true, attempts: 0 });
  assert.deepEqual(calls, [["fill", draft, "test message"]]);

  calls.length = 0;
  const title = { fieldKey: "title", kind: "value", selector: "#title" };
  const read = await runHostStage(compiled, {
    input: {}, workflow: { stageId: "read" }, tool: { effect: "read" }, checks: [title], operation,
  });
  assert.deepEqual(read, { ok: true, data: "title", writes: [], dispatched: false, attempts: 0 });
  assert.deepEqual(calls, [["read", title]]);
});

test("unapproved writes and arbitrary code cannot reach the browser driver", async () => {
  for (const code of [
    "return process.env;", "return input.constructor;", "return page.evaluate(() => document.body);",
    "if (false) { await page.click(input.selector); } return {ok:true};",
    "for (;;) { return {ok:true}; }",
  ]) assert.throws(() => compileHostStage(moduleSource(code), parse), /Unsupported host stage/);
  const compiled = compileHostStage(moduleSource('await page.fill("draft", "wrong"); return {ok:true};'), parse);
  const result = await runHostStage(compiled, {
    input: {}, workflow: { stageId: "edit" }, tool: { effect: "write" }, checks: [draft],
    operation() { assert.fail("a blocked stage must not dispatch"); },
  });
  assert.deepEqual(result, { ok: false, writes: [], dispatched: false, attempts: 1, code: "REVIEWED_HOST_STAGE_BLOCKED" });
});

test("host format is selected by reviewed staged metadata", () => {
  const tool = {
    executionFormat: "host-stage-js-v1", name: "read_record", description: "Read one selected record",
    effect: "read", inputSchema: { type: "object" }, checks: [],
    workflow: { entry: "read", stages: [
      { id: "read", effect: "read", pathPrefix: "/", checks: [{ kind: "visible", fieldKey: "title", selector: "h1" }] },
    ] },
  };
  assert.equal(validateReviewedTool(tool, {}), true);
  assert.equal(validateReviewedTool({ ...tool, executionFormat: "anything-else" }), false);
  assert.equal(validateReviewedTool({ ...tool, workflow: undefined }), false);
});
