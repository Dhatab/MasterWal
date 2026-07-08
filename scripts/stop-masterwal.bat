@echo off
title Stop MasterWal
cd /d "%~dp0.."

set "FOUND=0"

for /f "tokens=5" %%P in ('netstat -ano ^| findstr ":3848" ^| findstr "LISTENING"') do (
    set "FOUND=1"
    echo Stopping MasterWal dashboard ^(PID %%P^)...
    taskkill /PID %%P /F >nul 2>&1
    if errorlevel 1 (
        echo Could not stop PID %%P. Try running this script as Administrator.
    ) else (
        echo Dashboard stopped.
    )
)

if "%FOUND%"=="0" (
    echo No process found on port 3848 — dashboard is not running.
)

pause
