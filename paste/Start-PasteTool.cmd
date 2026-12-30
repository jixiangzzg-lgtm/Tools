@echo off
rem Purpose: Start PasteTool and build it when the executable is missing.
rem Input: None; the script directory is used as the PasteTool root.
rem Output: Starts bin\PasteTool.exe; shows an error in this window on failure.
rem Example: Double-click Start-PasteTool.cmd or run it from a command prompt.

set "ROOT=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%run.ps1"
if errorlevel 1 (
    echo PasteTool failed to start.
    pause
    exit /b 1
)
