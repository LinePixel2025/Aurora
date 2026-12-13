; Aurora NSIS 自定义脚本（electron-builder 的 nsis.include 挂载）。
;
; 卸载时清掉本程序留下的**局域网入站放行规则**（docs/12 §7）：
; 规则是「按程序」放行的，程序卸了规则就该一起消失 —— 否则系统里留一条
; 指向已不存在路径的死规则。
;
; 这里刻意用 netsh 而不是 PowerShell cmdlet：NSIS 卸载器本身就在管理员上下文里，
; 直接执行一条命令即可，不必再落临时脚本、少一层提权与清理逻辑。
; 删除失败不阻塞卸载（规则残留没有安全影响，只是系统里多一条无效规则）。

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Aurora LAN Transfer"'
!macroend
