import assert from "node:assert/strict";
import { test } from "node:test";
import "./setup.js";

// As on the wall: demo data until Home Assistant connects. (Read when home.js starts, so it's imported after this.)
globalThis.location = new URL("http://localhost:8080/");
const { provider, isDemo } = await import("../src/data/home.js");
const { failedRefreshes, latest, noteRefresh, refresh } = await import("../src/data/refresh.js");
const { holidayToday, refreshHolidays } = await import("../src/cards/people/holidays.js");
const { personEvents, refreshEvents } = await import("../src/cards/people/plans.js");
const { loadMemories } = await import("../src/cards/photos/photos.js");
const { forecastOf, refreshForecasts } = await import("../src/cards/weather/conditions.js");
const { refreshReport } = await import("../src/header/status.js");
const { C } = await import("../src/lib/config.js");

const failure = (message) => async () => {
  throw new Error(message);
};
const failedNames = () => failedRefreshes().map(({ name }) => name);
const today = (hours) => new Date(new Date().setHours(hours, 0, 0, 0));

// These run in order: the first is the only one before Home Assistant connects.
test("demo data goes once Home Assistant connects, even if the real data can't be read", async (t) => {
  await Promise.all([refreshEvents(), refreshForecasts()]);
  assert.ok(isDemo());
  assert.notDeepEqual(personEvents(C.people[0]), []);
  assert.notDeepEqual(forecastOf(C.cities[0]), []);

  provider.live._setStatus("auth_failed");
  assert.equal(provider.status, "auth_failed");
  provider.live._setStatus("connected");
  t.mock.method(provider.live, "fetchCalendarEvents", failure("HTTP 502"));
  t.mock.method(provider.live, "fetchForecast", failure("disconnected"));
  await Promise.all([refreshEvents(), refreshForecasts()]);
  assert.deepEqual(personEvents(C.people[0]), []);
  assert.deepEqual(forecastOf(C.cities[0]), []);
  assert.deepEqual(failedNames().sort(), [
    "calendar.alex",
    "calendar.sam",
    "calendar.together",
    "weather.seoul",
    "weather.sydney",
  ]);
  assert.match(refreshReport(), /calendar\.alex: HTTP 502 · Not Loaded Yet/);
});

test("a calendar that fails keeps its last plans and is listed until it works", async (t) => {
  let broken = false;
  t.mock.method(provider.live, "fetchCalendarEvents", async (id) => {
    if (broken && id === "calendar.alex") throw new Error("HTTP 502");
    const summary = `${id}${broken ? " again" : ""}`;
    return [{ summary, start: today(10), end: today(11), allDay: false, calendar: id }];
  });
  const plans = () => personEvents(C.people[0]).map((e) => e.summary);
  await refreshEvents();
  assert.deepEqual(plans(), ["calendar.alex", "calendar.together"]);

  broken = true;
  await refreshEvents();
  assert.deepEqual(plans(), ["calendar.alex", "calendar.together again"]);
  assert.match(refreshReport(), /calendar\.alex: HTTP 502 · Last Updated Just Now/);
  assert.doesNotMatch(refreshReport(), /calendar\.(sam|together)/);

  broken = false;
  await refreshEvents();
  assert.doesNotMatch(refreshReport(), /calendar/);
});

test("a holiday stays when its calendar fails, and is listed", async (t) => {
  const holidays = t.mock.method(provider.live, "fetchHolidays", async () => [
    { summary: "Boxing Day (observed)", start: today(0), end: today(24) },
  ]);
  await refreshHolidays();
  assert.equal(holidayToday(), "Boxing Day");
  holidays.mock.mockImplementation(failure("disconnected"));
  await refreshHolidays();
  assert.equal(holidayToday(), "Boxing Day");
  assert.ok(failedNames().includes("Public Holidays"));
});

test("a forecast that stops refreshing drops the days that are over", async (t) => {
  const city = C.cities[1]; // Seoul, nine hours ahead of UTC
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-30T14:00:00Z") });
  const forecast = t.mock.method(provider.live, "fetchForecast", async () => [
    { datetime: "2026-01-30T03:00:00Z", temperature: 1 },
    { datetime: "2026-01-31T03:00:00Z", temperature: 2 },
  ]);
  await refreshForecasts();
  assert.deepEqual(
    failedNames().filter((name) => name.startsWith("weather.")),
    [],
  );
  assert.deepEqual(
    forecastOf(city).map((f) => f.temperature),
    [1, 2],
  );

  forecast.mock.mockImplementation(failure("disconnected"));
  t.mock.timers.setTime(+new Date("2026-01-30T15:00:00Z")); // midnight there
  await refreshForecasts();
  assert.deepEqual(
    forecastOf(city).map((f) => f.temperature),
    [2],
  );
  assert.ok(failedNames().includes("weather.seoul"));
});

test("photos stay up when Immich can't be reached", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const card = { querySelector: () => null };
  globalThis.document = { querySelector: () => card };
  t.after(() => delete globalThis.document);
  const photos = [{ file: "/immich/photos/a", date: "2001-01-02", caption: "Beach" }];
  const immich = t.mock.method(globalThis, "fetch", async () => Response.json(photos));
  await loadMemories();
  assert.match(card.innerHTML, /Beach/);

  immich.mock.mockImplementation(async () => new Response("", { status: 502 }));
  await loadMemories();
  await loadMemories(); // as at midnight: still only one retry waiting
  assert.match(card.innerHTML, /Beach/);
  assert.match(refreshReport(), /Favourite Photos: HTTP 502/);
  immich.mock.resetCalls();
  t.mock.timers.tick(5 * 60000);
  assert.equal(immich.mock.callCount(), 1);
});

test("a slow answer never replaces a newer one", async () => {
  const answers = [];
  const ask = () => refresh("slow", () => new Promise((...settle) => answers.push(settle)));
  const [first, second, third] = [ask(), ask(), ask()];
  answers[1][0]("second"); // no longer the latest
  answers[2][0]("third");
  await Promise.all([second, third]);
  answers[0][1](new Error("timed out"));
  await first;
  assert.equal(latest("slow"), "third");
  assert.ok(!failedNames().includes("slow"));
});

test("the status popup escapes what it lists, and says nothing when all is well", () => {
  noteRefresh("<camera>", new Error("no <picture>"));
  assert.match(refreshReport(), /&lt;camera&gt;: no &lt;picture&gt;/);
  failedNames().forEach((name) => noteRefresh(name));
  assert.equal(refreshReport(), "");
});
