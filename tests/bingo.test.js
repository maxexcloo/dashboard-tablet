import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import "./setup.js";
import { drawBingoMap } from "../src/cards/bingo/map.js";
import {
  sendToBingo,
  settlePending,
  vacButtons,
  vacPending,
  vacState,
} from "../src/cards/bingo/state.js";
import { provider } from "../src/data/home.js";
import { C } from "../src/lib/config.js";
import { registerCard } from "../src/lib/redraw.js";

const v = C.vacuum;
const set = (id, state, attributes = {}) =>
  provider.states.set(id, { entity_id: id, state, attributes });

const toastElement = { classList: { remove() {} } };
globalThis.document = { querySelector: () => toastElement };

beforeEach(() => provider.states.clear());

test("without any sensors Bingo is offline", () => {
  const s = vacState();
  assert.equal(s.label, "Offline");
  assert.equal(s.group, "error");
  assert.equal(s.room, v.defaultRoom);
  assert.equal(s.battery, null);
});

test("the status sensor wins over the vacuum's own state", () => {
  set(v.entity, "docked", { battery_level: 40 });
  assert.equal(vacState().label, "Resting");
  assert.equal(vacState().battery, 40);

  set(v.status, "segment_cleaning");
  set(v.battery, "85");
  set(v.mopMode, "off");
  set(v.room, "Kitchen");
  const s = vacState();
  assert.deepEqual(
    [s.label, s.group, s.battery, s.mode, s.room],
    ["Cleaning", "clean", 85, "Vacuuming", "Kitchen"],
  );
});

test("a room sensor without a room counts as missing", () => {
  for (const state of ["unknown", "unavailable", ""]) {
    set(v.room, state);
    assert.equal(vacState().room, v.defaultRoom);
  }
});

test("an unknown status is shown as text, grouped by the vacuum's state", () => {
  set(v.entity, "cleaning");
  set(v.status, "new_status");
  assert.equal(vacState().label, "New status");
  assert.equal(vacState().group, "clean");
  set(v.entity, "docked");
  assert.equal(vacState().group, "rest");
});

test("the buttons follow what Bingo is doing", () => {
  const buttons = (group) => vacButtons({ group });
  assert.match(buttons("clean"), /data-svc="pause"/);
  assert.match(buttons("pause"), /Resume/);
  assert.match(buttons("rest"), /data-svc="return_to_base" disabled/);
  assert.doesNotMatch(buttons("clean"), /disabled/);
});

test("offline, Bingo keeps still, says so and can't be told what to do", () => {
  const draw = (k) => drawBingoMap(k, v.defaultRoom, false, 316, 231);
  assert.match(draw("offline"), /I'm offline!/);
  assert.doesNotMatch(draw("offline"), /stuck|<animate/);
  assert.match(draw("stuck"), /I'm stuck! Lift me out\?/);
  assert.match(draw("stuck"), /<animate/);

  const disabled = () => vacButtons(vacState()).match(/ disabled>/g)?.length;
  assert.equal(disabled(), 3);
  set(v.status, "error");
  assert.equal(disabled(), undefined);
});

test("a command waits for the status to change, or 8 seconds", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const call = t.mock.method(provider, "callService", async () => {});
  set(v.status, "charging");

  sendToBingo("start");
  sendToBingo("pause"); // ignored while waiting
  assert.equal(call.mock.callCount(), 1);
  assert.deepEqual(call.mock.calls[0].arguments, ["vacuum", "start", { entity_id: v.entity }]);
  assert.match(vacButtons(vacState()), /pending" data-svc="start"/);

  settlePending({ raw: "charging" });
  assert.equal(vacPending.svc, "start");
  settlePending({ raw: "cleaning" });
  assert.equal(vacPending, null);

  // Ignored, with no update from Home Assistant: the card is redrawn, which lets go of the button.
  registerCard("bingo", () => settlePending(vacState()));
  t.after(() => registerCard("bingo", () => {}));
  sendToBingo("start");
  t.mock.timers.tick(8000);
  assert.equal(vacPending.svc, "start");
  t.mock.timers.tick(100);
  assert.equal(vacPending, null);
});

test("a failed command stops waiting and says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(provider, "callService", async () => {
    throw new Error("disconnected");
  });
  sendToBingo("start");
  assert.equal(vacPending.svc, "start");
  await setImmediate();
  assert.equal(vacPending, null);
  assert.match(toastElement.innerHTML, /Couldn&#39;t reach Bingo/);
});
