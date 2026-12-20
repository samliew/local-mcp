@echo off
setlocal
pushd "%~dp0"
call "%~dp0stop.bat"

if defined LOCAL_MCP_DATA_DIR (
  set "LMCP_DATA_DIR=%LOCAL_MCP_DATA_DIR%"
) else if defined LBM_DATA_DIR (
  set "LMCP_DATA_DIR=%LBM_DATA_DIR%"
) else (
  set "LMCP_DATA_DIR=%USERPROFILE%\.local-mcp"
)
set "BUILD_ERR_FILE=%LMCP_DATA_DIR%\last-build-error.json"
set "BUILD_LOG=%TEMP%\local-mcp-build-%RANDOM%%RANDOM%.log"

call npm run build > "%BUILD_LOG%" 2>&1
set "BUILD_EXIT=%errorlevel%"
if exist "%BUILD_LOG%" type "%BUILD_LOG%"

if "%BUILD_EXIT%"=="0" (
  if exist "%BUILD_ERR_FILE%" del /f /q "%BUILD_ERR_FILE%" >nul 2>&1
) else (
  echo [restart] WARNING: npm run build failed with exit code %BUILD_EXIT%. Continuing with last-built assets.
  powershell -NoProfile -Command "$logPath = $env:BUILD_LOG; $errFile = $env:BUILD_ERR_FILE; $code = [int]$env:BUILD_EXIT; $dir = Split-Path -Parent $errFile; if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }; $summary = 'npm run build exited with code ' + $code; if (Test-Path $logPath) { try { $lines = Get-Content $logPath -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -ne '' } | Select-Object -Last 8; if ($lines) { $summary = ($lines -join ' | '); if ($summary.Length -gt 800) { $summary = $summary.Substring(0, 800) } } } catch {} }; $payload = [ordered]@{ timestamp = (Get-Date).ToUniversalTime().ToString('o'); exitCode = $code; message = $summary }; ($payload | ConvertTo-Json -Depth 3) | Set-Content -Path $errFile -Encoding UTF8"
)

if exist "%BUILD_LOG%" del /f /q "%BUILD_LOG%" >nul 2>&1

call "%~dp0start.bat"
set "EXIT_CODE=%errorlevel%"
popd
exit /b %EXIT_CODE%
