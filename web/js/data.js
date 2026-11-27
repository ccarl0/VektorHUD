// WebSocket client for the VektorHUD bridge: latest values, short history, status, auto-reconnect.

export class DataClient {
  constructor(url, historySeconds = 30) {
    this.url = url;
    this.historySeconds = historySeconds;
    this.ws = null;
    this.connected = false;
    this.hello = null;          // {channels, mapped, warnings, arrow, source}
    this.status = null;         // {source, link, recording, rec_file, rec_rows}
    this.latest = {};
    this.lastSampleAt = 0;      // seconds (performance clock)
    this.hist = new Map();      // key -> {t: [], v: []}
    this.onChange = null;
  }

  now() { return performance.now() / 1000; }

  get stale() { return this.now() - this.lastSampleAt > 1.5; }

  connect() {
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      setTimeout(() => this.connect(), 2000);
      return;
    }
    this.ws = ws;
    ws.onopen = () => { this.connected = true; this.onChange?.(); };
    ws.onclose = () => {
      this.connected = false;
      this.onChange?.();
      setTimeout(() => this.connect(), 1500);
    };
    ws.onerror = () => { /* onclose follows */ };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'sample') this._onSample(msg.d);
      else if (msg.type === 'status') { this.status = msg; this.onChange?.(); }
      else if (msg.type === 'hello') { this.hello = msg; this.onChange?.(); }
    };
  }

  send(obj) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  _onSample(d) {
    const t = this.now();
    this.latest = d;
    this.lastSampleAt = t;
    const cutoff = t - this.historySeconds;
    for (const k in d) {
      let s = this.hist.get(k);
      if (!s) { s = { t: [], v: [] }; this.hist.set(k, s); }
      s.t.push(t);
      s.v.push(d[k]);
    }
    for (const s of this.hist.values()) {
      let n = 0;
      while (n < s.t.length && s.t[n] < cutoff) n++;
      if (n) { s.t.splice(0, n); s.v.splice(0, n); }
    }
  }

  /** Current value, or undefined if the stream is stale. */
  get(key) {
    if (this.stale) return undefined;
    return this.latest[key];
  }
}
