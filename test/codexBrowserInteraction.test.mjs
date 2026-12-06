import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { runScopedBrowserAction, scopedInteractionRequest } from "../apps/extension-host/src/background/runtime/codexBrowserInteraction.js";

function fixture(t, markup) {
  const expectedUrl = "https://example.test/fixture";
  const origin = new URL(expectedUrl).origin;
  const { window } = new JSDOM(markup, { url: expectedUrl, runScripts: "outside-only" });
  window.URL.parse = URL.parse;
  window.HTMLElement.prototype.getClientRects = () => [{ width: 10, height: 10 }];
  t.after(() => window.close());
  return { document: window.document, run(action, extra = {}) {
    const params = { expectedUrl, origin, protectedFields: [], action: scopedInteractionRequest(action), ...extra };
    return window.eval(`(${runScopedBrowserAction})(${JSON.stringify(params)})`);
  } };
}

test("direct scoped clicks work without an extracted target ID", t => {
  const { document, run } = fixture(t, '<section id="host"></section>');
  const root = document.querySelector("#host").attachShadow({ mode: "open" });
  root.innerHTML = '<div data-trigger>Open panel</div><section hidden>Panel</section>';
  const panel = root.querySelector("section");
  root.querySelector("[data-trigger]").addEventListener("click", () => { panel.hidden = false; });
  const result = run({ type: "click", selector: "[data-trigger]", shadowHosts: ["#host"] });
  assert.equal(result.ok, true);
  assert.equal(panel.hidden, false);
});

test("live scoped actions reject ambiguous targets, mismatched documents and off-site links", t => {
  const { document, run } = fixture(t, '<button>One</button><button>Two</button><a href="https://elsewhere.test" id="outside">Help</a>');
  let clicks = 0;
  document.addEventListener("click", () => { clicks += 1; });
  assert.equal(run({ type: "click", selector: "button" }).code, "BROWSER_INTERACTION_TARGET_AMBIGUOUS");
  assert.equal(run({ type: "click", selector: "#outside" }).code, "BROWSER_INTERACTION_DESTINATION_OUT_OF_SCOPE");
  assert.equal(run({ type: "click", selector: "button" }, { expectedUrl: "https://example.test/elsewhere" }).code,
    "BROWSER_INTERACTION_DOCUMENT_STALE");
  assert.equal(clicks, 0);
});

test("independent actions keep submission and verification fields protected", t => {
  const { document, run } = fixture(t, `<form id="draft"><input id="title"><button id="save">Confirm</button></form>
    <button type="button" id="open">Open input</button>`);
  let submissions = 0;
  document.querySelector("form").addEventListener("submit", event => { event.preventDefault(); submissions += 1; });
  assert.equal(run({ type: "click", selector: "#save" }).code, "BROWSER_INTERACTION_CONTROL_RESTRICTED");
  assert.equal(run({ type: "press", selector: "#title", key: "Enter" }).code, "BROWSER_INTERACTION_CONTROL_RESTRICTED");
  assert.equal(run({ type: "fill", selector: "#title", value: "Reserved" }, { protectedFields: ["#title"] }).code,
    "TEACHING_VERIFICATION_FIELD_PROTECTED");
  assert.equal(document.querySelector("#title").value, "");
  assert.equal(run({ type: "fill", selector: "#title", value: "Current input" }).committed, true);
  assert.equal(document.querySelector("#title").value, "Current input");
  assert.equal(submissions, 0);
});
