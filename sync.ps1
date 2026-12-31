# Автообновление распакованного расширения: сверяет версию на GitHub с локальной,
# при различии скачивает архив и обновляет папку расширения. Плагин сам заметит
# новую версию на диске и перезагрузится (механизм 4.9.12).
param(
  [string]$Dst  = 'C:\fogplay\extension',
  [string]$Repo = 'Vladeg/fogplay-tariff'
)
$ErrorActionPreference = 'Stop'
try {
  $remote = (Invoke-RestMethod "https://raw.githubusercontent.com/$Repo/main/extension/manifest.json").version
} catch { exit 0 }   # GitHub недоступен — ждём следующего запуска
$local = (Get-Content (Join-Path $Dst 'manifest.json') -Raw | ConvertFrom-Json).version
if ([string]$remote -eq [string]$local) { exit 0 }
$zip = Join-Path $env:TEMP 'fogplay-sync.zip'
Invoke-WebRequest "https://github.com/$Repo/archive/refs/heads/main.zip" -OutFile $zip
$tmp = Join-Path $env:TEMP 'fogplay-sync'
if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
Expand-Archive $zip -DestinationPath $tmp -Force
Copy-Item (Join-Path $tmp "fogplay-tariff-main\extension\*") $Dst -Recurse -Force
Remove-Item $tmp -Recurse -Force
Remove-Item $zip -Force