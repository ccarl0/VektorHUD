import * as THREE from 'three';
import { CanvasPanel, COLORS, FONT } from './panel.js';
import { fmtThrust, fmtNum } from './channels.js';

// The visuals attached to the physical motor.
// Rig local frame: origin = motor hub, -Z = thrust direction, +Y = up, +X = right.

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const C_LOW = new THREE.Color(0x2ad4ff);
const C_HIGH = new THREE.Color(0xffb020);
const C_WARN = new THREE.Color(0xff3045);
const C_STALE = new THREE.Color(0x667788);

function litMaterial(color, opts = {}) {
  return new THREE.MeshLambertMaterial({ color, emissive: color, emissiveIntensity: 0.45, ...opts });
}

class Arrow {
  constructor(color, radius = 0.008) {
    this.radius = radius;
    this.group = new THREE.Group();
    this.material = litMaterial(color);
    const shaftGeo = new THREE.CylinderGeometry(1, 1, 1, 18).translate(0, 0.5, 0);
    const headGeo = new THREE.ConeGeometry(1, 1, 24).translate(0, 0.5, 0);
    this.shaft = new THREE.Mesh(shaftGeo, this.material);
    this.head = new THREE.Mesh(headGeo, this.material);
    this.group.add(this.shaft, this.head);
  }

  set(dir, length) {
    if (length < 0.004 || dir.lengthSq() < 1e-9) { this.group.visible = false; return; }
    this.group.visible = true;
    this.group.quaternion.setFromUnitVectors(Y_AXIS, dir.clone().normalize());
    const r = this.radius;
    const headLen = Math.min(length * 0.4, r * 6);
    const shaftLen = Math.max(length - headLen, 1e-4);
    this.shaft.scale.set(r, shaftLen, r);
    this.head.position.y = shaftLen;
    this.head.scale.set(r * 2.6, headLen, r * 2.6);
  }

  setColor(c) { this.material.color.copy(c); this.material.emissive.copy(c); }
}

/** Tube along an arc in the XY plane, ordered so drawRange can reveal it progressively. */
function arcTubeGeometry(radius, tube, segments, radial, totalAngle) {
  const pos = [], nrm = [], idx = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * totalAngle;
    const cx = Math.cos(a) * radius, cy = Math.sin(a) * radius;
    const out = new THREE.Vector3(Math.cos(a), Math.sin(a), 0);
    const zed = new THREE.Vector3(0, 0, 1);
    for (let j = 0; j <= radial; j++) {
      const b = (j / radial) * Math.PI * 2;
      const n = out.clone().multiplyScalar(Math.cos(b)).addScaledVector(zed, Math.sin(b));
      pos.push(cx + n.x * tube, cy + n.y * tube, n.z * tube);
      nrm.push(n.x, n.y, n.z);
    }
  }
  for (let i = 0; i < segments; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * (radial + 1) + j, b = a + radial + 1;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setIndex(idx);
  g.userData = { segments, radial, totalAngle, radius };
  return g;
}

export class StandRig {
  constructor() {
    this.group = new THREE.Group();        // pose = physical stand (set from anchor / placement)
    this.group.name = 'stand-rig';
    this.axisGroup = new THREE.Group();    // rotated 180° about Y when "flip axis" is on
    this.group.add(this.axisGroup);

    // Hub marker
    const hubMat = litMaterial(0xffffff, { transparent: true, opacity: 0.85 });
    this.hub = new THREE.Mesh(new THREE.SphereGeometry(0.012, 20, 12), hubMat);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.035, 0.0025, 8, 48),
      litMaterial(0x2ad4ff, { transparent: true, opacity: 0.6 }));
    this.axisGroup.add(this.hub, ring);

    // Nominal thrust axis (dim dashed line)
    const axisGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0.08), new THREE.Vector3(0, 0, -0.55)]);
    this.axisLine = new THREE.Line(axisGeo, new THREE.LineDashedMaterial({ color: 0x8fb8d8, dashSize: 0.02, gapSize: 0.012, transparent: true, opacity: 0.7 }));
    this.axisLine.computeLineDistances();
    this.axisGroup.add(this.axisLine);

    // Main thrust arrow + component arrows (3D mode)
    this.arrow = new Arrow(0x2ad4ff, 0.009);
    this.compX = new Arrow(0xff5a6a, 0.004);
    this.compY = new Arrow(0x4ce08a, 0.004);
    this.compZ = new Arrow(0x5a9bff, 0.004);
    this.axisGroup.add(this.arrow.group, this.compX.group, this.compY.group, this.compZ.group);

    // Torque arc around the thrust axis
    this.arcGeo = arcTubeGeometry(0.075, 0.0045, 96, 8, Math.PI * 2 * 0.92);
    this.arcMat = litMaterial(0xc58bff, { side: THREE.DoubleSide });
    this.arc = new THREE.Mesh(this.arcGeo, this.arcMat);
    this.arcHead = new THREE.Mesh(new THREE.ConeGeometry(0.012, 0.03, 16), this.arcMat);
    this.arcGroup = new THREE.Group();
    this.arcGroup.add(this.arc, this.arcHead);
    this.axisGroup.add(this.arcGroup);

    // Floating label at the arrow tip
    this.label = new CanvasPanel({ widthPx: 420, heightPx: 150, widthM: 0.17, name: 'rig-label' });
    this.label.mesh.renderOrder = 20;
    this.group.add(this.label.mesh);

    this.smoothVec = new THREE.Vector3();
    this.smoothTorque = 0;
    this.peakThrust = 0;
    this.peakTorque = 0;
    this._labelAt = 0;
    this._tmp = new THREE.Vector3();
  }

  resetScale() { this.peakThrust = 0; this.peakTorque = 0; }

  setFlip(flip) { this.axisGroup.rotation.y = flip ? Math.PI : 0; }

  /** Target force vector (grams) in rig local coordinates for the current mode. */
  targetVector(data, mode) {
    const T = data.get('thrust_g');
    const v = new THREE.Vector3();
    if (mode === '3d') {
      const fx = data.get('fx_g'), fy = data.get('fy_g'), fz = data.get('fz_g');
      if (fx === undefined && fy === undefined && fz === undefined && T === undefined) return null;
      v.set(fx ?? 0, fy ?? 0, -(fz ?? T ?? 0));
    } else if (mode === 'tvc') {
      if (T === undefined) return null;
      const p = THREE.MathUtils.degToRad(data.get('gimbal_pitch_deg') ?? 0);
      const y = THREE.MathUtils.degToRad(data.get('gimbal_yaw_deg') ?? 0);
      v.set(T * Math.sin(y) * Math.cos(p), T * Math.sin(p), -T * Math.cos(y) * Math.cos(p));
    } else {
      if (T === undefined) return null;
      v.set(0, 0, -T);
    }
    return v;
  }

  update(dt, now, data, settings, arrowCfg, warning, camera) {
    const maxLen = Number(arrowCfg?.max_length_m) || 0.4;
    const vec = this.targetVector(data, settings.mode);
    const stale = vec === null;
    const k = 1 - Math.exp(-dt * 14);
    if (!stale) this.smoothVec.lerp(vec, k);
    else this.smoothVec.multiplyScalar(1 - k * 0.3);

    const mag = this.smoothVec.length();
    if (!stale) this.peakThrust = Math.max(this.peakThrust, vec.length());
    const fsCfg = arrowCfg?.thrust_full_scale_g;
    const fullScale = Number(fsCfg) > 0 ? Number(fsCfg) : Math.max(100, this.peakThrust * 1.1);
    const len = Math.min(mag / fullScale, 1.25) * maxLen;
    const dir = mag > 1e-6 ? this.smoothVec.clone().divideScalar(mag) : new THREE.Vector3(0, 0, -1);
    this.arrow.set(dir, len);

    // Colour by load; red pulse on warnings; grey when stale.
    const c = new THREE.Color();
    if (stale) c.copy(C_STALE);
    else if (warning) c.copy(C_WARN).multiplyScalar(0.7 + 0.3 * Math.sin(now * 10));
    else c.copy(C_LOW).lerp(C_HIGH, Math.min(1, mag / fullScale));
    this.arrow.setColor(c);

    // Component arrows only in 3D mode
    const show3d = settings.mode === '3d' && !stale;
    const s = maxLen / fullScale;
    this.compX.set(new THREE.Vector3(Math.sign(this.smoothVec.x) || 1, 0, 0), show3d ? Math.abs(this.smoothVec.x) * s : 0);
    this.compY.set(new THREE.Vector3(0, Math.sign(this.smoothVec.y) || 1, 0), show3d ? Math.abs(this.smoothVec.y) * s : 0);
    this.compZ.set(new THREE.Vector3(0, 0, Math.sign(this.smoothVec.z) || -1), show3d ? Math.abs(this.smoothVec.z) * s : 0);

    // Torque arc
    const Q = data.get('torque_nm');
    if (Q !== undefined) {
      this.smoothTorque += (Q - this.smoothTorque) * k;
      this.peakTorque = Math.max(this.peakTorque, Math.abs(Q));
    } else {
      this.smoothTorque *= 1 - k * 0.3;
    }
    const qCfg = arrowCfg?.torque_full_scale_nm;
    const qFull = Number(qCfg) > 0 ? Number(qCfg) : Math.max(0.02, this.peakTorque * 1.1);
    let frac = Math.min(Math.abs(this.smoothTorque) / qFull, 1);
    if (frac < 0.04) frac = 0;  // deadband: hide sensor noise at idle
    const { segments, radial, totalAngle, radius } = this.arcGeo.userData;
    const segs = Math.round(frac * segments);
    this.arcGroup.visible = segs > 1;
    this.arcGeo.setDrawRange(0, segs * radial * 6);
    const endA = (segs / segments) * totalAngle;
    this.arcHead.position.set(Math.cos(endA) * radius, Math.sin(endA) * radius, 0);
    this.arcHead.rotation.set(0, 0, endA);  // cone +Y -> tangent direction
    this.arcGroup.scale.x = this.smoothTorque < 0 ? -1 : 1;
    this.arcMat.color.set(Q === undefined ? 0x667788 : 0xc58bff);
    this.arcMat.emissive.copy(this.arcMat.color);

    // Label: placed past the arrow tip, always facing the viewer.
    const tipLocal = dir.clone().multiplyScalar(Math.max(len, 0.06) + 0.07);
    tipLocal.applyEuler(this.axisGroup.rotation);
    this.label.mesh.position.copy(tipLocal);
    camera.getWorldPosition(this._tmp);
    this.label.mesh.lookAt(this._tmp);
    if (now - this._labelAt > 0.1) {
      this._labelAt = now;
      this.drawLabel(data, settings, stale, warning);
    }
  }

  drawLabel(data, settings, stale, warning) {
    const p = this.label, ctx = p.ctx;
    ctx.clearRect(0, 0, p.W, p.H);
    ctx.fillStyle = 'rgba(8, 14, 22, 0.78)';
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(4, 4, p.W - 8, p.H - 8, 22) : ctx.rect(4, 4, p.W - 8, p.H - 8);
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = warning ? COLORS.bad : 'rgba(42,212,255,0.5)';
    ctx.stroke();

    let mainVal;
    if (settings.mode === '3d') {
      const v = this.smoothVec;
      mainVal = stale ? undefined : v.length();
    } else {
      mainVal = data.get('thrust_g');
    }
    const t = fmtThrust(mainVal, settings.thrustUnit);
    ctx.fillStyle = stale ? COLORS.dim : COLORS.text;
    ctx.font = `700 64px ${FONT}`;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(t.value, 24, 78);
    const w = ctx.measureText(t.value).width;
    ctx.font = `500 34px ${FONT}`;
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(t.unit, 24 + w + 10, 78);

    ctx.font = `500 28px ${FONT}`;
    let sub;
    if (settings.mode === 'tvc') {
      sub = `pitch ${fmtNum(data.get('gimbal_pitch_deg'), 1)}°  yaw ${fmtNum(data.get('gimbal_yaw_deg'), 1)}°`;
    } else if (settings.mode === '3d') {
      sub = `Fx ${fmtNum(data.get('fx_g'), 0)}  Fy ${fmtNum(data.get('fy_g'), 0)}  Fz ${fmtNum(data.get('fz_g') ?? data.get('thrust_g'), 0)} g`;
    } else {
      sub = `${fmtNum(data.get('rpm'), 0)} rpm · ${fmtNum(data.get('torque_nm'), 3)} N·m`;
    }
    ctx.fillStyle = COLORS.dim;
    ctx.fillText(stale ? 'no data' : sub, 24, 122);
    p.commit();
  }
}
