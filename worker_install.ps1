# CallGM 本地客户端一键启动脚本（免手动配置、免强制同步）
# 用法: 在目标电脑上打开 PowerShell 运行即可；启动后在浏览器登录 CallGM 网页即自动连接。

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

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

$INSTALL_DIR = Join-Path $HOME "AI_Worker"
$ZIP_PATH = Join-Path $INSTALL_DIR "worker_pkg.zip"

if (!(Test-Path "$INSTALL_DIR")) {
    New-Item -ItemType Directory -Path "$INSTALL_DIR" -Force | Out-Null
}
Set-Location "$INSTALL_DIR"

if (!(Get-Command node -ErrorAction SilentlyContinue) -or !(Get-Command npm -ErrorAction SilentlyContinue)) {
    Write-Host ""
    Write-Host "========================= [错误] 未检测到 Node.js 环境 =========================" -ForegroundColor Red
    Write-Host "请先安装 Node.js (推荐 LTS v18/v20+): https://nodejs.org/" -ForegroundColor Yellow
    Write-Host "安装完成后关闭当前窗口，重新打开 PowerShell 再次运行此命令即可。" -ForegroundColor Cyan
    Write-Host "===============================================================================" -ForegroundColor Red
    Read-Host "按回车键退出..."
    exit
}

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host "   CallGM 本地客户端 (登录即自动连接)     " -ForegroundColor Cyan
Write-Host "==========================================" -ForegroundColor Cyan

# 首次安装或检测到服务端客户端程序包版本升级时，自动下载更新（版本一致时零下载秒启，保留 config.json 与 node_modules）
$VERSION_FILE = Join-Path $INSTALL_DIR ".worker_version"
$localVersion = if (Test-Path $VERSION_FILE) { (Get-Content -LiteralPath $VERSION_FILE -Raw -ErrorAction SilentlyContinue).Trim() } else { "" }
$remoteVersion = ""
try {
    $remoteVersion = (Invoke-RestMethod -Uri "$SERVER_BASE_URL/api/worker/version" -TimeoutSec 3 -ErrorAction Stop).ToString().Trim()
} catch {}

$needsDownload = !(Test-Path (Join-Path $INSTALL_DIR "worker.ts")) -or ($remoteVersion -ne "" -and $remoteVersion -ne "missing" -and $remoteVersion -ne "error" -and $remoteVersion -ne $localVersion)
if ($needsDownload) {
    $reason = if (Test-Path (Join-Path $INSTALL_DIR "worker.ts")) { "检测到新版本客户端 ($remoteVersion)" } else { "首次运行" }
    Write-Host "[安装] $reason，正在拉取本地客户端程序包: $SERVER_BASE_URL/api/worker/download" -ForegroundColor Cyan
    try {
        Invoke-WebRequest -Uri "$SERVER_BASE_URL/api/worker/download" -OutFile "$ZIP_PATH" -ErrorAction Stop
        Expand-Archive -Path "$ZIP_PATH" -DestinationPath "$INSTALL_DIR" -Force
        Remove-Item "$ZIP_PATH" -ErrorAction SilentlyContinue
        if ($remoteVersion -ne "" -and $remoteVersion -ne "missing" -and $remoteVersion -ne "error") {
            Set-Content -LiteralPath $VERSION_FILE -Value $remoteVersion -Encoding ASCII -NoNewline
        }
        Write-Host "[安装] 客户端程序包已就绪！" -ForegroundColor Green
    } catch {
        if (!(Test-Path (Join-Path $INSTALL_DIR "worker.ts"))) {
            Write-Host "[错误] 下载客户端失败: $($_.Exception.Message)" -ForegroundColor Red
            Read-Host "按回车键退出..."
            exit
        } else {
            Write-Host "[提示] 检查更新失败，继续使用当前本地版本启动..." -ForegroundColor Yellow
        }
    }
}

if (!(Test-Path (Join-Path $INSTALL_DIR "node_modules"))) {
    Write-Host "[依赖] 首次运行，正在安装运行依赖..." -ForegroundColor Cyan
    $env:PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = "true"
    $env:PUPPETEER_SKIP_DOWNLOAD = "true"
    npm install --registry=https://registry.npmmirror.com --no-audit --no-fund
}

Write-Host ""
Write-Host "[就绪] 启动后无需任何配置，只需在浏览器登录 CallGM 网页即可自动连接使用！" -ForegroundColor Green
Write-Host ""

while ($true) {
    if (Test-Path "worker.ts") {
        npx tsx worker.ts
    } elseif (Test-Path "worker.js") {
        node worker.js
    } else {
        Write-Host "[错误] 未找到入口文件 worker.ts" -ForegroundColor Red
        Start-Sleep -Seconds 5
        continue
    }
    Write-Host "[状态] 客户端进程已退出，3秒后自动守护重启..." -ForegroundColor Yellow
    Start-Sleep -Seconds 3
}
