; Windows NSIS installer hooks: stop the headless bridge host (`srsd.exe`)
; before the installer or uninstaller touches the installation directory.
;
; `srsd` outlives the UI on purpose (it keeps agent tasks running), so it holds
; `$INSTDIR\srsd.exe` and its PE image open. An upgrade that overwrites the file
; or an uninstall that deletes it fails while that process lives, and Windows
; cannot signal a console-less process. `srsd --stop` writes the stop request
; `<data dir>/agent/srsd.stop` and waits (up to 15 s) for `agent/endpoint.json`
; and `agent/token` to disappear, which works for every start mode. It is
; idempotent: with no endpoint published it prints `not running` and exits 0,
; so a first install or a second stop during the same upgrade succeeds too.
;
; The Windows data directory is derived from the running executable, not the
; working directory: `$INSTDIR\startup-data`, matching `appDirectoriesOverride`.
; That keeps the hook correct without passing `--data-dir`; a machine-wide
; `SRS_DATA_DIR` is honoured by `srsd` itself, exactly as for a manual stop.
;
; Tauri inserts these hooks from the bundled `installer.nsi`:
;   * `NSIS_HOOK_PREINSTALL` runs at the top of `Section Install`, after
;     `SetOutPath $INSTDIR` and before any file is copied.
;   * `NSIS_HOOK_PREUNINSTALL` runs at the top of `Section Uninstall`, before
;     any file, registry value or shortcut is removed.
; Both therefore see a resolved `$INSTDIR`. A failure to stop is only reported:
; aborting here would break silent installs (`/S`), and the existing NSIS
; in-use file handling stays the final authority.
;
; A stop failure (exit 1) means the endpoint survived the wait, e.g. the
; SSH Remote Studio app owns the loopback bridge rather than `srsd`, or a stale
; descriptor was left by a crash. The install continues; the app-running check
; and the regular file-copy error handling take over from there.
;
; Even after a successful stop the process may hold `srsd.exe` for a moment
; while it unwinds, which is the window in which an upgrade overwrite or an
; uninstall delete fails. A bounded wait (20 x 250 ms) that opens the file for
; writing detects that release; a failure there is only reported, because
; aborting would break silent installs (`/S`) and the NSIS in-use retry stays
; the final authority.
;
; Other platforms stop `srsd` the same way before an upgrade, but their
; packaging has no hook to do it automatically (see the release notes):
;   * macOS: run the old app's `Contents/MacOS/srsd --stop` before replacing the
;     `.app`.
;   * Linux: run the old AppImage's/installed `srsd --stop` before replacing it.

!include LogicLib.nsh

; Bounded wait for the stopped daemon to release its image file.
!ifndef SRS_RELEASE_ATTEMPTS
  !define SRS_RELEASE_ATTEMPTS 20
!endif
!ifndef SRS_RELEASE_INTERVAL_MS
  !define SRS_RELEASE_INTERVAL_MS 250
!endif

; Runs `srsd --stop` when this installation actually ships the daemon and then
; waits for `srsd.exe` to become writable again.
; `_label` makes the jump targets unique: NSIS labels are script-global, and
; this macro is inserted once per hook.
!macro srsStopDaemon _label
  IfFileExists "$INSTDIR\srsd.exe" 0 ${_label}_missing
    DetailPrint "Stopping srsd (headless agent bridge) in $INSTDIR"
    Push $0
    nsExec::ExecToLog '"$INSTDIR\srsd.exe" --stop'
    Pop $0
    ${If} $0 == "0"
      DetailPrint "srsd stopped."
    ${Else}
      DetailPrint "srsd --stop exited $0; continuing anyway."
    ${EndIf}
    Pop $0
    !insertmacro srsWaitForDaemonRelease ${_label}_wait
    Goto ${_label}_done
  ${_label}_missing:
    DetailPrint "srsd.exe is not installed in $INSTDIR; nothing to stop."
  ${_label}_done:
!macroend

; Waits (bounded) until `$INSTDIR\srsd.exe` can be opened for writing, i.e. the
; daemon has exited and released the image. Registers `$0`/`$R0` are saved
; because the hooks run inside sections that may still be using them.
!macro srsWaitForDaemonRelease _label
  ${If} ${FileExists} "$INSTDIR\srsd.exe"
    Push $0
    Push $R0
    StrCpy $0 0
    ${Do}
      IntOp $0 $0 + 1
      ; Re-check every pass: opening for append would create the file if it
      ; disappeared, and an empty `srsd.exe` is worse than no wait at all.
      ${IfNot} ${FileExists} "$INSTDIR\srsd.exe"
        ${ExitDo}
      ${EndIf}
      ClearErrors
      FileOpen $R0 "$INSTDIR\srsd.exe" a
      ${IfNot} ${Errors}
        FileClose $R0
        StrCpy $0 0
        ${ExitDo}
      ${EndIf}
      ${If} $0 >= ${SRS_RELEASE_ATTEMPTS}
        ${ExitDo}
      ${EndIf}
      Sleep ${SRS_RELEASE_INTERVAL_MS}
    ${Loop}
    ${If} $0 != 0
      ${If} ${FileExists} "$INSTDIR\srsd.exe"
        DetailPrint "srsd.exe is still locked after $0 attempts; leaving it to the installer's file-in-use handling."
      ${EndIf}
    ${EndIf}
    Pop $R0
    Pop $0
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro srsStopDaemon srs_stop_preinstall
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro srsStopDaemon srs_stop_preuninstall
!macroend