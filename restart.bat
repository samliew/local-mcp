@echo off
call "%~dp0stop.bat"
call npm run build
if errorlevel 1 exit /b %errorlevel%
call npm run start:daemon
