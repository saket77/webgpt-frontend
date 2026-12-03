import { registerInstallHandlers } from "./install.js";
import { registerTabHandlers } from "./controller/index.js";
import { registerMessageHandlers } from "./messages.js";
import { registerCodexBrowserHandlers } from "./runtime/codexBrowser.js";

registerInstallHandlers();
registerTabHandlers();
registerCodexBrowserHandlers();
registerMessageHandlers();
