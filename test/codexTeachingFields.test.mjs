import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { blockedTeachingWrite } from "../apps/extension-host/src/background/runtime/codexVerification.js";

test("teaching reserves reviewed write fields in the live DOM without blocking unrelated edits", () => {
  const { window } = new JSDOM(`
    <input id="search">
    <section id="wrapper"><div contenteditable="true" class="draft" id="composer"><span id="cursor"></span></div></section>
    <div contenteditable="true" class="draft" id="other-composer"></div>
  `, { runScripts: "outside-only" });
  try {
    const state = { controls: [
      { id: "suggestion", selector: "#search" }, { id: "editor", selector: "#composer" },
      { id: "child", selector: "#cursor" }, { id: "container", selector: "#wrapper" },
      { id: "other", selector: "#other-composer" },
    ] };
    const { document } = window;
    window.WebGPTRunnerModules = { resolver: {
      getControlById: (observation, id) => observation.controls.find(control => control.id === id),
      resolveElement: control => ({ el: document.querySelector(control.selector) }),
    } };
    const check = (actions, protectedFields = ["[class=draft]"]) => window.eval(
      `(${blockedTeachingWrite})(${JSON.stringify(state)},${JSON.stringify(actions)},${JSON.stringify(protectedFields)})`);
    const fill = targetId => ({ type: "fill", targetId });
    assert.equal(check([fill("suggestion")]), -1);
    assert.equal(check([fill("suggestion"), fill("editor")]), 1);
    assert.equal(check([fill("child")]), 0);
    assert.equal(check([fill("container")]), 0);
    assert.equal(check([fill("other")]), 0);
    assert.equal(check([{ type: "press", key: "Backspace", targetId: "editor" }]), 0);
    assert.equal(check([{ type: "press", key: "Tab", targetId: "editor" }]), -1);
    document.getElementById("composer").focus();
    assert.equal(check([{ type: "press", key: "Delete" }]), 0);
    assert.equal(check([fill("suggestion")], ["["]), 0);
    assert.equal(check([fill("suggestion")], ["#another-page-editor"]), -1);
  } finally {
    window.close();
  }
});
