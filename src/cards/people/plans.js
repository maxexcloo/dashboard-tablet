// Everyone's calendar events, and the shape of each person's day.

import { provider } from "../../data/home.js";
import { latest, refresh } from "../../data/refresh.js";
import { C } from "../../lib/config.js";
import { clock24, startOfDay } from "../../lib/format.js";
import { redraw } from "../../lib/redraw.js";

const calendars = C.calendars.map((c) => c.entity).filter(Boolean);
export const calInfo = Object.fromEntries(C.calendars.map((c) => [c.entity, c]));

export async function refreshEvents() {
  // Today and tomorrow: tomorrow's first plans show at the bottom of each page.
  const start = new Date(startOfDay());
  const end = new Date(startOfDay(2));
  await Promise.all(
    calendars.map((id) => refresh(id, () => provider.fetchCalendarEvents(id, start, end))),
  );
  redraw("people");
}

const allEvents = () =>
  calendars
    .flatMap((id) => latest(id) ?? [])
    .sort((a, b) => b.allDay - a.allDay || a.start - b.start);

// Events from calendars tagged with this person (see `person` in config calendars).
export const calPeople = (info) => [].concat(info?.person ?? []);

// `day` is 0 for today, 1 for tomorrow.
const onDay = (e, day) => e.start < startOfDay(day + 1) && e.end > startOfDay(day);
const plansOf = (p, day) =>
  allEvents().filter((e) => calPeople(calInfo[e.calendar]).includes(p.name) && onDay(e, day));

// Timed plans go in the hour rows; all-day ones (a festival, a trip) sit on the date heading.
export const personEvents = (p, day = 0) => plansOf(p, day).filter((e) => !e.allDay);

export const allDayOf = (p, day = 0) => plansOf(p, day).filter((e) => e.allDay);
export const sharedFor = (e, p) => (calInfo[e.calendar]?.tag ?? p.name) !== p.name;
export const whenOf = (e) => (e.allDay ? "All Day" : clock24(e.start));

// Where a time falls on today's page, as the clock reads: 0 before today, 24 after it.
export const dayHour = (t) => {
  const d = new Date(t);
  return d < startOfDay() ? 0 : d >= startOfDay(1) ? 24 : d.getHours() + d.getMinutes() / 60;
};

// The day as blocks running down, 9am to 10pm (wider when something falls outside),
// the same scale for both so the columns line up.
export function dayRange() {
  const all = C.people.flatMap((p) => personEvents(p));
  const from = Math.min(9, ...all.map((e) => Math.floor(dayHour(e.start))));
  const to = Math.max(22, ...all.map((e) => Math.ceil(dayHour(e.end))));
  return [from, to];
}

export const tomorrowOf = (p) => [
  ...allDayOf(p, 1),
  ...personEvents(p, 1).filter((e) => e.start >= startOfDay(1)),
];

// Nothing left today: the rest of the page is free for tomorrow.
export const dayDone = (p) => !personEvents(p).some((e) => e.end > Date.now());
