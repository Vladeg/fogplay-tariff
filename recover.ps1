# Возврат данных плагина (план, настройки, ntfy) из старого хранилища в новое.
# Закрой Chrome, запусти этот файл один раз, открой Chrome.
$ErrorActionPreference = 'Stop'
$p = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data\Default\Local Extension Settings'
$new = Join-Path $p 'lhjpebgemijlmbdhpbcjfkfolahogkjn'
$old = Get-ChildItem $p -Directory | Where-Object {
  Get-ChildItem $_.FullName -Recurse -File -ErrorAction SilentlyContinue |
    Where-Object { Select-String -Path $_.FullName -Pattern 'fogplay_plans' -List -Quiet }
} | Select-Object -First 1
if (-not $old) { Write-Host 'Старое хранилище не найдено — напиши путь старой папки расширения'; exit 1 }
if (Test-Path $new) { Get-ChildItem $new -Recurse -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }
New-Item -ItemType Directory -Path $new -Force | Out-Null
Copy-Item (Join-Path $old.FullName '*') $new -Recurse -Force
Write-Host ('Данные возвращены из ' + $old.Name + ' — открывай Chrome, план на месте')