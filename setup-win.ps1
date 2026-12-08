$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$AppDir = Join-Path $RootDir 'app'
$VenvDir = Join-Path $RootDir '.venv'
$VenvPy = Join-Path $VenvDir 'Scripts\python.exe'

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
  Write-Host 'Установи их (через winget или официальные установщики) и повтори запуск:'
  Write-Host '  winget install astral-sh.uv Git.Git OpenJS.NodeJS.LTS Gyan.FFmpeg'
  exit 1
}

if (-not (Get-Command 'ffmpeg' -ErrorAction SilentlyContinue)) {
  Write-Warning 'ffmpeg не найден в PATH (желательно поставить: winget install Gyan.FFmpeg).'
}

Write-Host '[1/5] Создание Python 3.12 окружения (.venv)...'
& uv venv --python 3.12 --clear $VenvDir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '[2/5] Установка PyTorch CUDA (cu128) + GigaAM v4 + Silero VAD 6.3...'
& uv pip install --python $VenvPy --index-url https://download.pytorch.org/whl/cu128 torch torchaudio
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& uv pip install --python $VenvPy -r (Join-Path $RootDir 'requirements-win.txt')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '[3/5] Проверка CUDA и скачивание/прогрев весов GigaAM v4 + Silero VAD...'
@'
import torch
from silero_vad import load_silero_vad
import gigaam

assert torch.cuda.is_available(), "CUDA недоступна (проверь драйвер NVIDIA)"
_vad = load_silero_vad(onnx=True)
_model = gigaam.load_model("v4_rnnt", fp16_encoder=True, use_flash=False, device="cuda")
print("OK: CUDA GPU =", torch.cuda.get_device_name(0), "| GigaAM v4_rnnt + Silero VAD 6.3 ready")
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
