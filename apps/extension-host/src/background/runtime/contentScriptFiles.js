import { PAGE_RUNTIME_SCRIPT_FILES } from "@webgpt-mundhada/page-runtime";
export {
  PAGE_RUNTIME_AGGREGATE_ADAPTER_SCRIPT_FILES,
  PAGE_RUNTIME_PRELUDE_SCRIPT_FILES,
  PAGE_RUNTIME_TAIL_SCRIPT_FILES,
} from "@webgpt-mundhada/page-runtime/layers";

export const PAGE_RUNTIME_VERSION = ""; // Set from the bundled package by the extension build.
export const PAGE_RUNTIME_IDENTITY_VERSION = "";
export const PAGE_RUNTIME_DIGEST = "";

export const EXTENSION_BRIDGE_SCRIPT_FILES = Object.freeze([
  "content-scripts/agent.js",
]);

export const EXTENSION_CONTENT_SCRIPT_FILES = Object.freeze([
  ...PAGE_RUNTIME_SCRIPT_FILES,
  ...EXTENSION_BRIDGE_SCRIPT_FILES,
]);
