import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { canonicalJson } from "../../packages/page-runtime/src/reviewed-tool.js";

const url = "https://example.test/edit";
const source = `export async function runStage({page, input, workflow}) {
    if (workflow.stageId === "edit") {
      await page.fill("title", input.title);
      return { ok: true };
    }
    return {ok:true};
  }`;
const reviewedTool = {
  executionFormat: "host-stage-js-v1", effect: "write", name: "edit_fixture", description: "Edit the selected record",
  inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false },
  checks: [], workflow: { entry: "read", stages: [
    { id: "read", pathPrefix: "/edit", effect: "read", next: "edit",
      checks: [{ kind: "visible", fieldKey: "record", selector: "h1" }] },
    { id: "edit", pathPrefix: "/edit", effect: "write", checks: [
      { kind: "empty", fieldKey: "title", selector: "#title" },
      { kind: "committed", fieldKey: "title", selector: "#title", inputPath: ["title"] },
      { kind: "unchanged", fieldKey: "history", selector: "#history" },
    ] },
  ] },
};
const digest = value => createHash("sha256").update(value).digest("hex");
const sha256 = digest(source);
const reviewedToolSha256 = digest(canonicalJson({ sourceSha256: sha256, reviewedTool }));
const manifestSha256 = "b27e5f9908597e6b2b6bb27d7182c3db98d05210a0b1c113adcba678a71a603d";
const body = `<!doctype html><title>Portable artifact fixture</title>
  <h1>Record</h1><textarea id="title"></textarea><p id="history">prior title</p>
  <script>window.editCount = 0; document.querySelector("#title").addEventListener("input", () => ++window.editCount);</script>`;

function candidateFor(runtimeIdentity) {
  // This fixture pins the original unscoped artifact across compatible host revisions.
  const manifest = { ...runtimeIdentity, reviewedWorkflowRevision: "webgpt.reviewed-workflow.1", sha256, reviewedTool, reviewedToolSha256, origin: new URL(url).origin,
    pathPrefix: "/edit", startPath: "/edit", draftId: "draft_8202893a-312b-4835-8c20-003badef442d",
    adapterId: "fixture.editor", requiredToolName: reviewedTool.name, requiredCapability: "fixture.editor.edit",
    allowedEffects: ["read", "write"], allowedTools: [reviewedTool.name],
  };
  // Pin the entire fixture envelope, including scope and runtime identity.
  assert.equal(digest(canonicalJson(manifest)), manifestSha256);
  return { ...structuredClone(manifest), source };
}

// Runs inside the fixture document to confirm the effect independently of the verifier.
function readDocument() {
  return [document.querySelector("#title").value, window.editCount, document.querySelector("#history").textContent];
}

export const portableReviewedFixture = {
  url, body, source, reviewedTool, sha256, reviewedToolSha256, manifestSha256, candidateFor, readDocument,
  runtimeDigest: "c910b705fce4a938aeaca4b8b1cdaf2aff7dbc2e4fe0c3415aa388b6c0cb34fa",
  input: { title: "Updated title" }, expectedDocument: ["Updated title", 1, "prior title"],
};
