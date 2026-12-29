import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import "./setup.js";
import { departuresOf, leaves } from "../src/cards/transport/departures.js";
import { provider } from "../src/data/home.js";

const set = (id, state, attributes = {}, last_updated = "2026-01-02T03:00:00Z") =>
  provider.states.set(id, { entity_id: id, state, attributes, last_updated });
const only = (id) => departuresOf({ entities: [id] })[0];

beforeEach(() => provider.states.clear());

test("a Transport NSW trip shows the timetabled time with its delay apart", () => {
  const trip = "sensor.home_station_to_wynyard_station_trip_1";
  set(`${trip}_departure_from_origin`, "2026-01-02T03:05:00+00:00");
  set(`${trip}_delay`, "5");
  set(`${trip}_first_leg_line_name_short`, "T1");
  set(`${trip}_arrival_at_destination`, "2026-01-02T03:30:00+00:00");
  set(`${trip}_poll_status`, "Paused");
  const departure = only(`${trip}_departure_from_origin`);
  assert.deepEqual(departure, {
    t: Date.UTC(2026, 0, 2, 3, 0),
    delay: 5,
    destination: "T1",
    arrive: Date.UTC(2026, 0, 2, 3, 30),
    live: false,
    end: "Wynyard",
  });
  assert.equal(leaves(departure), Date.UTC(2026, 0, 2, 3, 5));
});

test("a trip without its other sensors is on time and live", () => {
  const id = "sensor.home_wharf_to_circular_quay_trip_1_departure_from_origin";
  set(id, "2026-01-02T03:05:00+00:00");
  assert.deepEqual(only(id), {
    t: Date.UTC(2026, 0, 2, 3, 5),
    delay: 0,
    destination: "",
    arrive: null,
    live: true,
    end: "Circular Quay",
  });
});

test("departure_time can be a time today or a full date", () => {
  set("sensor.bus", "on", { departure_time: "14:35", delay: "3", destination: "City" });
  assert.deepEqual(only("sensor.bus"), {
    t: new Date().setHours(14, 35, 0, 0),
    delay: 3,
    destination: "City",
  });
  set("sensor.bus", "on", { departure_time: "2026-01-02T14:35:00Z" });
  assert.equal(only("sensor.bus").t, Date.UTC(2026, 0, 2, 14, 35));
});

test("minutes until due count from the last update", () => {
  set("sensor.bus", "12");
  assert.equal(only("sensor.bus").t, Date.UTC(2026, 0, 2, 3, 12));
  set("sensor.bus", "on", { due: 4 });
  assert.equal(only("sensor.bus").t, Date.UTC(2026, 0, 2, 3, 4));
});

test("departures are in order, without missing or unreadable ones", () => {
  set("sensor.later", "20");
  set("sensor.sooner", "5");
  set("sensor.offline", "unavailable");
  set("sensor.text", "soon");
  const entities = [
    "sensor.later",
    "sensor.offline",
    "sensor.none",
    "sensor.text",
    "sensor.sooner",
  ];
  assert.deepEqual(
    departuresOf({ entities }).map((d) => d.t),
    [Date.UTC(2026, 0, 2, 3, 5), Date.UTC(2026, 0, 2, 3, 20)],
  );
});
