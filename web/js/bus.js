// Message bus with MQTT topic semantics. LocalBus runs in the browser (simulation);
// MqttBus talks to Mosquitto on the Pi over WebSockets.

export function topicMatch(filter, topic) {
  const f = filter.split('/'), t = topic.split('/');
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true;
    if (i >= t.length) return false;
    if (f[i] !== '+' && f[i] !== t[i]) return false;
  }
  return f.length === t.length;
}

class BaseBus {
  constructor() { this.subs = []; this.retained = new Map(); this.taps = []; }
  subscribe(filter, fn) {
    const s = { filter, fn };
    this.subs.push(s);
    for (const [t, p] of this.retained) if (topicMatch(filter, t)) fn(t, p);
    return () => { this.subs = this.subs.filter((x) => x !== s); };
  }
  tap(fn) { this.taps.push(fn); }
  deliver(topic, payload, retain) {
    if (retain) this.retained.set(topic, payload);
    for (const fn of this.taps) fn(topic, payload);
    for (const s of [...this.subs]) if (topicMatch(s.filter, topic)) {
      try { s.fn(topic, payload); } catch (e) { console.error(topic, e); }
    }
  }
}

// Payloads are kept as strings, exactly as they would travel over MQTT.
export class LocalBus extends BaseBus {
  constructor() { super(); this.kind = 'sim'; this.connected = true; }
  publish(topic, payload, retain = false) {
    const p = typeof payload === 'string' ? payload : JSON.stringify(payload);
    queueMicrotask(() => this.deliver(topic, p, retain));
  }
  close() {}
}

export class MqttBus extends BaseBus {
  constructor(url, onState) {
    super();
    this.kind = 'live';
    this.connected = false;
    this.client = window.mqtt.connect(url, { reconnectPeriod: 2000, clientId: `train-ui-${Math.random().toString(16).slice(2, 8)}` });
    this.client.on('connect', () => { this.connected = true; this.client.subscribe('train/#'); onState?.(true); });
    this.client.on('close', () => { this.connected = false; onState?.(false); });
    this.client.on('message', (topic, buf, packet) => this.deliver(topic, buf.toString(), packet.retain));
  }
  publish(topic, payload, retain = false) {
    const p = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.client.publish(topic, p, { retain, qos: 0 });
  }
  close() { this.client.end(true); }
}

export const parse = (p) => { try { return JSON.parse(p); } catch { return p; } };
