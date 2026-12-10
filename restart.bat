@echo off
call "%~dp0stop.bat"
call npm run start:daemon
