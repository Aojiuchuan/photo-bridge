@echo off
chcp 65001 >nul
powershell -NoProfile -Command "Remove-Item -LiteralPath (([Environment]::GetFolderPath('Startup')) + '\照片桥.lnk') -Force -ErrorAction SilentlyContinue"
echo 已取消开机启动。
pause
