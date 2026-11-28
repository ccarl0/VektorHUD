import * as THREE from 'three';
import { CanvasPanel, COLORS, FONT, roundRect, panelBackground, drawButton } from './panel.js';
import { CHANNELS, THRUST_UNITS, VECTOR_MODES, fmt, fmtNum, fmtThrust } from './channels.js';

// Dashboard group: readouts (left, angled), graphs (centre), controls (below graphs).
// Group origin = centre of the graphs panel; panels face +Z.

const GRAPH_WINDOW_S = 20;

const STRIPS = [
  { title: 'Thrust', unit: 'g', series: [{ key: 'thrust_g', color: '#2ad4ff' }], dec: 0, minRange: 50, zero: true, thrust: true },
  { title: 'Torque', unit: 'N·m', series: [{ key: 'torque_nm', color: '#c58bff' }], dec: 3, minRange: 0.02, zero: true },
  { title: 'Current', unit: 'A', series: [{ key: 'current_a', color: '#ffb020', name: 'hall' }, { key: 'esc_current_a', color: '#ff7a45', dash: true, name: 'ESC' }], dec: 1, minRange: 2, zero: true },
  { title: 'Throttle', unit: '%', series: [{ key: 'throttle_pct', color: '#3ddc84' }], dec: 0, minRange: 10, zero: true },
  { title: 'RPM', unit: 'rpm', series: [{ key: 'rpm', color: '#9be15d' }], dec: 0, minRange: 500, zero: true },
  { title: 'Voltage', unit: 'V', series: [{ key: 'voltage_v', color: '#e8e8e8', name: 'sensor' }, { key: 'esc_voltage_v', color: '#8fb8d8', dash: true, name: 'ESC' }], dec: 2, minRange: 0.5, zero: false },
];

export class Hud {
  constructor(actions) {
    this.actions = actions;  // id -> handler, provided by main.js
    this.group = new THREE.Group();
    this.group.name = 'dashboard';

    this.graphs = new CanvasPanel({ widthPx: 1040, heightPx: 980, widthM: 0.50, name: 'graphs' });
    this.readouts = new CanvasPanel({ widthPx: 900, heightPx: 980, widthM: 0.433, name: 'readouts' });
    this.controls = new CanvasPanel({ widthPx: 1040, heightPx: 240, widthM: 0.50, name: 'controls' });

    this.graphs.mesh.position.set(0, 0, 0);
    this.readouts.mesh.position.set(-0.47, 0, 0.065);
    this.readouts.mesh.rotation.y = THREE.MathUtils.degToRad(17);
    this.controls.mesh.position.set(0, -(this.graphs.heightM / 2 + 0.012 + this.controls.heightM / 2), 0);
    // Fixed-wing panel under the readouts (hidden until config.json "airframe" is filled in).
    this.flight = new CanvasPanel({ widthPx: 900, heightPx: 330, widthM: 0.433, name: 'flight' });
    const fy = -(this.readouts.heightM / 2 + 0.012 + this.flight.heightM / 2);
    this.flight.mesh.position.set(-0.47, fy, 0.065);
    this.flight.mesh.rotation.y = this.readouts.mesh.rotation.y;
    this.flight.mesh.visible = false;
    this.group.add(this.graphs.mesh, this.readouts.mesh, this.controls.mesh, this.flight.mesh);

    this.panels = [this.graphs, this.readouts, this.controls, this.flight];
    this.meshes = this.panels.map((p) => p.mesh);
    this._t = { graphs: 0, readouts: 0, controls: 0, flight: 0 };
    this.controlsDirty = true;
  }

  /** Called by main.js with the button id under a pointer (or null). */
  setHover(panel, id) {
    for (const p of this.panels) {
      const h = p === panel ? id : null;
      if (p.hover !== h) { p.hover = h; if (p === this.controls) this.controlsDirty = true; }
    }
  }

  click(panel, id) {
    if (id && this.actions[id]) { this.actions[id](); this.controlsDirty = true; }
  }

  update(now, data, app) {
    if (now - this._t.graphs > 1 / 12) { this._t.graphs = now; this.drawGraphs(now, data, app); }
    if (now - this._t.readouts > 1 / 8) { this._t.readouts = now; this.drawReadouts(data, app); }
    if (now - this._t.flight > 1 / 6) { this._t.flight = now; this.drawFlight(data, app); }
    if (this.controlsDirty || now - this._t.controls > 0.5) {
      this._t.controls = now; this.controlsDirty = false; this.drawControls(data, app);
    }
  }

  // ---------------------------------------------------------------- readouts
  drawReadouts(data, app) {
    const p = this.readouts, ctx = p.ctx;
    panelBackground(p);
    ctx.textBaseline = 'alphabetic';

    // Header: title + status pill
    ctx.fillStyle = COLORS.text;
    ctx.font = `800 46px ${FONT}`;
    ctx.fillText('VektorHUD', 36, 70);
    const st = linkState(data);
    const rec = data.status?.recording;
    pill(ctx, p.W - 36, 34, st.text, st.color, 'right');
    if (rec) pill(ctx, p.W - 36 - pillWidth(ctx, st.text) - 16, 34, `● REC ${data.status.rec_rows}`, COLORS.bad, 'right');
    if (app.anchorNote) {
      ctx.font = `500 26px ${FONT}`;
      ctx.fillStyle = COLORS.warn;
      ctx.fillText(app.anchorNote, 36, 108);
    }

    const g = (k) => data.get(k);
    const thr = fmtThrust(g('thrust_g'), app.settings.thrustUnit);
    const alt = app.settings.thrustUnit === 'g' ? fmtThrust(g('thrust_g'), 'N') : fmtThrust(g('thrust_g'), 'g');
    const cards = [
      { label: 'THRUST', value: thr.value, unit: thr.unit, sub: `${alt.value} ${alt.unit}`, color: COLORS.accent },
      { label: 'TORQUE', value: fmt('torque_nm', g('torque_nm')), unit: 'N·m', sub: `mech ${fmt('mech_power_w', g('mech_power_w'))} W`, color: '#c58bff' },
      { label: 'RPM', value: fmt('rpm', g('rpm')), unit: '', sub: '', color: COLORS.good },
      { label: 'EFFICIENCY', value: fmt('eff_g_per_w', g('eff_g_per_w')), unit: 'g/W', sub: `motor η ${fmt('motor_eff_pct', g('motor_eff_pct'))} %`, color: COLORS.text },
      { label: 'CURRENT · hall', value: fmt('current_a', g('current_a')), unit: 'A', sub: `ESC ${fmt('esc_current_a', g('esc_current_a'))} A`, color: COLORS.accent2, key: ['current_a', 'esc_current_a'] },
      { label: 'VOLTAGE · sensor', value: fmt('voltage_v', g('voltage_v')), unit: 'V', sub: `ESC ${fmt('esc_voltage_v', g('esc_voltage_v'))} V`, color: COLORS.text, key: ['voltage_v', 'esc_voltage_v'] },
      { label: 'POWER · electrical', value: fmt('power_w', g('power_w')), unit: 'W', sub: `mech ${fmt('mech_power_w', g('mech_power_w'))} W`, color: COLORS.text },
      { label: 'ESC TEMP', value: fmt('esc_temp_c', g('esc_temp_c')), unit: '°C', sub: '', color: COLORS.text, key: ['esc_temp_c'] },
    ];
    const warn = new Set(app.warnings.map((w) => w.key));
    const top = 130, cw = (p.W - 36 * 2 - 20) / 2, ch = 150, gap = 18;
    cards.forEach((c, i) => {
      const x = 36 + (i % 2) * (cw + 20), y = top + Math.floor(i / 2) * (ch + gap);
      const bad = c.key?.some((k) => warn.has(k)) || (c.label === 'THRUST' && warn.has('thrust_g'));
      card(ctx, x, y, cw, ch, c, bad);
    });

    // Throttle bar
    const y = top + 4 * (ch + gap) + 4;
    const thr_ = g('throttle_pct');
    ctx.font = `600 22px ${FONT}`; ctx.fillStyle = COLORS.dim;
    ctx.fillText('THROTTLE', 36, y + 30);
    const tbx = 170, tbw = p.W - tbx - 36 - 150, tbh = 40;
    roundRect(ctx, tbx, y + 2, tbw, tbh, 12); ctx.fillStyle = COLORS.card; ctx.fill();
    if (thr_ !== undefined) {
      const f = Math.max(0, Math.min(thr_ / 100, 1));
      roundRect(ctx, tbx, y + 2, Math.max(tbw * f, 14), tbh, 12);
      ctx.fillStyle = COLORS.good; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.25)'; ctx.lineWidth = 2;
      for (let q = 1; q < 4; q++) { ctx.beginPath(); ctx.moveTo(tbx + tbw * q / 4, y + 2); ctx.lineTo(tbx + tbw * q / 4, y + 2 + tbh); ctx.stroke(); }
    }
    ctx.font = `700 44px ${FONT}`; ctx.fillStyle = thr_ === undefined ? COLORS.dim : COLORS.good;
    ctx.fillText(`${fmt('throttle_pct', thr_)} %`, tbx + tbw + 18, y + 38);

    // Vector mode (shown in the source line)
    const mode = VECTOR_MODES[app.settings.mode];
    let vline = `Vector: ${mode.label} — ${mode.desc}`;
    if (app.settings.mode === 'tvc') vline += `   p ${fmtNum(g('gimbal_pitch_deg'), 1)}°  y ${fmtNum(g('gimbal_yaw_deg'), 1)}°`;
    if (app.settings.mode === '3d') vline += `   Fx ${fmtNum(g('fx_g'), 0)}  Fy ${fmtNum(g('fy_g'), 0)}  Fz ${fmtNum(g('fz_g'), 0)} g`;

    // Warnings banner
    const by = p.H - 110;
    if (app.warnings.length) {
      roundRect(ctx, 30, by, p.W - 60, 80, 18);
      ctx.fillStyle = 'rgba(255, 48, 69, 0.85)';
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.font = `700 32px ${FONT}`;
      ctx.fillText('⚠ ' + app.warnings.map((w) => w.text).join('   '), 50, by + 52, p.W - 100);
    } else {
      ctx.font = `500 26px ${FONT}`;
      ctx.fillStyle = COLORS.dim;
      const src = data.status?.source ?? '—';
      ctx.fillText(`source: ${src}   ·   ${vline}`, 36, by + 52, p.W - 72);
    }
    p.commit();
  }

  // ---------------------------------------------------------------- fixed-wing
  drawFlight(data, app) {
    const p = this.flight, ctx = p.ctx;
    const af = data.hello?.airframe || {};
    const on = af.prop_pitch_in > 0 || (af.weight_g > 0 && af.lift_to_drag > 0);
    p.mesh.visible = on;
    if (!on) return;
    panelBackground(p);
    ctx.textBaseline = 'alphabetic';
    const g = (k) => data.get(k);
    const u = app.settings.thrustUnit;
    const T = (grams) => { const t = fmtThrust(grams, u); return `${t.value} ${t.unit}`; };
    const ratioColor = (r, good, ok) => (r >= good ? COLORS.good : r >= ok ? COLORS.warn : COLORS.bad);
    const L = 36;

    // Row 1: pitch speed vs stall / cruise
    ctx.font = `600 22px ${FONT}`; ctx.fillStyle = COLORS.dim;
    ctx.fillText(`PITCH SPEED${af.prop_pitch_in ? ` · ${af.prop_pitch_in}" pitch` : ''}`, L, 44);
    const ps = g('pitch_speed_kmh');
    ctx.font = `700 54px ${FONT}`; ctx.fillStyle = ps === undefined ? COLORS.dim : COLORS.accent;
    const psTxt = fmtNum(ps, 0);
    ctx.fillText(psTxt, L, 102);
    let x = L + ctx.measureText(psTxt).width + 10;
    ctx.font = `500 26px ${FONT}`; ctx.fillStyle = COLORS.dim; ctx.fillText('km/h', x, 102);
    x += ctx.measureText('km/h').width + 34;
    ctx.font = `700 30px ${FONT}`;
    for (const [lbl, ref, good, ok] of [['stall', af.stall_speed_kmh, 2.5, 2.0], ['cruise', af.cruise_speed_kmh, 1.3, 1.1]]) {
      if (!(ref > 0) || ps === undefined) continue;
      const r = ps / ref, t = `×${r.toFixed(1)} ${lbl}`;
      ctx.fillStyle = ratioColor(r, good, ok); ctx.fillText(t, x, 100);
      x += ctx.measureText(t).width + 30;
    }

    // Row 2: thrust at cruise speed vs thrust needed
    const need = g('cruise_need_g') ?? (af.weight_g > 0 && af.lift_to_drag > 0 ? af.weight_g / af.lift_to_drag : undefined);
    const dyn = g('cruise_thrust_g'), m = g('cruise_margin_pct');
    ctx.font = `600 22px ${FONT}`; ctx.fillStyle = COLORS.dim;
    ctx.fillText(`AT CRUISE ${af.cruise_speed_kmh ? af.cruise_speed_kmh + ' km/h' : ''} (est.) · need ${need ? T(need) : '—'}`, L, 150, p.W - 2 * L);
    const bx = L, by = 166, bw = p.W - 2 * L - 170, bh = 34;
    roundRect(ctx, bx, by, bw, bh, 10); ctx.fillStyle = COLORS.card; ctx.fill();
    if (m !== undefined) {
      const frac = Math.min(m / 200, 1);
      roundRect(ctx, bx, by, Math.max(bw * frac, 12), bh, 10);
      ctx.fillStyle = ratioColor(m, 100, 80); ctx.fill();
    }
    ctx.strokeStyle = COLORS.text; ctx.lineWidth = 3;   // 100 % mark
    ctx.beginPath(); ctx.moveTo(bx + bw / 2, by - 6); ctx.lineTo(bx + bw / 2, by + bh + 6); ctx.stroke();
    ctx.font = `700 34px ${FONT}`; ctx.fillStyle = m === undefined ? COLORS.dim : ratioColor(m, 100, 80);
    ctx.fillText(m === undefined ? '—' : `${m.toFixed(0)} %`, bx + bw + 20, by + 30);
    ctx.font = `500 22px ${FONT}`; ctx.fillStyle = COLORS.dim;
    ctx.fillText(dyn === undefined ? 'needs pitch, weight, L/D and cruise speed in config.json' : `now ≈ ${T(dyn)} at cruise speed`, L, by + bh + 30, p.W - 2 * L);

    // Row 3: cruise operating point found by the bridge
    const cp = data.status?.cruise_point;
    ctx.font = `600 22px ${FONT}`; ctx.fillStyle = COLORS.dim;
    ctx.fillText('CRUISE POINT', L, 286);
    ctx.font = `700 30px ${FONT}`;
    let line, col = COLORS.text;
    if (!cp) { line = '—'; col = COLORS.dim; }
    else if (cp.found) {
      const parts = [`${fmtNum(cp.rpm, 0)} rpm`];
      if (cp.throttle_pct != null) parts.push(`${fmtNum(cp.throttle_pct, 0)} %`);
      if (cp.power_w != null) parts.push(`${fmtNum(cp.power_w, 0)} W`);
      if (cp.current_a != null) parts.push(`${fmtNum(cp.current_a, 1)} A`);
      if (cp.eff_g_per_w != null) parts.push(`${fmtNum(cp.eff_g_per_w, 2)} g/W in flight`);
      line = parts.join('  ·  '); col = COLORS.good;
    } else if (cp.best_margin_pct != null) {
      line = `not reached: best ${fmtNum(cp.best_margin_pct, 0)} % of needed`; col = COLORS.bad;
    } else { line = 'sweep the throttle slowly to find it'; col = COLORS.dim; }
    ctx.fillStyle = col;
    ctx.fillText(line, L + 190, 288, p.W - L * 2 - 190);
    p.commit();
  }

  // ---------------------------------------------------------------- graphs
  drawGraphs(now, data, app) {
    const p = this.graphs, ctx = p.ctx;
    panelBackground(p);
    ctx.fillStyle = COLORS.text;
    ctx.font = `700 36px ${FONT}`;
    ctx.fillText(`Last ${GRAPH_WINDOW_S} s`, 36, 58);
    const x0 = 30, w = p.W - 60, top = 84, h = (p.H - top - 24) / STRIPS.length;
    STRIPS.forEach((s, i) => this.drawStrip(ctx, x0, top + i * h, w, h - 14, s, now, data, app));
    p.commit();
  }

  drawStrip(ctx, x, y, w, h, s, now, data, app) {
    roundRect(ctx, x, y, w, h, 14);
    ctx.fillStyle = COLORS.card;
    ctx.fill();

    const unitF = s.thrust ? THRUST_UNITS[app.settings.thrustUnit].factor : 1;
    const unit = s.thrust ? THRUST_UNITS[app.settings.thrustUnit].label : s.unit;
    const dec = s.thrust ? THRUST_UNITS[app.settings.thrustUnit].dec : s.dec;
    const t0 = now - GRAPH_WINDOW_S;

    let lo = Infinity, hi = -Infinity;
    for (const ser of s.series) {
      const hst = data.hist.get(ser.key);
      if (!hst) continue;
      for (let i = 0; i < hst.t.length; i++) {
        if (hst.t[i] < t0) continue;
        const v = hst.v[i] * unitF;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    const has = lo <= hi;
    if (!has) { lo = 0; hi = 1; }
    if (s.zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    const minR = s.minRange * unitF;
    if (hi - lo < minR) { const m = (hi + lo) / 2; lo = s.zero && lo >= 0 ? 0 : m - minR / 2; hi = lo + minR; }
    const pad = (hi - lo) * 0.08;
    if (!s.zero || lo < -0.15 * (hi - lo)) lo -= pad;   // no padding below zero for mostly-positive signals
    hi += pad;

    const px = x + 150, pw = w - 170, py = y + 12, ph = h - 24;
    // grid
    ctx.strokeStyle = 'rgba(255,255,255,0.09)';
    ctx.lineWidth = 2;
    ctx.font = `500 22px ${FONT}`;
    ctx.fillStyle = COLORS.dim;
    ctx.textAlign = 'right';
    for (let i = 0; i <= 2; i++) {
      const v = lo + (hi - lo) * (i / 2);
      const yy = py + ph - (ph * i) / 2;
      ctx.beginPath(); ctx.moveTo(px, yy); ctx.lineTo(px + pw, yy); ctx.stroke();
      const labelDec = Math.abs(hi) >= 100 ? 0 : dec;
      ctx.fillText(fmtNum(v, labelDec), px + pw, Math.max(yy - 4, py + 18));
    }
    ctx.textAlign = 'left';

    // series
    ctx.save();
    ctx.beginPath(); ctx.rect(px, py - 2, pw, ph + 4); ctx.clip();
    for (const ser of s.series) {
      const hst = data.hist.get(ser.key);
      if (!hst || !hst.t.length) continue;
      ctx.strokeStyle = ser.color;
      ctx.lineWidth = 4;
      ctx.setLineDash(ser.dash ? [12, 8] : []);
      ctx.beginPath();
      let pen = false, lastT = 0;
      for (let i = 0; i < hst.t.length; i++) {
        const t = hst.t[i];
        if (t < t0) continue;
        const xx = px + ((t - t0) / GRAPH_WINDOW_S) * pw;
        const yy = py + ph - ((hst.v[i] * unitF - lo) / (hi - lo)) * ph;
        if (!pen || t - lastT > 0.6) ctx.moveTo(xx, yy); else ctx.lineTo(xx, yy);
        pen = true; lastT = t;
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();

    // title + current values
    ctx.fillStyle = COLORS.text;
    ctx.font = `700 28px ${FONT}`;
    ctx.fillText(s.title, x + 18, y + 40);
    ctx.font = `500 22px ${FONT}`;
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(unit, x + 18, y + 68);
    let yy = y + 104;
    for (const ser of s.series) {
      const v = data.get(ser.key);
      ctx.fillStyle = ser.color;
      ctx.font = `700 26px ${FONT}`;
      ctx.fillText(v === undefined ? '—' : fmtNum(v * unitF, dec), x + 18, yy);
      if (ser.name) {
        ctx.font = `500 18px ${FONT}`;
        ctx.fillStyle = COLORS.dim;
        ctx.fillText(ser.name, x + 18 + 92, yy);
      }
      yy += 30;
      if (yy > y + h - 4) break;
    }
  }

  // ---------------------------------------------------------------- controls
  drawControls(data, app) {
    const p = this.controls, ctx = p.ctx;
    panelBackground(p, 24);
    const inXR = app.inXR;
    const rec = !!data.status?.recording;
    const defs = [
      ['mode', `Vector: ${VECTOR_MODES[app.settings.mode].label}`],
      ['units', `Thrust: ${THRUST_UNITS[app.settings.thrustUnit].label}`],
      ['record', rec ? '■ Stop rec' : '● Record', { active: rec, color: COLORS.bad }, !data.connected],
      ['resetScale', 'Reset scale'],
      ['placeStand', 'Place stand', {}, !inXR],
      ['flip', `Flip axis${app.settings.flip ? ' ✓' : ''}`],
      ['placeDash', 'Move panels', {}, !inXR],
      ['exit', 'Exit AR', {}, !inXR],
    ];
    const cols = 4, gap = 16, bw = (p.W - 40 - gap * (cols - 1)) / cols, bh = (p.H - 40 - gap) / 2;
    p.buttons = defs.map(([id, , , disabled], i) => ({
      id, disabled: !!disabled,
      x: 20 + (i % cols) * (bw + gap), y: 20 + Math.floor(i / cols) * (bh + gap), w: bw, h: bh,
    }));
    defs.forEach(([, label, opts], i) => drawButton(p, p.buttons[i], label, opts || {}));
    p.commit();
  }
}

// ---------------------------------------------------------------- helpers

export function linkState(data) {
  if (!data.connected) return { text: 'BRIDGE OFFLINE', color: COLORS.bad };
  const src = data.status?.source || '';
  if (data.stale || data.status?.link === false) return { text: 'NO STAND DATA', color: COLORS.warn };
  if (src.startsWith('sim')) return { text: 'SIMULATOR', color: COLORS.sim };
  if (src.startsWith('replay')) return { text: 'REPLAY', color: COLORS.sim };
  return { text: 'LIVE', color: COLORS.good };
}

function pillWidth(ctx, text) {
  ctx.font = `700 26px ${FONT}`;
  return ctx.measureText(text).width + 36;
}

function pill(ctx, x, y, text, color, align = 'left') {
  const w = pillWidth(ctx, text);
  const xx = align === 'right' ? x - w : x;
  roundRect(ctx, xx, y, w, 46, 23);
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.18; ctx.fill(); ctx.globalAlpha = 1;
  ctx.lineWidth = 2; ctx.strokeStyle = color; ctx.stroke();
  ctx.fillStyle = color;
  ctx.fillText(text, xx + 18, y + 33);
}

function card(ctx, x, y, w, h, c, bad) {
  roundRect(ctx, x, y, w, h, 18);
  ctx.fillStyle = bad ? 'rgba(255,48,69,0.22)' : COLORS.card;
  ctx.fill();
  if (bad) { ctx.lineWidth = 3; ctx.strokeStyle = COLORS.bad; ctx.stroke(); }
  ctx.font = `600 22px ${FONT}`;
  ctx.fillStyle = COLORS.dim;
  ctx.fillText(c.label, x + 20, y + 36);
  ctx.font = `700 60px ${FONT}`;
  ctx.fillStyle = c.value === '—' ? COLORS.dim : c.color;
  ctx.fillText(c.value, x + 20, y + 100, w - 40);
  const vw = Math.min(ctx.measureText(c.value).width, w - 40);
  if (c.unit) {
    ctx.font = `500 28px ${FONT}`;
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(c.unit, x + 20 + vw + 10, y + 100);
  }
  if (c.sub) {
    ctx.font = `500 22px ${FONT}`;
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(c.sub, x + 20, y + 134, w - 40);
  }
}

export { CHANNELS };
