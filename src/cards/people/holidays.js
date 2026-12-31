// Public holidays, from Home Assistant's Holiday integration.
// ?holiday=Name in the address pretends today is one, to see how it looks.

import { provider } from "../../data/home.js";
import { latest, refresh } from "../../data/refresh.js";
import { params } from "../../lib/config.js";
import { startOfDay } from "../../lib/format.js";
import { redraw } from "../../lib/redraw.js";

const PRETEND_HOLIDAY = params.get("holiday");
const HOLIDAYS = "Public Holidays";

export async function refreshHolidays() {
  // Tomorrow too, so the date is right from midnight.
  await refresh(HOLIDAYS, () =>
    provider.fetchHolidays(new Date(startOfDay()), new Date(startOfDay(2))),
  );
  redraw("people");
}

export function holidayToday() {
  if (PRETEND_HOLIDAY) return PRETEND_HOLIDAY;
  const now = Date.now();
  // A weekend holiday's weekday off is named "Boxing Day (observed)".
  return latest(HOLIDAYS)
    ?.find((h) => h.start <= now && h.end > now)
    ?.summary.replace(" (observed)", "");
}
