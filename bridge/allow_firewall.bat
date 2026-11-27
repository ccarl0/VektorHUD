@echo off
rem Opens Windows Firewall for the VektorHUD bridge (asks for administrator rights).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0allow_firewall.ps1"
