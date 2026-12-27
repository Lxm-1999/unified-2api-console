@echo off
setlocal
chcp 65001 >nul
set "SCRIPT_DIR=%~dp0"
set "TARGET=%~1"
if defined TARGET if "%TARGET:~-1%"=="\" set "TARGET=%TARGET:~0,-1%"
if "%TARGET%"=="" (
  set /p "TARGET=输入目标项目目录（必填，例如 D:\work\my-project）："
)
if "%TARGET%"=="" (
  echo 未提供目标项目目录，已取消。
  if not "%NO_PAUSE%"=="1" pause
  exit /b 1
)
set "PROJ_NAME=%~2"
if "%PROJ_NAME%"=="" (
  set /p "PROJ_NAME=输入项目名称（直接回车=目录名）："
)
set "PORT=%~3"
if "%PORT%"=="" (
  if "%PROJ_NAME%"=="" (
    node "%SCRIPT_DIR%install.mjs" "%TARGET%" --start
  ) else (
    node "%SCRIPT_DIR%install.mjs" "%TARGET%" --name "%PROJ_NAME%" --start
  )
) else (
  if "%PROJ_NAME%"=="" (
    node "%SCRIPT_DIR%install.mjs" "%TARGET%" --port %PORT% --start
  ) else (
    node "%SCRIPT_DIR%install.mjs" "%TARGET%" --name "%PROJ_NAME%" --port %PORT% --start
  )
)
set "CODE=%ERRORLEVEL%"
echo.
if "%CODE%"=="0" (echo [安装] 完成，详见项目根 UPGRADE_REPORT.md) else (echo [安装] 存在失败项（exit=%CODE%），请查看输出与 UPGRADE_REPORT.md)
if not "%NO_PAUSE%"=="1" pause
endlocal & exit /b %CODE%
