@echo off
setlocal
pushd "%~dp0"
call npm run stop
set "STOP_EXIT=%errorlevel%"
rem Safety net: force-kill anything still listening on Playwright (8931), proxy (8932), dashboard (8933), MeshCentral (4430), or MDM/download IPC port.
powershell -NoProfile -Command "$ports = @(8933,8932,8931,4430); $stateFile = Join-Path $env:USERPROFILE '.local-mcp\state.json'; if (Test-Path $stateFile) { try { $st = Get-Content $stateFile -Raw | ConvertFrom-Json; if ($st.mdmIpcPort) { $ports += [int]$st.mdmIpcPort } } catch {} }; $ipcFile = Join-Path $env:USERPROFILE '.local-mcp\download\data\ipc.json'; if (Test-Path $ipcFile) { try { $ipc = Get-Content $ipcFile -Raw | ConvertFrom-Json; if ($ipc.port) { $ports += [int]$ipc.port } } catch {} }; $killed = $false; foreach($p in ($ports | Select-Object -Unique)){ Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 } | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue; $killed = $true } }; if ($killed) { Start-Sleep -Seconds 2 }"
popd
exit /b %STOP_EXIT%

