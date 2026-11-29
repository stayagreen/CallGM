# CallGM 虚拟机号池全自动一键部署脚本
# 功能：自动检测/安装 Node.js 与 Chrome、拉取最新号池客户端、配置开机自启、自动拉起 Flow 浏览器与一键入池向导页

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProgressPreference = 'SilentlyContinue'

try {
    Set-ExecutionPolicy -ExecutionPolicy Bypass -Scope Process -Force -ErrorAction SilentlyContinue
} catch {}

if (Get-Command chcp -ErrorAction SilentlyContinue) {
    chcp 65001 | Out-Null
}

$SERVER_BASE_URL = "__SERVER_ORIGIN__"
if ($SERVER_BASE_URL -eq "__SERVER_ORIGIN__") {
    $SERVER_BASE_URL = "http://localhost:4000"
}

$INSTALL_DIR = Join-Path $HOME "CallGM_Pool_Worker"
$RUNTIME_DIR = Join-Path $INSTALL_DIR "runtime"
$PORTABLE_NODE_DIR = Join-Path $RUNTIME_DIR "node"
$ZIP_PATH = Join-Path $INSTALL_DIR "worker_pkg.zip"

New-Item -ItemType Directory -Path $INSTALL_DIR -Force | Out-Null
New-Item -ItemType Directory -Path $RUNTIME_DIR -Force | Out-Null
Set-Location $INSTALL_DIR

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   CallGM AI 视频账号池 · 任意电脑全自动一键部署向导" -ForegroundColor Cyan
Write-Host "   主服务器: $SERVER_BASE_URL" -ForegroundColor DarkCyan
Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host ""

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $combined = @($PORTABLE_NODE_DIR, $machinePath, $userPath) | Where-Object { $_ -and $_.Trim() -ne "" }
    $env:Path = ($combined -join ";")
}

Refresh-ProcessPath

# 1. 自动检测并安装 Node.js（免手动配置，优先本机/便携版）
function Ensure-NodeJs {
    if ((Get-Command node -ErrorAction SilentlyContinue) -and (Get-Command npm -ErrorAction SilentlyContinue)) {
        $ver = (& node -v 2>$null)
        Write-Host "[1/5] 已检测到 Node.js $ver" -ForegroundColor Green
        return $true
    }

    if (Test-Path (Join-Path $PORTABLE_NODE_DIR "node.exe")) {
        $env:Path = "$PORTABLE_NODE_DIR;$env:Path"
        Write-Host "[1/5] 已加载内置便携版 Node.js" -ForegroundColor Green
        return $true
    }

    Write-Host "[1/5] 未检测到 Node.js，正在自动下载并配置便携版 Node.js LTS（无需手动点击）..." -ForegroundColor Yellow

    $nodeZip = Join-Path $RUNTIME_DIR "node-lts.zip"
    $nodeVersion = "v20.18.1"
    $arch = if ([Environment]::Is64BitOperatingSystem) { "win-x64" } else { "win-x86" }
    $urls = @(
        "https://npmmirror.com/mirrors/node/$nodeVersion/node-$nodeVersion-$arch.zip",
        "https://nodejs.org/dist/$nodeVersion/node-$nodeVersion-$arch.zip"
    )

    $downloaded = $false
    foreach ($u in $urls) {
        try {
            Write-Host "      正在下载: $u" -ForegroundColor Gray
            Invoke-WebRequest -Uri $u -OutFile $nodeZip -TimeoutSec 180 -ErrorAction Stop
            if ((Test-Path $nodeZip) -and ((Get-Item $nodeZip).Length -gt 10MB)) {
                $downloaded = $true
                break
            }
        } catch {
            Write-Host "      镜像尝试失败，切换备用源..." -ForegroundColor DarkYellow
        }
    }

    if ($downloaded) {
        try {
            $extractTmp = Join-Path $RUNTIME_DIR "node_tmp"
            if (Test-Path $extractTmp) { Remove-Item $extractTmp -Recurse -Force }
            Expand-Archive -Path $nodeZip -DestinationPath $extractTmp -Force
            $inner = Get-ChildItem -Path $extractTmp -Directory | Select-Object -First 1
            if ($inner) {
                if (Test-Path $PORTABLE_NODE_DIR) { Remove-Item $PORTABLE_NODE_DIR -Recurse -Force }
                Move-Item -Path $inner.FullName -Destination $PORTABLE_NODE_DIR -Force
            }
            Remove-Item $extractTmp -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item $nodeZip -Force -ErrorAction SilentlyContinue
            $env:Path = "$PORTABLE_NODE_DIR;$env:Path"
            if (Test-Path (Join-Path $PORTABLE_NODE_DIR "node.exe")) {
                Write-Host "[1/5] 便携版 Node.js 安装完成！" -ForegroundColor Green
                return $true
            }
        } catch {
            Write-Host "      解压便携版 Node.js 失败: $($_.Exception.Message)" -ForegroundColor Red
        }
    }

    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "      尝试通过 winget 静默安装 Node.js LTS..." -ForegroundColor Yellow
        winget install -e --id OpenJS.NodeJS.LTS --silent --accept-package-agreements --accept-source-agreements
        Refresh-ProcessPath
        if (Get-Command node -ErrorAction SilentlyContinue) {
            Write-Host "[1/5] Node.js 安装成功！" -ForegroundColor Green
            return $true
        }
    }

    Write-Host "[错误] 自动安装 Node.js 失败，请检查网络连接后重试。" -ForegroundColor Red
    return $false
}

# 2. 自动检测并安装 Google Chrome
function Find-ChromeExe {
    $candidates = @(
        "C:\Program Files\Google\Chrome\Application\chrome.exe",
        "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    return $null
}

function Ensure-Chrome {
    $chrome = Find-ChromeExe
    if ($chrome) {
        Write-Host "[2/5] 已检测到 Google Chrome: $chrome" -ForegroundColor Green
        return $chrome
    }

    Write-Host "[2/5] 未检测到 Google Chrome，正在自动静默安装..." -ForegroundColor Yellow

    if (Get-Command winget -ErrorAction SilentlyContinue) {
        try {
            winget install -e --id Google.Chrome --silent --accept-package-agreements --accept-source-agreements
            $chrome = Find-ChromeExe
            if ($chrome) {
                Write-Host "[2/5] Google Chrome 安装成功: $chrome" -ForegroundColor Green
                return $chrome
            }
        } catch {}
    }

    try {
        $chromeInstaller = Join-Path $RUNTIME_DIR "ChromeSetup.exe"
        Write-Host "      正在下载官方 Google Chrome 安装程序..." -ForegroundColor Gray
        Invoke-WebRequest -Uri "https://dl.google.com/chrome/install/latest/chrome_installer.exe" -OutFile $chromeInstaller -TimeoutSec 120 -ErrorAction Stop
        Write-Host "      正在静默安装 Chrome（预计 20-60 秒）..." -ForegroundColor Gray
        Start-Process -FilePath $chromeInstaller -ArgumentList "/silent /install" -Wait
        Remove-Item $chromeInstaller -Force -ErrorAction SilentlyContinue
        for ($i = 0; $i -lt 20; $i++) {
            $chrome = Find-ChromeExe
            if ($chrome) {
                Write-Host "[2/5] Google Chrome 安装成功: $chrome" -ForegroundColor Green
                return $chrome
            }
            Start-Sleep -Seconds 2
        }
    } catch {
        Write-Host "      自动安装 Chrome 遇到网络限制: $($_.Exception.Message)" -ForegroundColor DarkYellow
    }

    Write-Host "[提示] 暂未检测到 Chrome，稍后如浏览器未自动弹出，可手动安装 Chrome 后重新运行本脚本。" -ForegroundColor Yellow
    return $null
}

if (!(Ensure-NodeJs)) {
    Read-Host "按回车键退出..."
    exit 1
}

$detectedChrome = Ensure-Chrome

# 3. 拉取最新版客户端程序包
Write-Host "[3/5] 正在同步 CallGM 号池客户端..." -ForegroundColor Cyan
$VERSION_FILE = Join-Path $INSTALL_DIR ".worker_version"
$localVersion = if (Test-Path $VERSION_FILE) { (Get-Content -LiteralPath $VERSION_FILE -Raw -ErrorAction SilentlyContinue).Trim() } else { "" }
$remoteVersion = ""
try {
    $remoteVersion = (Invoke-RestMethod -Uri "$SERVER_BASE_URL/api/worker/version" -TimeoutSec 5 -ErrorAction Stop).ToString().Trim()
} catch {}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

$needsDownload = !(Test-Path (Join-Path $INSTALL_DIR "worker.ts")) -or ($remoteVersion -ne "" -and $remoteVersion -ne "missing" -and $remoteVersion -ne "error" -and $remoteVersion -ne $localVersion)
if ($needsDownload) {
    try {
        Invoke-WebRequest -Uri "$SERVER_BASE_URL/api/worker/download" -OutFile $ZIP_PATH -TimeoutSec 120 -ErrorAction Stop
        Expand-Archive -Path $ZIP_PATH -DestinationPath $INSTALL_DIR -Force
        Remove-Item $ZIP_PATH -Force -ErrorAction SilentlyContinue
        if ($remoteVersion -ne "" -and $remoteVersion -ne "missing" -and $remoteVersion -ne "error") {
            Write-Utf8NoBom -Path $VERSION_FILE -Content $remoteVersion
        }
        Write-Host "[3/5] 客户端程序包已同步完成！" -ForegroundColor Green
    } catch {
        if (!(Test-Path (Join-Path $INSTALL_DIR "worker.ts"))) {
            Write-Host "[错误] 无法从主服务器下载客户端: $($_.Exception.Message)" -ForegroundColor Red
            Read-Host "按回车键退出..."
            exit 1
        }
    }
} else {
    Write-Host "[3/5] 客户端已是最新版本 ($localVersion)" -ForegroundColor Green
}

# 自动写入基础配置（不覆盖已有的 WORKER_TOKEN，严格无 BOM UTF-8）
$CONFIG_FILE = Join-Path $INSTALL_DIR "config.json"
$cfgObj = @{}
if (Test-Path $CONFIG_FILE) {
    try {
        $rawCfg = Get-Content -LiteralPath $CONFIG_FILE -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($prop in $rawCfg.PSObject.Properties) {
            $cfgObj[$prop.Name] = $prop.Value
        }
    } catch {}
}
$cfgObj["SERVER_URL"] = $SERVER_BASE_URL
if (-not $cfgObj.ContainsKey("WORKER_MODE") -or [string]::IsNullOrWhiteSpace($cfgObj["WORKER_MODE"])) {
    $cfgObj["WORKER_MODE"] = "pool"
}
if (-not $cfgObj.ContainsKey("POOL_GROUP") -or [string]::IsNullOrWhiteSpace($cfgObj["POOL_GROUP"])) {
    $cfgObj["POOL_GROUP"] = "default"
}
Write-Utf8NoBom -Path $CONFIG_FILE -Content ($cfgObj | ConvertTo-Json -Depth 4)

# 如有检测到 Chrome 路径，写入 data/config.json 供客户端自动使用（严格无 BOM UTF-8）
if ($detectedChrome) {
    $dataDir = Join-Path $INSTALL_DIR "data"
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    $localDataCfg = Join-Path $dataDir "config.json"
    $dObj = @{}
    if (Test-Path $localDataCfg) {
        try {
            $parsed = Get-Content -LiteralPath $localDataCfg -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($prop in $parsed.PSObject.Properties) { $dObj[$prop.Name] = $prop.Value }
        } catch {}
    }
    $dObj["chromePath"] = $detectedChrome
    Write-Utf8NoBom -Path $localDataCfg -Content ($dObj | ConvertTo-Json -Depth 4)
}

# 4. 安装依赖
if (!(Test-Path (Join-Path $INSTALL_DIR "node_modules"))) {
    Write-Host "[4/5] 首次部署，正在自动安装运行依赖..." -ForegroundColor Cyan
    $env:PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = "true"
    $env:PUPPETEER_SKIP_DOWNLOAD = "true"
    & npm install --registry=https://registry.npmmirror.com --no-audit --no-fund
    Write-Host "[4/5] 运行依赖安装完成！" -ForegroundColor Green
} else {
    Write-Host "[4/5] 运行依赖已就绪" -ForegroundColor Green
}

# 5. 生成守护启动脚本 + 开机自启 + 桌面快捷方式
$RUN_BAT = Join-Path $INSTALL_DIR "run_pool_worker.bat"
$batContent = @"
@echo off
chcp 65001 >nul
title CallGM 虚拟机号池节点
cd /d "$INSTALL_DIR"
set "PATH=$PORTABLE_NODE_DIR;%PATH%"
set "CALLGM_POOL_BOOTSTRAP=1"
set "CALLGM_SERVER_URL=$SERVER_BASE_URL"
:loop
npx tsx worker.ts
if %errorlevel% equ 99 goto stop
echo [号池守护] 进程已退出，3秒后自动重启...
timeout /t 3 /nobreak >nul
goto loop
:stop
pause
"@
Write-Utf8NoBom -Path $RUN_BAT -Content $batContent

# 写入 Windows 开机自启快捷方式（最小化启动，重启虚拟机自动重连号池）
try {
    $startupDir = [Environment]::GetFolderPath("Startup")
    $desktopDir = [Environment]::GetFolderPath("Desktop")
    $wsh = New-Object -ComObject WScript.Shell

    $startupLnk = $wsh.CreateShortcut((Join-Path $startupDir "CallGM_Pool_Worker.lnk"))
    $startupLnk.TargetPath = $RUN_BAT
    $startupLnk.WorkingDirectory = $INSTALL_DIR
    $startupLnk.WindowStyle = 7
    $startupLnk.Save()

    $desktopLnk = $wsh.CreateShortcut((Join-Path $desktopDir "启动CallGM号池节点.lnk"))
    $desktopLnk.TargetPath = $RUN_BAT
    $desktopLnk.WorkingDirectory = $INSTALL_DIR
    $desktopLnk.Save()

    Write-Host "[5/5] 已配置 Windows 开机自启与桌面快捷方式！" -ForegroundColor Green
} catch {
    Write-Host "[5/5] 启动脚本已生成（跳过快捷方式创建）" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Green
Write-Host "  准备就绪！正在启动号池客户端并自动打开 Flow 浏览器..." -ForegroundColor Green
Write-Host "  请按浏览器打开的向导页提示：登录 Google 后点击「申请加入号池」即可。" -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
Write-Host ""

$env:CALLGM_POOL_BOOTSTRAP = "1"
$env:CALLGM_SERVER_URL = $SERVER_BASE_URL

while ($true) {
    & npx tsx worker.ts
    if ($LASTEXITCODE -eq 99) { break }
    Write-Host "[号池守护] 进程已退出，3秒后自动重启..." -ForegroundColor Yellow
    Start-Sleep -Seconds 3
}
