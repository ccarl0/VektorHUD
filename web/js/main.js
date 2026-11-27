import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js';
import { DataClient } from './data.js';
import { StandRig } from './rig.js';
import { Hud } from './hud.js';
import { CanvasPanel, COLORS, FONT, panelBackground } from './panel.js';
import { CHANNELS, THRUST_UNITS, VECTOR_MODES, fmtNum } from './channels.js';

// ------------------------------------------------------------------ settings
const LS_KEY = 'vektorhud.settings.v1';
const settings = Object.assign({
  mode: 'axial',          // 'axial' | '3d' | 'tvc'
  thrustUnit: 'g',        // 'g' | 'N' | 'kgf'
  flip: false,
  anchorUuid: null,       // Quest persistent anchor handle
  dashOffset: null,       // 16 numbers: dashboard pose in stand-local frame
}, loadSettings());

function loadSettings() {
  try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch { return {}; }
}
function saveSettings() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch { /* private mode */ }
}

// ------------------------------------------------------------------ data
const params = new URLSearchParams(location.search);
const wsUrl = params.get('ws')
  ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${params.get('ws')}/ws`
  : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
const data = new DataClient(wsUrl);
data.onChange = () => { hud.controlsDirty = true; updateDom(); };
data.connect();

// ------------------------------------------------------------------ three.js
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.getElementById('app').appendChild(renderer.domElement);

const scene = new THREE.Scene();
const DESKTOP_BG = new THREE.Color(0x0b1016);
scene.background = DESKTOP_BG;

const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 0.01, 50);
camera.position.set(-0.02, 1.3, 0.05);
scene.add(camera);

scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.2);
sun.position.set(1, 3, 2);
scene.add(sun);

const grid = new THREE.GridHelper(6, 30, 0x2a3a4a, 0x16202a);
scene.add(grid);

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(-0.05, 1.12, -0.95);
orbit.enableDamping = true;
orbit.update();

// ------------------------------------------------------------------ app objects
const rig = new StandRig();
rig.setFlip(settings.flip);
scene.add(rig.group);

const app = {
  settings,
  inXR: false,
  warnings: [],
  anchorNote: '',
  state: 'run',            // 'run' | 'placeStand' | 'placeDash'
};

const hud = new Hud({
  mode: () => {
    const keys = Object.keys(VECTOR_MODES);
    settings.mode = keys[(keys.indexOf(settings.mode) + 1) % keys.length];
    saveSettings(); updateDom();
  },
  units: () => {
    const keys = Object.keys(THRUST_UNITS);
    settings.thrustUnit = keys[(keys.indexOf(settings.thrustUnit) + 1) % keys.length];
    saveSettings(); updateDom();
  },
  record: () => data.send({ cmd: 'record_toggle' }),
  resetScale: () => rig.resetScale(),
  flip: () => { settings.flip = !settings.flip; rig.setFlip(settings.flip); saveSettings(); },
  placeStand: () => startPlacement('placeStand'),
  placeDash: () => startPlacement('placeDash'),
  exit: () => renderer.xr.getSession()?.end(),
});
scene.add(hud.group);

// Desktop default layout: stand on the left, thrust pointing left, dashboard to the right.
function setDesktopLayout() {
  rig.group.position.set(-0.55, 1.05, -1.05);
  rig.group.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2 - 0.35);
  rig.group.updateMatrixWorld(true);
  const dashWorld = new THREE.Matrix4().compose(
    new THREE.Vector3(0.32, 1.18, -1.0),
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -0.15),
    new THREE.Vector3(1, 1, 1));
  applyDashWorld(dashWorld);
}

// Dashboard pose is stored relative to the stand so both move together with the anchor.
let dashLocal = null;
function applyDashWorld(m) {
  rig.group.updateMatrixWorld(true);
  dashLocal = rig.group.matrixWorld.clone().invert().multiply(m);
}
function updateDashFromRig() {
  if (!dashLocal) return;
  const m = rig.group.matrixWorld.clone().multiply(dashLocal);
  m.decompose(hud.group.position, hud.group.quaternion, hud.group.scale);
}

const desktopDashLocal = (() => { setDesktopLayout(); return dashLocal.clone(); })();
const savedDashLocal = () => (settings.dashOffset
  ? new THREE.Matrix4().fromArray(settings.dashOffset) : desktopDashLocal.clone());

// ------------------------------------------------------------------ warnings
function evaluateWarnings() {
  const out = [];
  const w = data.hello?.warnings || {};
  for (const [key, lim] of Object.entries(w)) {
    const v = data.get(key);
    if (v === undefined) continue;
    const c = CHANNELS[key] || { label: key, unit: '', dec: 1 };
    if (lim.max !== undefined && v > lim.max) out.push({ key, text: `${c.label} ${fmtNum(v, c.dec)} ${c.unit} > ${lim.max}` });
    if (lim.min !== undefined && v < lim.min) out.push({ key, text: `${c.label} ${fmtNum(v, c.dec)} ${c.unit} < ${lim.min}` });
  }
  app.warnings = out;
}

// ------------------------------------------------------------------ pointer interaction (desktop)
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
let mouseOver = null;

function pickPanel(ray) {
  raycaster.ray.copy(ray);
  const hit = raycaster.intersectObjects(hud.meshes, false)[0];
  if (!hit) return null;
  const panel = hit.object.userData.panel;
  return { panel, id: panel.buttonAtUV(hit.uv), distance: hit.distance };
}

renderer.domElement.addEventListener('pointermove', (e) => {
  mouse.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(mouse, camera);
  mouseOver = pickPanel(raycaster.ray);
  hud.setHover(mouseOver?.panel, mouseOver?.id);
  renderer.domElement.style.cursor = mouseOver?.id ? 'pointer' : 'default';
});
renderer.domElement.addEventListener('click', () => {
  if (!app.inXR && mouseOver?.id) hud.click(mouseOver.panel, mouseOver.id);
});

// ------------------------------------------------------------------ XR controllers
const controllers = [];
const rayGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 0, -1)]);
for (let i = 0; i < 2; i++) {
  const c = renderer.xr.getController(i);
  const line = new THREE.Line(rayGeo, new THREE.LineBasicMaterial({ color: 0x9fe8ff, transparent: true, opacity: 0.8 }));
  line.scale.z = 2;
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.006, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffffff }));
  dot.visible = false;
  c.add(line);
  c.userData = { line, dot, inputSource: null, hit: null };
  scene.add(dot);
  c.addEventListener('connected', (e) => { c.userData.inputSource = e.data; });
  c.addEventListener('disconnected', () => { c.userData.inputSource = null; });
  c.addEventListener('select', () => onXRSelect(c));
  scene.add(c);
  controllers.push(c);
}

function activeController() {
  // Prefer the right hand for placement; fall back to whichever is connected.
  return controllers.find((c) => c.userData.inputSource?.handedness === 'right')
    || controllers.find((c) => c.userData.inputSource);
}

const instr = new CanvasPanel({ widthPx: 1000, heightPx: 260, widthM: 0.42, name: 'instructions' });
instr.mesh.position.set(0, -0.16, -0.75);
instr.mesh.renderOrder = 30;
instr.mesh.visible = false;
camera.add(instr.mesh);

function drawInstructions(title, body) {
  const ctx = instr.ctx;
  panelBackground(instr);
  ctx.fillStyle = COLORS.accent;
  ctx.font = `700 44px ${FONT}`;
  ctx.fillText(title, 36, 70);
  ctx.fillStyle = COLORS.text;
  ctx.font = `500 32px ${FONT}`;
  body.forEach((line, i) => ctx.fillText(line, 36, 128 + i * 44, instr.W - 72));
  instr.commit();
}

function startPlacement(which) {
  if (!app.inXR) return;
  app.state = which;
  instr.mesh.visible = true;
  if (which === 'placeStand') {
    drawInstructions('1/2  Place the stand', [
      'Touch the controller tip to the motor hub and point it',
      'in the THRUST direction (opposite to the airflow).',
      'Pull the trigger to confirm.',
    ]);
  } else {
    drawInstructions('2/2  Place the panels', [
      'Hold the controller where you want the dashboard',
      'and pull the trigger. It will turn to face you.',
    ]);
  }
}

// Stand pose from the controller: position = ray origin, -Z = pointing direction (snapped).
const _v = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3();
function standPoseFromController(c) {
  c.matrixWorld.decompose(_v, _q, _s);
  const pos = _v.clone();
  const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(_q).normalize();
  const elev = Math.asin(THREE.MathUtils.clamp(fwd.y, -1, 1));
  const SNAP = THREE.MathUtils.degToRad(10);
  if (Math.abs(elev) < SNAP) { fwd.y = 0; fwd.normalize(); }                       // horizontal stand
  else if (Math.abs(elev) > Math.PI / 2 - SNAP) fwd.set(0, Math.sign(fwd.y), 0);   // vertical stand
  let up = new THREE.Vector3(0, 1, 0);
  if (Math.abs(fwd.y) > 0.95) up = new THREE.Vector3(0, 1, 0).applyQuaternion(_q).setY(0).normalize();
  if (up.lengthSq() < 1e-6) up.set(0, 0, 1);
  const m = new THREE.Matrix4().lookAt(pos, pos.clone().add(fwd), up);  // -Z -> fwd
  const quat = new THREE.Quaternion().setFromRotationMatrix(m);
  return { pos, quat };
}

function dashPoseFromController(c) {
  c.matrixWorld.decompose(_v, _q, _s);
  const pos = _v.clone();
  const head = new THREE.Vector3();
  renderer.xr.getCamera().getWorldPosition(head);
  const yaw = Math.atan2(head.x - pos.x, head.z - pos.z);
  const quat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
  return new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
}

let pendingAnchor = null;   // {pos, quat}
let anchor = null;

function onXRSelect(c) {
  if (app.state === 'placeStand') {
    const { pos, quat } = standPoseFromController(c);
    rig.group.position.copy(pos);
    rig.group.quaternion.copy(quat);
    rig.group.updateMatrixWorld(true);
    pendingAnchor = { pos, quat };
    anchor = null;
    app.anchorNote = '';
    startPlacement('placeDash');
    return;
  }
  if (app.state === 'placeDash') {
    applyDashWorld(dashPoseFromController(c));
    settings.dashOffset = dashLocal.toArray();
    saveSettings();
    app.state = 'run';
    instr.mesh.visible = false;
    return;
  }
  const hit = c.userData.hit;
  if (hit?.id) hud.click(hit.panel, hit.id);
}

async function createAnchor(frame, refSpace, pos, quat) {
  if (!frame.createAnchor) { app.anchorNote = 'Anchors unsupported: position is kept for this session only'; return; }
  try {
    const a = await frame.createAnchor(new XRRigidTransform(
      { x: pos.x, y: pos.y, z: pos.z }, { x: quat.x, y: quat.y, z: quat.z, w: quat.w }), refSpace);
    anchor = a;
    if (a.requestPersistentHandle) {
      const session = renderer.xr.getSession();
      if (settings.anchorUuid && session?.deletePersistentAnchor) {
        try { await session.deletePersistentAnchor(settings.anchorUuid); } catch { /* already gone */ }
      }
      settings.anchorUuid = await a.requestPersistentHandle();
      saveSettings();
    }
  } catch (e) {
    console.warn('anchor creation failed', e);
    app.anchorNote = 'Could not save anchor: position is kept for this session only';
  }
}

// ------------------------------------------------------------------ XR session lifecycle
renderer.xr.addEventListener('sessionstart', async () => {
  app.inXR = true;
  scene.background = null;
  grid.visible = false;
  orbit.enabled = false;
  hud.controlsDirty = true;
  const session = renderer.xr.getSession();
  if (settings.anchorUuid && session.restorePersistentAnchor) {
    app.anchorNote = 'Looking for the saved stand position…';
    try {
      anchor = await session.restorePersistentAnchor(settings.anchorUuid);
      dashLocal = savedDashLocal();
      app.state = 'run';
      return;
    } catch (e) {
      console.warn('restore anchor failed', e);
      app.anchorNote = '';
    }
  }
  startPlacement('placeStand');
});

renderer.xr.addEventListener('sessionend', () => {
  app.inXR = false;
  app.state = 'run';
  app.anchorNote = '';
  anchor = null;
  pendingAnchor = null;
  instr.mesh.visible = false;
  scene.background = DESKTOP_BG;
  grid.visible = true;
  orbit.enabled = true;
  hud.controlsDirty = true;
  setDesktopLayout();
  dashLocal = desktopDashLocal.clone();
  camera.position.set(-0.02, 1.3, 0.05);
  orbit.update();
  updateDom();
});

async function enterAR() {
  try {
    const session = await navigator.xr.requestSession('immersive-ar', {
      requiredFeatures: ['local-floor'],
      optionalFeatures: ['anchors', 'hand-tracking'],
    });
    await renderer.xr.setSession(session);
  } catch (e) {
    alert('Could not start AR: ' + e.message);
  }
}

// ------------------------------------------------------------------ main loop
let last = performance.now() / 1000;
const _m = new THREE.Matrix4();
renderer.setAnimationLoop((_t, frame) => {
  const now = performance.now() / 1000;
  const dt = Math.min(0.1, now - last);
  last = now;

  if (frame) {
    const refSpace = renderer.xr.getReferenceSpace();
    if (pendingAnchor) { const p = pendingAnchor; pendingAnchor = null; createAnchor(frame, refSpace, p.pos, p.quat); }
    if (anchor && app.state !== 'placeStand') {
      const pose = frame.getPose(anchor.anchorSpace, refSpace);
      if (pose) {
        _m.fromArray(pose.transform.matrix);
        _m.decompose(rig.group.position, rig.group.quaternion, rig.group.scale);
        if (app.anchorNote.startsWith('Looking')) app.anchorNote = '';
      }
    }
    // Live preview while placing
    const c = activeController();
    if (c && app.state === 'placeStand') {
      const { pos, quat } = standPoseFromController(c);
      rig.group.position.copy(pos);
      rig.group.quaternion.copy(quat);
    }
    rig.group.updateMatrixWorld(true);
    if (c && app.state === 'placeDash') {
      dashPoseFromController(c).decompose(hud.group.position, hud.group.quaternion, hud.group.scale);
    } else {
      updateDashFromRig();
    }
    updateControllerRays();
  } else {
    orbit.update();
    rig.group.updateMatrixWorld(true);
    updateDashFromRig();
  }

  evaluateWarnings();
  const cam = app.inXR ? renderer.xr.getCamera() : camera;
  rig.update(dt, now, data, settings, data.hello?.arrow, app.warnings.length > 0, cam);
  hud.update(now, data, app);
  renderer.render(scene, camera);
});

function updateControllerRays() {
  let hovered = null;
  for (const c of controllers) {
    const ud = c.userData;
    const visible = !!ud.inputSource;
    ud.line.visible = visible;
    ud.hit = null;
    ud.dot.visible = false;
    if (!visible) continue;
    if (app.state !== 'run') { ud.line.scale.z = 0.3; continue; }
    c.matrixWorld.decompose(_v, _q, _s);
    const ray = new THREE.Ray(_v.clone(), new THREE.Vector3(0, 0, -1).applyQuaternion(_q));
    const hit = pickPanel(ray);
    if (hit) {
      ud.hit = hit;
      ud.line.scale.z = hit.distance;
      ud.dot.visible = true;
      ud.dot.position.copy(ray.at(hit.distance, new THREE.Vector3()));
      if (hit.id) hovered = hit;
    } else {
      ud.line.scale.z = 2;
    }
  }
  hud.setHover(hovered?.panel, hovered?.id);
}

// ------------------------------------------------------------------ DOM overlay (desktop / before entering AR)
const arBtn = document.getElementById('enter-ar');
const statusEl = document.getElementById('status');
const hintEl = document.getElementById('hint');

function updateDom() {
  const st = !data.connected ? ['Bridge offline', 'bad']
    : data.stale || data.status?.link === false ? ['No stand data', 'warn']
      : (data.status?.source || '').startsWith('sim') ? ['Simulator', 'sim']
        : (data.status?.source || '').startsWith('replay') ? ['Replay', 'sim'] : ['Live', 'good'];
  statusEl.textContent = st[0];
  statusEl.className = 'pill ' + st[1];
}
setInterval(updateDom, 1000);

if (navigator.xr) {
  navigator.xr.isSessionSupported('immersive-ar').then((ok) => {
    if (ok) {
      arBtn.disabled = false;
      arBtn.textContent = 'Enter AR';
      hintEl.textContent = 'Put the headset on and press Enter AR.';
    } else {
      arBtn.textContent = 'AR not available';
      hintEl.textContent = window.isSecureContext
        ? 'Desktop preview. Open this page in the Quest 3 browser to use passthrough AR.'
        : 'Not a secure context: open the https:// address on the Quest (see README).';
    }
  }).catch(() => { arBtn.textContent = 'AR not available'; });
} else {
  arBtn.textContent = 'AR not available';
  hintEl.textContent = window.isSecureContext
    ? 'Desktop preview. Open this page in the Quest 3 browser to use passthrough AR.'
    : 'WebXR needs HTTPS: open the https:// address printed by the bridge.';
}
arBtn.addEventListener('click', enterAR);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

updateDom();
// Handy for debugging from the browser console.
window.vektorhud = { data, settings, rig, hud, app };
