@echo off
call npm run stop
rem Safety net: force-kill anything still listening on Playwright (8931), proxy (8932), dashboard (8933), MeshCentral (4430), or MDM IPC port.
powershell -NoProfile -Command "$ports = @(8933,8932,8931,4430); $stateFile = Join-Path $env:USERPROFILE '.local-mcp\state.json'; if (Test-Path $stateFile) { try { $st = Get-Content $stateFile -Raw | ConvertFrom-Json; if ($st.mdmIpcPort) { $ports += [int]$st.mdmIpcPort } } catch {} }; $ipcFile = Join-Path $env:USERPROFILE '.local-mcp\download\data\ipc.json'; if (Test-Path $ipcFile) { try { $ipc = Get-Content $ipcFile -Raw | ConvertFrom-Json; if ($ipc.port) { $ports += [int]$ipc.port } } catch {} }; foreach($p in ($ports | Select-Object -Unique)){Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }}"
powershell -NoProfile -Command "Start-Sleep -Seconds 2"
