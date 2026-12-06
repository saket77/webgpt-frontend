import { createHash } from "node:crypto";
import { canonicalJson } from "../../packages/page-runtime/src/reviewed-tool.js";

const scopePath = "/staged";
const path = "/staged/start";
const resultsPath = "/staged/results";
const landingPath = "/staged/editor";
const framePathUrl = "/staged/frame";
const toolName = "edit_catalog_record";
const capability = "catalog.record.edit";
const adapterId = "fixture.catalog-editor";
const choiceIds = ["alpha", "beta"];
const framePath = [{ selector: "#record-frame" }];
const input = title => ({ fieldValues: { query: "Fixture", title } });
const navigationTransitions = [
  { fromPathPrefix: path, toPathPrefix: resultsPath },
  { fromPathPrefix: resultsPath, toPathPrefix: landingPath },
];
const editor = { fieldKey: "title", selector: "#title", shadowHosts: ["#editor-host"] };
const reviewedTool = {
  name: toolName, description: "Find a catalog record and edit its title", effect: "write", checks: [],
  inputSchema: {
    type: "object", required: ["fieldValues"], additionalProperties: false,
    properties: { fieldValues: {
      type: "object", required: ["query", "title"], additionalProperties: false,
      properties: { query: { type: "string", minLength: 1 }, title: { type: "string", minLength: 1 } },
    } },
  },
  workflow: { entry: "set_query", stages: [
    { id: "set_query", pathPrefix: path, effect: "write", next: "search", checks: [
      { kind: "committed", fieldKey: "query", selector: "#query", inputPath: ["fieldValues", "query"] },
    ] },
    { id: "search", pathPrefix: path, effect: "navigate", next: "find", checks: [
      { kind: "visible", fieldKey: "search", selector: "#search", phase: "before" },
      { kind: "visible", fieldKey: "matches", selector: "#matches", phase: "after" },
    ] },
    { id: "find", pathPrefix: resultsPath, effect: "read", pause: true, next: "open", checks: [
      { kind: "visible", fieldKey: "match_list", selector: "#matches" },
    ] },
    { id: "open", pathPrefix: resultsPath, effect: "navigate", next: "edit", checks: [
      { kind: "visible", fieldKey: "options", selector: "#matches", phase: "before" },
      { kind: "visible", fieldKey: "record_frame", selector: "#record-frame", phase: "after" },
    ], controls: [
      { kind: "click", fieldKey: "selection", selector: "#matches a", inputPath: ["$workflow", "choice", "url"] },
    ] },
    { id: "edit", pathPrefix: landingPath, effect: "write", framePath, checks: [
      { kind: "value", fieldKey: "record", selector: "#record", shadowHosts: ["#editor-host"],
        inputPath: ["$workflow", "choice", "id"], phase: "both" },
      { kind: "empty", ...editor },
      { kind: "committed", ...editor, inputPath: ["fieldValues", "title"] },
      { kind: "unchanged", fieldKey: "history", selector: "#history", shadowHosts: ["#editor-host"] },
      { kind: "unchanged", fieldKey: "decoy", selector: "#title", framePath: [] },
    ] },
  ] },
};

const source = `(() => {
  window.WebGPTContentAdapters.register({
    id: "${adapterId}",
    provides: { "${capability}": "${toolName}" },
    match() { return true; },
    enhanceState({ state }) { return state; },
    provideTools() { return []; }
  });
  window.WebGPTConnectorTools.register("${toolName}", async (action, context) => {
    const stage = context.workflow.stageId;
    const api = context.primitives;
    if (stage === "set_query") {
      const query = api.resolveElement("query");
      if (!query) return { ok: false };
      await api.fillElement(query, action.fieldValues.query);
    } else if (stage === "search") {
      const search = api.resolveElement("search");
      if (!search) return { ok: false };
      await api.clickElement(search);
    } else if (stage === "find") {
      const choices = Array.from(document.querySelectorAll("#matches a"), link => ({
        id: link.getAttribute("data-record"), label: link.textContent.trim(), url: link.href
      }));
      return { ok: true, choices };
    } else if (stage === "open") {
      const selected = api.resolveElement("selection");
      if (!selected) return { ok: false };
      await api.clickElement(selected);
    } else if (stage === "edit") {
      const field = api.resolveElement("title");
      if (!field) return { ok: false };
      await api.fillElement(field, action.fieldValues.title);
    } else return { ok: false };
    return { ok: true };
  });
})();`;

const digest = value => createHash("sha256").update(value).digest("hex");

function acceptance(title, choiceId = choiceIds[0]) {
  const values = input(title);
  return {
    toolName, requiredCapability: capability, input: values, choiceIds: [choiceId],
    checks: reviewedTool.workflow.stages.flatMap(stage => stage.checks.map(({ inputPath, ...check }) => ({
      ...check, stageId: stage.id, ...(check.framePath === undefined && stage.framePath && { framePath: stage.framePath }),
      ...(inputPath && { equals: inputPath[0] === "$workflow" ? choiceId : values.fieldValues[inputPath[1]] }),
    }))),
  };
}

function candidateFor(origin, runtimeIdentity) {
  const sha256 = digest(source);
  return {
    ...runtimeIdentity, source, sha256, adapterId, draftId: "draft_21ba861b-dc60-4c39-9f77-ea58cdeb3371",
    requiredCapability: capability, requiredToolName: toolName, allowedTools: [toolName], allowedEffects: ["read", "write"],
    origin, pathPrefix: scopePath, startPath: path, candidateNavigationTransitions: navigationTransitions,
    reviewedTool, reviewedToolSha256: digest(canonicalJson({ sourceSha256: sha256, reviewedTool })),
  };
}

function markup(url) {
  const record = choiceIds.find(id => id === url.searchParams.get("record")) ?? choiceIds[0];
  const matches = '<section id="matches">' + choiceIds.map(id =>
    `<a href="${landingPath}?record=${id}" data-record="${id}">Fixture ${id}</a>`).join(" ") + "</section>";
  if (url.pathname === resultsPath) return matches;
  if (url.pathname === path) return `<label for="query">Find a record</label><input id="query">
    <a id="search" href="${resultsPath}">Find</a>
    <script>
      document.querySelector("#search").addEventListener("click", event => {
        event.preventDefault();
        history.pushState({}, "", event.currentTarget.href + "?q=" + encodeURIComponent(document.querySelector("#query").value));
        document.body.innerHTML = ${JSON.stringify(matches)};
      });
    </script>`;
  if (url.pathname === landingPath) return `<label for="title">Decoy</label><textarea id="title">Untouched</textarea>
    <iframe id="record-frame" width="640" height="420"></iframe>
    <script>document.querySelector("#record-frame").src = "${framePathUrl}?record=${record}" +
      (window.fixtureHoldEditor ? "&hold=1" : "");</script>`;
  if (url.pathname !== framePathUrl) return "";
  const hold = url.searchParams.get("hold") === "1";
  return `${hold ? '<div role="dialog"><button id="dismiss">Continue to editor</button></div>' : ""}
    <section id="editor-host"${hold ? " hidden" : ""}><template shadowrootmode="open">
      <h2 id="record">${record}</h2><section id="history">Published title</section>
      <form><label for="title">Title</label><textarea id="title"></textarea><button type="submit">Publish</button></form>
    </template></section>
    <script>
      window.fixtureWrites = 0;
      window.fixtureSubmissions = 0;
      const editor = document.querySelector("#editor-host");
      const shadow = editor.shadowRoot;
      document.querySelector("#dismiss")?.addEventListener("click", event => {
        event.currentTarget.closest("[role=dialog]").remove();
        editor.hidden = false;
      });
      shadow.querySelector("#title").addEventListener("input", () => { window.fixtureWrites += 1; });
      shadow.querySelector("form").addEventListener("submit", event => { event.preventDefault(); window.fixtureSubmissions += 1; });
    </script>`;
}

async function inspect(page) {
  const decoy = await page.locator("#title").inputValue();
  const frame = await page.locator("#record-frame").elementHandle().then(handle => handle.contentFrame());
  return frame.evaluate(decoyValue => {
    const shadow = document.querySelector("#editor-host").shadowRoot;
    return { decoy: decoyValue, record: shadow.querySelector("#record").textContent,
      text: shadow.querySelector("#title").value, history: shadow.querySelector("#history").textContent,
      writes: window.fixtureWrites, submissions: window.fixtureSubmissions };
  }, decoy);
}

export const stagedReviewedFixture = {
  path, resultsPath, landingPath, framePathUrl, scopePath, toolName, capability, source, reviewedTool,
  input, acceptance, candidateFor, markup, inspect, choiceIds, navigationTransitions,
};
