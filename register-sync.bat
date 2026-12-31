@echo off
rem одноразовая регистрация задания автообновления: раз в 10 минут
schtasks /Create /TN "FogPlay sync" /TR "powershell -NoProfile -ExecutionPolicy Bypass -File C:\fogplay\sync.ps1" /SC MINUTE /MO 10 /F
echo Задание FogPlay sync зарегистрировано.
pause