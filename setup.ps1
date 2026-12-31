# Однократная установка плагина: папка C:\fogplay, автообновление раз в 10 минут,
# кнопка «FogPlay — обновить с GitHub» на рабочем столе. Запускается из register-sync.bat.
$ErrorActionPreference = 'Stop'
$fog = 'C:\fogplay'
if (-not (Test-Path $fog)) { New-Item -ItemType Directory -Path $fog -Force | Out-Null }
if (-not (Test-Path (Join-Path $fog 'sync.ps1'))) {
  Invoke-WebRequest 'https://raw.githubusercontent.com/Vladeg/fogplay-tariff/main/sync.ps1' -OutFile (Join-Path $fog 'sync.ps1')
}
if (-not (Test-Path (Join-Path $fog 'extension\manifest.json'))) {
  $zip = Join-Path $env:TEMP 'fpt.zip'
  Invoke-WebRequest 'https://github.com/Vladeg/fogplay-tariff/archive/refs/heads/main.zip' -OutFile $zip
  Expand-Archive $zip -DestinationPath (Join-Path $env:TEMP 'fpt') -Force
  Copy-Item (Join-Path $env:TEMP 'fpt\fogplay-tariff-main\extension') (Join-Path $fog 'extension') -Recurse -Force
}
schtasks /Create /TN 'FogPlay sync' /TR "powershell -NoProfile -ExecutionPolicy Bypass -File $fog\sync.ps1" /SC MINUTE /MO 10 /F
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut((Join-Path $env:USERPROFILE 'Desktop\FogPlay - обновить с GitHub.lnk'))
$sc.TargetPath = $env:ComSpec
$sc.Arguments = '/k powershell -NoProfile -ExecutionPolicy Bypass -File ' + (Join-Path $fog 'sync.ps1')
$sc.Save()
Write-Host 'Готово: папка плагина C:\fogplay, автообновление раз в 10 минут, кнопка на рабочем столе.'
Write-Host 'Если карточки плагина ещё нет: chrome://extensions -> Загрузить распакованное расширение -> C:\fogplay\extension'