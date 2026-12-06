#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PAGE_RUNTIME_IDENTITY_VERSION } from "../packages/page-runtime/src/catalog.js";
import { PAGE_RUNTIME_SCRIPT_FILES } from "../packages/page-runtime/src/manifest.js";
import {
  PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES,
  PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
  PAGE_RUNTIME_TAIL_SCRIPT_FILES,
} from "../packages/page-runtime/src/layers.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const extensionRoot = path.join(repoRoot, "apps", "extension-host");
const distDir = path.join(extensionRoot, "dist-extension");
const resolveExtensionModule = createRequire(path.join(extensionRoot, "package.json"));
const browserSessionModules = ["browser-session.js", "reviewed-tool.js", "reviewed-tool-page.js", "workflow-frame-driver.js"];
const browserSessionSpecifier = "@webgpt-mundhada/page-runtime/browser-session";
const localBenchModule = "background/settings/localBenchConfig.js";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    encoding: "utf8",
    ...options,
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

function copyFiltered(source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    force: true,
    filter: (entry) => path.basename(entry) !== ".DS_Store",
  });
}

function copyFile(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function assertExists(value) {
  if (!fs.existsSync(value)) {
    throw new Error(`Required file or directory is missing: ${path.relative(repoRoot, value)}`);
  }
}

function rewriteDistImport(file, replacements) {
  const absolute = path.join(distDir, file);
  let source = fs.readFileSync(absolute, "utf8");
  for (const [from, to] of replacements) {
    source = source.split(from).join(to);
  }
  fs.writeFileSync(absolute, source);
}

async function main() {
  run("npm", ["run", "build"], {
    cwd: path.join(extensionRoot, "sidepanel-app"),
  });

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  copyFile(
    path.join(extensionRoot, "src", "manifest.json"),
    path.join(distDir, "manifest.json"),
  );
  copyFile(
    path.join(extensionRoot, "src", "sidepanel.html"),
    path.join(distDir, "sidepanel.html"),
  );
  copyFiltered(
    path.join(extensionRoot, "src", "icons"),
    path.join(distDir, "icons"),
  );
  copyFiltered(
    path.join(extensionRoot, "src", "background"),
    path.join(distDir, "background"),
  );
  const acornDist = path.dirname(resolveExtensionModule.resolve("acorn"));
  copyFile(path.join(acornDist, "acorn.mjs"), path.join(distDir, "background", "vendor", "acorn.mjs"));
  copyFile(path.join(acornDist, "..", "LICENSE"), path.join(distDir, "background", "vendor", "acorn-LICENSE"));

  copyFiltered(
    path.join(repoRoot, "packages", "controller-core", "src"),
    path.join(distDir, "background", "controller-core"),
  );
  copyFiltered(
    path.join(repoRoot, "packages", "planner-http-adapter", "src"),
    path.join(distDir, "background", "planner-http-adapter"),
  );
  copyFile(
    path.join(repoRoot, "packages", "page-runtime", "src", "manifest.js"),
    path.join(distDir, "background", "page-runtime", "manifest.js"),
  );
  copyFile(
    path.join(repoRoot, "packages", "page-runtime", "src", "layers.js"),
    path.join(distDir, "background", "page-runtime", "layers.js"),
  );
  for (const file of browserSessionModules) {
    copyFile(
      path.join(repoRoot, "packages", "page-runtime", "src", file),
      path.join(distDir, "background", "page-runtime", file),
    );
  }
  const runtimeDir = "background/runtime";
  for (const file of fs.readdirSync(path.join(distDir, runtimeDir)).filter(file => file.endsWith(".js"))) {
    const relative = path.join(runtimeDir, file);
    if (fs.readFileSync(path.join(distDir, relative), "utf8").includes(browserSessionSpecifier)) {
      rewriteDistImport(relative, [[browserSessionSpecifier, "../page-runtime/browser-session.js"]]);
    }
  }
  for (const file of PAGE_RUNTIME_SCRIPT_FILES) {
    copyFile(path.join(repoRoot, "packages", "page-runtime", "src", file), path.join(distDir, file));
  }
  copyFiltered(
    path.join(extensionRoot, "src", "content-scripts"),
    path.join(distDir, "content-scripts"),
  );
  copyFiltered(
    path.join(extensionRoot, "sidepanel-app", "dist"),
    path.join(distDir, "sidepanel-app", "dist"),
  );

  rewriteDistImport("background/controller/index.js", [
    ["@webgpt/controller-core", "../controller-core/index.js"],
  ]);
  const pageRuntime = JSON.parse(fs.readFileSync(
    path.join(repoRoot, "packages", "page-runtime", "package.json"), "utf8",
  ));
  const runtimeDigest = createHash("sha256").update([
    ...PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
    ...Object.values(PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES),
    ...PAGE_RUNTIME_TAIL_SCRIPT_FILES,
  ].map(file => fs.readFileSync(path.join(distDir, file), "utf8")).join("\n;\n")).digest("hex");
  rewriteDistImport("background/runtime/contentScriptFiles.js", [
    ["@webgpt-mundhada/page-runtime/layers", "../page-runtime/layers.js"],
    ["@webgpt-mundhada/page-runtime", "../page-runtime/manifest.js"],
    ['export const PAGE_RUNTIME_VERSION = "";', `export const PAGE_RUNTIME_VERSION = ${JSON.stringify(pageRuntime.version)};`],
    ['export const PAGE_RUNTIME_IDENTITY_VERSION = "";', `export const PAGE_RUNTIME_IDENTITY_VERSION = ${JSON.stringify(PAGE_RUNTIME_IDENTITY_VERSION)};`],
    ['export const PAGE_RUNTIME_DIGEST = "";', `export const PAGE_RUNTIME_DIGEST = ${JSON.stringify(runtimeDigest)};`],
  ]);
  rewriteDistImport("background/runtime/codexPageRuntime.js", [
    ['from "acorn"', 'from "../vendor/acorn.mjs"'],
  ]);
  rewriteDistImport("background/runtime/surfaces.js", [
    ["@webgpt/controller-core", "../controller-core/index.js"],
  ]);
  rewriteDistImport("background/adapters/webgpt/plannerAdapter.js", [
    ["@webgpt-mundhada/planner-http-adapter", "../../planner-http-adapter/index.js"],
  ]);

  const required = [
    "manifest.json",
    "background/service-worker.js",
    "background/controller/index.js",
    "background/controller-core/index.js",
    "background/planner-http-adapter/index.js",
    "background/page-runtime/manifest.js",
    "background/page-runtime/layers.js",
    ...browserSessionModules.map(file => "background/page-runtime/" + file),
    "background/runtime/contentScriptFiles.js",
    "content-scripts/agent.js",
    "content-scripts/extractState.js",
    "content-scripts/runner.js",
    "sidepanel-app/dist/assets/index.js",
    "sidepanel-app/dist/assets/index.css",
  ];

  for (const entry of required) {
    assertExists(path.join(distDir, entry));
  }

  const localBenchFile = path.join(extensionRoot, ".local-bench-config.json");
  if (fs.existsSync(localBenchFile)) {
    const { baseUrl, token } = JSON.parse(fs.readFileSync(localBenchFile, "utf8"));
    if (baseUrl !== "http://localhost:3000" || typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) {
      throw new Error("Local bench config requires http://localhost:3000 and a 64-character hex token.");
    }
    fs.unlinkSync(path.join(distDir, localBenchModule));
    fs.writeFileSync(path.join(distDir, localBenchModule),
      `export const localBenchConfig = ${JSON.stringify({ baseUrl, token })};\n`, { mode: 0o600 });
  }

  console.log(`Built extension at ${distDir}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
