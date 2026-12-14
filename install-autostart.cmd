@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "DIR=%~dp0"
powershell -NoProfile -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut(([Environment]::GetFolderPath('Startup')) + '\照片桥.lnk'); $s.TargetPath='wscript.exe'; $s.Arguments='\"%DIR%start-hidden.vbs\"'; $s.WorkingDirectory='%DIR%'; $s.Save()"
if errorlevel 1 (
  echo 添加失败。
) else (
  echo 已加入开机启动：登录后自动在后台跑，端口固定 8788。
  echo 取消：双击 uninstall-autostart.cmd
)
pause
