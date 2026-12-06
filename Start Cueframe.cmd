@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  py -3.12 -m venv .venv
  if errorlevel 1 goto :setup
)
".venv\Scripts\python.exe" -c "import faster_whisper, sentencepiece, imageio_ffmpeg" >nul 2>&1
if errorlevel 1 (
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 goto :setup
)
".venv\Scripts\python.exe" server.py --open
if errorlevel 1 pause
exit /b
:setup
echo Install Python 3.12 for Windows, then run this launcher again.
pause
exit /b 1
