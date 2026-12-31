# Обновление папки расширения с GitHub: сверяет версию и при различии обновляет.
# Запускается заданием раз в 10 минут или кнопкой на рабочем столе.
param(
  [string]$Dst  = 'C:\fogplay\extension',
  [string]$Repo = 'Vladeg/fogplay-tariff'
)
$ErrorActionPreference = 'Stop'
try {
  $remote = (Invoke-RestMethod "https://raw.githubusercontent.com/$Repo/main/extension/manifest.json").version
} catch {
  Write-Host 'GitHub недоступен — обновление в следующий раз'
  exit 0
}
$local = (Get-Content (Join-Path $Dst 'manifest.json') -Raw | ConvertFrom-Json).version
if ([string]$remote -eq [string]$local) {
  Write-Host ('Версия ' + $local + ' — уже актуальная')
  exit 0
}
try {
  $zip = Join-Path $env:TEMP 'fogplay-sync.zip'
  Invoke-WebRequest "https://github.com/$Repo/archive/refs/heads/main.zip" -OutFile $zip
  $tmp = Join-Path $env:TEMP 'fogplay-sync'
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
  Expand-Archive $zip -DestinationPath $tmp -Force
  Copy-Item (Join-Path $tmp "fogplay-tariff-main\extension\*") $Dst -Recurse -Force
  Remove-Item $tmp -Recurse -Force
  Remove-Item $zip -Force
  Write-Host ('Обновлено: ' + $local + ' -> ' + $remote + '. Плагин перезагрузится сам в течение пары минут.')
} catch {
  Write-Host ('Ошибка обновления: ' + $_.Exception.Message)
  exit 1
}