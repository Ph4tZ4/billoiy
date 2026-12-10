@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  py -3 -m venv .venv
  if errorlevel 1 goto error
)
.venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
if errorlevel 1 goto error
.venv\Scripts\python.exe -m PyInstaller --noconfirm --windowed --name Cane2570 --icon "app/static/logo.png" --add-data "app/static:app/static" --collect-all webview run.py
if errorlevel 1 goto error
echo Application created in dist\Cane2570\Cane2570.exe
pause
exit /b
:error
echo Build failed. Please review the error above.
pause
