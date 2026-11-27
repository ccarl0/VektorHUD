@echo off
rem Starts the bridge with simulated thrust stand data (no hardware needed).
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (echo Run setup.bat first. & pause & exit /b 1)
.venv\Scripts\python.exe vektorhud_bridge.py --sim
pause
