#!/usr/bin/env python3
"""
VektorHUD bridge
================

Runs on the PC next to the thrust stand. It:

  1. reads MAVLink from the stand (USB serial, or UDP if Mission Planner mirrors it),
  2. forwards the raw MAVLink to Mission Planner over UDP so Mission Planner keeps working,
  3. turns the configured MAVLink fields into named channels (thrust, torque, rpm, ...),
  4. streams those channels to the Quest over a WebSocket,
  5. serves the WebXR app itself over HTTPS (WebXR needs a secure origin),
  6. records sessions to CSV and can replay them.

Usage examples (Windows):
  python vektorhud_bridge.py --sim                     # fake data, no hardware needed
  python vektorhud_bridge.py --port COM5               # real stand on COM5
  python vektorhud_bridge.py --port COM5 --sniff       # just print what the stand sends
  python vektorhud_bridge.py --mp                      # read from Mission Planner's MAVLink Mirror (TCP Host 14550)
  python vektorhud_bridge.py --udp 14551               # Mission Planner mirror set to "UDP Client" -> 127.0.0.1:14551
  python vektorhud_bridge.py --replay recordings\\vektorhud_20261127_120000.csv
  python vektorhud_bridge.py --list-ports
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import datetime as dt
import ipaddress
import json
import math
import os
import pathlib
import random
import socket
import ssl
import subprocess
import sys
import threading
import time

# Use the MAVLink 2 parser (it also understands MAVLink 1 frames). Must be set before pymavlink is imported.
os.environ["MAVLINK20"] = "1"

ROOT = pathlib.Path(__file__).resolve().parent
WEB_DIR = ROOT.parent / "web"
CERT_DIR = ROOT / "certs"
REC_DIR = ROOT / "recordings"

# Every channel the app knows about. Raw ones come from the stand; derived ones are computed here.
RAW_CHANNELS = [
    "thrust_g", "torque_nm", "rpm", "throttle_pct",
    "current_a", "esc_current_a", "voltage_v", "esc_voltage_v", "esc_temp_c",
    "fx_g", "fy_g", "fz_g", "gimbal_pitch_deg", "gimbal_yaw_deg",
]
DERIVED_CHANNELS = ["power_w", "mech_power_w", "eff_g_per_w", "motor_eff_pct",
                    "pitch_speed_kmh", "cruise_need_g", "cruise_thrust_g", "cruise_margin_pct"]
ALL_CHANNELS = RAW_CHANNELS + DERIVED_CHANNELS

DEFAULT_CONFIG = {
    "serial_baud": 115200,
    "forward_to": "udpout:127.0.0.1:14550",
    "mission_planner_mirror": "tcp:127.0.0.1:14550",
    "http_port": 8080,
    "https_port": 8443,
    "broadcast_hz": 30,
    "record_hz": 50,
    "stale_after_s": 2.0,
    "channels": {},
    "warnings": {},
    "arrow": {"thrust_full_scale_g": "auto", "torque_full_scale_nm": "auto", "max_length_m": 0.4},
    # Fixed-wing numbers for pitch speed and the cruise point. null = feature off.
    "airframe": {"prop_pitch_in": None, "weight_g": None, "lift_to_drag": None,
                 "cruise_speed_kmh": None, "stall_speed_kmh": None, "zero_thrust_speed_factor": 1.0},
}


def log(*a):
    print(time.strftime("[%H:%M:%S]"), *a, flush=True)


def load_config(path: pathlib.Path) -> dict:
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            user = json.load(f)
        for k, v in user.items():
            if isinstance(v, dict) and isinstance(cfg.get(k), dict):
                cfg[k].update(v)
            else:
                cfg[k] = v
    else:
        log(f"WARNING: config file {path} not found, using defaults")
    cfg["channels"] = {k: v for k, v in cfg["channels"].items() if v and k in RAW_CHANNELS}
    cfg["warnings"] = {k: {kk: vv for kk, vv in v.items() if vv is not None}
                       for k, v in cfg["warnings"].items() if isinstance(v, dict)}
    return cfg


# --------------------------------------------------------------------------------------
# Shared state
# --------------------------------------------------------------------------------------

class State:
    """Latest value of every channel + when it was last updated. Thread safe."""

    def __init__(self, stale_after_s: float):
        self._lock = threading.Lock()
        self._values: dict[str, float] = {}
        self._stamps: dict[str, float] = {}
        self.stale_after_s = stale_after_s
        self.msg_count = 0
        self.last_msg_time = 0.0
        self.source = "none"
        self.airframe: dict = {}

    def update(self, values: dict[str, float], count_msg: bool = True):
        now = time.monotonic()
        with self._lock:
            for k, v in values.items():
                self._values[k] = float(v)
                self._stamps[k] = now
            if count_msg:
                self.msg_count += 1
                self.last_msg_time = now

    def mark_msg(self):
        with self._lock:
            self.msg_count += 1
            self.last_msg_time = time.monotonic()

    def snapshot(self) -> dict[str, float]:
        now = time.monotonic()
        with self._lock:
            d = {k: v for k, v in self._values.items() if now - self._stamps[k] <= self.stale_after_s}
        derive(d, self.airframe)
        return d

    def link_ok(self) -> bool:
        return self.last_msg_time > 0 and time.monotonic() - self.last_msg_time <= self.stale_after_s


def airframe_numbers(af: dict):
    """(pitch_in, required in-flight thrust g, cruise km/h, zero-thrust factor), None where not configured."""
    def num(k):
        v = (af or {}).get(k)
        return float(v) if isinstance(v, (int, float)) and v > 0 else None
    w, ld = num("weight_g"), num("lift_to_drag")
    return num("prop_pitch_in"), (w / ld if w and ld else None), num("cruise_speed_kmh"), \
        (num("zero_thrust_speed_factor") or 1.0)


def dynamic_thrust(static_g: float, rpm: float, pitch_in: float, speed_kmh: float, factor: float) -> float:
    """Simple model: thrust falls linearly from the static value to zero at factor x pitch speed."""
    v0 = abs(rpm) * pitch_in * 0.001524 * factor   # km/h
    if v0 <= 0:
        return 0.0
    return max(0.0, abs(static_g) * (1.0 - speed_kmh / v0))


def derive(d: dict[str, float], airframe: dict | None = None):
    """Adds power / efficiency channels computed from the raw ones (in place)."""
    current = d.get("current_a", d.get("esc_current_a"))
    voltage = d.get("voltage_v", d.get("esc_voltage_v"))
    power = None
    if current is not None and voltage is not None:
        power = voltage * current
        d["power_w"] = power
    thrust = d.get("thrust_g")
    if thrust is not None and power is not None and power > 1.0:
        d["eff_g_per_w"] = abs(thrust) / power
    torque, rpm = d.get("torque_nm"), d.get("rpm")
    if torque is not None and rpm is not None:
        mech = abs(torque) * abs(rpm) * 2.0 * math.pi / 60.0
        d["mech_power_w"] = mech
        if power is not None and power > 5.0:
            d["motor_eff_pct"] = min(100.0 * mech / power, 150.0)
    pitch, need, cruise, factor = airframe_numbers(airframe)
    if pitch and rpm is not None:
        d["pitch_speed_kmh"] = abs(rpm) * pitch * 0.001524   # in/rev x rev/min -> km/h
    if need:
        d["cruise_need_g"] = need
        if pitch and cruise and thrust is not None and rpm is not None:
            dyn = dynamic_thrust(thrust, rpm, pitch, cruise, factor)
            d["cruise_thrust_g"] = dyn
            d["cruise_margin_pct"] = 100.0 * dyn / need


class CruiseTracker:
    """Averages the stand data in RPM bins, then finds the lowest RPM whose estimated thrust at
    cruise speed covers the thrust the plane needs: the cruise operating point."""
    BIN_RPM = 250
    MIN_SAMPLES = 15
    KEYS = ("thrust_g", "power_w", "current_a", "throttle_pct", "rpm")

    def __init__(self, airframe: dict):
        self.airframe = airframe
        self.bins: dict[int, dict[str, list]] = {}

    def reset(self):
        self.bins.clear()

    def add(self, d: dict[str, float]):
        rpm = d.get("rpm")
        if rpm is None or abs(rpm) < 300 or d.get("thrust_g") is None:
            return
        b = self.bins.setdefault(int(abs(rpm) // self.BIN_RPM), {})
        for k in self.KEYS:
            v = d.get(k)
            if v is not None:
                acc = b.setdefault(k, [0.0, 0])
                acc[0] += abs(v)
                acc[1] += 1

    def result(self):
        pitch, need, cruise, factor = airframe_numbers(self.airframe)
        if not (pitch and need and cruise):
            return None
        rows = []
        for key in sorted(self.bins):
            b = self.bins[key]
            if b.get("thrust_g", [0, 0])[1] < self.MIN_SAMPLES or "rpm" not in b:
                continue
            r = {k: v[0] / v[1] for k, v in b.items()}
            r["dyn_g"] = dynamic_thrust(r["thrust_g"], r["rpm"], pitch, cruise, factor)
            rows.append(r)
        if not rows:
            return {"need_g": need, "found": False, "best_margin_pct": None}
        prev = None
        for r in rows:
            if r["dyn_g"] >= need:
                if prev is None or r["dyn_g"] == prev["dyn_g"]:
                    pt = dict(r)
                else:   # interpolate between the two bins around the crossing
                    f = (need - prev["dyn_g"]) / (r["dyn_g"] - prev["dyn_g"])
                    pt = {k: prev[k] + f * (r[k] - prev[k]) for k in r if k in prev}
                out = {"need_g": need, "found": True,
                       "rpm": pt.get("rpm"), "throttle_pct": pt.get("throttle_pct"),
                       "static_thrust_g": pt.get("thrust_g"), "power_w": pt.get("power_w"),
                       "current_a": pt.get("current_a")}
                if out["power_w"]:
                    out["eff_g_per_w"] = need / out["power_w"]
                return {k: (round(v, 2) if isinstance(v, float) else v) for k, v in out.items()}
            prev = r
        best = max(r["dyn_g"] for r in rows)
        return {"need_g": need, "found": False, "best_margin_pct": round(100.0 * best / need, 1)}


# --------------------------------------------------------------------------------------
# MAVLink source
# --------------------------------------------------------------------------------------

def _msg_name(msg) -> str:
    n = getattr(msg, "name", "")
    if isinstance(n, (bytes, bytearray)):
        n = n.decode("ascii", "ignore")
    return str(n).split("\x00", 1)[0].strip()


class ChannelMapper:
    def __init__(self, channels_cfg: dict):
        self.by_type: dict[str, list[tuple[str, dict]]] = {}
        for ch, rule in channels_cfg.items():
            self.by_type.setdefault(rule["msg"].upper(), []).append((ch, rule))

    def extract(self, msg) -> dict[str, float]:
        rules = self.by_type.get(msg.get_type())
        if not rules:
            return {}
        out = {}
        for ch, rule in rules:
            if "name" in rule and _msg_name(msg) != rule["name"]:
                continue
            if "sysid" in rule and msg.get_srcSystem() != rule["sysid"]:
                continue
            if "compid" in rule and msg.get_srcComponent() != rule["compid"]:
                continue
            v = getattr(msg, rule["field"], None)
            if v is None:
                continue
            if "index" in rule:
                try:
                    v = v[rule["index"]]
                except (IndexError, TypeError):
                    continue
            if not isinstance(v, (int, float)):
                continue
            if "invalid" in rule and rule["invalid"] is not None and v == rule["invalid"]:
                continue
            out[ch] = v * rule.get("scale", 1.0) + rule.get("offset", 0.0)
        return out


class MavlinkSource(threading.Thread):
    """Background thread: read MAVLink, update State, forward to Mission Planner."""

    def __init__(self, url: str, baud: int, mapper: ChannelMapper, state: State,
                 forward_url: str | None, sniff: bool = False, hint: str = ""):
        super().__init__(daemon=True)
        self.url, self.baud, self.mapper, self.state = url, baud, mapper, state
        self.forward_url, self.sniff = forward_url, sniff
        self.hint = hint or "is the port right? is Mission Planner holding it open?"
        self.stop_flag = threading.Event()
        self._sniff_table: dict[str, str] = {}
        self._sniff_last = 0.0

    def run(self):
        from pymavlink import mavutil

        def _closed():
            raise ConnectionError("connection closed by the other side")

        last_err = None
        while not self.stop_flag.is_set():
            conn = fwd = None
            try:
                if last_err is None:
                    log(f"Opening MAVLink source {self.url} ...")
                conn = mavutil.mavlink_connection(self.url, baud=self.baud, source_system=254,
                                                  dialect="ardupilotmega", retries=0)
                if self.url.startswith("tcp:"):
                    # pymavlink would otherwise spin printing "EOF on TCP socket" when the peer
                    # (e.g. Mission Planner's MAVLink Mirror) goes away; reconnect from here instead.
                    conn.handle_eof = conn.handle_disconnect = _closed
                last_err = None
                if self.forward_url:
                    fwd = mavutil.mavlink_connection(self.forward_url, source_system=254,
                                                     dialect="ardupilotmega")
                    log(f"Forwarding raw MAVLink to {self.forward_url} (connect Mission Planner to UDP there)")
                log("MAVLink source open, waiting for data ...")
                while not self.stop_flag.is_set():
                    msg = conn.recv_match(blocking=True, timeout=0.05)
                    if fwd is not None:
                        # Mission Planner -> stand (parameter requests, etc.)
                        while True:
                            back = fwd.recv_msg()
                            if back is None:
                                break
                            if back.get_type() != "BAD_DATA":
                                conn.write(back.get_msgbuf())
                    if msg is None:
                        continue
                    mtype = msg.get_type()
                    if mtype == "BAD_DATA":
                        continue
                    if fwd is not None:
                        fwd.write(msg.get_msgbuf())
                    values = self.mapper.extract(msg)
                    if values:
                        self.state.update(values)
                    else:
                        self.state.mark_msg()
                    if self.sniff:
                        self._sniff(msg)
            except Exception as e:  # serial unplugged, port busy, mirror not started, ...
                err = repr(e)
                if err != last_err:  # don't repeat the same message every 2 s
                    log(f"MAVLink source not available: {err}. Retrying every 2 s ({self.hint})")
                last_err = err
                time.sleep(2.0)
            finally:
                for c in (conn, fwd):
                    try:
                        if c is not None:
                            c.close()
                    except Exception:
                        pass

    def _sniff(self, msg):
        mtype = msg.get_type()
        key = mtype
        if mtype in ("NAMED_VALUE_FLOAT", "NAMED_VALUE_INT"):
            key = f"{mtype} name='{_msg_name(msg)}'"
        d = msg.to_dict()
        d.pop("mavpackettype", None)
        fields = ", ".join(f"{k}={_fmt(v)}" for k, v in d.items())
        self._sniff_table[key] = fields
        now = time.monotonic()
        if now - self._sniff_last >= 1.0:
            self._sniff_last = now
            print("\n" + "=" * 100)
            print(f"MAVLink messages seen (sysid/compid of last: {msg.get_srcSystem()}/{msg.get_srcComponent()})")
            for k in sorted(self._sniff_table):
                print(f"  {k:<42} {self._sniff_table[k][:180]}")
            sys.stdout.flush()


def _fmt(v):
    if isinstance(v, float):
        return f"{v:.4g}"
    if isinstance(v, (list, tuple)):
        return "[" + ",".join(_fmt(x) for x in v[:8]) + (",..." if len(v) > 8 else "") + "]"
    return str(v)


# --------------------------------------------------------------------------------------
# Simulator & replay
# --------------------------------------------------------------------------------------

async def run_simulator(state: State):
    """Plausible BLDC + prop numbers so the app can be developed without the stand."""
    state.source = "sim"
    log("Simulator running (6S, ~12k RPM, ~1.8 kg max thrust)")
    rpm = 0.0
    temp = 28.0
    t0 = time.monotonic()
    k_t = 1800.0 / 12000.0 ** 2       # g per rpm^2
    k_q = 0.33 / 12000.0 ** 2         # Nm per rpm^2
    while True:
        t = time.monotonic() - t0
        cyc = t % 40.0
        if cyc < 3:
            thr = 0.0
        elif cyc < 18:
            thr = (cyc - 3) / 15.0
        elif cyc < 22:
            thr = 1.0
        elif cyc < 30:
            thr = 0.5 + 0.1 * math.floor((cyc - 22) / 2.0)
        elif cyc < 34:
            thr = 0.3 + 0.15 * math.sin((cyc - 30) * 2.0)
        else:
            thr = 0.0
        target_rpm = 0.0 if thr <= 0.02 else 1200 + thr * 10800
        rpm += (target_rpm - rpm) * min(1.0, 0.01 / 0.15)
        thrust = k_t * rpm ** 2
        torque = k_q * rpm ** 2
        mech = torque * rpm * 2 * math.pi / 60
        eff = 0.55 + 0.30 * min(1.0, rpm / 6000.0)
        v_open = 25.0
        p_el = mech / eff + (2.0 if rpm > 0 else 0.3)
        current = p_el / v_open
        for _ in range(3):  # battery sag: V = Voc - R*I
            voltage = v_open - 0.025 * current
            current = p_el / voltage
        temp += ((28 + current * 1.1) - temp) * 0.0008
        pitch = 8.0 * math.sin(t * 0.5)
        yaw = 8.0 * math.sin(t * 0.37 + 1.0)
        pr, yr = math.radians(pitch), math.radians(yaw)
        tn = thrust + random.gauss(0, 4)
        state.update({
            "thrust_g": tn,
            "torque_nm": torque + random.gauss(0, 0.003),
            "rpm": round(rpm + random.gauss(0, 15)) if rpm > 1 else 0,
            "throttle_pct": thr * 100.0,
            "current_a": max(0.0, current + random.gauss(0, 0.25)),
            "esc_current_a": max(0.0, round(current * 1.03 + random.gauss(0, 0.4), 1)),
            "voltage_v": voltage + random.gauss(0, 0.02),
            "esc_voltage_v": round(voltage - 0.08 + random.gauss(0, 0.03), 2),
            "esc_temp_c": round(temp),
            "fx_g": tn * math.sin(yr) * math.cos(pr),
            "fy_g": tn * math.sin(pr),
            "fz_g": tn * math.cos(yr) * math.cos(pr),
            "gimbal_pitch_deg": pitch,
            "gimbal_yaw_deg": yaw,
        })
        await asyncio.sleep(0.01)


async def run_replay(state: State, path: pathlib.Path, loop_forever: bool = True):
    state.source = f"replay:{path.name}"
    with open(path, newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    if not rows:
        log("Replay file is empty")
        return
    log(f"Replaying {len(rows)} rows from {path}")
    while True:
        start = time.monotonic()
        t_first = float(rows[0]["t_s"])
        for row in rows:
            target = float(row["t_s"]) - t_first
            delay = target - (time.monotonic() - start)
            if delay > 0:
                await asyncio.sleep(delay)
            vals = {}
            for k in RAW_CHANNELS:
                s = row.get(k, "")
                if s not in ("", None):
                    vals[k] = float(s)
            state.update(vals)
        if not loop_forever:
            break
        await asyncio.sleep(1.0)


# --------------------------------------------------------------------------------------
# Recorder
# --------------------------------------------------------------------------------------

class Recorder:
    def __init__(self):
        self.file = None
        self.writer = None
        self.path: pathlib.Path | None = None
        self.rows = 0
        self.t0 = 0.0
        self._last_flush = 0.0

    @property
    def active(self):
        return self.writer is not None

    def start(self):
        if self.active:
            return
        REC_DIR.mkdir(exist_ok=True)
        self.path = REC_DIR / f"vektorhud_{dt.datetime.now():%Y%m%d_%H%M%S}.csv"
        self.file = open(self.path, "w", newline="", encoding="utf-8")
        self.writer = csv.writer(self.file)
        self.writer.writerow(["t_s", "wallclock"] + ALL_CHANNELS)
        self.rows = 0
        self.t0 = time.monotonic()
        log(f"Recording to {self.path}")

    def stop(self):
        if not self.active:
            return
        self.file.close()
        log(f"Recording stopped: {self.rows} rows in {self.path}")
        self.file = self.writer = None

    def write(self, snap: dict[str, float]):
        if not self.active:
            return
        now = time.monotonic()
        self.writer.writerow([f"{now - self.t0:.3f}", dt.datetime.now().isoformat(timespec="milliseconds")]
                             + [("" if k not in snap else f"{snap[k]:.6g}") for k in ALL_CHANNELS])
        self.rows += 1
        if now - self._last_flush > 1.0:
            self.file.flush()
            self._last_flush = now


# --------------------------------------------------------------------------------------
# Web server (HTTPS for the Quest, HTTP for desktop preview) + WebSocket
# --------------------------------------------------------------------------------------

def local_ips() -> tuple[str | None, list[str]]:
    """(primary LAN IP = the one on the default route, other adapter IPs)."""
    primary = None
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))  # no packet is sent
        primary = s.getsockname()[0]
        s.close()
    except OSError:
        pass
    others = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            others.add(info[4][0])
    except OSError:
        pass
    others.discard("127.0.0.1")
    others.discard(primary)
    if primary == "127.0.0.1":
        primary = None
    return primary, sorted(others)


# PowerShell snippet: network profiles, our firewall rule, and inbound rules that block Python.
_WIN_CHECK_PS = r"""
Get-NetConnectionProfile | ForEach-Object { 'PROFILE|' + $_.InterfaceAlias + '|' + $_.Name + '|' + $_.NetworkCategory }
$rule = Get-NetFirewallRule -DisplayName 'VektorHUD bridge' -ErrorAction SilentlyContinue
if ($rule) { 'RULE|yes' } else { 'RULE|no' }
$n = 0
Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*python*' } | Get-NetFirewallRule |
  Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' -and $_.Enabled -eq 'True' } |
  ForEach-Object { $n++ }
'BLOCKS|' + $n
"""


def windows_network_check():
    """Warn about the usual reasons a Quest can't reach a Windows PC. Runs in a background thread."""
    if sys.platform != "win32":
        return
    try:
        out = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", _WIN_CHECK_PS],
                             capture_output=True, text=True, timeout=45,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).stdout
    except Exception as e:
        log(f"(Could not run the Windows firewall check: {e!r})")
        return
    profiles, rule, blocks = [], None, 0
    for line in out.splitlines():
        parts = line.strip().split("|")
        if parts[0] == "PROFILE" and len(parts) >= 4:
            profiles.append((parts[1], parts[2], parts[3]))
        elif parts[0] == "RULE" and len(parts) >= 2:
            rule = parts[1] == "yes"
        elif parts[0] == "BLOCKS" and len(parts) >= 2:
            try:
                blocks = int(parts[1])
            except ValueError:
                pass
    public = [p for p in profiles if p[2].lower() == "public"]
    problems = []
    for alias, name, _cat in public:
        problems.append(f"Network '{name}' ({alias}) is set to PUBLIC: Windows blocks incoming connections there.")
    if blocks:
        problems.append(f"{blocks} Windows Firewall rule(s) BLOCK Python from receiving connections "
                        "(created when the firewall prompt was dismissed).")
    if problems and not (rule and not blocks):
        print()
        print("!" * 72)
        print(" The Quest will probably NOT be able to connect:")
        for pr in problems:
            print("   - " + pr)
        print(" Fix: double-click  bridge\\allow_firewall.bat  (asks for admin), then restart the bridge.")
        print("!" * 72)
        print()
    elif rule:
        log("Firewall check: VektorHUD firewall rule present, no rules blocking Python.")
    else:
        log("Firewall check: no problems found. If the Quest still can't connect, run allow_firewall.bat.")
    sys.stdout.flush()


def ensure_cert(ips: list[str]) -> tuple[pathlib.Path, pathlib.Path]:
    """Self-signed cert covering localhost and the LAN IPs (regenerated when IPs change)."""
    CERT_DIR.mkdir(exist_ok=True)
    crt, key, meta = CERT_DIR / "vektorhud.crt", CERT_DIR / "vektorhud.key", CERT_DIR / "ips.json"
    want = sorted(set(ips) | {"127.0.0.1"})
    if crt.exists() and key.exists() and meta.exists():
        try:
            if set(want) <= set(json.loads(meta.read_text())):
                return crt, key
        except ValueError:
            pass
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    log("Generating self-signed HTTPS certificate ...")
    pk = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "VektorHUD bridge")])
    san = [x509.DNSName("localhost")] + [x509.IPAddress(ipaddress.ip_address(i)) for i in want]
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder()
            .subject_name(name).issuer_name(name).public_key(pk.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - dt.timedelta(days=1))
            .not_valid_after(now + dt.timedelta(days=3650))
            .add_extension(x509.SubjectAlternativeName(san), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .sign(pk, hashes.SHA256()))
    key.write_bytes(pk.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL,
                                     serialization.NoEncryption()))
    crt.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    meta.write_text(json.dumps(want))
    return crt, key


class Hub:
    def __init__(self, cfg: dict, state: State, recorder: Recorder):
        self.cfg, self.state, self.recorder = cfg, state, recorder
        self.clients: set = set()
        self.cruise = CruiseTracker(cfg.get("airframe", {}))

    def hello(self) -> str:
        return json.dumps({
            "type": "hello",
            "version": 1,
            "channels": ALL_CHANNELS,
            "mapped": sorted(self.cfg["channels"].keys()) if not self.state.source.startswith(("sim", "replay")) else RAW_CHANNELS,
            "warnings": self.cfg["warnings"],
            "arrow": self.cfg["arrow"],
            "airframe": self.cfg.get("airframe", {}),
            "source": self.state.source,
        })

    def status(self) -> str:
        return json.dumps({
            "type": "status",
            "source": self.state.source,
            "link": self.state.link_ok(),
            "msgs": self.state.msg_count,
            "recording": self.recorder.active,
            "rec_file": self.recorder.path.name if self.recorder.path else None,
            "rec_rows": self.recorder.rows,
            "cruise_point": self.cruise.result(),
        })

    async def ws_handler(self, request):
        from aiohttp import web, WSMsgType
        ws = web.WebSocketResponse(heartbeat=10)
        await ws.prepare(request)
        self.clients.add(ws)
        log(f"Headset/browser connected from {request.remote} ({len(self.clients)} client(s))")
        try:
            await ws.send_str(self.hello())
            await ws.send_str(self.status())
            async for m in ws:
                if m.type != WSMsgType.TEXT:
                    continue
                try:
                    cmd = json.loads(m.data).get("cmd")
                except (ValueError, AttributeError):
                    continue
                # View-only by design: the only commands are for recording on the PC.
                if cmd == "cruise_reset":
                    self.cruise.reset()
                elif cmd == "record_start":
                    self.cruise.reset()
                    self.recorder.start()
                elif cmd == "record_stop":
                    self.recorder.stop()
                elif cmd == "record_toggle":
                    if self.recorder.active:
                        self.recorder.stop()
                    else:
                        self.cruise.reset()
                        self.recorder.start()
                await self.broadcast(self.status())
        finally:
            self.clients.discard(ws)
            log(f"Client disconnected ({len(self.clients)} left)")
        return ws

    async def broadcast(self, text: str):
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send_str(text)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)

    async def sample_loop(self):
        period = 1.0 / max(1, self.cfg["broadcast_hz"])
        rec_period = 1.0 / max(1, self.cfg["record_hz"])
        next_send = next_rec = next_status = time.monotonic()
        while True:
            now = time.monotonic()
            if now >= next_rec:
                next_rec = max(next_rec + rec_period, now - rec_period)
                if self.recorder.active:
                    self.recorder.write(self.state.snapshot())
            if now >= next_send:
                next_send = max(next_send + period, now - period)
                snap = self.state.snapshot()
                self.cruise.add(snap)
                if self.clients:
                    await self.broadcast(json.dumps(
                        {"type": "sample", "t": time.time(), "d": {k: round(v, 5) for k, v in snap.items()}},
                        separators=(",", ":")))
            if now >= next_status:
                next_status = now + 1.0
                if self.clients:
                    await self.broadcast(self.status())
            await asyncio.sleep(max(0.0, min(next_send, next_rec) - time.monotonic()))


async def serve(cfg: dict, state: State, recorder: Recorder, extra_tasks: list):
    from aiohttp import web

    hub = Hub(cfg, state, recorder)

    @web.middleware
    async def no_cache(request, handler):
        resp = await handler(request)
        resp.headers["Cache-Control"] = "no-store"
        return resp

    seen_remotes = set()

    @web.middleware
    async def log_new_devices(request, handler):
        # The first request from each device is logged: if the Quest never shows up here,
        # its traffic is blocked before reaching the bridge (firewall / router / wrong IP).
        ip = request.remote
        if ip and ip not in seen_remotes and ip not in ("127.0.0.1", "::1"):
            seen_remotes.add(ip)
            log(f"Device {ip} reached the bridge ({request.scheme.upper()} {request.path})")
        return await handler(request)

    @web.middleware
    async def local_only(request, handler):
        # Backstop if the firewall is misconfigured: only answer devices on the local network.
        try:
            a = ipaddress.ip_address((request.remote or "").split("%")[0])
            if getattr(a, "ipv4_mapped", None):
                a = a.ipv4_mapped
            ok = a.is_private or a.is_loopback or a.is_link_local
        except ValueError:
            ok = False
        if not ok:
            log(f"Refused {request.remote}: not on the local network")
            raise web.HTTPForbidden(text="VektorHUD only answers devices on the local network\n")
        return await handler(request)

    async def index(_request):
        return web.FileResponse(WEB_DIR / "index.html")

    async def ping(_request):
        return web.Response(text="VektorHUD bridge OK\n")

    app = web.Application(middlewares=[local_only, log_new_devices, no_cache])
    app.router.add_get("/ws", hub.ws_handler)
    app.router.add_get("/ping", ping)
    app.router.add_get("/", index)
    app.router.add_static("/", WEB_DIR, show_index=False)

    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    primary, other_ips = local_ips()
    ips = ([primary] if primary else []) + other_ips
    await web.TCPSite(runner, "0.0.0.0", cfg["http_port"]).start()
    https_ok = False
    try:
        crt, key = ensure_cert(ips)
        ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
        ctx.load_cert_chain(str(crt), str(key))
        await web.TCPSite(runner, "0.0.0.0", cfg["https_port"], ssl_context=ctx).start()
        https_ok = True
    except Exception as e:
        log(f"HTTPS disabled ({e!r}). Install 'cryptography' or use adb reverse + http://localhost.")

    print()
    print("=" * 72)
    print(" VektorHUD bridge is running")
    print(f"   Desktop preview : http://localhost:{cfg['http_port']}")
    if https_ok:
        if not ips:
            print("   Quest 3 browser : (no network address found - is the PC on Wi-Fi/LAN?)")
        for i, ip in enumerate(ips):
            note = "  <- try this first" if (ip == primary and i == 0) else "  (other network adapter)"
            head = "Quest 3 browser :" if i == 0 else "                 "
            print(f"   {head} https://{ip}:{cfg['https_port']}{note}")
        print("   (first time: accept the certificate warning -> 'Advanced' -> 'Proceed')")
    if ips:
        print(f"   Connection test : http://{ips[0]}:{cfg['http_port']}/ping  (should say 'VektorHUD bridge OK')")
    print(f"   Data source     : {state.source}")
    print(f"   Recordings      : {REC_DIR}")
    print("   Stop with Ctrl+C")
    print("=" * 72)
    print()

    threading.Thread(target=windows_network_check, daemon=True).start()
    tasks = [asyncio.create_task(hub.sample_loop())] + [asyncio.create_task(t) for t in extra_tasks]
    try:
        await asyncio.gather(*tasks)
    finally:
        recorder.stop()
        await runner.cleanup()


def list_ports():
    try:
        from serial.tools import list_ports as lp
    except ImportError:
        print("pyserial not installed: pip install pyserial")
        return
    ports = list(lp.comports())
    if not ports:
        print("No serial ports found.")
    for p in ports:
        print(f"  {p.device:<10} {p.description}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="VektorHUD bridge: thrust stand MAVLink -> Quest 3 WebXR app")
    src = ap.add_mutually_exclusive_group()
    src.add_argument("--port", help="serial port of the stand, e.g. COM5 (Windows) or /dev/ttyACM0")
    src.add_argument("--udp", type=int, metavar="PORT", help="listen for MAVLink on this UDP port (e.g. Mission Planner mirror)")
    src.add_argument("--mp", action="store_true",
                     help="read from Mission Planner's MAVLink Mirror (Ctrl+F > MAVLink Mirror > TCP Host - 14550)")
    src.add_argument("--mavlink", metavar="URL", help="any pymavlink connection string, e.g. tcp:127.0.0.1:5760")
    src.add_argument("--sim", action="store_true", help="simulated stand data")
    src.add_argument("--replay", metavar="CSV", help="replay a recorded CSV")
    src.add_argument("--list-ports", action="store_true", help="list serial ports and exit")
    ap.add_argument("--baud", type=int, help="serial baud rate (default from config.json)")
    ap.add_argument("--config", default=str(ROOT / "config.json"), help="path to config.json")
    ap.add_argument("--no-forward", action="store_true", help="do not forward MAVLink to Mission Planner")
    ap.add_argument("--forward", metavar="URL", help="forward target (default from config, udpout:127.0.0.1:14550)")
    ap.add_argument("--sniff", action="store_true", help="print every MAVLink message type/field the stand sends")
    args = ap.parse_args(argv)

    if args.list_ports:
        list_ports()
        return

    cfg = load_config(pathlib.Path(args.config))
    state = State(cfg["stale_after_s"])
    state.airframe = cfg.get("airframe", {})
    recorder = Recorder()
    extra = []

    url = None
    hint = ""
    from_mp = False
    if args.port:
        url = args.port
    elif args.udp:
        url = f"udpin:0.0.0.0:{args.udp}"
        from_mp = True
        hint = f"is Mission Planner's MAVLink Mirror sending to UDP 127.0.0.1:{args.udp}?"
    elif args.mp:
        url = cfg.get("mission_planner_mirror") or "tcp:127.0.0.1:14550"
        from_mp = True
        hint = ("is Mission Planner connected to the stand, with Ctrl+F > MAVLink Mirror > "
                "'TCP Host - 14550' > Connect?")
    elif args.mavlink:
        url = args.mavlink

    if url:
        # When reading from Mission Planner, never forward back to it.
        forward = None if (args.no_forward or from_mp) else (args.forward or cfg.get("forward_to"))
        src = MavlinkSource(url, args.baud or cfg["serial_baud"], ChannelMapper(cfg["channels"]), state,
                            forward, sniff=args.sniff, hint=hint)
        state.source = f"missionplanner:{url}" if from_mp else f"mavlink:{url}"
        if args.sniff:
            log("Sniff mode: printing the MAVLink messages the stand sends. Ctrl+C to stop.")
            try:
                src.run()
            except KeyboardInterrupt:
                print("\nBye.")
            return
        src.start()
        log(f"Mapped channels: {', '.join(sorted(cfg['channels'])) or '(none!)'}")
    elif args.sim:
        state.source = "sim"
        extra.append(run_simulator(state))
    elif args.replay:
        state.source = f"replay:{pathlib.Path(args.replay).name}"
        extra.append(run_replay(state, pathlib.Path(args.replay)))
    else:
        ap.print_help()
        print("\nPick a data source, e.g. --sim to try it without hardware, or --port COM5.")
        return

    try:
        asyncio.run(serve(cfg, state, recorder, extra))
    except KeyboardInterrupt:
        print("\nBye.")


if __name__ == "__main__":
    main()
