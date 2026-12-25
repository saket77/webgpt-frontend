import { registerInstallHandlers } from "./install.js";
import { registerMessageHandlers } from "./messages.js";
import { registerCodexBrowserHandlers } from "./runtime/codexBrowser.js";

registerInstallHandlers();
registerCodexBrowserHandlers();
registerMessageHandlers();
