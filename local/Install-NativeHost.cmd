@echo off
rem One-time installer for the browser -> local pipeline bridge.
rem Double-click is enough; no administrator rights required.
rem Keep this file ASCII-only: cmd.exe parses .cmd in the OEM codepage and would
rem split UTF-8 Chinese comments into stray commands.
rem With arguments (-Check / -Uninstall) it does not pause, so it stays scriptable.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-NativeHost.ps1" %*
if "%~1"=="" pause
