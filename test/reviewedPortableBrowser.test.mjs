import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parse } from "acorn";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chromium } from "playwright-core";
import { readScopedCheck, runReviewedHandler } from "../packages/page-runtime/src/reviewed-tool-page.js";
import { createHostStageCdpDriver, performHostStageCdpAction } from "../packages/page-runtime/src/host-stage-cdp.js";
import { createBrowserSession, reviewedToolSha256 } from "../packages/page-runtime/src/browser-session.js";

const origin = "https://fixture.test";
const entry = origin + "/entry";
const enabled = process.env.WEBGPT_TEST_EXTENSION_CHROMIUM === "1";
const makePage = String.raw`<!doctype html><a id="open">Open editor</a><div id="shell"></div>
<script>
  const shell = document.querySelector("#shell");
  const root = shell.attachShadow({ mode: "open" });
  const link = document.querySelector("#open");
  link.addEventListener("click", event => {
    shell.dataset.receipt = String(event.defaultPrevented);
    root.innerHTML = '<div id="draft" contenteditable="true"><p><br></p></div>';
  });
</script>`;

async function isolatedRun(page, params, { native, beforeSend } = {}) {
  const session = await page.context().newCDPSession(page);
  try {
    const { frameTree } = await session.send("Page.getFrameTree");
    const { executionContextId } = await session.send("Page.createIsolatedWorld", {
      frameId: frameTree.frame.id, worldName: "fixture-reviewed",
    });
    const evaluate = async expression => {
      const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
        contextId: executionContextId, awaitPromise: true, returnByValue: true, expression,
      });
      assert.equal(exceptionDetails, undefined);
      return result.value;
    };
    if (!native) return await evaluate(`(${runReviewedHandler})(${JSON.stringify(params)})`);
    return await performHostStageCdpAction({
      evaluate, payload: params,
      send: async (method, args) => {
        await beforeSend?.();
        return session.send(method, args);
      },
    });
  } finally {
    await session.detach();
  }
}

const open = { fieldKey: "message", kind: "click", selector: "#open" };
const draft = { fieldKey: "editor", kind: "committed", selector: "#draft", shadowHosts: ["#shell"], equals: "unsent fixture draft" };
const openParams = {
  checks: [{ fieldKey: open.fieldKey, kind: "visible", selector: "#shell", phase: "before" }], workflow: { stageId: "open" }, tool: { effect: "write", controls: [open] },
  operation: { kind: "click", fieldKey: "message" } };
const draftParams = { checks: [draft, { ...draft, kind: "empty", equals: undefined }],
  workflow: { stageId: "edit" }, tool: { effect: "write" }, operation: { kind: "fill", fieldKey: "editor", value: draft.equals } };

test("committed witnesses identify missing, ambiguous, hidden, and non-editable controls", async t => {
  const dom = new JSDOM(`<!doctype html>
    <input class="duplicate"><input class="duplicate">
    <input id="hidden" style="visibility: hidden">
    <input id="readonly" readonly>
    <div id="static">Not a control</div>
    <div id="closed"></div>`, { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.HTMLElement.prototype.getClientRects = () => [{ width: 1, height: 1 }];
  window.document.querySelector("#closed").attachShadow({ mode: "closed" });

  const read = window.eval(`(${readScopedCheck})`);
  for (const [selector, issue, shadowHosts] of [
    ["#missing", "missing"],
    [".duplicate", "ambiguous"],
    ["#hidden", "hidden"],
    ["#readonly", "not_editable"],
    ["#static", "not_editable"],
    ["#query", "shadow_scope_unavailable", ["#closed"]],
  ]) {
    assert.deepEqual({ ...await read({ kind: "committed", selector, shadowHosts }) }, { present: false, issue });
  }
});

test("recipient value checks accept surrounding layout whitespace and preserve exact editable values", async t => {
  const dom = new JSDOM(`<!doctype html>
    <div id="recipient"></div>
    <div id="wrong"></div>
    <div id="internal"></div>
    <div id="numeric"></div>
    <input id="input">
    <div id="editor" contenteditable="true"></div>
  `, { runScripts: "outside-only" });
  t.after(() => dom.window.close());
  const { window } = dom;
  // jsdom has no layout or contenteditable status calculation.
  window.HTMLElement.prototype.getClientRects = () => [{ width: 1, height: 1 }];
  const setText = (id, value) => { window.document.getElementById(id).textContent = value; };
  const recipient = "Casey Morgan";
  const padded = "\n    Casey Morgan \n  ";
  const wrong = "\n    Casey Morgan Jr. \n  ";
  const internal = "\n    Casey  Morgan \n  ";
  const numeric = "\n    42 \n  ";
  setText("recipient", padded);
  setText("wrong", wrong);
  setText("internal", internal);
  setText("numeric", numeric);
  const inputValue = "    Casey Morgan   ";
  window.document.getElementById("input").value = inputValue;
  const editor = window.document.getElementById("editor");
  Object.defineProperty(editor, "isContentEditable", { value: true });
  setText("editor", padded);

  const read = window.eval(`(${readScopedCheck})`);
  for (const [selector, kind, equals, expected] of [
    ["#recipient", "value", recipient, recipient],
    ["#recipient", "value", undefined, padded],
    ["#wrong", "value", recipient, wrong],
    ["#internal", "value", recipient, internal],
    ["#numeric", "value", 42, numeric],
    ["#input", "value", recipient, inputValue],
    ["#input", "committed", recipient, inputValue],
    ["#editor", "value", recipient, padded],
    ["#editor", "committed", recipient, padded],
  ]) {
    const reading = await read({ kind, selector, equals });
    assert.equal(reading.present, true, `${kind} ${selector}`);
    assert.equal(reading.value, expected, `${kind} ${selector}`);
  }
});

test("portable reviewed anchors may open a same-document overlay without default navigation", {
  skip: !enabled && "Set WEBGPT_TEST_EXTENSION_CHROMIUM=1.",
  timeout: 20_000,
}, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || chromium.executablePath(),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  await page.route("**/*", async route => {
    requests.push(route.request().url());
    await route.fulfill({ body: makePage, contentType: "text/html" });
  });
  await page.goto(entry);
  await page.locator("#open").evaluate(el => { el.href = "/composer"; });
  assert.deepEqual(await isolatedRun(page, openParams), { ok: true, writes: [], attempts: 0, dispatched: true });
  assert.equal(await page.locator("#draft").textContent(), "");
  assert.equal(await page.locator("#shell").getAttribute("data-receipt"), "true");
  assert.deepEqual(requests, [entry]);
  assert.equal(page.url(), entry);

  for (const bad of [
    { href: "https://elsewhere.test/compose" },
    { href: "https://name:secret@fixture.test/compose" },
    { href: "javascript:void(0)" },
    { href: "/composer", target: "_blank" },
    { href: "/composer", download: "" },
    { href: "/composer", baseTarget: "_blank" },
    { href: "/composer", params: { tool: { ...openParams.tool, effect: "read" } } },
    { href: "/composer", params: { tool: { ...openParams.tool, controls: [] } } },
    { href: "/composer", params: { navigation: { origin, transitions: [{ toPathPrefix: "/elsewhere" }] } } },
  ]) {
    await page.goto(entry);
    await page.locator("#open").evaluate((el, attrs) => {
      for (const key of ["href", "target", "download"]) {
        if (Object.hasOwn(attrs, key)) el.setAttribute(key, attrs[key]);
      }
      if (attrs.baseTarget) {
        const base = document.createElement("base");
        base.target = attrs.baseTarget;
        document.head.append(base);
      }
    }, bad);
    assert.deepEqual(await isolatedRun(page, { ...openParams, ...bad.params }),
      { ok: false, writes: [], attempts: 1, dispatched: false });
    assert.equal(await page.locator("#shell").getAttribute("data-receipt"), null);
    assert.equal(page.url(), entry);
  }
  assert.ok(requests.every(url => url === entry));
});

test("portable browser fill writes an exact draft through an open shadow editor", {
  skip: !enabled && "Set WEBGPT_TEST_EXTENSION_CHROMIUM=1.",
  timeout: 20_000,
}, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || chromium.executablePath(),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ body: makePage, contentType: "text/html" }));
  await page.goto(entry);
  await page.locator("#open").click();
  assert.deepEqual(await isolatedRun(page, draftParams), { ok: true, writes: ["editor"], attempts: 0, dispatched: false });
  assert.equal(await page.locator("#draft").textContent(), draft.equals);
});

test("portable CDP fill delivers trusted editing to the exact target without submitting", {
  skip: !enabled && "Set WEBGPT_TEST_EXTENSION_CHROMIUM=1.",
  timeout: 20_000,
}, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || chromium.executablePath(),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.fulfill({ body: makePage, contentType: "text/html" }));
  const setup = async () => {
    await page.goto(entry);
    await page.locator("#open").click();
    await page.evaluate(() => {
      const shadow = document.querySelector("#shell").shadowRoot;
      const editor = shadow.querySelector("#draft");
      const form = document.createElement("form");
      const button = document.createElement("button");
      button.textContent = "Send";
      button.type = "submit";
      button.disabled = true;
      form.dataset.submits = "0";
      form.addEventListener("submit", event => {
        event.preventDefault();
        form.dataset.submits = "1";
      });
      shadow.append(form);
      form.append(editor, button);
      const other = document.createElement("input");
      other.id = "other";
      document.body.append(other);
      let nativeEdit = false;
      editor.addEventListener("beforeinput", event => {
        nativeEdit = event.isTrusted && event.inputType === "insertText";
      });
      editor.addEventListener("input", event => {
        if (nativeEdit && event.isTrusted) button.disabled = editor.textContent === "";
      });
    });
  };
  await setup();
  const receipt = await isolatedRun(page, draftParams, { native: true });
  assert.equal(receipt.ok, true);
  assert.equal(await page.locator("#draft").textContent(), draft.equals);
  assert.equal(await page.getByRole("button", { name: "Send" }).isEnabled(), true);
  assert.equal(await page.locator("form").getAttribute("data-submits"), "0");

  await setup();
  const multiline = "First line\nSecond line";
  const multilineCheck = { ...draft, equals: multiline };
  const multilineReceipt = await isolatedRun(page, {
    ...draftParams, checks: [multilineCheck, draftParams.checks[1]],
    operation: { ...draftParams.operation, value: multiline },
  }, { native: true });
  assert.equal(multilineReceipt.ok, true);
  assert.deepEqual(await page.evaluate(readScopedCheck, multilineCheck), { present: true, value: multiline });
  assert.equal(await page.getByRole("button", { name: "Send" }).isEnabled(), true);
  assert.equal(await page.locator("form").getAttribute("data-submits"), "0");

  await setup();
  await assert.rejects(isolatedRun(page, draftParams, {
    native: true,
    beforeSend: () => page.locator("#other").focus(),
  }), /did not confirm trusted input/);
  assert.equal(await page.locator("#other").inputValue(), "");
  assert.equal(await page.locator("#draft").textContent(), "");
  assert.equal(await page.getByRole("button", { name: "Send" }).isDisabled(), true);
  assert.equal(await page.locator("form").getAttribute("data-submits"), "0");
});


test("cold direct entry drafts only in the newly opened composer when both display the same recipient", {
  skip: !enabled && "Set WEBGPT_TEST_EXTENSION_CHROMIUM=1.",
  timeout: 20_000,
}, async t => {
  const browser = await chromium.launch({
    executablePath: process.env.WEBGPT_TEST_CHROMIUM_EXECUTABLE || chromium.executablePath(),
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  await page.route("**/*", async route => {
    requests.push(route.request().url());
    await route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <button id="open">Message</button><aside id="shell"></aside>
      <script>
        const shadow = document.querySelector("#shell").attachShadow({ mode: "open" });
        function addComposer(text) {
          const panel = document.createElement("div");
          panel.setAttribute("role", "dialog");
          panel.innerHTML = '<h2>Fixture recipient</h2><p class="history">Previous message</p>' +
            '<div role="textbox" contenteditable="true"></div><button disabled>Send</button>';
          const editor = panel.querySelector('[role="textbox"]');
          editor.textContent = text;
          editor.addEventListener("input", event => {
            if (event.isTrusted) panel.querySelector("button").disabled = editor.textContent === "";
          });
          shadow.append(panel);
        }
        addComposer("Keep this existing draft");
        document.querySelector("#open").addEventListener("click", () => {
          if (location.search) addComposer(""); else setTimeout(() => addComposer(""), 160);
        });
      </script>` });
  });
  const comparison = entry + "?unscoped";
  await page.goto(comparison);
  const cdp = await page.context().newCDPSession(page);
  const driver = createHostStageCdpDriver({ send: (method, params) => cdp.send(method, params), tabId: "fixture", parse });
  const source = `export async function runStage({ page, input, workflow }) {
    if (workflow.stageId === "open") {
      await page.click("message");
      return {ok:true};
    }
    await page.fill("draft", input.text);
    return {ok:true};
  }`;
  const sha256 = createHash("sha256").update(source).digest("hex");
  const recipient = { kind: "value", fieldKey: "recipient", selector: "h2", inputPath: ["name"] };
  const scopedTool = {
    name: "draft_fixture", description: "Draft in the reviewed composer.", effect: "write", checks: [],
    executionFormat: "host-stage-js-v1",
    inputSchema: { type: "object", properties: { name: { type: "string" }, text: { type: "string" } },
      required: ["name", "text"], additionalProperties: false },
    workflow: { entry: "open", stages: [
      { id: "open", pathPrefix: "/entry", effect: "write", next: "draft",
        openScope: { selector: 'div[role="dialog"]', shadowHosts: ["#shell"] },
        controls: [{ fieldKey: "message", kind: "click", selector: "#open" }],
        checks: [{ ...recipient, phase: "after" }, { kind: "visible", fieldKey: "dialog", selector: ":scope" },
          { kind: "visible", fieldKey: "editor", selector: 'div[role="textbox"]' }] },
      { id: "draft", pathPrefix: "/entry", effect: "write", useScope: true,
        checks: [{ ...recipient, phase: "both" },
          { kind: "empty", fieldKey: "draft", selector: 'div[role="textbox"]' },
          { kind: "committed", fieldKey: "draft", selector: 'div[role="textbox"]', inputPath: ["text"] },
          { kind: "unchanged", fieldKey: "history", selector: ".history" },
          { kind: "visible", fieldKey: "sendEnabled", selector: "button:enabled" }] },
    ] },
  };
  const unscopedTool = structuredClone(scopedTool);
  for (const stage of unscopedTool.workflow.stages) {
    delete stage.openScope;
    delete stage.useScope;
    stage.checks = stage.checks.map(check => ({
      ...check, shadowHosts: ["#shell"], selector: check.selector === ":scope" ? 'div[role="dialog"]' : check.selector,
    }));
  }
  async function invoke(reviewedTool) {
    const hash = await reviewedToolSha256(sha256, reviewedTool);
    const artifact = { origin, pathPrefix: "/entry", source, sha256, reviewedTool, reviewedToolSha256: hash,
      allowedEffects: ["write"], requiredToolName: reviewedTool.name };
    const session = createBrowserSession();
    return session.invokeReviewedTool({ artifact, driver, operationId: "draft-fixture",
      authority: { mode: "active", sha256, reviewedToolSha256: hash },
      input: { name: "Fixture recipient", text: draft.equals } });
  }

  const ambiguous = await invoke(unscopedTool);
  assert.equal(ambiguous.code, "REVIEWED_SCOPE_AMBIGUOUS");
  assert.deepEqual(await page.getByRole("textbox").allTextContents(), ["Keep this existing draft", ""]);

  await page.goto(entry);
  const result = await invoke(scopedTool);
  assert.equal(result.status, "verified", JSON.stringify(result));
  assert.ok(result.checks.every(check => check.passed));
  assert.deepEqual(await page.getByRole("textbox").allTextContents(), ["Keep this existing draft", draft.equals]);
  assert.equal(await page.getByRole("dialog").nth(0).getByRole("button", { name: "Send" }).isDisabled(), true);
  assert.equal(await page.getByRole("dialog").nth(1).getByRole("button", { name: "Send" }).isEnabled(), true);
  assert.deepEqual(requests, [comparison, entry]);
});
