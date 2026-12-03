@echo off
setlocal
cd /d "%~dp0"
title VeloStream Local Server Runner

echo ==================================================
echo   VeloStream Local Accelerator Server
echo ==================================================
echo.

where node >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo Download Node.js LTS from: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -v') do set NODE_MAJOR=%%v
set NODE_MAJOR=%NODE_MAJOR:v=%
if %NODE_MAJOR% LSS 18 (
    echo [ERROR] Node.js 18 or newer is required. Found:
    node -v
    echo Download the latest LTS from: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

if not exist "node_modules\" (
    echo [1/3] Installing dependencies ^(first run^)...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed.
        pause
        exit /b 1
    )
)

if not exist "dist\index.html" (
    echo [2/3] Building production UI bundle...
    call npm run build
    if %errorlevel% neq 0 (
        echo [ERROR] Build failed.
        pause
        exit /b 1
    )
)

if "%PORT%"=="" set PORT=3000
set NODE_ENV=production
set DISABLE_HMR=true

echo [3/3] Starting VeloStream on http://localhost:%PORT%
echo Keep this window open while downloading. Press Ctrl+C to stop.
echo.

start "" /b cmd /c "ping -n 3 127.0.0.1 >nul && start http://localhost:%PORT%"

call npx tsx server.ts
if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Server stopped unexpectedly.
    pause
    exit /b 1
)
