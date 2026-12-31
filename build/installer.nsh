; Included by electron-builder's NSIS installer (electron-builder.yml nsis.include).
; Three parts: customCheckAppRunning names an update in the installer's window,
; and customInstall grants a read right on the install folder, then opens the new
; version when the user opened Kangentic during a silent update.

; ---------------------------------------------------------------------------
; "Updating Kangentic..." in the installer's window during an update.
;
; On Windows a downloaded update installs as Kangentic opens
; (src/main/updater-launch-install.ts), and this window is all the user sees
; until the new version is up. The template's "Installing, please wait..." reads
; like a first install, so an update replaces that line. A first install keeps it.
;
; customCheckAppRunning is the template's first hook after it draws the line
; (installSection.nsh). Defining it replaces the template's own check for a
; running app, so the macro ends by running that same check, and this file has to
; supply the include and the variable the template then leaves out
; (include/allowOnlyOneInstallerInstance.nsh). The uninstaller uses the hook too,
; with no window to write to. tests/unit/nsis-update-text.test.ts pins each part
; of the template this relies on.
;
; The text follows $LANGUAGE, the installer's language, which NSIS takes from
; Windows. It is not a LangString: one that leaves out any language the installer
; bundles is a warning, and electron-builder makes warnings errors.

!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${ifNot} ${Silent}
    ${andIf} ${isUpdated}
      Push $0
      Push $1
      ${Select} $LANGUAGE
        ${Case} 2052 ; Chinese (Simplified)
          StrCpy $1 "正在更新 ${PRODUCT_NAME}..."
        ${Case} 1028 ; Chinese (Traditional)
          StrCpy $1 "正在更新 ${PRODUCT_NAME}..."
        ${Case} 1036 ; French
          StrCpy $1 "Mise à jour de ${PRODUCT_NAME}..."
        ${Case} 1031 ; German
          StrCpy $1 "${PRODUCT_NAME} wird aktualisiert..."
        ${Case} 1040 ; Italian
          StrCpy $1 "Aggiornamento di ${PRODUCT_NAME}..."
        ${Case2} 1034 3082 ; Spanish
          StrCpy $1 "Actualizando ${PRODUCT_NAME}..."
        ${Case} 1041 ; Japanese
          StrCpy $1 "${PRODUCT_NAME} を更新しています..."
        ${Case} 1042 ; Korean
          StrCpy $1 "${PRODUCT_NAME} 업데이트 중..."
        ${Case} 1049 ; Russian
          StrCpy $1 "Обновление ${PRODUCT_NAME}..."
        ${Case} 1046 ; Portuguese (Brazil)
          StrCpy $1 "Atualizando o ${PRODUCT_NAME}..."
        ${Case} 1055 ; Turkish
          StrCpy $1 "${PRODUCT_NAME} güncelleniyor..."
        ${Case} 1045 ; Polish
          StrCpy $1 "Aktualizowanie ${PRODUCT_NAME}..."
        ${Case} 1029 ; Czech
          StrCpy $1 "Aktualizace ${PRODUCT_NAME}..."
        ${Case} 1038 ; Hungarian
          StrCpy $1 "A ${PRODUCT_NAME} frissítése..."
        ${CaseElse}
          StrCpy $1 "Updating ${PRODUCT_NAME}..."
      ${EndSelect}
      ; The template's own way to its line of text (installSection.nsh).
      FindWindow $0 "#32770" "" $hwndparent
      FindWindow $0 "#32770" "" $hwndparent $0
      GetDlgItem $0 $0 1000
      SendMessage $0 ${WM_SETTEXT} 0 "STR:$1"
      Pop $1
      Pop $0
    ${endif}
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend

; ---------------------------------------------------------------------------
; Grant ALL APPLICATION PACKAGES (S-1-15-2-1) read access to the install folder.
;
; Since Electron 44.5.0 (electron/electron#54484, the backport of #54382 for
; issue #51761), the browser process checks, before it starts any child
; process, that the sandbox's restricted token can read icudtl.dat. When the
; install folder's ACL carries an AppContainer package entry (S-1-15-2-*) but
; no ALL APPLICATION PACKAGES grant, startup aborts with a FATAL in the log.
; The check is unconditional: --no-sandbox, --disable-gpu-sandbox and
; --in-process-gpu do not get past it. Program Files inherits the grant, so
; Chrome never hits this. A per-user install under %LOCALAPPDATA%\Programs,
; which is where this oneClick, perMachine: false installer puts Kangentic,
; does not. Those machines were already broken on Electron 41, as a GPU crash
; loop ending in "GPU process isn't usable. Goodbye."
;
; customInstall runs on every install AND every auto-update: electron-updater
; re-runs this installer with --updated, and the update deletes and recreates
; $INSTDIR, which drops any ACL set on it before. So the grant has to run each
; time, not once.
;
; The (OI)(CI) inheritance flags reach the files already extracted, because
; icacls propagates an inheritable entry to existing children.
;
; A failure is logged and the install carries on: a missing grant only matters
; on machines with the stray AppContainer entry, and aborting a oneClick
; install would break every machine instead.
;
; Delete the grant once electron-builder ships the same grant itself:
; electron-userland/electron-builder#10242.
; tests/unit/nsis-acl-grant.test.ts fails when it does.

!macro customInstall
  ${if} $installMode == "CurrentUser"
    Push $0
    nsExec::ExecToLog '"$SYSDIR\icacls.exe" "$INSTDIR" /grant *S-1-15-2-1:(OI)(CI)(RX)'
    Pop $0
    ${if} $0 != "0"
      DetailPrint "Could not grant ALL APPLICATION PACKAGES read access to $INSTDIR (icacls returned $0)"
    ${endif}
    Pop $0
  ${endif}
  !insertmacro openAfterQuitUpdate
!macroend

; ---------------------------------------------------------------------------
; Open the new version when the user opened Kangentic during a silent update.
;
; A quit installs silently and opens nothing when it is done. Kangentic opened
; again meanwhile leaves this empty file beside the installer and ends
; (REOPEN_NOTE_NAME in src/main/updater-launch-install.ts), because the check for
; a running app would close it. --force-run makes the template open the app
; itself, so that case is left to it. The start is the template's own StartApp
; (common.nsh), which cannot be inserted twice because it declares a variable.
; It runs after the grant above, which the new version may need to start.
;
; One gap is accepted: a click in the moment between this check and the
; installer's end leaves a file nobody reads, so it opens nothing. The next
; click opens the new version.

!macro openAfterQuitUpdate
  ${if} ${isUpdated}
  ${andIfNot} ${isForceRun}
  ${andIf} ${FileExists} "$EXEDIR\reopen-after-update"
    Delete "$EXEDIR\reopen-after-update"
    Push $0
    ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    Pop $0
  ${endif}
!macroend
