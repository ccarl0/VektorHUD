import * as THREE from 'three';

// A flat panel in 3D whose content is drawn with the 2D canvas API.
// Buttons are rectangles in canvas pixels; hits come from raycast UVs.

export const COLORS = {
  bg: 'rgba(10, 16, 24, 0.82)',
  card: 'rgba(255, 255, 255, 0.06)',
  border: 'rgba(120, 200, 255, 0.35)',
  text: '#eef4fa',
  dim: '#93a4b5',
  accent: '#2ad4ff',
  accent2: '#ffb020',
  good: '#3ddc84',
  warn: '#ffb020',
  bad: '#ff4057',
  sim: '#7aa7ff',
};

export const FONT = 'system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

export class CanvasPanel {
  constructor({ widthPx, heightPx, widthM, name = 'panel' }) {
    this.W = widthPx;
    this.H = heightPx;
    this.canvas = document.createElement('canvas');
    this.canvas.width = widthPx;
    this.canvas.height = heightPx;
    this.ctx = this.canvas.getContext('2d');
    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.anisotropy = 4;
    const heightM = widthM * heightPx / widthPx;
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(widthM, heightM),
      new THREE.MeshBasicMaterial({ map: this.texture, transparent: true, depthWrite: false, toneMapped: false }),
    );
    this.mesh.name = name;
    this.mesh.renderOrder = 10;
    this.mesh.userData.panel = this;
    this.buttons = [];
    this.hover = null;
    this.widthM = widthM;
    this.heightM = heightM;
  }

  buttonAtUV(uv) {
    if (!uv) return null;
    const x = uv.x * this.W, y = (1 - uv.y) * this.H;
    for (const b of this.buttons) {
      if (!b.disabled && x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b.id;
    }
    return null;
  }

  commit() { this.texture.needsUpdate = true; }
}

export function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function panelBackground(p, radius = 28) {
  const { ctx, W, H } = p;
  ctx.clearRect(0, 0, W, H);
  roundRect(ctx, 3, 3, W - 6, H - 6, radius);
  ctx.fillStyle = COLORS.bg;
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = COLORS.border;
  ctx.stroke();
}

export function drawButton(p, b, label, { active = false, color = COLORS.accent } = {}) {
  const { ctx } = p;
  const hover = p.hover === b.id && !b.disabled;
  roundRect(ctx, b.x, b.y, b.w, b.h, 18);
  ctx.fillStyle = b.disabled ? 'rgba(255,255,255,0.03)'
    : active ? color : hover ? 'rgba(42,212,255,0.28)' : 'rgba(255,255,255,0.09)';
  ctx.fill();
  ctx.lineWidth = hover ? 4 : 2;
  ctx.strokeStyle = b.disabled ? 'rgba(255,255,255,0.08)' : hover ? COLORS.accent : 'rgba(255,255,255,0.18)';
  ctx.stroke();
  ctx.fillStyle = b.disabled ? 'rgba(255,255,255,0.25)' : active ? '#061018' : COLORS.text;
  ctx.font = `600 34px ${FONT}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, b.x + b.w / 2, b.y + b.h / 2 + 1);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
}
