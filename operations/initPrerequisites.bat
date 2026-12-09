@echo off
setlocal

rem Resolve script folder and PowerShell script path
set "SCRIPT_DIR=%~dp0"
set "PS_SCRIPT=%SCRIPT_DIR%initPrerequisites.ps1"
set "WINDOWS_POWERSHELL=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

rem Choose PowerShell executable: prefer pwsh if available
where pwsh >nul 2>&1
if %errorlevel%==0 (
    set "PS_EXE=pwsh"
) else (
    where powershell.exe >nul 2>&1
    if %errorlevel%==0 (
        set "PS_EXE=powershell.exe"
    ) else (
        echo Error: No PowerShell executable found in PATH.
        exit /b 1
    )
)

rem Only the core script needs elevation. Keep the optional per-user setup in this process.
net session >nul 2>&1
if %errorlevel% neq 0 goto :elevate

echo Running initPrerequisites.ps1 with bypassed execution policy...
"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -NoLogo -File "%PS_SCRIPT%" %*
set "PREREQUISITES_STATUS=%errorlevel%"
goto :optional

:elevate
echo Requesting administrator privileges...
set "BCDEVTOOLSET_PREREQUISITES_ARGS=%*"
"%WINDOWS_POWERSHELL%" -NoProfile -Command "$arguments='-NoProfile -ExecutionPolicy Bypass -NoLogo -File '+[char]34+$env:PS_SCRIPT+[char]34; if($env:BCDEVTOOLSET_PREREQUISITES_ARGS){$arguments+=' '+$env:BCDEVTOOLSET_PREREQUISITES_ARGS}; $machinePwsh=Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell/7/pwsh.exe'; $elevatedShell=if(Test-Path -LiteralPath $machinePwsh -PathType Leaf){$machinePwsh}else{$env:WINDOWS_POWERSHELL}; try{exit (Start-Process -FilePath $elevatedShell -ArgumentList $arguments -Verb RunAs -Wait -PassThru -ErrorAction Stop).ExitCode}catch{Write-Host 'Prerequisite setup could not start with administrator privileges. Approve the elevation prompt and rerun setup.' -ForegroundColor Red;exit 1}"
set "PREREQUISITES_STATUS=%errorlevel%"

:optional
if not "%PREREQUISITES_STATUS%"=="0" goto :finish
if not defined BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT goto :finish
"%WINDOWS_POWERSHELL%" -NoProfile -ExecutionPolicy Bypass -NoLogo -File "%SCRIPT_DIR%initOptionalAlSymbolsMcp.ps1"
set "PREREQUISITES_STATUS=%errorlevel%"

:finish
endlocal & exit /b %PREREQUISITES_STATUS%
