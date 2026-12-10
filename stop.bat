@echo off
call npm run stop
rem Safety net: force-kill anything still listening on Playwright (8931), proxy (8932), dashboard (8933).
powershell -NoProfile -Command "foreach($p in 8933,8932,8931){Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }}"
timeout /t 2 /nobreak >nul
