@echo off
setlocal EnableExtensions EnableDelayedExpansion
title VeloStream Local Server Runner
cd /d "%~dp0"

echo.
echo ==================================================
echo   VeloStream - Local High-Speed Torrent ^& HTTP Runner
echo ==================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js was not found on this PC.
  echo Please install Node.js 20 or newer from https://nodejs.org/ and try again.
  echo.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo [ERROR] npm was not found on this PC.
  echo Please reinstall Node.js from https://nodejs.org/ and try again.
  echo.
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo [1/3] Installing dependencies ^(first-time setup^)...
  call npm install
  if errorlevel 1 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

if not exist "dist\index.html" (
  echo [2/3] Building frontend bundle ^(first-time setup^)...
  call npm run build
  if errorlevel 1 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
  )
)

if not defined PORT set "PORT=3000"
set "APP_URL=http://localhost:%PORT%"
set "NODE_ENV=production"

echo [3/3] Starting VeloStream server on %APP_URL%
echo Close this window or press Ctrl+C to stop the server.
echo.

start "" /b powershell -NoProfile -Command "$u='%APP_URL%/api/snapshot'; for ($i=0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 300; try { $null = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 1; Start-Process '%APP_URL%'; break } catch {} }"

call npm start
if errorlevel 1 (
  echo.
  echo [ERROR] Server stopped unexpectedly.
  pause
  exit /b 1
)
