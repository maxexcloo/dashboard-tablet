import assert from "node:assert/strict";
import { test } from "node:test";
import { settings, settingsRead } from "./setup.js";
import { C } from "../src/lib/config.js";

// config.js builds some names from templates, so this compares the settings it reads, not its text.
test("example/settings.js lists exactly the settings config.js reads", () => {
  const listed = Object.keys(settings);
  assert.deepEqual(
    {
      missingFromExample: [...settingsRead].filter((key) => !listed.includes(key)),
      unusedByConfig: listed.filter((key) => !settingsRead.has(key)),
    },
    { missingFromExample: [], unusedByConfig: [] },
  );
});

test("entity IDs are built from the settings", () => {
  assert.equal(C.people[0].battery, "sensor.portable_alexs_iphone_battery_level");
  assert.equal(C.people[1].notify, "notify.mobile_app_sams_iphone");
  assert.equal(C.vacuum.entity, "vacuum.bingo");
  assert.deepEqual(C.transport[0].entities, [
    "sensor.home_wharf_to_circular_quay_trip_1_departure_from_origin",
    "sensor.home_wharf_to_circular_quay_trip_2_departure_from_origin",
    "sensor.home_wharf_to_circular_quay_trip_3_departure_from_origin",
  ]);
});

test("the vacuum's plan scales with the map", () => {
  assert.deepEqual(C.vacuum.plan(316, 231).Hallway, [160, 157, 156, 74]);
  assert.deepEqual(C.vacuum.plan(632, 462).Hallway, [320, 314, 312, 148]);
});
