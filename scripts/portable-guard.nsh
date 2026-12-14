  ; 已有同名目录必须为先前生成的应用，防止覆盖源码或个人目录。
  System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i .r0'
  IntCmp $0 -1 html2exeRefresh
  IntOp $1 $0 & 0x400
  IntCmp $1 0 0 html2exeConflict html2exeConflict
  ReadINIStr $1 "$INSTDIR\.html2exe.ini" "portable" "exe"
  StrCmp $1 "${APP_EXECUTABLE_FILENAME}" html2exeRefresh
  html2exeConflict:
    MessageBox MB_OK|MB_ICONSTOP "为保护已有文件，未覆盖同名目录。请将自解压包移动到空目录后重试。$\r$\n$INSTDIR" /SD IDOK
    SetErrorLevel 1
    Quit
  html2exeRefresh:
    ClearErrors
