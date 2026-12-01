@echo off
rem Native Messaging host entry point for Chrome / Edge.
rem Keep this file ASCII-only: cmd.exe parses .cmd in the OEM codepage (GBK on zh-CN),
rem and UTF-8 Chinese comments get split into fragments that are then executed as commands.
rem Chrome also passes an origin argument and --parent-window; both are ignored here.
rem stdout may only carry length-prefixed JSON, so all debug output goes to stderr.
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0DocNativeHost.ps1"
exit /b %ERRORLEVEL%
