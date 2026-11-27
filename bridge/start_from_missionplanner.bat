@echo off
rem Reads the stand data from Mission Planner's MAVLink Mirror. Mission Planner keeps the COM port.
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (echo Run setup.bat first. & pause & exit /b 1)
echo In Mission Planner:
echo   1. Connect to the stand as usual (COM port).
echo   2. Press Ctrl+F, click "MAVLink Mirror", choose "TCP Host - 14550", leave "Write access" unticked, click Connect.
echo.
.venv\Scripts\python.exe vektorhud_bridge.py --mp
pause
