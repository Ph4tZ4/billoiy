@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  py -3 -m venv .venv
  if errorlevel 1 goto error
)
if not exist .venv\.ready (
  .venv\Scripts\python.exe -m pip install -r requirements.txt
  if errorlevel 1 goto error
  type nul > .venv\.ready
)
.venv\Scripts\python.exe run.py
if errorlevel 1 goto error
exit /b
:error
echo Please check Python installation and dependencies.
pause
