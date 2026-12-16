@echo off
setlocal
pushd "%~dp0"
call npm run stop
set "STOP_EXIT=%errorlevel%"
rem Safety net: force-kill tracked sidecars (MDM, cloudflared) and anything still listening on Playwright (8931), proxy (8932), dashboard (8933), MeshCentral (4430), or MDM/download IPC port, then verify port release.
powershell -NoProfile -Command "$ports = @(8933,8932,8931,4430); $pids = @(); $stateFile = Join-Path $env:USERPROFILE '.local-mcp\state.json'; if (Test-Path $stateFile) { try { $st = Get-Content $stateFile -Raw | ConvertFrom-Json; foreach($k in @('dashboardPort','proxyPort','playwrightPort','meshcentralPort','mdmIpcPort')) { if ($st.$k) { $ports += [int]$st.$k } }; foreach($pk in @('mdmPid','cloudflaredPid')) { if ($st.$pk -and [int]$st.$pk -gt 4) { $pids += [int]$st.$pk } } } catch {} }; $ipcFile = Join-Path $env:USERPROFILE '.local-mcp\download\data\ipc.json'; if (Test-Path $ipcFile) { try { $ipc = Get-Content $ipcFile -Raw | ConvertFrom-Json; if ($ipc.port) { $ports += [int]$ipc.port } } catch {} }; $ports = $ports | Where-Object { $_ -gt 0 } | Select-Object -Unique; foreach($pidVal in ($pids | Select-Object -Unique)) { Stop-Process -Id $pidVal -Force -ErrorAction SilentlyContinue }; foreach($p in $ports){ Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 } | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue } }; for($i = 0; $i -lt 12; $i++) { $still = $false; foreach($p in $ports) { if (Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.OwningProcess -gt 4 }) { $still = $true; break } }; if (-not $still) { break }; Start-Sleep -Milliseconds 250 }"
popd
exit /b %STOP_EXIT%
