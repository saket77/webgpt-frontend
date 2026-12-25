#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const shouldDelete = args.has("--yes");

const targets = [
  {
    label: "Cloud service SQLite/data",
    type: "directory",
    path: path.join(repoRoot, "apps", "webgpt-cloud-service", "data"),
    recreate: true,
  },
  {
    label: "Browserbase cloud event logs",
    type: "directory",
    path: path.join(repoRoot, ".webgpt-cloud-runs"),
    recreate: true,
  },
];

async function exists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function cleanupTarget(target) {
  const present = await exists(target.path);
  const action = present ? "delete" : "missing";

  if (!shouldDelete) {
    return { ...target, action: present ? "would_delete" : "missing" };
  }

  if (target.type === "directory") {
    await fs.rm(target.path, { recursive: true, force: true });
    if (target.recreate) {
      await fs.mkdir(target.path, { recursive: true });
    }
  } else {
    await fs.rm(target.path, { force: true });
  }

  return { ...target, action: present ? "deleted" : "missing" };
}

const results = [];
for (const target of targets) {
  results.push(await cleanupTarget(target));
}

if (!shouldDelete) {
  console.log("Dry run only. Re-run with --yes to delete fresh-run artifacts.\n");
}

for (const result of results) {
  console.log(`${result.action.padEnd(8)} ${result.label}`);
  console.log(`         ${result.path}`);
}
