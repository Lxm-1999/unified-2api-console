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
if "%PORT%"=="" set "PORT=41790"
if "%PROJ_NAME%"=="" (
  node "%SCRIPT_DIR%apply-template.mjs" "%TARGET%" --port %PORT% --start
) else (
  node "%SCRIPT_DIR%apply-template.mjs" "%TARGET%" --name "%PROJ_NAME%" --port %PORT% --start
)
echo.
if not "%NO_PAUSE%"=="1" pause
endlocal
