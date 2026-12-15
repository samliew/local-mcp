@echo off
setlocal
pushd "%~dp0"
call npm run start:daemon
set "EXIT_CODE=%errorlevel%"
popd
exit /b %EXIT_CODE%
