// Stands in for the browser page: the example settings and an address asking for demo data.
// Import it before anything from src/. It has no top-level await, which would let src/ start first.

import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";

globalThis.window = globalThis;
globalThis.location = new URL("http://localhost:8080/?mock=1");
runInThisContext(readFileSync(new URL("../example/settings.js", import.meta.url), "utf8"));

export const settings = window.DASHBOARD_SETTINGS;

// Every setting read from here on, whether or not the example has it.
export const settingsRead = new Set();
window.DASHBOARD_SETTINGS = new Proxy(settings, {
  get(target, key) {
    settingsRead.add(key);
    return target[key];
  },
});
