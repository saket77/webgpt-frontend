#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dist = join(root, "apps", "extension-host", "dist-extension");
const args = process.argv.slice(2);
let output = join(root, "webgpt-chrome-extension.zip");
let skipBuild = false;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--skip-build") skipBuild = true;
  else if (args[index] === "--output" && args[index + 1] && !args[index + 1].startsWith("-")) {
    output = resolve(args[++index]);
  } else {
    throw new Error("Use --skip-build or --output <zip>.");
  }
}
if (output === dist || output.startsWith(dist + "/")) throw new Error("The ZIP must be outside the unpacked extension.");
if (!skipBuild) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
execFileSync("node", [join(root, "scripts", "smoke-extension.mjs")], { stdio: "inherit" });
mkdirSync(dirname(output), { recursive: true });
rmSync(output, { force: true });
execFileSync("zip", ["-X", "-q", "-r", output, ".", "-x", "*.DS_Store"], { cwd: dist });
console.log(`Packaged extension at ${output}`);
