import assert from "node:assert/strict";
import test from "node:test";
import { canStartCodexBrowserChat } from "../apps/extension-host/src/background/browserChatEligibility.js";

test("only new eligible text browser chats use Codex", () => {
  const browser = { codexBrowserAvailable: true, surface: "browser_dom" };
  assert(canStartCodexBrowserChat(browser));
  for (const classic of [
    { codexBrowserAvailable: false },
    { surface: "google_sheets" },
    { surface: "microsoft_excel" },
    { isTemplate: true },
    { artifactFileName: "report.pdf" },
    { inputValues: { saved: ["value"] } },
    { attachments: [{}] },
    { profileAttachments: [{}] },
  ]) {
    assert.equal(canStartCodexBrowserChat({ ...browser, ...classic }), false, JSON.stringify(classic));
  }
});
