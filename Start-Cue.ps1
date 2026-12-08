$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = Join-Path $RootDir 'app'
$VenvPy = Join-Path $RootDir '.venv\Scripts\python.exe'
$CsDir = Join-Path $RootDir 'cheatsheets'
$ElectronBin = Join-Path $AppDir 'node_modules\electron\dist\electron.exe'

# Load .env safely (preserves quotes, spaces, %, &, special chars)
$EnvFile = Join-Path $RootDir '.env'
if (Test-Path -LiteralPath $EnvFile) {
  foreach ($raw in Get-Content -LiteralPath $EnvFile -Encoding UTF8) {
    $line = $raw.Trim()
    if (-not $line -or $line.StartsWith('#')) { continue }
    $idx = $line.IndexOf('=')
    if ($idx -le 0) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
      if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
    }
    if ($k) { [Environment]::SetEnvironmentVariable($k, $v, 'Process') }
  }
}

if (-not (Test-Path -LiteralPath $ElectronBin)) {
  Write-Host 'Ошибка: Electron не установлен. Сначала запусти: setup-win.bat' -ForegroundColor Red
  exit 1
}
if (-not (Test-Path -LiteralPath $VenvPy)) {
  Write-Host "Ошибка: Python-окружение не найдено ($VenvPy). Сначала запусти: setup-win.bat" -ForegroundColor Red
  exit 1
}

New-Item -ItemType Directory -Force -Path $CsDir | Out-Null
Remove-Item Env:CUE_CHEATSHEET, Env:CUE_PROFILE -ErrorAction SilentlyContinue

function Save-LaunchContext([string]$RawText) {
  if (-not $RawText -or -not $RawText.Trim()) { return $false }
  $OutFile = Join-Path $CsDir '_launch.md'
  [IO.File]::WriteAllText($OutFile, $RawText.Trim() + "`n", (New-Object System.Text.UTF8Encoding($false)))
  $env:CUE_CHEATSHEET = $OutFile
  return $true
}

$arg1 = if ($args.Count -gt 0) { [string]$args[0] } else { '' }
if ($arg1) {
  switch ($arg1.ToLowerInvariant()) {
    '--empty' { Write-Host '→ Запуск в общем режиме (без шпаргалки).' }
    '--none' { Write-Host '→ Запуск в общем режиме (без шпаргалки).' }
    '--clipboard' {
      $clip = Get-Clipboard -Raw -ErrorAction SilentlyContinue
      if (Save-LaunchContext $clip) { Write-Host '→ Загружен текст из буфера обмена.' }
      else { Write-Host '→ Буфер обмена пуст, запускаю без шпаргалки.' }
    }
    '--paste' {
      $clip = Get-Clipboard -Raw -ErrorAction SilentlyContinue
      if (Save-LaunchContext $clip) { Write-Host '→ Загружен текст из буфера обмена.' }
      else { Write-Host '→ Буфер обмена пуст, запускаю без шпаргалки.' }
    }
    default {
      $candRel = Join-Path $CsDir $arg1
      if (Test-Path -LiteralPath $arg1 -PathType Leaf) {
        $env:CUE_CHEATSHEET = (Resolve-Path -LiteralPath $arg1).Path
        Write-Host "→ Выбрана шпаргалка: $env:CUE_CHEATSHEET"
      } elseif (Test-Path -LiteralPath $candRel -PathType Leaf) {
        $env:CUE_CHEATSHEET = (Resolve-Path -LiteralPath $candRel).Path
        Write-Host "→ Выбрана шпаргалка: $arg1"
      } else {
        Write-Host "Файл не найден: $arg1" -ForegroundColor Red
        exit 1
      }
    }
  }
} else {
  $Files = @(Get-ChildItem -LiteralPath $CsDir -File -ErrorAction SilentlyContinue |
    Where-Object { ($_.Extension -in '.md', '.txt') -and ($_.Name -ne 'README.md') -and (-not $_.Name.StartsWith('_')) } |
    Sort-Object Name)

  Write-Host ''
  Write-Host '=== Cue Windows (GigaAM v4 CUDA + Gemini 3.5 Flash-Lite) ===' -ForegroundColor Cyan
  Write-Host 'Контекст / шпаргалка перед запуском:'
  Write-Host '  [Enter] Без шпаргалки (общий режим)'
  Write-Host '  [v]     Вставить текст из буфера обмена'
  Write-Host '  [m]     Ввести текст вручную (завершить пустой строкой после текста + Ctrl+Z -> Enter)'
  for ($i = 0; $i -lt $Files.Count; $i++) {
    Write-Host ("  [{0}]     Файл: {1}" -f ($i + 1), $Files[$i].Name)
  }
  Write-Host '  Или перетащи файл .md/.txt в это окно и нажми Enter.'
  Write-Host ''

  $Choice = Read-Host 'Выбор'
  $Choice = if ($Choice) { $Choice.Trim().Trim('"', "'") } else { '' }

  if (-not $Choice) {
    Write-Host '→ Запуск в общем режиме (без шпаргалки).'
  } elseif ($Choice -ieq 'v') {
    $clip = Get-Clipboard -Raw -ErrorAction SilentlyContinue
    if (Save-LaunchContext $clip) { Write-Host '→ Загружен текст из буфера обмена.' }
    else { Write-Host '→ Буфер обмена пуст, запускаю без шпаргалки.' }
  } elseif ($Choice -ieq 'm') {
    Write-Host 'Вставь текст (в конце на новой строке нажми Ctrl+Z и Enter):'
    $lines = @()
    while (($ln = [Console]::In.ReadLine()) -ne $null) { $lines += $ln }
    if (Save-LaunchContext ($lines -join "`n")) { Write-Host '→ Текст сохранён в контекст.' }
    else { Write-Host '→ Текст пуст, запускаю без шпаргалки.' }
  } elseif ($Choice -match '^\d+$' -and [int]$Choice -ge 1 -and [int]$Choice -le $Files.Count) {
    $picked = $Files[[int]$Choice - 1]
    $env:CUE_CHEATSHEET = $picked.FullName
    Write-Host "→ Выбрана шпаргалка: $($picked.Name)"
  } else {
    $candRel = Join-Path $CsDir $Choice
    if (Test-Path -LiteralPath $Choice -PathType Leaf) {
      $env:CUE_CHEATSHEET = (Resolve-Path -LiteralPath $Choice).Path
      Write-Host "→ Выбрана шпаргалка: $Choice"
    } elseif (Test-Path -LiteralPath $candRel -PathType Leaf) {
      $env:CUE_CHEATSHEET = (Resolve-Path -LiteralPath $candRel).Path
      Write-Host "→ Выбрана шпаргалка: $Choice"
    } else {
      Write-Host "Файл/пункт не найден ($Choice) — запускаю без шпаргалки."
    }
  }
}

Write-Host 'Останавливаю предыдущие копии Cue...'
Get-CimInstance Win32_Process -Filter "Name='electron.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -eq $ElectronBin } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$env:CUE_PYTHON = $VenvPy
if (-not $env:GEMINI_MODEL) { $env:GEMINI_MODEL = 'gemini-3.5-flash-lite' }

if ($env:CUE_DRY_RUN_PROBE -eq '1') {
  Write-Host "PROBE_OK KEY=$($env:GEMINI_API_KEY) MODEL=$($env:GEMINI_MODEL) PY=$($env:CUE_PYTHON) CS=$($env:CUE_CHEATSHEET)"
  exit 0
}

Write-Host 'Запускаю Cue (GigaAM v4 CUDA + запись стартуют автоматически)...'
Start-Process -FilePath $ElectronBin -ArgumentList "`"$AppDir`"" -WorkingDirectory $RootDir
