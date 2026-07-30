@echo off
title MasterWal
cd /d "%~dp0.."

where node >nul 2>&1
if errorlevel 1 (
    echo Node.js is not installed or not on PATH.
    pause
    exit /b 1
)

REM The dashboard opens your browser itself once it's listening (no throwaway
REM cmd popup anymore). Set OPEN_DASHBOARD=false in .env to disable that.
node src/dashboard.js
