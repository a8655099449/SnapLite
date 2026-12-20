!macro NSIS_HOOK_PREINSTALL
  ; 覆盖安装前先结束正在运行的 SnapLite 进程，避免可执行文件被占用导致覆盖失败
  nsExec::Exec 'taskkill /F /IM "${MAINBINARYNAME}.exe" /T'
  nsExec::Exec 'taskkill /F /IM "SnapLite.exe" /T'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 安装完成后默认写入当前用户开机自启动项（静默启动至系统托盘）
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SnapLite" '"$INSTDIR\${MAINBINARYNAME}.exe"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 仅在真正卸载时移除开机自启动项（升级或覆盖安装时保留）
  StrCmp $UpdateMode "1" +2 0
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SnapLite"
!macroend
