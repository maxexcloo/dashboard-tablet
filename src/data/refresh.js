// Data that's asked for now and then, rather than followed live. The last good answer is kept until there's a newer
// one, and whatever stops refreshing is listed in the status popup.

import { isDemo } from "./home.js";

const sources = new Map(); // name (an entity ID, or words) -> { asked, value, demo, at, error }

function sourceOf(name) {
  if (!sources.has(name)) sources.set(name, { asked: 0 });
  return sources.get(name);
}

// Records how a refresh went, for data that's kept elsewhere: its error, or nothing when it worked.
export function noteRefresh(name, error = null) {
  const source = sourceOf(name);
  source.error = error;
  if (!error) source.at = Date.now();
}

// Asks again, keeping the answer. A slow answer never replaces one that was asked for after it.
export async function refresh(name, ask) {
  const source = sourceOf(name);
  const turn = ++source.asked;
  const demo = isDemo();
  let value,
    error = null;
  try {
    value = await ask();
  } catch (e) {
    error = e;
  }
  if (turn !== source.asked) return;
  noteRefresh(name, error);
  if (!error) Object.assign(source, { value, demo });
}

// Demo data goes once Home Assistant has connected, even if the real data can't be read.
const outdated = (source) => source.demo && !isDemo();

export function latest(name) {
  const source = sources.get(name);
  return source && !outdated(source) ? source.value : undefined;
}

// What failed when it was last asked for: [{ name, reason, at }], `at` being when it last worked, if it has.
export const failedRefreshes = () =>
  [...sources]
    .filter(([, source]) => source.error)
    .map(([name, source]) => ({
      name,
      reason: source.error.message || "failed",
      at: outdated(source) ? undefined : source.at,
    }));
