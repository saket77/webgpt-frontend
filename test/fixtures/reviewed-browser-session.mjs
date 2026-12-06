import { createHash } from "node:crypto";

const path = "/fixture/editor";
const scopePath = "/fixture/scope";
const toolName = "fill_fixture_editor";
const capability = "fixture.editor.fill";
const adapterId = "fixture.editor";
const framePath = [{ selector: "iframe#fixture-frame" }];
const editor = { fieldKey: "title", selector: "#title", framePath, shadowHosts: ["#fixture-host"] };
const checks = [
  { kind: "value", fieldKey: "record", selector: "#record", framePath, shadowHosts: ["#fixture-host"],
    equals: "Fixture record", phase: "both" },
  { kind: "empty", ...editor },
  { kind: "committed", ...editor, inputPath: ["fieldValues", "title"] },
  { kind: "unchanged", fieldKey: "published", selector: "#published", framePath, shadowHosts: ["#fixture-host"] },
  { kind: "unchanged", fieldKey: "decoy", selector: "#title", framePath: [] },
];

const source = `(() => {
  window.WebGPTContentAdapters.register({
    id: "${adapterId}",
    provides: { "${capability}": "${toolName}" },
    match() { return true; },
    enhanceState({ state }) { return state; },
    provideTools() { throw new Error("The fixture disables structured tool extraction."); }
  });
  window.WebGPTConnectorTools.register("${toolName}", async (action, context) => {
    const element = context.primitives.resolveElement("title");
    if (!element) return { ok: false };
    await context.primitives.fillElement(element, action.fieldValues.title);
    return { ok: true };
  });
})();`;

const reviewedTool = {
  name: toolName,
  description: "Fill the empty fixture editor",
  effect: "write",
  framePath,
  inputSchema: {
    type: "object", required: ["fieldValues"], additionalProperties: false,
    properties: { fieldValues: {
      type: "object", required: ["title"], additionalProperties: false,
      properties: { title: { type: "string", minLength: 1, maxLength: 1024 } },
    } },
  },
  checks,
};

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function candidateFor(origin, runtimeIdentity) {
  const sha256 = digest(source);
  return {
    ...runtimeIdentity, source, sha256, adapterId, draftId: "draft_319b62e9-571e-42e0-bde5-9f6530487b10",
    requiredCapability: capability, requiredToolName: toolName, allowedTools: [toolName], allowedEffects: ["write"],
    origin, pathPrefix: path, startPath: path,
    reviewedTool, reviewedToolSha256: digest(JSON.stringify(canonical({ sourceSha256: sha256, reviewedTool }))),
    executionPolicy: { checks },
  };
}

function acceptance(title) {
  return {
    toolName, requiredCapability: capability, input: { fieldValues: { title } },
    checks: checks.map(check => check.inputPath ? { ...check, equals: title } : check),
  };
}

function markup(url) {
  if (url.pathname === scopePath) {
    return `<section id="fixture-host"><template shadowrootmode="open">
      <h2 id="record">Fixture record</h2>
      <form><label for="title">Title</label><textarea id="title"></textarea><button type="submit">Publish</button></form>
      <section id="published">Existing record</section>
    </template></section>
    <script>
      window.fixtureSubmissions = 0;
      window.fixtureWrites = 0;
      const shadow = document.querySelector("#fixture-host").shadowRoot;
      shadow.querySelector("form").addEventListener("submit", event => { event.preventDefault(); window.fixtureSubmissions += 1; });
      shadow.querySelector("#title").addEventListener("input", () => { window.fixtureWrites += 1; });
    </script>`;
  }
  const markup = `<label for="title">Top document decoy</label><textarea id="title">Unchanged decoy</textarea>
    <a id="history" href="${path}?state=history">History change</a>
    <a id="next" href="${path}/next">Next document</a>
    <iframe id="fixture-frame" src="${scopePath}" width="640" height="420"></iframe>`;
  return `${markup}<script>
    document.querySelector("#history").addEventListener("click", event => {
      event.preventDefault(); history.pushState({}, "", event.currentTarget.href);
    });
    window.replaceFixtureFrame = () => {
      const frame = document.querySelector("#fixture-frame");
      frame.replaceWith(frame.cloneNode());
    };
  </script>`;
}

async function inspect(page) {
  const frame = page.frameLocator("#fixture-frame");
  return {
    title: await frame.locator("#title").inputValue(),
    decoy: await page.locator("#title").inputValue(),
    published: await frame.locator("#published").textContent(),
    ...await frame.locator("#fixture-host").evaluate(() => ({ writes: window.fixtureWrites, submissions: window.fixtureSubmissions })),
  };
}

export const reviewedFixture = { path, scopePath, toolName, capability, source, candidateFor, acceptance, markup, inspect };
