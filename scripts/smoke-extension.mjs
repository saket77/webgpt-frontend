#!/usr/bin/env node

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "apps", "extension-host", "dist-extension");
const required = [
  "manifest.json",
  "background/service-worker.js",
  "background/runtime/codexBrowser.js",
  "background/runtime/codexPageRuntime.js",
  "background/page-runtime/browser-session.js",
  "background/page-runtime/host-stage.js",
  "background/page-runtime/host-stage-cdp.js",
  "sidepanel.html",
  "sidepanel-app/dist/assets/index.js",
  "sidepanel-app/dist/assets/index.css",
];
for (const file of required) assert.ok(existsSync(join(dist, file)), `Missing built extension entry: ${file}`);

const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8"));
assert.equal(manifest.name, "Patchwork (Dev)");
assert.equal(manifest.content_scripts, undefined);
assert.deepEqual(manifest.permissions, ["debugger", "webNavigation", "tabs", "storage", "sidePanel"]);
for (const directory of ["background/controller", "background/controller-core", "background/planner-http-adapter", "content-scripts"]) {
  assert.ok(!existsSync(join(dist, directory)), `Unexpected legacy entry: ${directory}`);
}

assert.deepEqual(readdirSync(join(dist, "compatibility/content-scripts/adapters")), ["registry.js"],
  "Site code must be loaded by the reviewed artifact registry.");

for (const entry of readdirSync(join(dist, "background"), { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
  const source = readFileSync(join(entry.parentPath, entry.name), "utf8");
  assert.ok(!/from\s+["']@(?:webgpt|webgpt-mundhada)\//.test(source), `Unresolved import in ${entry.name}`);
}
console.log("Patchwork extension smoke checks passed.");
