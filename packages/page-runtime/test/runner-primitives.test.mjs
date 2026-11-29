import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const runnerSource = name => readFileSync(new URL(`../src/content-scripts/runner/${name}.js`, import.meta.url), "utf8");
const domUtilsSource = runnerSource("domUtils");
const primitivesSource = runnerSource("primitives");

function editableFixture({ originalText = "", attachment = false, commandOk = true, clipboardAvailable = true } = {}) {
  const commands = [];
  const events = [];
  const pasteEvents = [];
  const paragraph = {};
  const selection = {
    isCollapsed: true,
    anchorNode: null,
    removeAllRanges() { this.anchorNode = null; },
    addRange(range) { this.anchorNode = range.target; },
  };
  const document = {
    defaultView: clipboardAvailable ? {
      DataTransfer: class DataTransfer {
        data = new Map();
        setData(type, value) { this.data.set(type, value); }
      },
      ClipboardEvent: class ClipboardEvent extends Event {
        constructor(type, options) {
          super(type, options);
          this.clipboardData = options.clipboardData;
        }
      },
    } : {},
    getSelection: () => selection,
    createRange: () => ({
      selectNodeContents(target) { this.target = target; },
      collapse() {},
    }),
    execCommand(...args) {
      commands.push(args);
      return commandOk;
    },
  };
  const editor = {
    ownerDocument: document,
    tagName: "DIV",
    textContent: originalText,
    contentEditable: "true",
    isConnected: true,
    isContentEditable: true,
    closest: () => null,
    querySelector: selector => selector === "p" ? paragraph : attachment ? {} : null,
    contains: node => node === paragraph,
    scrollIntoView() {},
    focus() { document.activeElement = this; },
    hasAttribute: () => false,
    dispatchEvent(event) {
      events.push(event.type);
      if (event.type === "paste") pasteEvents.push(event);
      return true;
    },
  };
  const window = {};
  runInNewContext(domUtilsSource + "\n" + primitivesSource, { window, Event });
  return { fillElement: window.WebGPTRunnerModules.primitives.fillElement,
    editor, commands, events, pasteEvents, paragraph, selection };
}

test("native text fill uses the target document's caret and preserves existing editor markup", async () => {
  const { fillElement, editor, commands, events, paragraph, selection } = editableFixture();
  await fillElement(editor, "first", { exactTarget: true, nativeText: true });
  assert.equal(selection.anchorNode, paragraph);
  assert.deepEqual(commands, [["insertText", false, "first"]]);
  assert.deepEqual(events, []);
  assert.equal(editor.textContent, "");
});

test("native multiline fill emits one plain-text paste with blank lines and no key events", async () => {
  const { fillElement, editor, commands, events, pasteEvents } = editableFixture();
  await fillElement(editor, "\nfirst 🌱\r\n\r\nlast ✨\n", { nativeText: true, nativeLineBreaks: true });
  assert.deepEqual(events, ["paste"]);
  assert.equal(pasteEvents[0].bubbles, true);
  assert.equal(pasteEvents[0].cancelable, true);
  assert.equal(pasteEvents[0].composed, true);
  assert.deepEqual([...pasteEvents[0].clipboardData.data], [["text/plain", "\nfirst 🌱\n\nlast ✨\n"]]);
  assert.deepEqual(commands, []);
  assert.equal(editor.textContent, "");
});

test("native multiline fill stops when the document lacks paste constructors", async () => {
  const { fillElement, editor, commands, events } = editableFixture({ clipboardAvailable: false });
  await assert.rejects(fillElement(editor, "first\nsecond", { nativeText: true, nativeLineBreaks: true }),
    /Plain text paste is unavailable/);
  assert.deepEqual(commands, []);
  assert.deepEqual(events, []);
});

test("native text fill declines existing content and does not fall back after failed insertion", async () => {
  for (const fixture of [editableFixture({ originalText: "existing" }), editableFixture({ attachment: true })]) {
    await assert.rejects(fixture.fillElement(fixture.editor, "new", { nativeText: true }), /requires an empty editable target/);
    assert.deepEqual(fixture.commands, []);
    assert.deepEqual(fixture.events, []);
  }
  const { fillElement, editor, commands, events } = editableFixture({ commandOk: false });
  await assert.rejects(fillElement(editor, "draft", { nativeText: true }), /could not be confirmed/);
  assert.deepEqual(commands, [["insertText", false, "draft"]]);
  assert.deepEqual(events, []);
  assert.equal(editor.textContent, "");
});

test("ordinary contenteditable fill still uses the existing input and change events", async () => {
  const { fillElement, editor, commands, events } = editableFixture({ originalText: "existing" });
  await fillElement(editor, "new", { exactTarget: true });
  assert.equal(editor.textContent, "new");
  assert.deepEqual(events, ["input", "change"]);
  assert.deepEqual(commands, []);
});
