@echo off
setlocal
set "SCRIPT=%~dp0openwiki-webgui.mjs"
where node >nul 2>nul
if errorlevel 1 (
  echo 未找到 Node.js，请先安装 Node.js 20 或更高版本。
  exit /b 1
)
node "%SCRIPT%" %*
exit /b %errorlevel%
