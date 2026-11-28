// Display metadata + formatting for every channel the bridge can send.

export const CHANNELS = {
  thrust_g:         { label: 'Thrust',      unit: 'g',    dec: 0 },
  torque_nm:        { label: 'Torque',      unit: 'N·m',  dec: 3 },
  rpm:              { label: 'RPM',         unit: 'rpm',  dec: 0 },
  throttle_pct:     { label: 'Throttle',    unit: '%',    dec: 0 },
  current_a:        { label: 'Current',     unit: 'A',    dec: 1 },
  esc_current_a:    { label: 'ESC current', unit: 'A',    dec: 1 },
  voltage_v:        { label: 'Voltage',     unit: 'V',    dec: 2 },
  esc_voltage_v:    { label: 'ESC voltage', unit: 'V',    dec: 2 },
  esc_temp_c:       { label: 'ESC temp',    unit: '°C',   dec: 0 },
  fx_g:             { label: 'Fx',          unit: 'g',    dec: 0 },
  fy_g:             { label: 'Fy',          unit: 'g',    dec: 0 },
  fz_g:             { label: 'Fz',          unit: 'g',    dec: 0 },
  gimbal_pitch_deg: { label: 'Pitch',       unit: '°',    dec: 1 },
  gimbal_yaw_deg:   { label: 'Yaw',         unit: '°',    dec: 1 },
  power_w:          { label: 'Power',       unit: 'W',    dec: 0 },
  mech_power_w:     { label: 'Mech power',  unit: 'W',    dec: 0 },
  eff_g_per_w:      { label: 'Efficiency',  unit: 'g/W',  dec: 2 },
  motor_eff_pct:    { label: 'Motor η',     unit: '%',    dec: 0 },
  pitch_speed_kmh:  { label: 'Pitch speed', unit: 'km/h', dec: 0 },
  cruise_need_g:    { label: 'Cruise need', unit: 'g',    dec: 0 },
  cruise_thrust_g:  { label: 'At cruise',   unit: 'g',    dec: 0 },
  cruise_margin_pct:{ label: 'Cruise margin', unit: '%',  dec: 0 },
};

export const THRUST_UNITS = {
  g:   { label: 'g',   factor: 1,            dec: 0 },
  N:   { label: 'N',   factor: 0.00980665,   dec: 2 },
  kgf: { label: 'kgf', factor: 0.001,        dec: 3 },
};

export const VECTOR_MODES = {
  axial: { label: 'AXIAL',  desc: 'Single-axis thrust' },
  '3d':  { label: '3D',     desc: 'Force vector Fx/Fy/Fz' },
  tvc:   { label: 'TVC',    desc: 'Thrust vectoring (gimbal angles)' },
};

export function fmtNum(v, dec = 1) {
  if (v === undefined || v === null || !Number.isFinite(v)) return '—';
  const s = Math.abs(v) >= 10000 && dec === 0
    ? Math.round(v).toLocaleString('en-US')
    : v.toFixed(dec);
  return s === '-0' || /^-0\.0*$/.test(s) ? s.slice(1) : s;
}

export function fmt(key, v) {
  const c = CHANNELS[key];
  return fmtNum(v, c ? c.dec : 2);
}

export function fmtThrust(grams, unitKey) {
  const u = THRUST_UNITS[unitKey] || THRUST_UNITS.g;
  if (grams === undefined || grams === null) return { value: '—', unit: u.label };
  return { value: fmtNum(grams * u.factor, u.dec), unit: u.label };
}
