!macro NSIS_HOOK_PREINSTALL
  ; 客户端后台静默更新时（存在标记文件）：先将运行中的主程序改名以让位给新版覆盖，不强杀当前进程，等用户点击「更新并重启」再切换
  IfFileExists "$TEMP\snaplite-update-stage.flag" 0 snaplite_manual_install
    Delete "$INSTDIR\${MAINBINARYNAME}.exe.old"
    Rename "$INSTDIR\${MAINBINARYNAME}.exe" "$INSTDIR\${MAINBINARYNAME}.exe.old"
    Goto snaplite_preinstall_done
  snaplite_manual_install:
    ; 手动覆盖安装前先结束正在运行的 SnapLite 进程，避免可执行文件被占用导致覆盖失败
    nsExec::Exec 'taskkill /F /IM "${MAINBINARYNAME}.exe" /T'
    nsExec::Exec 'taskkill /F /IM "SnapLite.exe" /T'
  snaplite_preinstall_done:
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
