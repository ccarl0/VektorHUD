@echo off
rem VektorHUD: double-click to start. Sets itself up the first time.
cd /d "%~dp0bridge"
if not exist .venv\Scripts\python.exe (
  echo First start: setting up Python environment...
  where py >nul 2>nul && py -3 -m venv .venv
  if not exist .venv\Scripts\python.exe python -m venv .venv
  if not exist .venv\Scripts\python.exe (
    echo Could not create the Python environment. Install Python 3.10+ from https://www.python.org/downloads/
    echo and tick "Add python.exe to PATH", then run this again.
    pause
    exit /b 1
  )
  .venv\Scripts\python.exe -m pip install --upgrade pip
  .venv\Scripts\python.exe -m pip install -r requirements.txt
)
.venv\Scripts\python.exe -c "import qrcode" 2>nul || .venv\Scripts\python.exe -m pip install -q -r requirements.txt
.venv\Scripts\python.exe launcher.py
