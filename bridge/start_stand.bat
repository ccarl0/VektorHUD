@echo off
rem Starts the bridge on the thrust stand's COM port and forwards MAVLink to Mission Planner (UDP 14550).
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (echo Run setup.bat first. & pause & exit /b 1)
echo Serial ports on this PC:
.venv\Scripts\python.exe vektorhud_bridge.py --list-ports
echo.
echo Make sure Mission Planner is NOT connected to the COM port (connect it to UDP 14550 instead).
set /p PORT=Stand COM port (e.g. COM5): 
.venv\Scripts\python.exe vektorhud_bridge.py --port %PORT%
pause
