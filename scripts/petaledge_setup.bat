@echo off
REM Creates the CPU-only PetalEdge runtime environment (.venv-petaledge). The simulator environment is not changed.
cd /d "%~dp0.."
uv venv --python 3.11 .venv-petaledge || exit /b 1
uv pip install --python .venv-petaledge\Scripts\python.exe -r petaledge_runtime\requirements.txt
python scripts\petaledge_assets.py || ..\..\..\.venv\Scripts\python.exe scripts\petaledge_assets.py
