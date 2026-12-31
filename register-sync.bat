@echo off
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest 'https://raw.githubusercontent.com/Vladeg/fogplay-tariff/main/setup.ps1' -OutFile '%TEMP%\fpt-setup.ps1'; & '%TEMP%\fpt-setup.ps1'"
pause