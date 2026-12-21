@echo off
REM Starts the simulator with PetalEdge face unlock from this folder on port 8091 (the main checkout keeps 8090).
setlocal
cd /d "%~dp0.."
if not exist ".venv-petaledge\Scripts\python.exe" call scripts\petaledge_setup.bat || exit /b 1
set PY=.venv\Scripts\python.exe
if not exist "%PY%" set PY=..\..\..\.venv\Scripts\python.exe
set PYTHONUTF8=1
start "" "http://127.0.0.1:8091/three.html"
"%PY%" -m avsim.server --port 8091
