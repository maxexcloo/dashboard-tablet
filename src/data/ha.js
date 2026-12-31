// Home Assistant WebSocket client. serve.py's proxy signs in, so auth_required needs no answer here.
// Provider interface (shared with MockProvider):
//   connect(), on("state"|"status", cb), getState(id), callService(domain, service, data),
//   fetchHistory(id, start) -> [{t, v}], fetchStateHistory(ids, start) -> { id: [{t, s}] }, fetchCalendarEvents(id, start, end) -> [{summary, start, end, calendar}],
//   fetchHolidays(start, end) -> the same,
//   cameraUrl(id) -> string|null, status

const toIso = (sec) => (sec == null ? null : new Date(sec * 1000).toISOString());

export class HAClient {
  constructor({ ha }, entityIds) {
    this.proxy = ha.proxy;
    this.entityIds = entityIds;
    this.states = new Map();
    this.listeners = { state: new Set(), status: new Set() };
    this.pending = new Map();
    this.nextId = 1;
    this.backoff = 1000;
    this.status = "connecting";
  }

  on(evt, cb) {
    this.listeners[evt].add(cb);
    return () => this.listeners[evt].delete(cb);
  }

  getState(id) {
    return this.states.get(id) ?? null;
  }

  connect() {
    clearTimeout(this.reconnectTimer);
    this._drop();
    this._setStatus("connecting");
    const ws = new WebSocket(
      `${location.origin.replace(/^http/, "ws")}${this.proxy}/api/websocket`,
    );
    this.ws = ws;
    ws.onmessage = (e) => this._onMessage(JSON.parse(e.data));
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this._drop();
      if (this.status !== "auth_failed") {
        this._setStatus("disconnected");
        this.reconnectTimer = setTimeout(() => this.connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 30000);
      }
    };
  }

  // The old connection's answers aren't coming any more.
  _drop() {
    clearInterval(this.heartbeat);
    for (const { reject } of this.pending.values()) reject(new Error("disconnected"));
    this.pending.clear();
  }

  reconnect() {
    const old = this.ws;
    this.backoff = 1000;
    this.connect();
    old?.close();
  }

  send(msg) {
    if (this.ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("disconnected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, ...msg }));
    });
  }

  callService(domain, service, data = {}) {
    const { entity_id, ...service_data } = data;
    return this.send({
      type: "call_service",
      domain,
      service,
      service_data,
      target: entity_id ? { entity_id } : undefined,
    });
  }

  async fetchHistory(entityId, start) {
    const res = await this.send({
      type: "history/history_during_period",
      start_time: start.toISOString(),
      entity_ids: [entityId],
      minimal_response: true,
      no_attributes: true,
      significant_changes_only: false,
    });
    return (res[entityId] || [])
      .map((p) => ({ t: (p.lu ?? p.lc) * 1000, v: parseFloat(p.s) }))
      .filter((p) => Number.isFinite(p.v));
  }

  // The states (as text) several entities went through since start: { id: [{t, s}] }, oldest first.
  async fetchStateHistory(entityIds, start) {
    const res = await this.send({
      type: "history/history_during_period",
      start_time: start.toISOString(),
      entity_ids: entityIds,
      minimal_response: true,
      no_attributes: true,
      significant_changes_only: false,
    });
    return Object.fromEntries(
      entityIds.map((id) => [
        id,
        (res[id] || []).map((p) => ({ t: (p.lu ?? p.lc) * 1000, s: p.s })),
      ]),
    );
  }

  // REST endpoint, through serve.py's proxy, which gives Home Assistant 20 seconds.
  async fetchCalendarEvents(id, start, end) {
    const q = `start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`;
    const r = await fetch(`${this.proxy}/api/calendars/${id}?${q}`, {
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const events = await r.json();
    return events.map((e) => ({
      summary: e.summary,
      start: new Date(e.start.dateTime || e.start.date + "T00:00:00"),
      end: new Date(e.end.dateTime || e.end.date + "T00:00:00"),
      allDay: !e.start.dateTime,
      location: e.location,
      description: e.description,
      calendar: id,
    }));
  }

  // Public holidays, as calendar events, from the calendar of Home Assistant's Holiday integration.
  async fetchHolidays(start, end) {
    if (!this.holidayCalendar) {
      const { entities } = await this.send({ type: "config/entity_registry/list_for_display" });
      this.holidayCalendar = entities.find((e) => e.pl === "holiday")?.ei;
    }
    return this.holidayCalendar ? this.fetchCalendarEvents(this.holidayCalendar, start, end) : [];
  }

  // Items of a to-do list: [{uid, summary, status: "needs_action" | "completed", due?, description?}]
  async fetchTodoItems(entityId) {
    const res = await this.send({ type: "todo/item/list", entity_id: entityId });
    return res?.items ?? [];
  }

  async fetchForecast(entityId, type = "daily") {
    const res = await this.send({
      type: "call_service",
      domain: "weather",
      service: "get_forecasts",
      service_data: { type },
      target: { entity_id: entityId },
      return_response: true,
    });
    return res?.response?.[entityId]?.forecast ?? [];
  }

  // An entity's picture, through serve.py's proxy, which signs in, so the token in its address isn't needed. An image
  // entity (e.g. the Roborock map) has the time its picture last changed as its state: a new picture, a new address.
  imageUrl(id) {
    const entity = this.getState(id);
    const path = entity?.attributes.entity_picture?.split("?")[0];
    if (!path) return null;
    const version = id.startsWith("image.") ? `?state=${encodeURIComponent(entity.state)}` : "";
    return `${this.proxy}${path}${version}`;
  }

  // Snapshot URL. These cameras stream RTSP/HLS, so HA's MJPEG stream endpoint sends no
  // frames; the dashboard refreshes snapshots instead. None while the camera is unavailable.
  cameraUrl(id) {
    const state = this.getState(id)?.state;
    return state && state !== "unavailable" ? `${this.proxy}/api/camera_proxy/${id}` : null;
  }

  _setStatus(s) {
    this.status = s;
    this.listeners.status.forEach((cb) => cb(s));
  }

  _emit(ids) {
    this.listeners.state.forEach((cb) => cb(ids));
  }

  _onMessage(msg) {
    switch (msg.type) {
      case "auth_ok":
        this.backoff = 1000;
        this._setStatus("connected");
        this._subscribe();
        break;
      case "auth_invalid":
        this._setStatus("auth_failed");
        this.ws.close();
        break;
      case "result": {
        const p = this.pending.get(msg.id);
        if (!p) break;
        this.pending.delete(msg.id);
        msg.success ? p.resolve(msg.result) : p.reject(new Error(msg.error?.message || "failed"));
        break;
      }
      case "pong": {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        p?.resolve();
        break;
      }
      case "event":
        if (msg.id === this.subId) this._applyEntities(msg.event);
        break;
    }
  }

  _subscribe() {
    this.subId = this.nextId;
    this.send({ type: "subscribe_entities", entity_ids: this.entityIds }).catch(() => {});
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      const ws = this.ws;
      const timeout = setTimeout(() => ws.close(), 10000);
      this.send({ type: "ping" }).then(
        () => clearTimeout(timeout),
        () => clearTimeout(timeout),
      );
    }, 30000);
  }

  // subscribe_entities sends compressed diffs: a = added, c = changed, r = removed.
  _applyEntities(ev) {
    const changed = new Set();
    for (const [id, e] of Object.entries(ev.a || {})) {
      this.states.set(id, {
        entity_id: id,
        state: e.s,
        attributes: e.a || {},
        last_changed: toIso(e.lc),
        last_updated: toIso(e.lu ?? e.lc),
      });
      changed.add(id);
    }
    for (const [id, diff] of Object.entries(ev.c || {})) {
      const cur = this.states.get(id);
      if (!cur) continue;
      const next = { ...cur, attributes: { ...cur.attributes } };
      const plus = diff["+"];
      if (plus) {
        if ("s" in plus) next.state = plus.s;
        if (plus.a) Object.assign(next.attributes, plus.a);
        if (plus.lc) next.last_changed = next.last_updated = toIso(plus.lc);
        if (plus.lu) next.last_updated = toIso(plus.lu);
      }
      diff["-"]?.a?.forEach((k) => delete next.attributes[k]);
      this.states.set(id, next);
      changed.add(id);
    }
    for (const id of ev.r || []) {
      this.states.delete(id);
      changed.add(id);
    }
    if (changed.size) this._emit(changed);
  }
}
