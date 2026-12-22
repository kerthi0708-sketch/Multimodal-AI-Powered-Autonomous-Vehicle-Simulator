@echo off
REM One-click launcher: builds the web UI if needed, starts the simulator gateway, opens the browser.
setlocal
cd /d "%~dp0.."
if not exist ".venv\Scripts\python.exe" (
  echo [AV Sim] Python environment missing. Run:  uv sync --python ^<path to Python 3.11^>
  exit /b 1
)
if not exist "models\best.pt" (
  echo [AV Sim] This legacy MetaDrive view needs models\best.pt, which is not included. Use start_simulator.bat.
  exit /b 1
)
if not exist "web\dist\index.html" (
  echo [AV Sim] Building web UI...
  pushd web
  call npm install --no-audit --no-fund || exit /b 1
  call npm run build || exit /b 1
  popd
)
set PYTHONUTF8=1
echo [AV Sim] Starting simulator at http://127.0.0.1:8090  (Ctrl+C to stop)
start "" "http://127.0.0.1:8090"
".venv\Scripts\python.exe" -m avsim.server --port 8090
