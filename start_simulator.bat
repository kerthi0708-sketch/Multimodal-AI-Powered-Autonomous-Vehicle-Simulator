@echo off
REM Single entry point: installs whatever is missing, builds the web page and starts the simulator.
REM   start_simulator.bat            set up (if needed) and launch
REM   start_simulator.bat --setup    set up only
setlocal
cd /d "%~dp0"
set PYTHONUTF8=1
if not defined AVSIM_PORT set AVSIM_PORT=8091
set "PATH=%PATH%;%USERPROFILE%\.local\bin;%ProgramFiles%\nodejs"

where uv >nul 2>nul || (
  echo [setup] Installing uv ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://astral.sh/uv/install.ps1 | iex" || goto :fail
)
where npm >nul 2>nul || (
  echo [setup] Installing Node.js LTS ...
  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements || (
    echo [setup] Install Node.js from https://nodejs.org and run this again.
    goto :fail
  )
)

echo [setup] Python environments. The first run downloads Python 3.11 and several GB of packages.
uv sync --frozen --python 3.11 || goto :fail
if not exist ".venv-petaledge\Scripts\python.exe" uv venv --python 3.11 .venv-petaledge || goto :fail
uv pip install --quiet --python .venv-petaledge\Scripts\python.exe -r petaledge_runtime\requirements.txt || goto :fail

echo [setup] Simulator assets and model files
.venv\Scripts\python.exe -m metadrive.pull_asset || goto :fail
.venv\Scripts\python.exe scripts\check_files.py || goto :fail

echo [setup] Web page
pushd web
call npm ci --no-audit --no-fund || (popd & goto :fail)
call npm run build || (popd & goto :fail)
popd

if /i "%~1"=="--setup" (echo [setup] Done. & exit /b 0)

echo [AV Sim] Starting at http://127.0.0.1:%AVSIM_PORT%/three.html  (Ctrl+C to stop). The browser opens when it is ready.
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 180;$i++){try{(New-Object Net.Sockets.TcpClient('127.0.0.1',%AVSIM_PORT%)).Close();Start-Process 'http://127.0.0.1:%AVSIM_PORT%/three.html';break}catch{Start-Sleep 1}}"
.venv\Scripts\python.exe -m avsim.server --port %AVSIM_PORT%
exit /b %ERRORLEVEL%

:fail
echo.
echo [setup] Failed. The message above says why.
pause
exit /b 1
