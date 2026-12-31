import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { HAClient } from "../src/data/ha.js";

class FakeWebSocket {
  static OPEN = 1;
  readyState = FakeWebSocket.OPEN;
  sent = [];

  constructor(url) {
    this.url = url;
  }

  close() {
    this.readyState = 3;
    this.onclose();
  }

  receive(msg) {
    this.onmessage({ data: JSON.stringify(msg) });
  }

  send(text) {
    this.sent.push(JSON.parse(text));
  }
}
globalThis.location = new URL("https://dashboard.example/?theme=dark");
globalThis.WebSocket = FakeWebSocket;

let client;
let ws;

beforeEach(() => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  client = new HAClient({ ha: { proxy: "/ha" } }, ["sensor.a"]);
  client.connect();
  ws = client.ws;
});

afterEach(() => mock.timers.reset());

// Answer the client's latest message.
const answer = (result) =>
  ws.receive({ id: ws.sent.at(-1).id, type: "result", success: true, result });

test("connecting leaves signing in to the proxy, then subscribes to the entities", () => {
  assert.equal(ws.url, "wss://dashboard.example/ha/api/websocket");
  ws.receive({ type: "auth_required" });
  assert.deepEqual(ws.sent, []);
  ws.receive({ type: "auth_ok" });
  assert.equal(client.status, "connected");
  assert.deepEqual(ws.sent[0], { id: 1, type: "subscribe_entities", entity_ids: ["sensor.a"] });
});

test("a rejected token is not retried", () => {
  ws.receive({ type: "auth_invalid" });
  mock.timers.tick(60000);
  assert.equal(client.status, "auth_failed");
  assert.equal(client.ws, ws);
});

test("a dropped connection rejects what was waiting and reconnects", async () => {
  const waiting = client.send({ type: "ping" });
  ws.close();
  await assert.rejects(waiting, /disconnected/);
  await assert.rejects(client.send({ type: "ping" }), /disconnected/);
  assert.equal(client.status, "disconnected");
  mock.timers.tick(1000);
  assert.notEqual(client.ws, ws);
  assert.equal(client.status, "connecting");
});

test("results settle the message with the same ID", async () => {
  const first = client.send({ type: "one" });
  const second = client.send({ type: "two" });
  ws.receive({ id: 2, type: "result", success: false, error: { message: "nope" } });
  ws.receive({ id: 1, type: "result", success: true, result: 42 });
  assert.equal(await first, 42);
  await assert.rejects(second, /nope/);
});

test("compressed state updates add, change and remove entities", () => {
  ws.receive({ type: "auth_ok" });
  const changes = [];
  client.on("state", (ids) => changes.push([...ids]));
  const event = (e) => ws.receive({ id: client.subId, type: "event", event: e });

  event({ a: { "sensor.a": { s: "1", a: { unit: "W", old: true }, lc: 10 } } });
  assert.deepEqual(client.getState("sensor.a"), {
    entity_id: "sensor.a",
    state: "1",
    attributes: { unit: "W", old: true },
    last_changed: "1970-01-01T00:00:10.000Z",
    last_updated: "1970-01-01T00:00:10.000Z",
  });

  event({ c: { "sensor.a": { "+": { s: "2", a: { unit: "kW" }, lu: 20 }, "-": { a: ["old"] } } } });
  assert.deepEqual(client.getState("sensor.a"), {
    entity_id: "sensor.a",
    state: "2",
    attributes: { unit: "kW" },
    last_changed: "1970-01-01T00:00:10.000Z",
    last_updated: "1970-01-01T00:00:20.000Z",
  });

  event({ c: { "sensor.unknown": { "+": { s: "1" } } } });
  event({ r: ["sensor.a"] });
  assert.equal(client.getState("sensor.a"), null);
  assert.deepEqual(changes, [["sensor.a"], ["sensor.a"], ["sensor.a"]]);
});

test("history keeps numeric readings, in milliseconds", async () => {
  const history = client.fetchHistory("sensor.a", new Date(0));
  answer({
    "sensor.a": [
      { s: "1.5", lu: 1 },
      { s: "unavailable", lu: 2 },
      { s: "3", lc: 3 },
    ],
  });
  assert.deepEqual(await history, [
    { t: 1000, v: 1.5 },
    { t: 3000, v: 3 },
  ]);
});

test("reconnecting rejects what was waiting and leaves the new connection alone", async () => {
  ws.receive({ type: "auth_ok" });
  const waiting = client.send({ type: "ping" });
  client.reconnect();
  await assert.rejects(waiting, /disconnected/);
  client.ws.readyState = 0; // still connecting when the old heartbeat was due
  mock.timers.tick(45000);
  assert.notEqual(client.ws, ws);
  assert.equal(client.ws.readyState, 0);
});

test("a heartbeat without an answer closes the connection", () => {
  ws.receive({ type: "auth_ok" });
  mock.timers.tick(30000);
  assert.equal(ws.sent.at(-1).type, "ping");
  mock.timers.tick(10000);
  assert.equal(client.status, "disconnected");
});

test("calendars are read through the proxy", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.ok(url.startsWith("/ha/api/calendars/calendar.a?start=1970"));
    return Response.json([
      { summary: "Trip", start: { date: "2026-01-02" }, end: { date: "2026-01-03" } },
      {
        summary: "Lunch",
        start: { dateTime: "2026-01-02T01:00:00Z" },
        end: { dateTime: "2026-01-02T02:00:00Z" },
      },
    ]);
  });
  const events = await client.fetchCalendarEvents("calendar.a", new Date(0), new Date(1));
  assert.deepEqual(
    events.map((e) => [e.summary, e.allDay, e.calendar, +e.start]),
    [
      ["Trip", true, "calendar.a", +new Date(2026, 0, 2)],
      ["Lunch", false, "calendar.a", Date.UTC(2026, 0, 2, 1)],
    ],
  );
});

test("a calendar that can't be read is an error, not an empty one", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 502 }));
  await assert.rejects(client.fetchCalendarEvents("calendar.a", new Date(0), new Date(1)), /502/);
});

test("pictures come through the proxy, without Home Assistant's tokens", () => {
  const entities = {
    "camera.a": { s: "idle", a: { access_token: "secret" } },
    "camera.off": { s: "unavailable" },
    "image.map": {
      s: "2026-01-02T03:04:05+00:00",
      a: { entity_picture: "/api/image_proxy/image.map?token=secret" },
    },
    "person.a": { s: "home", a: { entity_picture: "/api/image/serve/0a1b/512x512" } },
    "person.b": { s: "home" },
  };
  ws.receive({ type: "auth_ok" });
  ws.receive({ id: client.subId, type: "event", event: { a: entities } });

  assert.equal(client.cameraUrl("camera.a"), "/ha/api/camera_proxy/camera.a");
  assert.equal(client.cameraUrl("camera.off"), null);
  assert.equal(client.cameraUrl("camera.missing"), null);
  assert.equal(
    client.imageUrl("image.map"),
    "/ha/api/image_proxy/image.map?state=2026-01-02T03%3A04%3A05%2B00%3A00",
  );
  assert.equal(client.imageUrl("person.a"), "/ha/api/image/serve/0a1b/512x512");
  assert.equal(client.imageUrl("person.b"), null);
  assert.equal(client.imageUrl("person.missing"), null);
});
