@echo off
title MasterWal
cd /d "%~dp0.."

where node >nul 2>&1
if errorlevel 1 (
    echo Node.js is not installed or not on PATH.
    pause
    exit /b 1
)

start "" cmd /c "timeout /t 2 /nobreak >nul && start http://localhost:3848"
node src/dashboard.js
