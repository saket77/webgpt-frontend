const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { JSDOM } = require("jsdom");

const pageSource = file => fs.readFileSync(path.join(
  __dirname, "../packages/page-runtime/src/content-scripts", file,
), "utf8");
const source = pageSource("adapters/whatsapp.js");
const runnerSource = [pageSource("runner/domUtils.js"), pageSource("runner/primitives.js")].join("\n");
const LIST = "whatsapp_list_unread_chats";
const READ = "whatsapp_read_unread_chat";
const DRAFT = "whatsapp_draft_unread_reply";
const PREPARE = "whatsapp_prepare_message";
const SEND = "whatsapp_send_message";

function inboxFixture(t, { group = true, unreadCount = 142, existingDraft = "", nativeLineBreaksWork = true } = {}) {
  const title = group ? "Fixture Group" : "Fixture Contact";
  const dom = new JSDOM(`<!doctype html><html><body>
    <aside id="side">
      <input data-tab="3">
      <button role="tab" aria-controls="chat-list" aria-selected="false">All</button>
      <button id="label_item_1" role="tab" aria-controls="chat-list"
        aria-selected="true">Unread 2</button>
      <div id="chat-list" data-testid="chat-list" role="grid">
        <div role="row"><div><div role="gridcell" aria-selected="true">
          <div data-testid="cell-frame-title"><span title="${title}">${title}</span></div>
          <span data-testid="icon-unread-count" aria-label="${unreadCount} unread messages"></span>
          <span>PRIVATE_LIST_PREVIEW</span>
        </div></div></div>
        <div role="row"><div><div role="gridcell" aria-selected="false">
          <div data-testid="cell-frame-title"><span title="Already Read">Already Read</span></div>
        </div></div></div>
      </div>
    </aside>
    <main id="main">
      <header><span data-testid="conversation-info-header-chat-title" title="${title}">${title}</span></header>
      <div data-testid="conversation-panel-messages"></div>
      <footer>
        <div contenteditable="true" role="textbox" data-testid="conversation-compose-box-input"
          aria-placeholder="Type a message" aria-label="Type a message to ${group ? "group " : ""}${title}"></div>
        <button aria-label="Send" data-testid="compose-btn-send">Send</button>
      </footer>
    </main>
  </body></html>`, {
    url: "https://web.whatsapp.com/",
    pretendToBeVisual: true,
    runScripts: "outside-only",
  });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());

  const rect = { x: 0, y: 0, top: 0, left: 0, width: 200, height: 24, right: 200, bottom: 24 };
  window.HTMLElement.prototype.getBoundingClientRect = () => rect;
  window.HTMLElement.prototype.getClientRects = () => [rect];
  window.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(window.HTMLElement.prototype, "isContentEditable", {
    get() { return this.getAttribute("contenteditable") === "true"; },
  });
  Object.defineProperty(window.HTMLElement.prototype, "contentEditable", {
    get() { return this.getAttribute("contenteditable") || "inherit"; },
  });
  // jsdom lacks clipboard event constructors. These model only the event-local
  // text payload that an editor's paste listener receives.
  window.DataTransfer = class {
    data = new Map();
    get types() { return [...this.data.keys()]; }
    setData(type, value) { this.data.set(type, value); }
    getData(type) { return this.data.get(type) || ""; }
  };
  window.ClipboardEvent = class extends window.Event {
    constructor(type, init) {
      super(type, init);
      this.clipboardData = init.clipboardData;
    }
  };

  const messages = document.querySelector('[data-testid="conversation-panel-messages"]');
  const editor = document.querySelector('[data-testid="conversation-compose-box-input"]');
  const search = document.querySelector('#side input[data-tab="3"]');
  editor.tabIndex = 0;
  editor.innerHTML = "<p><br></p>";
  if (existingDraft) editor.firstElementChild.textContent = existingDraft;
  Object.defineProperty(editor, "innerText", {
    get() {
      return Array.from(this.children, paragraph => paragraph.textContent).join("\n");
    },
  });

  let adapter;
  const handlers = new Map();
  window.WebGPTContentAdapters = { register(value) { adapter = value; } };
  window.WebGPTConnectorTools = {
    register(name, run, options) { handlers.set(name, { run, options }); },
  };
  window.eval(runnerSource);
  window.eval(source);

  const calls = { clicks: [], fills: [], edits: [], keys: [], pastes: [], send: 0 };
  editor.addEventListener("keydown", event => { calls.keys.push(event.key); });
  document.execCommand = (command, _showUI, value) => {
    calls.edits.push(command);
    if (command !== "insertText") return false;
    // The baseline live composer removed literal breaks from one insertText.
    editor.firstElementChild.textContent = value.replaceAll("\n", "");
    return true;
  };
  editor.addEventListener("paste", event => {
    const { clipboardData, bubbles, cancelable, composed } = event;
    const value = clipboardData.getData("text/plain");
    calls.pastes.push({ types: clipboardData.types, value, bubbles, cancelable, composed });
    event.preventDefault();
    if (!nativeLineBreaksWork) {
      editor.firstElementChild.textContent = value.replaceAll("\n", "");
      return;
    }
    editor.replaceChildren(...value.split("\n").map(line => {
      const paragraph = document.createElement("p");
      if (line) paragraph.textContent = line;
      else paragraph.append(document.createElement("br"));
      return paragraph;
    }));
  });
  document.querySelector('[aria-label="Send"]').addEventListener("click", () => { calls.send++; });
  const ctx = {
    state: { controls: [{ id: "fixture-editor", selector: "#main [contenteditable]" }] },
    domUtils: {
      isVisible(element) { return !!element?.isConnected && !element.closest("[hidden]"); },
      isEnabled(element) { return !!element && !element.disabled && element.getAttribute("aria-disabled") !== "true"; },
    },
    primitives: {
      async clickElement(element) {
        calls.clicks.push(element);
        element.click();
      },
      async fillElement(element, value, options) {
        calls.fills.push({ element, value, options });
        if (element === search) {
          search.value = value;
          search.dispatchEvent(new window.Event("input", { bubbles: true }));
          return;
        }
        assert.equal(element, editor);
        await window.WebGPTRunnerModules.primitives.fillElement(element, value, options);
      },
      async pressKeyOnElement() { assert.fail("Drafting may not press keys."); },
    },
    async sendApprovedWhatsAppMessage() { calls.send++; },
  };

  function addMessage({ id, body, outgoing = false, quotedAuthor = "" }) {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-id", `${outgoing}_${group ? "999000000000000@g.us" : "15550100000@c.us"}_${id}`);
    wrapper.innerHTML = `<div class="message-${outgoing ? "out" : "in"}">
      <div data-testid="msg-container">
        <span data-icon="tail-${outgoing ? "out" : "in"}"></span>
        ${quotedAuthor ? `<div data-testid="quoted-message">
          <span data-testid="author">${quotedAuthor}</span>
          <span>PRIVATE_QUOTED_BODY</span>
        </div>` : ""}
        <div class="copyable-text" data-pre-plain-text="[12:34, 1/1/2026] Fixture Sender: ">
          <span class="selectable-text copyable-text" dir="ltr"><span></span></span>
        </div>
      </div>
    </div>`;
    wrapper.querySelector(".selectable-text span").textContent = body;
    messages.append(wrapper);
    return wrapper;
  }

  const run = (name, action = {}) => {
    assert.ok(handlers.has(name), `Missing connector ${name}`);
    return handlers.get(name).run({ type: name, ...action }, ctx);
  };
  return { adapter, document, editor, search, messages, calls, handlers, run, addMessage, title };
}

async function readFirstUnread(fixture, input = {}) {
  const listing = await fixture.run(LIST);
  assert.equal(listing.ok, true, JSON.stringify(listing));
  const chatRef = listing.chats[0].chatRef;
  assert.equal(typeof chatRef, "string");
  return fixture.run(READ, { chatRef, ...input });
}

function draftInput(context, message) {
  return { chatRef: context.chatRef, contextRef: context.contextRef, fieldValues: { message } };
}

function selectFixtureChat(fixture, title) {
  const { document, editor } = fixture;
  const heading = document.querySelector('[data-testid="conversation-info-header-chat-title"]');
  heading.title = heading.textContent = title;
  editor.setAttribute("aria-label", `Type a message to ${title}`);
  editor.innerHTML = "<p><br></p>";
}

test("prepares exact multiline Unicode through an ordinary page route and preserves the draft", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  const { adapter, document, editor, search, title, handlers, run, calls } = fixture;
  const tools = adapter.provideTools({ document });
  const prepare = tools.find(tool => tool.schema.name === PREPARE);
  const send = tools.find(tool => tool.schema.name === SEND);
  assert.equal(prepare.execution.realm, "page");
  assert.equal(prepare.execution.effect, "write");
  assert.equal(Object.hasOwn(prepare.execution, "sensitiveArguments"), false);
  assert.equal(Object.hasOwn(prepare.execution, "requiresAuthorization"), false);
  assert.equal(handlers.get(PREPARE).options?.requiresAuthorization, undefined);
  assert.equal(send.execution.requiresAuthorization, true);

  const [targetCell, otherCell] = document.querySelectorAll('[role="gridcell"]');
  const targetTitle = targetCell.querySelector('[data-testid="cell-frame-title"] [title]');
  const otherTitle = otherCell.querySelector('[data-testid="cell-frame-title"] [title]');
  document.querySelector('button[role="tab"][aria-selected="false"]').setAttribute("aria-selected", "true");
  document.querySelector("#label_item_1").setAttribute("aria-selected", "false");
  otherTitle.title = otherTitle.textContent = `${title} Extra`;
  targetCell.setAttribute("aria-selected", "false");
  otherCell.setAttribute("aria-selected", "true");
  selectFixtureChat(fixture, otherTitle.title);
  targetTitle.addEventListener("click", () => {
    targetCell.setAttribute("aria-selected", "true");
    otherCell.setAttribute("aria-selected", "false");
    selectFixtureChat(fixture, title);
  });

  const message = "Hello 👋\n\nThanks, नमस्ते";
  const action = { recipient: title, fieldValues: { message } };
  const result = await run(PREPARE, action);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.committed, true);
  assert.equal(result.sent, false);
  assert.equal(editor.innerText, message);
  assert.doesNotMatch(JSON.stringify(result), /Hello|नमस्ते/);
  assert.deepEqual(calls.clicks, [targetTitle]);
  assert.deepEqual(calls.fills.map(fill => fill.element), [search, editor]);
  assert.equal(calls.fills[0].value, title);
  assert.equal(calls.fills[1].options.nativeText, true);
  assert.equal(calls.fills[1].options.nativeLineBreaks, true);
  assert.deepEqual(calls.pastes, [{ types: ["text/plain"], value: message,
    bubbles: true, cancelable: true, composed: true }]);
  assert.deepEqual(calls.edits, []);
  assert.deepEqual(calls.keys, []);

  const existing = await run(PREPARE, { recipient: title, fieldValues: { message: "Replace draft" } });
  assert.equal(existing.ok, false);
  assert.equal(existing.code, "EXISTING_DRAFT_PRESERVED");
  assert.equal(editor.innerText, message);
  assert.equal(calls.fills.length, 2);
  assert.equal(calls.pastes.length, 1);
  assert.deepEqual(calls.clicks, [targetTitle]);
  assert.equal(calls.send, 0);
});

test("rejects flattened multiline readback without repeating draft insertion", async (t) => {
  const fixture = inboxFixture(t, { group: false, nativeLineBreaksWork: false });
  const message = "First 🌿\n\nSecond";
  const result = await fixture.run(PREPARE, { recipient: fixture.title, fieldValues: { message } });
  assert.equal(result.ok, false);
  assert.equal(result.committed, false);
  assert.equal(result.code, "DRAFT_READBACK_UNVERIFIED");
  assert.equal(result.draftMayHaveChanged, true);
  assert.equal(fixture.editor.innerText, "First 🌿Second");
  assert.equal(fixture.calls.fills.length, 1);
  assert.equal(fixture.calls.pastes.length, 1);
  assert.deepEqual(fixture.calls.edits, []);
  assert.deepEqual(fixture.calls.keys, []);
  assert.equal(fixture.calls.send, 0);
});

test("lists unread row metadata without opening chats or exposing message previews", async (t) => {
  const fixture = inboxFixture(t);
  const { adapter, document, run, calls, handlers, title } = fixture;
  fixture.addMessage({ id: "A1", body: "PRIVATE_CHAT_BODY" });

  const all = document.querySelector('button[role="tab"][aria-selected="false"]');
  const unread = document.querySelector('#label_item_1');
  all.setAttribute("aria-selected", "true");
  unread.setAttribute("aria-selected", "false");
  unread.addEventListener("click", () => {
    all.setAttribute("aria-selected", "false");
    unread.setAttribute("aria-selected", "true");
  });

  const result = await run(LIST, { limit: 1 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chats.length, 1);
  assert.equal(result.chats[0].title, title);
  assert.equal(result.chats[0].unreadCount, 142);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_LIST_PREVIEW|PRIVATE_CHAT_BODY|Already Read/);
  assert.deepEqual(calls.clicks, [unread]);
  assert.equal(calls.send, 0);
  assert.equal(handlers.get("whatsapp_send_message").options.requiresAuthorization, true);

  const projection = adapter.enhanceState({ state: { controls: [], visibleTextSummary: ["PRIVATE_CHAT_BODY"] }, document });
  assert.doesNotMatch(JSON.stringify(projection), /PRIVATE_LIST_PREVIEW|PRIVATE_CHAT_BODY|Fixture Group/);
});

test("uses the native pressed-button Unread filter to list and read chats", async (t) => {
  const fixture = inboxFixture(t, { group: false, unreadCount: 1 });
  const { adapter, document, run, calls, title } = fixture;
  document.querySelector('button[role="tab"]:not(#label_item_1)').outerHTML = `
    <div data-testid="filter-button" role="none"><span><button id="label_item_0" aria-pressed="true"><span title="All">All</span></button></span></div>
  `;
  document.querySelector("#label_item_1").outerHTML = `
    <div data-testid="filter-button" role="none"><span><button id="label_item_1" aria-pressed="false"><span title="Unread">Unread</span><span>34</span></button></span></div>
  `;
  const all = document.querySelector("#label_item_0");
  const unread = document.querySelector("#label_item_1");
  unread.addEventListener("click", () => {
    all.setAttribute("aria-pressed", "false");
    unread.setAttribute("aria-pressed", "true");
  });
  fixture.addMessage({ id: "U1", body: "Fixture inbound message" });

  const tools = adapter.provideTools({ document }).map(tool => tool.schema.name);
  assert.ok(tools.includes(LIST));
  assert.ok(tools.includes(READ));
  const filterState = () => adapter.enhanceState({
    state: { controls: [{ id: "unread-filter", selector: "#label_item_1", visible: true, enabled: true }] },
    document,
  }).controls.find(control => control.fieldKey === "unread_filter");
  assert.equal(filterState()?.selectedValue, false);

  const listing = await run(LIST);
  assert.equal(listing.ok, true, JSON.stringify(listing));
  assert.deepEqual(calls.clicks, [unread]);
  assert.equal(filterState()?.selectedValue, true);
  assert.equal(listing.chats[0].title, title);
  assert.equal(listing.chats[0].unreadCount, 1);

  const { chatRef } = listing.chats[0];
  unread.setAttribute("aria-pressed", "false");
  assert.equal((await run(READ, { chatRef })).code, "UNREAD_FILTER_CHANGED");
  unread.setAttribute("aria-pressed", "true");
  const context = await run(READ, { chatRef });
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "direct");
  assert.equal(context.eligible, true);
  assert.equal(context.messages[0].text, "Fixture inbound message");
  assert.deepEqual(calls.clicks, [unread]);
  assert.equal(calls.send, 0);
});

test("does not issue a chat reference for duplicate rendered titles", async (t) => {
  const fixture = inboxFixture(t);
  const list = fixture.document.querySelector('[data-testid="chat-list"]');
  const duplicate = list.firstElementChild.cloneNode(true);
  duplicate.querySelector('[aria-selected="true"]').setAttribute("aria-selected", "false");
  list.append(duplicate);

  const result = await fixture.run(LIST);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chats.length, 0);
  assert.equal(result.duplicateTitlesSkipped, 2);
  assert.deepEqual(fixture.calls.clicks, []);
});

test("inspects eight messages and withholds a noisy group's context when nobody addressed us", async (t) => {
  const fixture = inboxFixture(t);
  for (let index = 0; index < 16; index++) {
    fixture.addMessage({ id: `G${index}`, body: `Group message ${index}` });
  }
  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "group");
  assert.equal(context.inspectedCount, 8);
  assert.equal(context.messages.length, 0);
  assert.equal(context.eligible, false);
  assert.equal(context.reason, "group_reply_not_indicated");
  assert.doesNotMatch(JSON.stringify(context), /Group message/);

  const draft = await fixture.run(DRAFT, draftInput(context, "Should stay out of group composer"));
  assert.equal(draft.ok, false);
  assert.equal(fixture.editor.textContent, "");
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.calls.send, 0);
});

test("opens the exact unread title and waits for the previous chat's messages to disappear", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  const { document, editor, title, calls } = fixture;
  const [unreadRow, previousRow] = document.querySelectorAll('[data-testid="chat-list"] [role="row"]');
  const unreadCell = unreadRow.querySelector('[role="gridcell"]');
  const unreadTitle = unreadCell.querySelector('[data-testid="cell-frame-title"] [title]');
  const previousCell = previousRow.querySelector('[role="gridcell"]');
  const header = document.querySelector('[data-testid="conversation-info-header-chat-title"]');
  const bottom = document.createElement("button");
  bottom.setAttribute("aria-label", "Scroll to bottom");
  document.querySelector("#main").append(bottom);
  unreadCell.setAttribute("aria-selected", "false");
  previousCell.setAttribute("aria-selected", "true");
  header.title = header.textContent = "Already Read";
  editor.setAttribute("aria-label", "Type a message to Already Read");
  const previousMessage = fixture.addMessage({ id: "P1", body: "PRIVATE_PREVIOUS_CHAT" });

  unreadCell.addEventListener("click", () => {
    unreadCell.setAttribute("aria-selected", "true");
    previousCell.setAttribute("aria-selected", "false");
    header.title = header.textContent = title;
    editor.setAttribute("aria-label", `Type a message to ${title}`);
    fixture.addMessage({ id: "D1", body: "Direct chat earlier message" });
    document.defaultView.setTimeout(() => {
      previousMessage.remove();
    }, 20);
  });
  let previousPaneWasGone;
  bottom.addEventListener("click", () => {
    previousPaneWasGone = !previousMessage.isConnected;
    fixture.addMessage({ id: "D2", body: "Direct chat newest message" });
    bottom.remove();
  });

  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "direct");
  assert.equal(context.eligible, true);
  assert.match(JSON.stringify(context.messages.at(-1)), /Direct chat newest message/);
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_PREVIOUS_CHAT/);
  assert.equal(previousPaneWasGone, true);
  assert.deepEqual(calls.clicks, [unreadTitle, bottom]);
  assert.deepEqual(calls.fills, []);
  assert.equal(calls.send, 0);
});

test("verifies the new conversation after an unread row disappears or gets recycled", async (t) => {
  for (const disposition of ["detached", "recycled"]) {
    await t.test(disposition, async (t) => {
      const fixture = inboxFixture(t, { group: false });
      const { calls, document, messages, title } = fixture;
      const cell = document.querySelector('[role="gridcell"]');
      const row = cell.closest('[role="row"]');
      const target = cell.querySelector('[data-testid="cell-frame-title"] [title]');
      cell.setAttribute("aria-selected", "false");
      selectFixtureChat(fixture, "Already Read");
      fixture.addMessage({ id: "OLD", body: "PRIVATE_PREVIOUS_CHAT" });

      target.addEventListener("click", () => {
        selectFixtureChat(fixture, title);
        messages.replaceChildren();
        fixture.addMessage({ id: "NEW", body: "Verified new conversation" });
        if (disposition === "detached") row.remove();
        else target.title = target.textContent = "Different rendered chat";
      });

      const context = await readFirstUnread(fixture);
      assert.equal(context.ok, true, JSON.stringify(context));
      assert.equal(context.eligible, true);
      assert.equal(context.messages[0].text, "Verified new conversation");
      assert.doesNotMatch(JSON.stringify(context), /PRIVATE_PREVIOUS_CHAT/);
      assert.deepEqual(calls.clicks, [target]);
      assert.deepEqual(calls.fills, []);
      assert.equal(calls.send, 0);
    });
  }
});

test("reports an unverified message pane and never replays the same read click", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  const { calls, document, run, title } = fixture;
  const cell = document.querySelector('[role="gridcell"]');
  const target = cell.querySelector('[data-testid="cell-frame-title"] [title]');
  cell.setAttribute("aria-selected", "false");
  selectFixtureChat(fixture, "Already Read");
  fixture.addMessage({ id: "OLD", body: "PRIVATE_PREVIOUS_CHAT" });
  target.addEventListener("click", () => {
    selectFixtureChat(fixture, title);
    cell.setAttribute("aria-selected", "true");
  });

  const listing = await run(LIST);
  const { chatRef } = listing.chats[0];
  const failed = await run(READ, { chatRef });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "CHAT_SELECTION_UNVERIFIED");
  assert.equal(failed.reason, "previous_messages_still_visible");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_PREVIOUS_CHAT|Fixture Contact/);
  const replay = await run(READ, { chatRef });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "FRESH_UNREAD_CHAT_REFERENCE_REQUIRED");
  assert.deepEqual(calls.clicks, [target]);
  assert.deepEqual(calls.fills, []);
  assert.equal(calls.send, 0);
});

test("handles a verified read with an unavailable composer without releasing message text", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  fixture.editor.setAttribute("aria-disabled", "true");
  fixture.addMessage({ id: "D1", body: "PRIVATE_CHAT_BODY" });

  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.reason, "composer_unavailable");
  assert.equal(context.eligible, false);
  assert.equal(context.messages.length, 0);
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_CHAT_BODY/);
  assert.deepEqual(fixture.calls.clicks, []);
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.calls.send, 0);
});

test("reads and drafts for fourteen rendered unread chats across successive list calls", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  const { calls, document, editor, messages, run } = fixture;
  const list = document.querySelector('[data-testid="chat-list"]');
  const template = list.firstElementChild;
  list.replaceChildren();
  selectFixtureChat(fixture, "Already Read");
  fixture.addMessage({ id: "INITIAL", body: "PRIVATE_PREVIOUS_CHAT" });
  const titles = Array.from({ length: 14 }, (_, index) => `Fixture Contact ${index + 1}`);
  const expectedTargets = titles.map((title, index) => {
    const row = template.cloneNode(true);
    const cell = row.querySelector('[role="gridcell"]');
    const target = cell.querySelector('[data-testid="cell-frame-title"] [title]');
    cell.setAttribute("aria-selected", "false");
    target.title = target.textContent = title;
    target.addEventListener("click", () => {
      selectFixtureChat(fixture, title);
      messages.replaceChildren();
      fixture.addMessage({ id: `D${index}`, body: `Inbound for ${title}` });
      row.remove();
    });
    list.append(row);
    return target;
  });

  const processed = [];
  for (const expectedCount of [12, 2]) {
    const listing = await run(LIST, { limit: 12 });
    assert.equal(listing.ok, true, JSON.stringify(listing));
    assert.equal(listing.chats.length, expectedCount);
    assert.equal(listing.moreRendered, expectedCount === 12);
    for (const { chatRef, title } of listing.chats) {
      const context = await run(READ, { chatRef });
      assert.equal(context.ok, true, JSON.stringify(context));
      assert.equal(context.eligible, true);
      assert.equal(context.messages[0].text, `Inbound for ${title}`);
      const message = `Unsent for ${title} 👋`;
      const drafted = await run(DRAFT, draftInput(context, message));
      assert.equal(drafted.ok, true, JSON.stringify(drafted));
      assert.equal(drafted.sent, false);
      assert.equal(editor.textContent, message);
      processed.push(title);
    }
  }

  const remaining = await run(LIST, { limit: 12 });
  assert.equal(remaining.chats.length, 0);
  assert.equal(remaining.moreRendered, false);
  assert.deepEqual(processed, titles);
  assert.deepEqual(calls.clicks, expectedTargets);
  assert.equal(calls.fills.length, titles.length);
  assert.equal(calls.send, 0);
});

test("drafts once in an addressed group and leaves Send untouched", async (t) => {
  const fixture = inboxFixture(t);
  for (let index = 0; index < 16; index++) {
    fixture.addMessage({ id: `G${index}`, body: `Group message ${index}`, outgoing: index === 15 });
  }
  fixture.addMessage({ id: "G16", body: "Can you clarify? ".repeat(100), quotedAuthor: "You" });
  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "group");
  assert.equal(context.eligible, true);
  assert.equal(context.reason, "inbound_reply_to_you");
  assert.equal(context.inspectedCount, 8);
  assert.equal(context.messages.length, 8);
  assert.equal(context.messages[0].text, "Group message 9");
  assert.equal(context.messages.at(-1).quotedYou, true);
  assert.equal(context.messages.at(-1).text.length, 600);
  assert.equal(context.messages.at(-1).truncated, true);
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_QUOTED_BODY|@g\.us/);

  const value = "\r\nFixture draft 👋\r\nSecond line\r\n";
  const logicalValue = "\nFixture draft 👋\nSecond line\n";
  const result = await fixture.run(DRAFT, draftInput(context, value));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.committed, true);
  assert.equal(result.sent, false);
  assert.equal(fixture.editor.innerText, logicalValue);
  assert.equal(fixture.calls.fills.length, 1);
  assert.equal(fixture.calls.fills[0].options.nativeText, true);
  assert.equal(fixture.calls.fills[0].options.nativeLineBreaks, true);
  assert.equal(fixture.calls.fills[0].value, logicalValue);
  assert.equal(fixture.calls.pastes.length, 1);
  assert.equal(fixture.calls.pastes[0].value, logicalValue);
  assert.deepEqual(fixture.calls.edits, []);
  assert.deepEqual(fixture.calls.keys, []);
  assert.equal(fixture.calls.send, 0);

  const replay = await fixture.run(DRAFT, draftInput(context, "Replace earlier draft"));
  assert.equal(replay.ok, false);
  assert.equal(fixture.editor.innerText, logicalValue);
  assert.equal(fixture.calls.fills.length, 1);
  assert.equal(fixture.calls.send, 0);
});

test("accepts an explicitly requested group but declines a draft for stale context", async (t) => {
  const fixture = inboxFixture(t);
  fixture.addMessage({ id: "G1", body: "Latest at read time" });
  const context = await readFirstUnread(fixture, { requestedGroup: fixture.title });
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.eligible, true);

  fixture.addMessage({ id: "G2", body: "Newer inbound message" });
  const result = await fixture.run(DRAFT, draftInput(context, "Draft against stale context"));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.editor.textContent, "");
  assert.equal(fixture.calls.send, 0);
});

test("rejects an edit to the same message beyond the exposed text limit", async (t) => {
  const fixture = inboxFixture(t, { group: false });
  const longPrefix = "A".repeat(600);
  const message = fixture.addMessage({ id: "D1", body: `${longPrefix} old suffix` });
  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.eligible, true);
  assert.equal(context.messages[0].text, longPrefix);
  assert.equal(context.messages[0].truncated, true);
  assert.doesNotMatch(JSON.stringify(context), /old suffix/);

  message.querySelector(".selectable-text span").textContent = `${longPrefix} new suffix`;
  const result = await fixture.run(DRAFT, draftInput(context, "Draft for previous text"));
  assert.equal(result.ok, false);
  assert.equal(result.code, "CHAT_CONTEXT_CHANGED");
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.calls.send, 0);
});

test("bounds direct context and keeps an existing whitespace draft", async (t) => {
  const fixture = inboxFixture(t, { group: false, existingDraft: " " });
  for (let index = 0; index < 16; index++) {
    fixture.addMessage({ id: `D${index}`, body: `Direct message ${index}` });
  }
  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "direct");
  assert.equal(context.messages.length, 12);
  assert.equal(context.eligible, true);

  const result = await fixture.run(DRAFT, draftInput(context, "Overwrite existing draft"));
  assert.equal(result.ok, false);
  assert.equal(fixture.editor.textContent, " ");
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.calls.send, 0);
});

test("does not draft for a chat whose type cannot be verified", async (t) => {
  const fixture = inboxFixture(t);
  fixture.editor.setAttribute("aria-label", "Compose a message");
  fixture.addMessage({ id: "U1", body: "Private message from an unknown chat", quotedAuthor: "You" });

  const context = await readFirstUnread(fixture);
  assert.equal(context.ok, true, JSON.stringify(context));
  assert.equal(context.kind, "unknown");
  assert.equal(context.eligible, false);
  assert.equal(context.reason, "chat_type_unverified");
  assert.equal(context.messages.length, 0);
  const result = await fixture.run(DRAFT, draftInput(context, "Unverified conversation"));
  assert.equal(result.ok, false);
  assert.deepEqual(fixture.calls.fills, []);
  assert.equal(fixture.calls.send, 0);
});
