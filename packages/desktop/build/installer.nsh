; Custom NSIS hooks for safe Windows installation replacement (issue #13138).
;
; Addresses three defects in electron-builder 26.18.0's default NSIS templates
; when replacing an existing install on a separate volume from %TEMP%:
;   1. PowerShell 5.1 scalar .Count bug in FIND_PROCESS: a single surviving
;      Paseo.exe returns $null for .Count, causing NSIS to miss it.
;   2. installSection.nsh skips CHECK_APP_RUNNING in elevated UAC inner
;      instances (${UAC_IsInnerInstance}), deferring to the already-shipped
;      old uninstaller (which still has the PowerShell 5.1 scalar .Count bug
;      and cross-volume Rename behavior).
;   3. Cross-volume MoveFile/Nsis7z fallback can wipe resources/ and registry
;      entries or leave DisplayVersion ahead of a locked Paseo.exe with exit 0.
;
; PowerShell exit code contract:
;   10 = clean / verified
;   20 = running process found strictly inside target install dir
;   21 = confirmed file lock (IOException / UnauthorizedAccessException)
;   22 = confirmed missing installed file (Test-Path false)
;   23 = confirmed executable version mismatch
;   30 = probe unavailable (e.g. Constrained Language Mode or runtime error)

!define PASEO_PS_FIND_PROCESSES "try{$$d=$$env:PASEO_INSTDIR.Replace('/','\').TrimEnd('\')+'\';$$s=[int]$$env:PASEO_PID;$$p=@(Get-CimInstance Win32_Process|?{$$_.ProcessId -ne $$s -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d,'OrdinalIgnoreCase')});if($$p.Count -gt 0){exit 20};exit 10}catch{exit 30}"
!define PASEO_PS_STOP_PROCESSES "try{$$d=$$env:PASEO_INSTDIR.Replace('/','\').TrimEnd('\')+'\';$$s=[int]$$env:PASEO_PID;@(Get-CimInstance Win32_Process|?{$$_.ProcessId -ne $$s -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d,'OrdinalIgnoreCase')})|%{Stop-Process -Id $$_.ProcessId -Force -EA 0};exit 10}catch{exit 30}"
!define PASEO_PS_CHECK_REPLACEABLE "if($$ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage'){exit 30};try{$$d=$$env:PASEO_INSTDIR;if(!(Test-Path -LiteralPath $$d -PathType Container)){exit 10};$$k=$$env:PASEO_SKIP_FILE;$$w=65538;$$r=65536;$$s=[IO.FileShare]7;foreach($$f in [IO.Directory]::GetFiles($$d,'*','AllDirectories')){if($$k -and $$f.Equals($$k,'OrdinalIgnoreCase')){continue};try{$$q=if([IO.File]::GetAttributes($$f)-band 1){$$r}else{$$w};(New-Object IO.FileStream($$f,'Open',[Security.AccessControl.FileSystemRights]$$q,$$s,1,'None')).Dispose()}catch [IO.IOException]{if(Test-Path -LiteralPath $$f){Write-Output $$f;exit 21}}catch [UnauthorizedAccessException]{Write-Output $$f;exit 21}};exit 10}catch [UnauthorizedAccessException]{Write-Output $$d;exit 21}catch{exit 30}"
!define PASEO_PS_VERIFY_INSTALLED "try{$$e=Join-Path $$env:PASEO_INSTDIR $$env:PASEO_EXE;$$a=Join-Path $$env:PASEO_INSTDIR 'resources\app.asar';$$v=$$env:PASEO_VER;if(!(Test-Path -LiteralPath $$e -PathType Leaf)-or!(Test-Path -LiteralPath $$a -PathType Leaf)){exit 22};$$vi=(Get-Item -LiteralPath $$e).VersionInfo;$$fv=$$vi.FileVersion;$$pv=$$vi.ProductVersion;if($$fv -eq $$v -or $$pv -eq $$v -or $$pv -eq ($$v+'.0')){exit 10};$$sv=(Get-Item -LiteralPath $$env:PASEO_SETUP_EXE).VersionInfo.FileVersion;if($$sv -and $$fv -eq $$sv){exit 10};$$r=if($$fv){$$fv}else{$$pv};Write-Output $$r;exit 23}catch{exit 30}"

!macro PASEO_TRIM_CRLF VAR
  !define _paseoTrimId ${__LINE__}
  Push $0
  paseoTrimLoop_${_paseoTrimId}:
    StrCpy $0 ${VAR} 1 -1
    ${If} $0 == "$\r"
    ${OrIf} $0 == "$\n"
      StrCpy ${VAR} ${VAR} -1
      Goto paseoTrimLoop_${_paseoTrimId}
    ${EndIf}
  Pop $0
  !undef _paseoTrimId
!macroend

!macro PASEO_DEFINE_GUARD_BODY
  Push $0
  Push $1
  Push $2
  Push $R0
  Push $R1
  Push $R2

  ${If} $paseoGuardDir == ""
    Goto done
  ${EndIf}
  ${IfNot} ${FileExists} "$paseoGuardDir\*.*"
    Goto done
  ${EndIf}

  InitPluginsDir
  StrCpy $paseoPsExe "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} "$paseoPsExe"
    DetailPrint "PowerShell unavailable; skipping pre-uninstall probe."
    Goto done
  ${EndIf}

  System::Call 'kernel32::GetCurrentProcessId() i .r0'
  StrCpy $paseoSelfPid "$0"
  StrCpy $1 "$paseoGuardDir"
  StrCpy $2 "$paseoSkipFile"
  System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_INSTDIR", w r1)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_PID", w r0)'
  System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_SKIP_FILE", w r2)'

  retryAll:
    ${If} ${isUpdated}
      Sleep 300
    ${EndIf}

    ; Stage 1A: Detect processes whose executable resides strictly under $paseoGuardDir\.
    ; Never widen to image-name taskkill if the path-scoped probe is unavailable.
    nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_FIND_PROCESSES}"`
    Pop $R0
    ${If} $R0 != 10
    ${AndIf} $R0 != 20
      DetailPrint "Process inspection probe unavailable (code $R0); continuing to file lock check."
      Goto checkLocks
    ${EndIf}

    ${If} $R0 == 20
      ${If} ${isUpdated}
        ; Give an exiting app a brief window to finish shutting down cleanly.
        Sleep 1000
        nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_FIND_PROCESSES}"`
        Pop $R0
        ${If} $R0 == 10
          Goto checkLocks
        ${EndIf}
        ${If} $R0 != 20
          DetailPrint "Process inspection probe unavailable (code $R0); continuing to file lock check."
          Goto checkLocks
        ${EndIf}
        Goto doStop
      ${EndIf}

      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStop
      SetErrorLevel 2
      Quit

      doStop:
        DetailPrint "$(appClosing)"
        nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_STOP_PROCESSES}"`
        Pop $R0
        Sleep 300

        StrCpy $R1 0
        stopLoop:
          IntOp $R1 $R1 + 1

          nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_FIND_PROCESSES}"`
          Pop $R0
          ${If} $R0 == 10
            Goto checkLocks
          ${EndIf}
          ${If} $R0 != 20
            DetailPrint "Process inspection probe unavailable (code $R0); continuing to file lock check."
            Goto checkLocks
          ${EndIf}

          Sleep 1000
          nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_STOP_PROCESSES}"`
          Pop $R0
          nsExec::Exec `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_FIND_PROCESSES}"`
          Pop $R0
          ${If} $R0 == 10
            Goto checkLocks
          ${EndIf}
          ${If} $R0 != 20
            DetailPrint "Process inspection probe unavailable (code $R0); continuing to file lock check."
            Goto checkLocks
          ${EndIf}

          DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
          Sleep 2000

          ${If} $R1 > 1
            MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY stopLoop
            SetErrorLevel 2
            Quit
          ${Else}
            Goto stopLoop
          ${EndIf}
    ${EndIf}

  ; Stage 1B: Non-destructive replaceability probe before old-uninstaller.exe runs.
  ; Catches external file locks (both FileShare.None and FileShare.Read without
  ; Delete share) and unkillable executable mappings without killing external
  ; processes or modifying the existing installation. If the probe itself is
  ; unavailable (e.g. Constrained Language Mode -> exit 30), skip instead of
  ; blocking healthy upgrades.
  checkLocks:
    StrCpy $R1 0
    lockLoop:
      nsExec::ExecToStack `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_CHECK_REPLACEABLE}"`
      Pop $R0
      Pop $R2
      ${If} $R0 == 10
        Goto done
      ${EndIf}
      ${If} $R0 != 21
        DetailPrint "File replaceability probe unavailable (code $R0); continuing."
        Goto done
      ${EndIf}

      !insertmacro PASEO_TRIM_CRLF $R2
      DetailPrint "Installation file is currently in use: $R2"
      IntOp $R1 $R1 + 1
      ${If} $R1 < 5
        Sleep 1000
        Goto lockLoop
      ${EndIf}

      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Paseo cannot be updated because a file in the installation folder is in use by another program:$\r$\n$\r$\n$R2$\r$\n$\r$\nClose the program using this file and click Retry, or click Cancel to keep your current installation unchanged." /SD IDCANCEL IDRETRY retryAll
      SetErrorLevel 2
      Quit

  done:
    Pop $R2
    Pop $R1
    Pop $R0
    Pop $2
    Pop $1
    Pop $0
!macroend

!macro customHeader
  Var /GLOBAL paseoPsExe
  Var /GLOBAL paseoGuardDir
  Var /GLOBAL paseoSelfPid
  Var /GLOBAL paseoSkipFile
  !ifndef BUILD_UNINSTALLER
    Var /GLOBAL paseoPrevDir
    Function PaseoGuardInstallDir
      !insertmacro PASEO_DEFINE_GUARD_BODY
    FunctionEnd
  !else
    Function un.PaseoGuardInstallDir
      !insertmacro PASEO_DEFINE_GUARD_BODY
    FunctionEnd
  !endif
!macroend

!ifndef BUILD_UNINSTALLER
  ; installSection.nsh skips CHECK_APP_RUNNING in elevated UAC inner instances.
  ; Run the pre-uninstall guard here so elevated per-machine updates are protected
  ; before Section "install" launches old-uninstaller.exe.
  !macro customInit
    ${If} ${UAC_IsInnerInstance}
      StrCpy $paseoSkipFile ""
      StrCpy $paseoGuardDir "$perMachineInstallationFolder"
      ${If} $paseoGuardDir == ""
        StrCpy $paseoGuardDir "$INSTDIR"
      ${EndIf}
      Call PaseoGuardInstallDir

      ${If} $perUserInstallationFolder != ""
      ${AndIf} $perUserInstallationFolder != $paseoGuardDir
        StrCpy $paseoGuardDir "$perUserInstallationFolder"
        Call PaseoGuardInstallDir
      ${EndIf}
    ${EndIf}
  !macroend
!endif

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    StrCpy $paseoSkipFile ""
    StrCpy $paseoGuardDir "$INSTDIR"
    Call PaseoGuardInstallDir

    ReadRegStr $paseoPrevDir SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $paseoPrevDir != ""
    ${AndIf} $paseoPrevDir != "$INSTDIR"
      StrCpy $paseoGuardDir "$paseoPrevDir"
      Call PaseoGuardInstallDir
    ${EndIf}

    ${If} $installMode == "all"
      ReadRegStr $paseoPrevDir HKEY_CURRENT_USER "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $paseoPrevDir != ""
      ${AndIf} $paseoPrevDir != "$INSTDIR"
        StrCpy $paseoGuardDir "$paseoPrevDir"
        Call PaseoGuardInstallDir
      ${EndIf}
    ${EndIf}
  !else
    StrCpy $paseoSkipFile "$INSTDIR\${UNINSTALL_FILENAME}"
    StrCpy $paseoGuardDir "$INSTDIR"
    Call un.PaseoGuardInstallDir
  !endif
!macroend

!ifdef BUILD_UNINSTALLER
  ; Guard future uninstallers against cross-volume MoveFile succeeding while
  ; leaving a mapped Paseo.exe behind: if Paseo.exe still exists after
  ; un.atomicRMDir, restore every file and abort before deleting registry keys.
  !macro customRemoveFiles
    ${if} ${isUpdated}
      CreateDirectory "$PLUGINSDIR\old-install"

      Push ""
      Call un.atomicRMDir
      Pop $R0

      ${if} $R0 == 0
      ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        StrCpy $R0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${endif}

      ${if} $R0 != 0
        DetailPrint "File is busy, aborting: $R0"

        Push ""
        Call un.restoreFiles
        Pop $R0

        Abort `Can't rename "$INSTDIR" to "$PLUGINSDIR\old-install".`
      ${endif}
    ${endif}

    SetOutPath $TEMP
    RMDir /r $INSTDIR
  !macroend
!endif

!ifndef BUILD_UNINSTALLER
  ; Post-extract verification: never allow a silent overwrite failure (such as
  ; extractUsing7za's non-atomic Nsis7z fallback) to leave DisplayVersion ahead
  ; of Paseo.exe on disk or exit with code 0. Never delete InstallLocation, and
  ; never treat an unavailable verification probe (exit 30 / CLM) as a failure.
  !macro customInstall
    Push $0
    Push $1
    Push $2
    Push $R0
    Push $R1
    Push $R2
    Push $R3

    StrCpy $paseoPsExe "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${OrIfNot} ${FileExists} "$INSTDIR\resources\app.asar"
      Goto verifyMissing
    ${EndIf}

    ${If} ${FileExists} "$paseoPsExe"
      StrCpy $0 "$INSTDIR"
      StrCpy $1 "${APP_EXECUTABLE_FILENAME}"
      StrCpy $2 "${VERSION}"
      System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_INSTDIR", w r0)'
      System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_EXE", w r1)'
      System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_VER", w r2)'
      StrCpy $0 "$EXEPATH"
      System::Call 'kernel32::SetEnvironmentVariableW(w "PASEO_SETUP_EXE", w r0)'
      nsExec::ExecToStack `"$paseoPsExe" -NoProfile -NonInteractive -Command "${PASEO_PS_VERIFY_INSTALLED}"`
      Pop $R0
      Pop $R1
      ${If} $R0 == 10
        Goto verifyDone
      ${ElseIf} $R0 == 23
        !insertmacro PASEO_TRIM_CRLF $R1
        Goto verifyVersionMismatch
      ${ElseIf} $R0 == 22
        Goto verifyMissing
      ${EndIf}
      DetailPrint "PowerShell post-install verification unavailable (code $R0); checking PE version natively."
    ${EndIf}

    ; Native zero-PowerShell fallback: compare major.minor.patch against installer
    ; for stable releases only. Numeric PE fixed file versions are lossy for
    ; prereleases (e.g. 0.13.4-beta.1 is stamped as 0.13.0.1 in Paseo.exe by
    ; resedit vs 0.13.4.0 in setup VIProductVersion), so skip numeric comparison
    ; when ${VERSION} contains '-'.
    ${StrContains} $0 "-" "${VERSION}"
    ${If} $0 != ""
      DetailPrint "Skipping numeric PE version fallback for prerelease ${VERSION}."
      Goto verifyDone
    ${EndIf}
    ClearErrors
    GetDllVersion "$INSTDIR\${APP_EXECUTABLE_FILENAME}" $R0 $R1
    IfErrors verifyDone
    GetDllVersion "$EXEPATH" $R2 $R3
    IfErrors verifyDone
    IntOp $0 $R1 >> 16
    IntOp $0 $0 & 0xFFFF
    IntOp $1 $R3 >> 16
    IntOp $1 $1 & 0xFFFF
    ${If} $R0 != $R2
    ${OrIf} $0 != $1
      IntOp $1 $R0 >> 16
      IntOp $1 $1 & 0xFFFF
      IntOp $2 $R0 & 0xFFFF
      StrCpy $R1 "$1.$2.$0"
      Goto verifyVersionMismatch
    ${EndIf}
    Goto verifyDone

    verifyVersionMismatch:
      DetailPrint "Install verification failed: ${APP_EXECUTABLE_FILENAME} version ($R1) does not match ${VERSION}."
      ; Never leave DisplayVersion ahead of the executable on disk, while keeping
      ; InstallLocation intact so re-running the installer recovers the same folder.
      ${If} $R1 != ""
        WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion" "$R1"
      ${Else}
        DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "Paseo could not finish replacing the files in $INSTDIR (expected ${VERSION}, found $R1). Close any program using files in that folder and run the installer again." /SD IDOK
      SetErrorLevel 2
      Quit

    verifyMissing:
      DetailPrint "Install verification failed: expected application files are missing from $INSTDIR."
      ; Remove the misleading DisplayVersion claim while keeping InstallLocation
      ; intact so re-running the installer recovers the same folder.
      DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "DisplayVersion"
      MessageBox MB_OK|MB_ICONEXCLAMATION "Paseo could not finish replacing the files in $INSTDIR (required files are missing). Close any program using files in that folder and run the installer again." /SD IDOK
      SetErrorLevel 2
      Quit

    verifyDone:
      Pop $R3
      Pop $R2
      Pop $R1
      Pop $R0
      Pop $2
      Pop $1
      Pop $0
  !macroend
!endif
