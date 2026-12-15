@echo off
setlocal
pushd "%~dp0"
call "%~dp0stop.bat"
call npm run build
if errorlevel 1 (
  set "EXIT_CODE=%errorlevel%"
  popd
  exit /b %EXIT_CODE%
)
call "%~dp0start.bat"
set "EXIT_CODE=%errorlevel%"
popd
exit /b %EXIT_CODE%

