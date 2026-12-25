# Playwright extension bridge

Adapted from [Microsoft Playwright, packages/extension/src](https://github.com/microsoft/playwright/tree/d1e04e6a123802949452704adbae8126e7f86165/packages/extension/src) at commit `d1e04e6a123802949452704adbae8126e7f86165`, extension 0.7.0, under the Apache License 2.0. The upstream LICENSE and NOTICE files are distributed alongside these files.

WebGPT uses the v3 CDP channel, client session, Chrome event listeners, owned tabs, registry, group manager and picker. Changes include ESM imports, stricter method and URL filtering, group ownership checks, limited session diagnostics, and always keeping tabs when clients disconnect. The separate WebGPT service worker handles local pairing, consent and client lifetime. No upstream extension identity, hosted broker, v2 translator or authorization UI is bundled.
