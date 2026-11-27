#!/usr/bin/env python3
"""
Sends MAVLink that looks like the thrust stand, matching the default bridge/config.json mapping.
Use it to test the full MAVLink path without hardware:

  terminal 1:  python vektorhud_bridge.py --udp 14551
  terminal 2:  python tools/fake_stand_mavlink.py            (sends to udpout:127.0.0.1:14551)

Imitate Mission Planner's MAVLink Mirror ("TCP Host - 14550") for testing --mp:
  python vektorhud_bridge.py --mp
  python tools/fake_stand_mavlink.py --to tcpin:0.0.0.0:14550

It is also a reference for what your stand firmware could send:
  NAMED_VALUE_FLOAT "THRUST" (grams), NAMED_VALUE_FLOAT "TORQUE" (N*m),
  BATTERY_STATUS.current_battery (cA, hall sensor), SYS_STATUS.voltage_battery (mV),
  ESC_TELEMETRY_1_TO_4 (rpm, cV, cA, degC), SERVO_OUTPUT_RAW.servo1_raw (PWM us).
"""
import argparse
import math
import os
import time

os.environ["MAVLINK20"] = "1"
from pymavlink import mavutil  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--to", default="udpout:127.0.0.1:14551", help="pymavlink URL to send to")
    ap.add_argument("--hz", type=float, default=50)
    a = ap.parse_args()

    m = mavutil.mavlink_connection(a.to, source_system=1, source_component=1, dialect="ardupilotmega")
    t0 = time.monotonic()
    last_hb = 0.0
    print(f"Sending fake stand MAVLink to {a.to} at {a.hz} Hz. Ctrl+C to stop.")
    while True:
        t = time.monotonic() - t0
        thr = max(0.0, math.sin(t * 0.2)) ** 1.5
        rpm = 11000 * thr
        thrust_g = 1700 * thr ** 2
        torque = 0.3 * thr ** 2
        current = 0.3 + 32 * thr ** 3
        volt = 25.0 - 0.025 * current
        ms = int(t * 1000) & 0xFFFFFFFF
        if t - last_hb > 1.0:
            last_hb = t
            m.mav.heartbeat_send(mavutil.mavlink.MAV_TYPE_GENERIC, mavutil.mavlink.MAV_AUTOPILOT_INVALID, 0, 0, 0)
        m.mav.named_value_float_send(ms, b"THRUST", thrust_g)
        m.mav.named_value_float_send(ms, b"TORQUE", torque)
        cells = [int(volt * 1000)] + [65535] * 9
        m.mav.battery_status_send(0, 0, 0, 32767, cells, int(current * 100), -1, -1, -1)
        m.mav.sys_status_send(0, 0, 0, 0, int(volt * 1000), int(current * 100), -1, 0, 0, 0, 0, 0, 0)
        m.mav.esc_telemetry_1_to_4_send([30 + int(thr * 30), 0, 0, 0], [int((volt - 0.1) * 100), 0, 0, 0],
                                        [int(current * 103), 0, 0, 0], [0, 0, 0, 0], [int(rpm), 0, 0, 0], [0, 0, 0, 0])
        m.mav.servo_output_raw_send(ms * 1000 & 0xFFFFFFFF, 0, int(1000 + thr * 1000), 0, 0, 0, 0, 0, 0, 0)
        m.recv_msg()  # lets a tcpin: server accept clients (e.g. to imitate Mission Planner's TCP mirror)
        time.sleep(1.0 / a.hz)


if __name__ == "__main__":
    main()
