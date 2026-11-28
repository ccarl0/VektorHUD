# VektorHUD

Mixed-reality HUD for a motor thrust stand on **Meta Quest 3**. You look at the real stand through passthrough and see:

- a **thrust vector arrow** anchored on the motor hub (length = thrust, colour = load, red = warning),
- a **torque arc** around the thrust axis,
- floating panels with **thrust, torque, RPM, current (hall + ESC), voltage (sensor + ESC), power, g/W, motor efficiency, ESC temperature**,
- **scrolling graphs** of the last 20 s,
- configurable **warnings** (e.g. over-current, ESC over-temperature),
- **recording** to CSV on the PC, and replay.

The app is **view-only**: it never sends anything to the motor or ESC.

```
 Thrust stand ──USB serial (MAVLink)──► PC: vektorhud_bridge.py ──UDP 14550──► Mission Planner (still works)
                                              │
                                              └──Wi-Fi, HTTPS + WebSocket──► Quest 3 browser (WebXR app)
```

Only one program can open a COM port, so the **bridge** opens it and forwards the raw MAVLink to Mission Planner over UDP. The bridge also hosts the web app, so there's nothing to install on the Quest.

---

## 1. Start (Windows 11 PC)

1. Install **Python 3.10 or newer** from <https://www.python.org/downloads/>. In the installer, tick **"Add python.exe to PATH"**.
2. Download this repository (green **Code** button → *Download ZIP*, then unzip) or `git clone` it.
3. Double-click **`VektorHUD.bat`**. The first time it installs what it needs. Then it shows a menu (Mission Planner mirror, COM port, simulator, replay, sniff). Next time just press **Enter** to repeat the last choice.
4. Scan the **QR code** it prints with the Quest (or type the `https://…:8443` address). The desktop preview opens on the PC by itself.

**Firewall:** VektorHUD asks for administrator rights so it can let the Quest in. It opens TCP 8080/8443 **only while it runs**, only to your **local network** and only for VektorHUD's Python, and puts the firewall back **exactly as it was** when you stop it (Ctrl+C, closing the window, or, after a crash, on the next start). Nothing is reachable from the internet: the rule refuses non-local addresses, your router blocks inbound traffic, and the bridge itself refuses any non-local device. Say No to the admin prompt and the firewall is left untouched (desktop preview still works).

The separate `bridge\*.bat` files below still work if you prefer them; `allow_firewall.bat` adds a **permanent** rule instead.

## 2. Try it without hardware

1. Double-click **`bridge\start_sim.bat`**. The window prints something like:
   ```
   Desktop preview : http://localhost:8080
   Quest 3 browser : https://192.168.1.42:8443
   ```
   The first time, Windows Firewall asks for permission: tick **both Private and Public** and allow it. Or simply run `bridge\allow_firewall.bat` once.
2. On the PC, open <http://localhost:8080> to see a desktop preview. Drag to orbit, and click the 3D buttons.
3. On the **Quest 3** (same Wi-Fi as the PC), open the browser and go to the `https://…:8443` address.
   You'll get a certificate warning, because the bridge uses a self-signed certificate. Choose **Advanced → Proceed**. This is needed only once.
4. Press **Enter AR** and follow the two placement steps:
   1. **Place the stand**: touch the tip of the right controller to the motor hub, point it in the **thrust direction** (the way the stand is pushed, i.e. opposite to the airflow), and pull the trigger. If you hold the controller within 10° of horizontal or vertical, the axis snaps to it.
   2. **Place the panels**: hold the controller where you want the dashboard and pull the trigger. The panels turn to face you.

   The position is saved as a Quest **spatial anchor**, so next time the HUD reappears on the stand by itself. Use **Place stand** / **Move panels** to redo either step.

## 3. Connect the real stand

There are two ways. Pick one.

### Option A: read from Mission Planner (easiest, nothing changes in your setup)

Mission Planner stays connected to the stand's COM port and re-sends everything through its **MAVLink Mirror**.

1. In Mission Planner, connect to the stand as usual.
2. Press **Ctrl+F**, click **MAVLink Mirror**, choose **TCP Host - 14550**, leave **Write access unticked** (VektorHUD only reads), and click **Connect**.
3. Double-click **`bridge\start_from_missionplanner.bat`**.
4. Open the Quest address as in step 2.

You can start the bridge and the mirror in either order. If Mission Planner or the mirror is closed, the bridge waits and reconnects by itself.
If your Mission Planner only offers **UDP Client**, enter host `127.0.0.1` and port `14551`, then run `.venv\Scripts\python.exe vektorhud_bridge.py --udp 14551` instead.

### Option B: the bridge owns the COM port

1. In Mission Planner, **disconnect** from the stand's COM port.
2. Double-click **`bridge\start_stand.bat`**, then type the COM port (the list of ports is printed for you).
   The serial baud rate is `serial_baud` in `bridge\config.json` (default 115200).
3. In Mission Planner, pick **UDP** in the connection drop-down (top right), click **Connect**, and use port **14550**. Mission Planner now works through the bridge, as before.
4. Open the Quest address as in step 2.

### Tell the bridge where your values are (`bridge\config.json`)

I don't know exactly which MAVLink messages your stand firmware uses for each value, so check this once:

1. Double-click **`bridge\sniff.bat`** and enter the COM port, or `MP` if you use Option A (with the mirror running). Every second it prints all message types and fields it receives, for example:
   ```
   ESC_TELEMETRY_1_TO_4   temperature=[37,0,0,0], voltage=[2488,0,0,0], current=[80,0,0,0], rpm=[2723,0,0,0] ...
   NAMED_VALUE_FLOAT name='THRUST'   time_boot_ms=2047, name=THRUST, value=107.2
   ```
2. Edit the `channels` section of `config.json` to match. Each channel is:
   ```json
   "thrust_g": { "msg": "NAMED_VALUE_FLOAT", "name": "THRUST", "field": "value", "scale": 1.0 }
   ```
   | key        | meaning |
   |------------|---------|
   | `msg`      | MAVLink message type, as printed by sniff |
   | `field`    | field inside the message |
   | `index`    | for array fields (e.g. ESC telemetry), which element: `0` = ESC 1 |
   | `name`     | only for `NAMED_VALUE_FLOAT/INT`: the value name |
   | `scale`, `offset` | `shown = raw × scale + offset` (e.g. centi-amps → amps: `scale 0.01`) |
   | `invalid`  | raw value meaning "not available" (e.g. `-1`, `65535`), which is ignored |
   | `sysid`, `compid` | optional filter if several devices send the same message |

   Channel names and the units the app expects:

   | channel | unit | | channel | unit |
   |---|---|---|---|---|
   | `thrust_g` | grams | | `esc_current_a` | A |
   | `torque_nm` | N·m | | `voltage_v` (sensor) | V |
   | `rpm` | rpm | | `esc_voltage_v` | V |
   | `current_a` (hall) | A | | `esc_temp_c` | °C |
   | `throttle_pct` | % | | `fx_g`, `fy_g`, `fz_g` | grams (3D mode) |
   | | | | `gimbal_pitch_deg`, `gimbal_yaw_deg` | degrees (TVC mode) |

   Set a channel to `null` if you don't have it. Power, g/W, mechanical power (torque × ω) and motor efficiency are computed automatically.
3. Restart the bridge.

The defaults assume `NAMED_VALUE_FLOAT` "THRUST"/"TORQUE", hall current in `BATTERY_STATUS`, voltage in `SYS_STATUS`, ESC data in `ESC_TELEMETRY_1_TO_4`, and throttle from `SERVO_OUTPUT_RAW.servo1_raw`. **If your firmware sends something else, just paste the sniff output to me and I'll write the mapping.**

`bridge/tools/fake_stand_mavlink.py` sends exactly that default set, so you can use it as a reference for the firmware, or to test (`python vektorhud_bridge.py --udp 14551` + `python tools/fake_stand_mavlink.py`).

## 4. In the headset

| Button | What it does |
|---|---|
| **Vector: AXIAL / 3D / TVC** | AXIAL = single-axis thrust. 3D = force vector from `fx/fy/fz` (falls back to thrust on the axis). TVC = thrust magnitude rotated by `gimbal_pitch/yaw`. |
| **Thrust: g / N / kgf** | display unit |
| **● Record** | starts/stops a CSV recording **on the PC** (`bridge\recordings\`) |
| **Reset scale** | the arrow auto-scales to the largest thrust seen; this resets it |
| **Place stand / Move panels** | redo the placement steps |
| **Flip axis** | reverse the thrust axis if the arrow points the wrong way |

Point with the controller ray (or hand pinch) and pull the trigger to press a button.

Status badge: **LIVE** (stand data), **SIMULATOR**, **REPLAY**, **NO STAND DATA** (bridge running but nothing on the serial port), **BRIDGE OFFLINE** (Quest can't reach the PC).

### Warnings and arrow scale

In `config.json`:

```json
"warnings": { "current_a": { "max": 60 }, "esc_temp_c": { "max": 85 }, "voltage_v": { "min": 13.0 } },
"arrow": { "thrust_full_scale_g": "auto", "torque_full_scale_nm": "auto", "max_length_m": 0.4 }
```

Replace `"auto"` with a number (e.g. `2000`) for a fixed arrow scale, so arrow length means the same thing between sessions.

### Fixed-wing: pitch speed and cruise point

Fill in `airframe` in `config.json` and a **flight panel** appears under the readouts:

```json
"airframe": { "prop_pitch_in": 6, "weight_g": 1500, "lift_to_drag": 8,
              "cruise_speed_kmh": 60, "stall_speed_kmh": 30, "zero_thrust_speed_factor": 1.0 }
```

- **Pitch speed** = RPM × pitch, live, with ratios to stall speed (green ≥ 2.5×) and cruise speed (green ≥ 1.3×).
- **At cruise**: the thrust the plane needs (weight ÷ L/D) vs the estimated thrust the prop would give at cruise speed at the current RPM. Static thrust is converted with a simple model: thrust falls linearly to zero at `zero_thrust_speed_factor` × pitch speed. 1.0 is conservative; real props usually reach 1.1–1.3.
- **Cruise point**: sweep the throttle slowly and the bridge finds the lowest RPM that covers the cruise thrust, and shows the throttle, power, current and in-flight g/W there. It resets when you start a recording.

These are static-stand **estimates**, not wind-tunnel measurements.

### Recording and replay

CSV columns: `t_s, wallclock`, then every channel. To replay a run in the headset:

```
.venv\Scripts\python.exe vektorhud_bridge.py --replay recordings\vektorhud_20261127_120000.csv
```

## Troubleshooting

- **The Quest can't reach the PC** (page doesn't load, or "BRIDGE OFFLINE"):
  1. Double-click **`bridge\allow_firewall.bat`** and accept the admin prompt. It opens the bridge ports to your local network only, and offers to disable firewall rules that block Python (Windows creates those silently if the firewall pop-up was dismissed). Restart the bridge afterwards. When the bridge starts, it checks for these problems and prints a warning if it finds any.
  2. On the Quest, open the **Connection test** address the bridge prints (`http://<pc-ip>:8080/ping`), typed exactly, including `http://` and the port. If it says `VektorHUD bridge OK`, the network is fine; continue with the `https://…:8443` address.
  3. Watch the bridge window. Each new device that reaches the PC is logged (`Device 192.168.x.x reached the bridge`). If nothing appears when the Quest tries, the traffic never arrives. That means a wrong IP (try the other addresses listed: WSL/VPN/Hyper-V adapters add extra ones), the Quest and PC aren't on the same network, or the router isolates devices (guest Wi-Fi, office/university networks). As a test, put both on a phone hotspot.
  4. Wi-Fi independent fallback: USB cable + `adb reverse tcp:8080 tcp:8080`, then `http://localhost:8080` on the Quest (needs developer mode).
- **"AR not available" on the Quest**: you opened the `http://` address. WebXR needs `https://…:8443`.
  Alternative if certificates are a problem: enable developer mode, connect the Quest by USB, run `adb reverse tcp:8080 tcp:8080`, and open `http://localhost:8080` on the Quest.
- **"NO STAND DATA"**: with Option A, check that Mission Planner is connected and the MAVLink Mirror is running (TCP Host - 14550). With Option B, the COM port or baud rate is wrong, or Mission Planner still holds the port. Run `sniff.bat` to check that MAVLink arrives.
- **A value shows "—"**: its mapping in `config.json` doesn't match what the stand sends (see sniff).
- **The HUD doesn't come back on the stand**: the Quest sometimes can't relocalize a saved anchor (lighting changed, Space Setup redone). Press **Place stand**.

## Project layout

```
bridge/vektorhud_bridge.py   PC bridge: MAVLink in → WebSocket out, HTTPS host, recorder, simulator, replay
bridge/config.json           MAVLink → channel mapping, warnings, ports
bridge/tools/                fake stand MAVLink sender (testing / firmware reference)
web/index.html               WebXR app entry (three.js, no build step)
web/js/main.js               renderer, XR session, controllers, placement, anchors
web/js/rig.js                thrust arrow, torque arc, tip label
web/js/hud.js                readouts, graphs, control buttons
web/js/data.js               WebSocket client + history buffers
web/vendor/                  three.js r170 (MIT), vendored so it works offline
```
