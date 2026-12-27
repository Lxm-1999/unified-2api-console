@echo off
setlocal
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
set "TARGET=%~1"
if defined TARGET if "%TARGET:~-1%"=="\" set "TARGET=%TARGET:~0,-1%"
if "%TARGET%"=="" (
  echo 请把项目文件夹拖到本窗口后回车（或粘贴项目目录路径）：
  set /p "TARGET=> "
)
if defined TARGET if "%TARGET:~-1%"=="\" set "TARGET=%TARGET:~0,-1%"
if "%TARGET%"=="" (
  echo 未提供项目目录，已取消。
  if not "%NO_PAUSE%"=="1" pause
  exit /b 1
)
echo [升级] 目标项目: %TARGET%
node "%SCRIPT_DIR%upgrade.mjs" "%TARGET%"
set "CODE=%ERRORLEVEL%"
echo.
if "%CODE%"=="0" (echo [升级] 完成，详见项目根 UPGRADE_REPORT.md) else (echo [升级] 存在失败项（exit=%CODE%），请查看 UPGRADE_REPORT.md)
if not "%NO_PAUSE%"=="1" pause
exit /b %CODE%
