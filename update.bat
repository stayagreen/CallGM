@echo off
setlocal EnableExtensions DisableDelayedExpansion
title CallGM Updater
echo ============================================
echo   Updating CallGM from GitHub...
echo ============================================

pushd "%~dp0" || exit /b 1

for /f "delims=" %%B in ('git symbolic-ref --quiet HEAD') do if "%%B"=="refs/heads/main" goto :fetch
echo Could not confirm that the local main branch is checked out.
goto :failed

:fetch
echo.
echo 1. Pulling latest code...
git fetch origin main
if not errorlevel 1 goto :merge

echo Direct fetch failed. Trying another GitHub address from public DNS...
for /f "delims=" %%I in ('powershell.exe -NoProfile -NonInteractive -Command "$response = curl.exe -fsS --connect-timeout 5 --max-time 10 'https://dns.alidns.com/resolve?name=github.com&type=A'; if ($LASTEXITCODE -ne 0) { exit 1 }; foreach ($record in (ConvertFrom-Json -InputObject ($response -join ' ')).Answer) { if ($record.type -eq 1 -and $record.data -match '^[0-9]{1,3}(\.[0-9]{1,3}){3}$') { Write-Output $record.data } }"') do (
    git -c http.sslBackend=schannel -c "http.curloptResolve=" -c "http.curloptResolve=github.com:443:%%I" fetch origin main
    if not errorlevel 1 goto :merge
)
echo Could not fetch origin/main from GitHub.
goto :failed

:merge
git merge --ff-only FETCH_HEAD
if errorlevel 1 (
    echo Could not fast-forward the local main branch. See the Git message above.
    goto :failed
)

echo.
echo 2. Installing dependencies...
call npm install
if errorlevel 1 (
    echo Git update completed, but npm install failed.
    goto :failed
)

echo.
echo ============================================
echo   Update Complete!
echo ============================================
echo.
popd
pause
exit /b 0

:failed
echo.
echo Update Failed!
popd
pause
exit /b 1
