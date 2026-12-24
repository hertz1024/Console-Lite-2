Unicode True
SetCompressor zlib

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!ifndef PRODUCT_NAME
  !error "PRODUCT_NAME must be defined"
!endif
!ifndef APP_EXE
  !error "APP_EXE must be defined"
!endif
!ifndef APP_ID
  !error "APP_ID must be defined"
!endif
!ifndef DISPLAY_VERSION
  !error "DISPLAY_VERSION must be defined"
!endif
!ifndef VI_VERSION
  !error "VI_VERSION must be defined"
!endif
!ifndef APP_SOURCE_DIR
  !error "APP_SOURCE_DIR must be defined"
!endif
!ifndef UNINSTALL_MANIFEST
  !error "UNINSTALL_MANIFEST must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef ICON_PATH
  !error "ICON_PATH must be defined"
!endif
!ifndef LICENSE_PATH
  !error "LICENSE_PATH must be defined"
!endif
!ifndef REGISTER_CLMEETING
  !define REGISTER_CLMEETING 0
!endif
!if ${REGISTER_CLMEETING} == 1
  !include "StrFunc.nsh"
  ${UnStrLoc}
!endif

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_ID}"

Name "${PRODUCT_NAME}"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_NAME}"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
ShowInstDetails show
ShowUnInstDetails show

!define MUI_ABORTWARNING
!define MUI_ICON "${ICON_PATH}"
!define MUI_UNICON "${ICON_PATH}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "$(STR_FINISH_RUN)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "${LICENSE_PATH}"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

LangString STR_FINISH_RUN ${LANG_SIMPCHINESE} "立即启动 ${PRODUCT_NAME}"
LangString STR_FINISH_RUN ${LANG_ENGLISH} "Launch ${PRODUCT_NAME}"
LangString STR_SEC_MAIN ${LANG_SIMPCHINESE} "${PRODUCT_NAME} 主程序（必选）"
LangString STR_SEC_MAIN ${LANG_ENGLISH} "${PRODUCT_NAME} Application (Required)"
LangString STR_SEC_MAIN_DESC ${LANG_SIMPCHINESE} "安装 ${PRODUCT_NAME} 桌面程序、开始菜单入口与卸载程序。"
LangString STR_SEC_MAIN_DESC ${LANG_ENGLISH} "Install ${PRODUCT_NAME}, Start Menu shortcuts, and uninstaller."
LangString STR_SEC_DESKTOP ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString STR_SEC_DESKTOP ${LANG_ENGLISH} "Create Desktop Shortcut"
LangString STR_SEC_DESKTOP_DESC ${LANG_SIMPCHINESE} "在桌面创建 ${PRODUCT_NAME} 快捷方式。"
LangString STR_SEC_DESKTOP_DESC ${LANG_ENGLISH} "Create a desktop shortcut for ${PRODUCT_NAME}."
LangString STR_RUNNING_INSTALL ${LANG_SIMPCHINESE} "检测到 ${PRODUCT_NAME} 正在运行，请先完全关闭程序后重试安装。"
LangString STR_RUNNING_INSTALL ${LANG_ENGLISH} "${PRODUCT_NAME} is currently running. Please close it and try installing again."
LangString STR_RUNNING_UNINSTALL ${LANG_SIMPCHINESE} "检测到 ${PRODUCT_NAME} 正在运行，请先完全关闭程序后重试卸载。"
LangString STR_RUNNING_UNINSTALL ${LANG_ENGLISH} "${PRODUCT_NAME} is currently running. Please close it and try uninstalling again."
LangString STR_COPY_FAILED ${LANG_SIMPCHINESE} "写入应用文件失败，请检查目标目录权限或关闭占用程序后重试。"
LangString STR_COPY_FAILED ${LANG_ENGLISH} "Failed to write application files. Please check directory permissions and retry."
LangString STR_UNINST_SHORTCUT ${LANG_SIMPCHINESE} "卸载 ${PRODUCT_NAME}"
LangString STR_UNINST_SHORTCUT ${LANG_ENGLISH} "Uninstall ${PRODUCT_NAME}"
LangString STR_MEETING_FILE ${LANG_SIMPCHINESE} "Console Lite 2 会议文件"
LangString STR_MEETING_FILE ${LANG_ENGLISH} "Console Lite 2 Meeting"

VIProductVersion "${VI_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "CompanyName" "Console Lite 2"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileDescription" "${PRODUCT_NAME} 安装程序"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "FileVersion" "${DISPLAY_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "ProductVersion" "${DISPLAY_VERSION}"
VIAddVersionKey /LANG=${LANG_SIMPCHINESE} "LegalCopyright" "MIT License"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "CompanyName" "Console Lite 2"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileDescription" "${PRODUCT_NAME} Installer"
VIAddVersionKey /LANG=${LANG_ENGLISH} "FileVersion" "${DISPLAY_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "ProductVersion" "${DISPLAY_VERSION}"
VIAddVersionKey /LANG=${LANG_ENGLISH} "LegalCopyright" "MIT License"

Section "$(STR_SEC_MAIN)" SecMain
  SectionIn RO
  SetShellVarContext current
  SetOutPath "$INSTDIR"

  ; 覆盖升级时检测主程序是否处于运行占用状态，且仅在确认是旧版安装目录时清理旧版子目录
  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    ClearErrors
    Delete "$INSTDIR\${APP_EXE}"
    ${If} ${Errors}
      MessageBox MB_ICONSTOP|MB_OK "$(STR_RUNNING_INSTALL)" /SD IDOK
      Abort
    ${EndIf}
    RMDir /r "$INSTDIR\resources"
    RMDir /r "$INSTDIR\locales"
  ${EndIf}

  ClearErrors
  File /r "${APP_SOURCE_DIR}\*.*"
  ${If} ${Errors}
    MessageBox MB_ICONSTOP|MB_OK "$(STR_COPY_FAILED)" /SD IDOK
    Abort
  ${EndIf}

  ; File /r 会把 $OUTDIR 变更为最后一个子目录，必须显式重置回 $INSTDIR 以保证快捷方式工作目录正确
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  CreateDirectory "$SMPROGRAMS\${PRODUCT_NAME}"
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\$(STR_UNINST_SHORTCUT).lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\Uninstall.exe" 0

  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${DISPLAY_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Console Lite 2"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" '"$INSTDIR\${APP_EXE}",0'
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"

  !if ${REGISTER_CLMEETING} == 1
    WriteRegStr HKCU "Software\Classes\.clmeeting" "" "ConsoleLite.Meeting"
    WriteRegStr HKCU "Software\Classes\ConsoleLite.Meeting" "" "$(STR_MEETING_FILE)"
    WriteRegStr HKCU "Software\Classes\ConsoleLite.Meeting\DefaultIcon" "" '"$INSTDIR\${APP_EXE}",0'
    WriteRegStr HKCU "Software\Classes\ConsoleLite.Meeting\shell\open\command" "" '"$INSTDIR\${APP_EXE}" "%1"'
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  !endif
SectionEnd

Section "$(STR_SEC_DESKTOP)" SecDesktop
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
  !insertmacro MUI_DESCRIPTION_TEXT ${SecMain} "$(STR_SEC_MAIN_DESC)"
  !insertmacro MUI_DESCRIPTION_TEXT ${SecDesktop} "$(STR_SEC_DESKTOP_DESC)"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Section "Uninstall"
  SetShellVarContext current

  ${If} ${FileExists} "$INSTDIR\${APP_EXE}"
    ClearErrors
    Delete "$INSTDIR\${APP_EXE}"
    ${If} ${Errors}
      MessageBox MB_ICONSTOP|MB_OK "$(STR_RUNNING_UNINSTALL)" /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}

  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\$(STR_UNINST_SHORTCUT).lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\卸载 ${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\Uninstall ${PRODUCT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT_NAME}"

  DeleteRegKey HKCU "${UNINST_KEY}"

  !if ${REGISTER_CLMEETING} == 1
    ReadRegStr $1 HKCU "Software\Classes\ConsoleLite.Meeting\shell\open\command" ""
    ${UnStrLoc} $2 $1 "$INSTDIR\${APP_EXE}" ">"
    ${If} $2 != ""
      ReadRegStr $0 HKCU "Software\Classes\.clmeeting" ""
      ${If} $0 == "ConsoleLite.Meeting"
        DeleteRegKey HKCU "Software\Classes\.clmeeting"
      ${EndIf}
      DeleteRegKey HKCU "Software\Classes\ConsoleLite.Meeting"
      System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
    ${EndIf}
  !endif

  ; 严格按构建期生成的精确文件清单逐项清理，绝不使用通配符，保护用户同目录下任意个人文件
  !include "${UNINSTALL_MANIFEST}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
