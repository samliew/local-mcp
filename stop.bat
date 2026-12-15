@echo off
call npm run stop
rem Safety net: force-kill anything still listening on Playwright (8931), proxy (8932), dashboard (8933), MeshCentral (4430).
powershell -NoProfile -Command "foreach($p in 8933,8932,8931,4430){Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }}"
powershell -NoProfile -Command "Start-Sleep -Seconds 2"
