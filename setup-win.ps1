$ErrorActionPreference = 'Stop'

# Refresh PATH from Windows Registry so tools just installed via winget are found immediately
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User') + ';' + $env:Path

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = Join-Path $RootDir 'app'
$VenvDir = Join-Path $RootDir '.venv'
$VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
$TorchIndex = 'https://download.pytorch.org/whl/cu128'

Write-Host '=== Cue Windows (NVIDIA CUDA + Gemini 3.5 Flash-Lite) Setup ===' -ForegroundColor Cyan

if (-not (Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue)) {
  Write-Warning 'Не найдена команда nvidia-smi. Для GigaAM v4 CUDA нужна видеокарта NVIDIA и свежий драйвер GPU.'
}

$Missing = @()
foreach ($cmd in @('uv', 'git', 'node', 'npm')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    $Missing += $cmd
  }
}
if ($Missing.Count -gt 0) {
  Write-Host ("Не найдены обязательные утилиты: " + ($Missing -join ', ')) -ForegroundColor Red
  Write-Host 'Установи их и повтори запуск:'
  Write-Host '  winget install astral-sh.uv Git.Git OpenJS.NodeJS.LTS Gyan.FFmpeg'
  exit 1
}

if (-not (Get-Command 'ffmpeg' -ErrorAction SilentlyContinue)) {
  Write-Warning 'ffmpeg не найден в PATH (желательно поставить: winget install Gyan.FFmpeg).'
}

Write-Host '[1/5] Создание Python 3.12 окружения (.venv)...'
& uv venv --python 3.12 --clear $VenvDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '[2/5] Установка PyTorch CUDA + GigaAM v4 + Silero VAD 6.3...'
& uv pip install --python $VenvPy --index-url $TorchIndex torch torchaudio
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Pin installed CUDA torch/torchaudio inline without -c path args (safe with spaces in paths)
$Pinned = @(& $VenvPy -c "import torch, torchaudio; print('torch==' + torch.__version__); print('torchaudio==' + torchaudio.__version__)" | Where-Object { $_ -match '^torch' })
if ($LASTEXITCODE -ne 0 -or $Pinned.Count -lt 2) {
  throw 'Не удалось определить версию установленного PyTorch CUDA.'
}

Push-Location $RootDir
try {
  & uv pip install --python $VenvPy --extra-index-url $TorchIndex --index-strategy unsafe-best-match @Pinned -r '.\requirements-win.txt'
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

Write-Host '[3/5] Проверка CUDA и скачивание/прогрев весов GigaAM v4 + Silero VAD + Smart Turn v3...'
@'
import os
import sys
import torch
from silero_vad import load_silero_vad
import gigaam

sys.path.insert(0, os.path.join(os.getcwd(), "app", "src"))
from smart_turn import SmartTurnAnalyzer

assert torch.cuda.is_available(), "CUDA недоступна (проверь драйвер NVIDIA)"
_vad = load_silero_vad(onnx=True)
_model = gigaam.load_model("v4_rnnt", fp16_encoder=True, use_flash=False, device="cuda")
_st = SmartTurnAnalyzer()
_st.ensure_loaded()
print("OK: CUDA GPU =", torch.cuda.get_device_name(0), "| GigaAM v4_rnnt + Silero VAD 6.3 + Smart Turn v3.2 ready")
'@ | & $VenvPy -
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '[4/5] Установка Node-зависимостей и Electron в app\...'
Push-Location $AppDir
try {
  & npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

Write-Host '[5/5] Подготовка .env...'
$EnvFile = Join-Path $RootDir '.env'
$EnvExample = Join-Path $RootDir '.env.example'
if (-not (Test-Path $EnvFile) -and (Test-Path $EnvExample)) {
  Copy-Item -LiteralPath $EnvExample -Destination $EnvFile
}

Write-Host ''
Write-Host 'Готово!' -ForegroundColor Green
Write-Host "1) Впиши ключ Google AI Studio в файл: $EnvFile"
Write-Host '   GEMINI_API_KEY=AIza...'
Write-Host '2) Запусти Cue двойным кликом по Start-Cue.bat'
