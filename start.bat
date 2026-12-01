@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [MV Studio] 尚未安裝 Node.js 24+，請先執行 install-windows.ps1 或至 https://nodejs.org 安裝。
  pause
  exit /b 1
)

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [MV Studio] 尚未安裝 FFmpeg，請先執行 install-windows.ps1 或執行: winget install Gyan.FFmpeg
  pause
  exit /b 1
)

echo [MV Studio] 啟動本機 AI MV 剪輯工作台 (http://127.0.0.1:47920)...
start "" "http://127.0.0.1:47920"
node src/server.ts
pause
