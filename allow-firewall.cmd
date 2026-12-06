@echo off
chcp 65001 >nul
net session >nul 2>&1
if errorlevel 1 (
  echo 请右键这个文件，选「以管理员身份运行」。
  pause
  exit /b 1
)

netsh advfirewall firewall delete rule name="照片桥 PhotoBridge 8787" >nul 2>&1
netsh advfirewall firewall add rule name="照片桥 PhotoBridge 8787" dir=in action=allow protocol=TCP localport=8787 profile=private
echo.
echo 已放行 TCP 8787（仅专用网络）。iPad 现在应该能连上了。
pause
