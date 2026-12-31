import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";
import "./setup.js";
import { allDayLine, personDay, tomorrowLine } from "../src/cards/people/day.js";
import { refreshHolidays } from "../src/cards/people/holidays.js";
import { dayRange, refreshEvents } from "../src/cards/people/plans.js";
import { provider } from "../src/data/home.js";
import { C } from "../src/lib/config.js";

process.env.TZ = "Australia/Sydney";

const p = C.people[0];
const { entity } = C.calendars.find((c) => c.person === p.name);
const event = (summary, start, end, allDay = false) => ({
  summary,
  start: new Date(start),
  end: new Date(end),
  allDay,
  calendar: entity,
});

// Only that person's calendar has anything in it.
const mockCalendar = (t, events) =>
  t.mock.method(provider, "fetchCalendarEvents", async (id) => (id === entity ? events : []));

// The time of the row an event is written on.
const rowOf = (html, summary, [from, to]) => {
  const top = html.match(
    new RegExp(`class="jd-ev [^>]*top:([\\d.]+)%"><span class="n">${summary}<`),
  );
  return Math.round(from + (top[1] / 100) * (to - from));
};

for (const [name, today, tomorrow, after, hours] of [
  ["starts", "2026-10-04", "2026-10-05", "2026-10-06", 47],
  ["ends", "2027-04-04", "2027-04-05", "2027-04-06", 49],
])
  test(`the calendar is right on the day daylight saving ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(`${today}T08:00:00`) });
    const calendar = mockCalendar(t, [
      event("Festival", `${today}T00:00:00`, `${tomorrow}T00:00:00`, true),
      event("Brunch", `${today}T10:00:00`, `${today}T11:00:00`),
      event("Party", `${today}T21:00:00`, `${tomorrow}T01:00:00`),
      event("Gym", `${tomorrow}T07:00:00`, `${tomorrow}T08:00:00`),
      event("Trip", `${tomorrow}T00:00:00`, `${after}T00:00:00`, true),
    ]);
    const holidays = t.mock.method(provider, "fetchHolidays", async () => []);
    await refreshEvents();
    await refreshHolidays();

    // Asks for today and tomorrow, midnight to midnight.
    for (const [start, end] of [
      calendar.mock.calls[0].arguments.slice(1),
      holidays.mock.calls[0].arguments,
    ]) {
      assert.equal(+start, +new Date(`${today}T00:00:00`));
      assert.equal((end - start) / 3600000, hours);
    }

    const range = dayRange();
    assert.deepEqual(range, [9, 24]);
    const html = personDay(p, range);
    assert.equal(rowOf(html, "Brunch", range), 10);
    assert.equal(rowOf(html, "Party", range), 21);
    assert.match(html, /top:80\.00%;--len:calc\(100\.00% - 80\.00%\)/); // Party's arrow stops at midnight
    assert.doesNotMatch(html, /Gym/);

    assert.match(allDayLine(p), /Festival/);
    assert.doesNotMatch(allDayLine(p), /Trip|\+1/);
    assert.match(tomorrowLine(p), /Trip.*\+1/);
    assert.doesNotMatch(tomorrowLine(p), /Festival/);
  });

test("a plan that began yesterday starts at the top of today", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-04T08:00:00") });
  mockCalendar(t, [event("Party", "2026-10-03T22:00:00", "2026-10-04T01:00:00")]);
  await refreshEvents();
  const range = dayRange();
  assert.deepEqual(range, [0, 22]);
  assert.equal(rowOf(personDay(p, range), "Party", range), 0);
});
