@echo off
setlocal
cd /d "%~dp0"
where py >nul 2>nul
if %errorlevel%==0 (
  start "" http://127.0.0.1:8765/td-microfinance-business/index.html
  py -m http.server 8765
  goto :eof
)
where python >nul 2>nul
if %errorlevel%==0 (
  start "" http://127.0.0.1:8765/td-microfinance-business/index.html
  python -m http.server 8765
  goto :eof
)
echo Python was not found. Please install Python or open index.html in Chrome or Edge.
pause
