/**
 * Copyright (c) Microsoft Corporation.
 * Modified by WebGPT for its local v3 bridge. See UPSTREAM.md.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */


import { isDebuggableUrl } from './ownedTab.js';

// Browser.getVersion and Playwright's download setup are answered locally.
// Target creation and closure are scoped by ClientSession, never forwarded.
const BROWSER_STATE_METHODS = new Set([
  'Network.getAllCookies', 'Network.getCookies', 'Network.setCookie',
  'Network.setCookies', 'Network.deleteCookies', 'Network.clearBrowserCookies',
  'Network.clearBrowserCache', 'Network.setCookieControls',
  'Page.setDownloadBehavior', 'Page.getCookies', 'Page.deleteCookie',
]);

export function checkCdpMethod(method: string, params?: { targetId?: string, url?: string }): void {
  if (method === 'Page.navigate' && !isDebuggableUrl(params?.url))
    throw new Error('Only HTTP, HTTPS and blank tabs are allowed');
  const scopedTarget = method === 'Target.setAutoAttach' ||
    (method === 'Target.getTargetInfo' && params?.targetId === undefined);
  if (BROWSER_STATE_METHODS.has(method) || /^(Browser|Storage|DOMStorage|CacheStorage|IndexedDB|SystemInfo|Security|ServiceWorker)\./.test(method) ||
      (method.startsWith('Target.') && !scopedTarget))
    throw new Error(method + ' is not allowed for a shared tab');
}
