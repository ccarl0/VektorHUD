@echo off
rem Prints every MAVLink message type and field the stand sends, to fill in config.json.
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (echo Run setup.bat first. & pause & exit /b 1)
echo Serial ports on this PC:
.venv\Scripts\python.exe vektorhud_bridge.py --list-ports
echo.
echo Type the stand's COM port (e.g. COM5), or MP to read through Mission Planner's MAVLink Mirror.
set /p PORT=Source: 
if /i "%PORT%"=="MP" (
  .venv\Scripts\python.exe vektorhud_bridge.py --mp --sniff
) else (
  .venv\Scripts\python.exe vektorhud_bridge.py --port %PORT% --sniff
)
pause
