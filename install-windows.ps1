# MV Studio Windows 一鍵環境安裝腳本（安裝 Node.js 24 與 FFmpeg）
$ErrorActionPreference = "Stop"

Write-Host "=== MV Studio Windows 環境安裝 ===" -ForegroundColor Cyan

if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host "找不到 winget，請至官網手動安裝 Node.js 24+ 與 FFmpeg。" -ForegroundColor Red
    exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "正在安裝 Node.js 24..." -ForegroundColor Yellow
    winget install --id OpenJS.NodeJS --accept-package-agreements --accept-source-agreements
} else {
    Write-Host "已安裝 Node.js: $(node -v)" -ForegroundColor Green
}

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
    Write-Host "正在安裝 FFmpeg..." -ForegroundColor Yellow
    winget install --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
} else {
    Write-Host "已安裝 FFmpeg。" -ForegroundColor Green
}

Write-Host "`n安裝完成！請重新開啟終端機，或直接雙擊 start.bat 啟動 MV Studio。" -ForegroundColor Green
