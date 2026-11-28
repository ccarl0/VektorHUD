"""VektorHUD launcher: one menu to start the bridge.

- remembers the last choice (Enter = same as last time)
- prints the Quest address as a QR code
- Windows: opens the firewall ONLY while the bridge runs, and restores it exactly as it was
  when the bridge stops (Ctrl+C, window closed with X, or crash -> restored on next start)
"""
import atexit
import ctypes
import json
import os
import pathlib
import subprocess
import sys
import threading
import time
import webbrowser

ROOT = pathlib.Path(__file__).resolve().parent
PY = sys.executable
BRIDGE = ROOT / "vektorhud_bridge.py"
LAST_FILE = ROOT / "launcher_last.json"
FW_STATE = ROOT / "firewall_restore.json"   # exists only while our firewall changes are active
RULE = "VektorHUD bridge (temporary)"
WINDOWS = os.name == "nt"

sys.path.insert(0, str(ROOT))
import vektorhud_bridge as vb  # noqa: E402


# --------------------------------------------------------------------------- firewall (Windows)

def is_admin():
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except Exception:
        return False


def relaunch_as_admin():
    """Starts this script again elevated. Returns True if the elevated copy was started."""
    args = " ".join(f'"{a}"' for a in [str(pathlib.Path(__file__).resolve())] + sys.argv[1:] + ["--elevated"])
    rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", PY, args, str(ROOT), 1)
    return rc > 32


def ps(script):
    r = subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
                       capture_output=True, text=True)
    return r.stdout.strip()


def ps_str(s):
    return "'" + str(s).replace("'", "''") + "'"


def firewall_restore():
    """Undo exactly what firewall_open() did. Safe to call several times."""
    if not FW_STATE.exists():
        return
    try:
        st = json.loads(FW_STATE.read_text())
    except Exception:
        st = {}
    names = st.get("disabled_block_rules", [])
    script = f"Remove-NetFirewallRule -DisplayName {ps_str(RULE)} -ErrorAction SilentlyContinue;"
    if names:
        script += ("@(" + ",".join(ps_str(n) for n in names) + ") | "
                   "ForEach-Object { Enable-NetFirewallRule -Name $_ -ErrorAction SilentlyContinue };")
    ps(script)
    FW_STATE.unlink(missing_ok=True)
    print("Firewall restored to how it was before VektorHUD started.")


def firewall_open(cfg):
    ports = f"{int(cfg['http_port'])},{int(cfg['https_port'])}"
    programs = {PY, getattr(sys, "_base_executable", PY)}  # venv python.exe hands off to the base python.exe
    # Python block rules (created when the Windows firewall pop-up is dismissed) win over allow rules,
    # so they are switched off while the bridge runs and switched back on afterwards.
    found = ps("Get-NetFirewallApplicationFilter | Where-Object { $_.Program -like '*python*' } | "
               "Get-NetFirewallRule | Where-Object { $_.Direction -eq 'Inbound' -and $_.Action -eq 'Block' "
               "-and $_.Enabled -eq 'True' } | ForEach-Object { $_.Name }")
    names = [n for n in found.splitlines() if n.strip()]
    # Write the restore file BEFORE changing anything, so a crash can always be undone.
    FW_STATE.write_text(json.dumps({"disabled_block_rules": names}, indent=1))
    script = ""
    for n in names:
        script += f"Disable-NetFirewallRule -Name {ps_str(n)};"
    for p in programs:
        script += (f"New-NetFirewallRule -DisplayName {ps_str(RULE)} -Direction Inbound -Action Allow "
                   f"-Protocol TCP -LocalPort {ports} -RemoteAddress LocalSubnet -Program {ps_str(p)} "
                   f"-Profile Any | Out-Null;")
    ps(script)
    print(f"Firewall opened for this session: TCP {ports}, local network only, VektorHUD's Python only"
          + (f" ({len(names)} Python block rule(s) paused)" if names else "") + ".")
    if ps("Get-NetFirewallRule -DisplayName 'VektorHUD bridge' -ErrorAction SilentlyContinue | Select -First 1 | "
          "ForEach-Object { 'yes' }") == "yes":
        print("Note: an older PERMANENT rule 'VektorHUD bridge' (from allow_firewall.bat) is still installed.")
        if input("      Remove it for good? (y/n) ").strip().lower() == "y":
            ps("Remove-NetFirewallRule -DisplayName 'VektorHUD bridge'")
            print("      Removed.")


def install_close_handler():
    """Restore the firewall also when the console window is closed with X / logoff / shutdown."""
    handler_type = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_uint)

    def handler(event):
        if event == 0:          # Ctrl+C: let the bridge stop; we restore after it exits
            return True
        firewall_restore()      # close / logoff / shutdown: ~5 s to clean up
        return False

    install_close_handler.ref = handler_type(handler)  # keep a reference alive
    ctypes.windll.kernel32.SetConsoleCtrlHandler(install_close_handler.ref, True)


# --------------------------------------------------------------------------- menu

def load_last():
    try:
        return json.loads(LAST_FILE.read_text())
    except Exception:
        return None


def describe(choice):
    return {"mp": "Mission Planner mirror", "sim": "Simulator", "port": f"Stand on {choice.get('port')}",
            "replay": f"Replay {pathlib.Path(choice.get('csv', '')).name}"}.get(choice["mode"], "?")


def pick_port():
    try:
        from serial.tools import list_ports
        ports = list(list_ports.comports())
    except ImportError:
        ports = []
    if not ports:
        return input("No serial ports found. Type the port (e.g. COM5): ").strip() or None
    for i, p in enumerate(ports, 1):
        print(f"   [{i}] {p.device:<8} {p.description}")
    a = input("Port number (or type a name): ").strip()
    if a.isdigit() and 1 <= int(a) <= len(ports):
        return ports[int(a) - 1].device
    return a or None


def pick_recording():
    recs = sorted(vb.REC_DIR.glob("*.csv"), reverse=True)[:9] if vb.REC_DIR.exists() else []
    if not recs:
        print("No recordings yet (press Record in the headset first).")
        return None
    for i, r in enumerate(recs, 1):
        print(f"   [{i}] {r.name}")
    a = input("Recording number: ").strip()
    return str(recs[int(a) - 1]) if a.isdigit() and 1 <= int(a) <= len(recs) else None


def menu():
    last = load_last()
    print()
    print("  VektorHUD")
    print("  ---------")
    print("  [1] Mission Planner mirror   (Mission Planner keeps the COM port)")
    print("  [2] Stand on COM port        (Mission Planner connects to UDP 14550)")
    print("  [3] Simulator                (no hardware)")
    print("  [4] Replay a recording")
    print("  [5] Sniff MAVLink            (to fill in config.json)")
    print("  [q] Quit")
    if last:
        print(f"\n  Enter = same as last time: {describe(last)}")
    while True:
        a = input("\n  Choice: ").strip().lower()
        if a == "" and last:
            return last
        if a == "q":
            return None
        if a == "1":
            return {"mode": "mp"}
        if a == "2":
            port = pick_port()
            if port:
                return {"mode": "port", "port": port}
        if a == "3":
            return {"mode": "sim"}
        if a == "4":
            csv = pick_recording()
            if csv:
                return {"mode": "replay", "csv": csv}
        if a == "5":
            src = input("COM port, or MP for Mission Planner: ").strip()
            if src:
                return {"mode": "sniff", "src": src}


def bridge_args(c):
    m = c["mode"]
    if m == "mp":
        return ["--mp"]
    if m == "port":
        return ["--port", c["port"]]
    if m == "sim":
        return ["--sim"]
    if m == "replay":
        return ["--replay", c["csv"]]
    if m == "sniff":
        return ["--mp", "--sniff"] if c["src"].lower() == "mp" else ["--port", c["src"], "--sniff"]


def show_qr(url):
    try:
        import qrcode
        q = qrcode.QRCode(border=1)
        q.add_data(url)
        q.print_ascii(invert=True)
    except Exception:
        pass
    print(f"\n   Scan with the Quest, or type:  {url}\n")


# --------------------------------------------------------------------------- main

def main():
    if WINDOWS and not is_admin() and "--elevated" not in sys.argv:
        print("VektorHUD asks for administrator rights to open the firewall while it runs")
        print("(it is restored when you close VektorHUD).")
        if relaunch_as_admin():
            return
        print("\nNo admin rights: the firewall is left untouched. The desktop preview works,")
        print("but the Quest may not be able to connect.")
    if WINDOWS and is_admin():
        install_close_handler()
        atexit.register(firewall_restore)
        if FW_STATE.exists():
            print("The previous session did not close cleanly. Restoring the firewall first...")
            firewall_restore()

    if not BRIDGE.exists():
        sys.exit(f"Missing {BRIDGE}")
    cfg = vb.load_config(ROOT / "config.json")

    while True:
        choice = menu()
        if choice is None:
            return
        if choice["mode"] != "sniff":
            LAST_FILE.write_text(json.dumps(choice))
            if WINDOWS and is_admin():
                firewall_open(cfg)
            primary, others = vb.local_ips()
            ip = primary or (others[0] if others else None)
            if ip:
                show_qr(f"https://{ip}:{cfg['https_port']}")
            threading.Thread(target=lambda: (time.sleep(2.5),
                                             webbrowser.open(f"http://localhost:{cfg['http_port']}")),
                             daemon=True).start()
        try:
            subprocess.run([PY, str(BRIDGE)] + bridge_args(choice), cwd=str(ROOT))
        except KeyboardInterrupt:
            pass
        if WINDOWS and is_admin():
            firewall_restore()
        input("\nBridge stopped. Press Enter for the menu...")


if __name__ == "__main__":
    try:
        main()
    finally:
        if WINDOWS and is_admin():
            firewall_restore()
