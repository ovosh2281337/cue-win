@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul

set "ROOT_DIR=%~dp0"
if "%ROOT_DIR:~-1%"=="\" set "ROOT_DIR=%ROOT_DIR:~0,-1%"
set "APP_DIR=%ROOT_DIR%\app"
set "VENV_PY=%ROOT_DIR%\.venv\Scripts\python.exe"
set "CS_DIR=%ROOT_DIR%\cheatsheets"
set "ELECTRON_BIN=%APP_DIR%\node_modules\electron\dist\electron.exe"

if exist "%ROOT_DIR%\.env" (
  for /f "usebackq tokens=* delims=" %%L in ("%ROOT_DIR%\.env") do (
    set "LINE=%%L"
    call :parse_env
  )
)

if not exist "%ELECTRON_BIN%" (
  echo Ошибка: Electron не установлен. Сначала запусти:
  echo   setup-win.bat
  pause
  exit /b 1
)

if not exist "%VENV_PY%" (
  echo Ошибка: Python-окружение не найдено ^(%VENV_PY%^). Сначала запусти:
  echo   setup-win.bat
  pause
  exit /b 1
)

if not exist "%CS_DIR%" mkdir "%CS_DIR%"
set "CUE_CHEATSHEET="
set "CUE_PROFILE="

if "%~1"=="" goto :interactive
if /i "%~1"=="--empty" goto :launch_cue
if /i "%~1"=="--none" goto :launch_cue
if /i "%~1"=="--clipboard" goto :from_clipboard
if /i "%~1"=="--paste" goto :from_clipboard

if exist "%~1" (
  set "CUE_CHEATSHEET=%~f1"
  goto :launch_cue
)
if exist "%CS_DIR%\%~1" (
  set "CUE_CHEATSHEET=%CS_DIR%\%~1"
  goto :launch_cue
)
echo Файл шпаргалки не найден: %~1
pause
exit /b 1

:interactive
echo.
echo === Cue Windows (GigaAM v4 CUDA + Gemini 3.5 Flash-Lite) ===
echo Контекст / шпаргалка перед запуском:
echo   [Enter] Без шпаргалки (общий режим)
echo   [v]     Вставить текст из буфера обмена
echo   Или введи имя/путь файла .md/.txt (например: patterns-lab4-5.md)
echo.
dir /b "%CS_DIR%\*.md" "%CS_DIR%\*.txt" 2>nul | findstr /v /i /b "README.md _"
echo.
set "CHOICE="
set /p "CHOICE=Выбор: "
if "%CHOICE%"=="" goto :launch_cue
if /i "%CHOICE%"=="v" goto :from_clipboard

set "CHOICE=%CHOICE:"=%"
if exist "%CHOICE%" (
  set "CUE_CHEATSHEET=%CHOICE%"
  goto :launch_cue
)
if exist "%CS_DIR%\%CHOICE%" (
  set "CUE_CHEATSHEET=%CS_DIR%\%CHOICE%"
  goto :launch_cue
)
echo Файл не найден (%CHOICE%) — запускаю в общем режиме.
goto :launch_cue

:from_clipboard
set "CLIP_OUT=%CS_DIR%\_launch.md"
powershell -NoProfile -Command "$t = Get-Clipboard -Raw; if ($t -and $t.Trim()) { [IO.File]::WriteAllText($env:CLIP_OUT, $t.Trim() + \"`n\", (New-Object Text.UTF8Encoding($false))); exit 0 } else { exit 1 }"
if %errorlevel%==0 (
  set "CUE_CHEATSHEET=%CS_DIR%\_launch.md"
  echo Загружен текст из буфера обмена.
) else (
  echo Буфер обмена пуст — запускаю без шпаргалки.
)

:launch_cue
echo Останавливаю старые экземпляры Cue из этой папки...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Where-Object { $_.CommandLine -like '*cue-win*' -or $_.ExecutablePath -eq '%ELECTRON_BIN%' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

set "CUE_PYTHON=%VENV_PY%"
if "%GEMINI_MODEL%"=="" set "GEMINI_MODEL=gemini-3.5-flash-lite"

echo Запускаю Cue (GigaAM v4 CUDA + запись стартуют автоматически)...
cd /d "%ROOT_DIR%"
start "" "%ELECTRON_BIN%" "%APP_DIR%"
exit /b 0

:parse_env
if "%LINE%"=="" exit /b 0
if "%LINE:~0,1%"=="#" exit /b 0
for /f "tokens=1* delims==" %%A in ("%LINE%") do (
  set "K=%%A"
  set "V=%%B"
)
if "%K%"=="" exit /b 0
for /f "tokens=*" %%A in ("%K%") do set "K=%%A"
if defined V (
  set "V=%V:"=%"
  set "V=%V:'=%"
)
set "%K%=%V%"
exit /b 0
