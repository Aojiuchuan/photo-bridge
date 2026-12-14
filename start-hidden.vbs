Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
' 0 = 隐藏窗口；端口固定 8788，避开被 deepseek-pwsh-bridge 占用的 8787
sh.Run "node server.js --port 8788", 0, False
