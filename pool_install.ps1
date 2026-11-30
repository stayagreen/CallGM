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

function Write-Utf8Bom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $utf8Bom = New-Object System.Text.UTF8Encoding $true
    [System.IO.File]::WriteAllText($Path, $Content, $utf8Bom)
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

# 5. 生成系统托盘后台守护程序 + 开机自启 + 桌面快捷方式（启动后缩小至右下角任务栏托盘图标，无黑框）
$LOGS_DIR = Join-Path $INSTALL_DIR "logs"
New-Item -ItemType Directory -Path $LOGS_DIR -Force | Out-Null

$TRAY_PS1 = Join-Path $INSTALL_DIR "tray_pool_worker.ps1"
$LAUNCH_VBS = Join-Path $INSTALL_DIR "launch_pool_tray.vbs"
$RUN_BAT = Join-Path $INSTALL_DIR "run_pool_worker.bat"
$CONSOLE_BAT = Join-Path $INSTALL_DIR "run_pool_worker_console.bat"

$trayScript = @'
# CallGM 号池节点系统托盘守护程序（无黑框后台运行，常驻右下角任务栏托盘）
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$ErrorActionPreference = 'SilentlyContinue'

# 单实例互斥锁，防止重复启动多个托盘节点
$createdNew = $false
$script:mutex = New-Object System.Threading.Mutex($true, 'Local\CallGM_Pool_Worker_Tray_Singleton', [ref]$createdNew)
if (-not $createdNew) {
    [System.Windows.Forms.MessageBox]::Show(
        'CallGM 号池节点已在右下角任务栏托盘运行中。如需查看日志、重启或退出，请右键点击右下角托盘图标。',
        'CallGM 号池节点',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
    exit 0
}

$script:installDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:portableNodeDir = Join-Path $script:installDir 'runtime\node'
$script:logsDir = Join-Path $script:installDir 'logs'
$script:logFile = Join-Path $script:logsDir 'pool_worker.log'
$script:prevLogFile = Join-Path $script:logsDir 'pool_worker.prev.log'
$script:serverUrl = '__TRAY_SERVER_URL__'
$script:workerProc = $null
$script:stopping = $false
$script:manualStopped = $false
$script:nextRestartAt = [DateTime]::MinValue
$script:restartCount = 0
$script:logForm = $null
$script:logBox = $null
$script:logTimer = $null

New-Item -ItemType Directory -Path $script:logsDir -Force | Out-Null

# 如果 config.json 中已有最新服务器地址，则优先读取
$cfgPath = Join-Path $script:installDir 'config.json'
if (Test-Path -LiteralPath $cfgPath) {
    try {
        $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.SERVER_URL -and -not [string]::IsNullOrWhiteSpace([string]$cfg.SERVER_URL)) {
            $script:serverUrl = ([string]$cfg.SERVER_URL).TrimEnd('/')
        }
    } catch {}
}

function Write-DaemonLog {
    param([string]$Line)
    try {
        $ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        $utf8NoBom = New-Object System.Text.UTF8Encoding $false
        $sw = New-Object System.IO.StreamWriter($script:logFile, $true, $utf8NoBom)
        try {
            $sw.WriteLine("[$ts] $Line")
        } finally {
            $sw.Dispose()
        }
    } catch {}
}

function Rotate-LogIfNeeded {
    try {
        if (Test-Path -LiteralPath $script:logFile) {
            $len = (Get-Item -LiteralPath $script:logFile).Length
            if ($len -gt 5MB) {
                if (Test-Path -LiteralPath $script:prevLogFile) {
                    Remove-Item -LiteralPath $script:prevLogFile -Force -ErrorAction SilentlyContinue
                }
                Move-Item -LiteralPath $script:logFile -Destination $script:prevLogFile -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}
}

function Read-LogTail {
    param([int]$MaxLines = 220)
    if (-not (Test-Path -LiteralPath $script:logFile)) {
        return '暂无运行日志，正在等待号池客户端输出...'
    }
    try {
        $fs = New-Object System.IO.FileStream(
            $script:logFile,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        try {
            $maxBytes = 65536
            if ($fs.Length -gt $maxBytes) {
                $fs.Seek(-$maxBytes, [System.IO.SeekOrigin]::End) | Out-Null
            }
            $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8, $true)
            $text = $sr.ReadToEnd()
            $sr.Dispose()
            $lines = $text -split "`r?`n"
            if ($lines.Count -gt $MaxLines) {
                $lines = $lines[($lines.Count - $MaxLines)..($lines.Count - 1)]
            }
            return ($lines -join "`r`n")
        } finally {
            $fs.Dispose()
        }
    } catch {
        return "读取日志失败: $($_.Exception.Message)"
    }
}

function New-TrayIcon {
    param([bool]$IsRunning = $true)
    try {
        $bmp = New-Object System.Drawing.Bitmap(32, 32)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.Clear([System.Drawing.Color]::Transparent)

        $bgColor = if ($IsRunning) { [System.Drawing.Color]::FromArgb(255, 79, 70, 229) } else { [System.Drawing.Color]::FromArgb(255, 100, 116, 139) }
        $bgBrush = New-Object System.Drawing.SolidBrush($bgColor)
        $g.FillEllipse($bgBrush, 2, 2, 28, 28)

        $font = New-Object System.Drawing.Font('Segoe UI', 14, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        $sf = New-Object System.Drawing.StringFormat
        $sf.Alignment = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $g.DrawString('F', $font, $whiteBrush, (New-Object System.Drawing.RectangleF(1, 2, 30, 28)), $sf)

        $dotColor = if ($IsRunning) { [System.Drawing.Color]::FromArgb(255, 34, 197, 94) } else { [System.Drawing.Color]::FromArgb(255, 245, 158, 11) }
        $dotBrush = New-Object System.Drawing.SolidBrush($dotColor)
        $dotPen = New-Object System.Drawing.Pen([System.Drawing.Color]::White, 2)
        $g.FillEllipse($dotBrush, 20, 20, 10, 10)
        $g.DrawEllipse($dotPen, 20, 20, 10, 10)

        $hIcon = $bmp.GetHicon()
        $icon = [System.Drawing.Icon]::FromHandle($hIcon).Clone()
        $g.Dispose()
        $bgBrush.Dispose()
        $whiteBrush.Dispose()
        $dotBrush.Dispose()
        $dotPen.Dispose()
        $font.Dispose()
        $sf.Dispose()
        $bmp.Dispose()
        return $icon
    } catch {
        return [System.Drawing.SystemIcons]::Application
    }
}

$script:iconRunning = New-TrayIcon -IsRunning $true
$script:iconStopped = New-TrayIcon -IsRunning $false

function Stop-WorkerProcessTree {
    if ($script:workerProc -ne $null) {
        try {
            if (-not $script:workerProc.HasExited) {
                $pidToKill = $script:workerProc.Id
                $psi = New-Object System.Diagnostics.ProcessStartInfo
                $psi.FileName = 'taskkill.exe'
                $psi.Arguments = "/PID $pidToKill /T /F"
                $psi.CreateNoWindow = $true
                $psi.UseShellExecute = $false
                $killer = [System.Diagnostics.Process]::Start($psi)
                if ($killer) {
                    $killer.WaitForExit(5000) | Out-Null
                    $killer.Dispose()
                }
            }
        } catch {}
        try { $script:workerProc.Dispose() } catch {}
        $script:workerProc = $null
    }
}

function Update-TrayStatus {
    param([string]$StatusText, [bool]$IsRunning)
    try {
        $script:statusMenuItem.Text = "状态：$StatusText"
        $tip = "CallGM 号池节点 - $StatusText"
        if ($tip.Length -gt 63) { $tip = $tip.Substring(0, 63) }
        $script:notifyIcon.Text = $tip
        $script:notifyIcon.Icon = if ($IsRunning) { $script:iconRunning } else { $script:iconStopped }
    } catch {}
}

function Start-WorkerProcess {
    Stop-WorkerProcessTree
    Rotate-LogIfNeeded
    Write-DaemonLog '[号池托盘守护] 正在启动 CallGM 号池客户端 (worker.ts)...'

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'cmd.exe'
    $psi.WorkingDirectory = $script:installDir
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden

    $curPath = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    if (Test-Path -LiteralPath $script:portableNodeDir) {
        $psi.EnvironmentVariables['PATH'] = "$($script:portableNodeDir);$curPath"
    } elseif (-not [string]::IsNullOrWhiteSpace($curPath.Trim(';'))) {
        $psi.EnvironmentVariables['PATH'] = $curPath
    }
    $psi.EnvironmentVariables['CALLGM_POOL_BOOTSTRAP'] = '1'
    $psi.EnvironmentVariables['CALLGM_SERVER_URL'] = $script:serverUrl
    $psi.Arguments = '/d /c "chcp 65001 >nul & npx tsx worker.ts >> logs\pool_worker.log 2>&1"'

    try {
        $script:workerProc = [System.Diagnostics.Process]::Start($psi)
        $script:manualStopped = $false
        $script:nextRestartAt = [DateTime]::MinValue
        Update-TrayStatus -StatusText '运行中' -IsRunning $true
    } catch {
        Write-DaemonLog "[号池托盘守护] 启动失败: $($_.Exception.Message)"
        Update-TrayStatus -StatusText '启动失败，等待重试' -IsRunning $false
        $script:nextRestartAt = (Get-Date).AddSeconds(5)
    }
}

function Show-LogWindow {
    if ($script:logForm -ne $null -and -not $script:logForm.IsDisposed) {
        $script:logBox.Text = Read-LogTail
        $script:logBox.SelectionStart = $script:logBox.TextLength
        $script:logBox.ScrollToCaret()
        $script:logForm.Show()
        $script:logForm.WindowState = [System.Windows.Forms.FormWindowState]::Normal
        $script:logForm.Activate()
        return
    }

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'CallGM 号池节点 · 实时运行日志（关闭窗口仍保持后台运行）'
    $form.Size = New-Object System.Drawing.Size(860, 520)
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
    $form.Icon = $script:iconRunning

    $box = New-Object System.Windows.Forms.TextBox
    $box.Multiline = $true
    $box.ReadOnly = $true
    $box.ScrollBars = [System.Windows.Forms.ScrollBars]::Both
    $box.WordWrap = $false
    $box.Dock = [System.Windows.Forms.DockStyle]::Fill
    $box.BackColor = [System.Drawing.Color]::FromArgb(255, 15, 23, 42)
    $box.ForeColor = [System.Drawing.Color]::FromArgb(255, 226, 232, 240)
    $box.Font = New-Object System.Drawing.Font('Consolas', 9.5)
    $box.Text = Read-LogTail

    $form.Controls.Add($box)

    $form.add_FormClosing({
        param($sender, $e)
        if (-not $script:stopping) {
            $e.Cancel = $true
            $sender.Hide()
        }
    })

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 1500
    $timer.add_Tick({
        if ($script:logForm -and $script:logForm.Visible -and $script:logBox) {
            $latest = Read-LogTail
            if ($script:logBox.Text -ne $latest) {
                $script:logBox.Text = $latest
                $script:logBox.SelectionStart = $script:logBox.TextLength
                $script:logBox.ScrollToCaret()
            }
        }
    })
    $timer.Start()

    $script:logForm = $form
    $script:logBox = $box
    $script:logTimer = $timer
    $form.Show()
    $box.SelectionStart = $box.TextLength
    $box.ScrollToCaret()
}

# 创建系统托盘图标与右键菜单
$script:notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$script:notifyIcon.Icon = $script:iconRunning
$script:notifyIcon.Text = 'CallGM 号池节点 - 启动中'
$script:notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$script:statusMenuItem = New-Object System.Windows.Forms.ToolStripMenuItem('状态：启动中...')
$script:statusMenuItem.Enabled = $false
$menu.Items.Add($script:statusMenuItem) | Out-Null
$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemEnroll = New-Object System.Windows.Forms.ToolStripMenuItem('打开入池 / 状态页')
$itemEnroll.add_Click({
    try { Start-Process "$($script:serverUrl)/pool-enroll" } catch {}
})
$menu.Items.Add($itemEnroll) | Out-Null

$itemLog = New-Object System.Windows.Forms.ToolStripMenuItem('查看实时日志')
$itemLog.add_Click({ Show-LogWindow })
$menu.Items.Add($itemLog) | Out-Null

$itemFolder = New-Object System.Windows.Forms.ToolStripMenuItem('打开日志目录')
$itemFolder.add_Click({
    try { Start-Process 'explorer.exe' $script:logsDir } catch {}
})
$menu.Items.Add($itemFolder) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$itemRestart = New-Object System.Windows.Forms.ToolStripMenuItem('重启号池节点')
$itemRestart.add_Click({
    Write-DaemonLog '[号池托盘守护] 用户手动触发重启...'
    Start-WorkerProcess
    $script:notifyIcon.ShowBalloonTip(2500, 'CallGM 号池节点', '已重启后台号池客户端。', [System.Windows.Forms.ToolTipIcon]::Info)
})
$menu.Items.Add($itemRestart) | Out-Null

$itemExit = New-Object System.Windows.Forms.ToolStripMenuItem('退出号池节点')
$itemExit.add_Click({
    $script:stopping = $true
    $script:manualStopped = $true
    Write-DaemonLog '[号池托盘守护] 用户手动退出号池节点。'
    if ($script:watchTimer) { $script:watchTimer.Stop(); $script:watchTimer.Dispose() }
    if ($script:logTimer) { $script:logTimer.Stop(); $script:logTimer.Dispose() }
    Stop-WorkerProcessTree
    if ($script:logForm -and -not $script:logForm.IsDisposed) { $script:logForm.Close(); $script:logForm.Dispose() }
    $script:notifyIcon.Visible = $false
    $script:notifyIcon.Dispose()
    try { $script:mutex.ReleaseMutex() } catch {}
    try { $script:mutex.Dispose() } catch {}
    [System.Windows.Forms.Application]::Exit()
})
$menu.Items.Add($itemExit) | Out-Null

$script:notifyIcon.ContextMenuStrip = $menu
$script:notifyIcon.add_DoubleClick({ Show-LogWindow })

# 守护定时器：检测子进程是否退出并自动拉起
$script:watchTimer = New-Object System.Windows.Forms.Timer
$script:watchTimer.Interval = 2000
$script:watchTimer.add_Tick({
    if ($script:stopping -or $script:manualStopped) { return }

    if ($script:workerProc -ne $null) {
        if ($script:workerProc.HasExited) {
            $code = 0
            try { $code = $script:workerProc.ExitCode } catch {}
            try { $script:workerProc.Dispose() } catch {}
            $script:workerProc = $null

            if ($code -eq 99) {
                $script:manualStopped = $true
                Write-DaemonLog '[号池托盘守护] 客户端返回退出码 99，已停止自动重启。'
                Update-TrayStatus -StatusText '已停止' -IsRunning $false
                return
            }

            $script:restartCount++
            Write-DaemonLog "[号池托盘守护] 进程已退出 (退出码 $code)，3 秒后自动重启 (第 $($script:restartCount) 次)..."
            Update-TrayStatus -StatusText '正在自动重启...' -IsRunning $false
            $script:nextRestartAt = (Get-Date).AddSeconds(3)
        }
        return
    }

    if ($script:nextRestartAt -ne [DateTime]::MinValue -and (Get-Date) -ge $script:nextRestartAt) {
        Start-WorkerProcess
    }
})

Start-WorkerProcess
$script:watchTimer.Start()
$script:notifyIcon.ShowBalloonTip(
    3500,
    'CallGM 号池节点已在后台运行',
    '已缩小至右下角托盘图标：双击查看日志，右键可重启或退出。',
    [System.Windows.Forms.ToolTipIcon]::Info
)

[System.Windows.Forms.Application]::Run()
'@

$trayScript = $trayScript.Replace('__TRAY_SERVER_URL__', $SERVER_BASE_URL)
Write-Utf8Bom -Path $TRAY_PS1 -Content $trayScript

# 无黑框静默启动器（纯 ASCII，兼容中文用户名目录）
$vbsContent = @'
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
psExe = sh.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
cmd = """" & psExe & """ -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File """ & dir & "\tray_pool_worker.ps1"""
sh.Run cmd, 0, False
'@
Write-Utf8NoBom -Path $LAUNCH_VBS -Content $vbsContent

# 兼容入口：运行 run_pool_worker.bat 时直接拉起右下角托盘版并关闭黑框
$batContent = @"
@echo off
start "" wscript.exe //nologo "%~dp0launch_pool_tray.vbs"
"@
Write-Utf8NoBom -Path $RUN_BAT -Content $batContent

# 保留命令行调试入口（仅排障时手动使用）
$consoleBatContent = @"
@echo off
chcp 65001 >nul
title CallGM 虚拟机号池节点（调试控制台）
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
Write-Utf8NoBom -Path $CONSOLE_BAT -Content $consoleBatContent

# 写入 Windows 开机自启快捷方式与桌面快捷方式（均指向无黑框托盘启动器）
try {
    $startupDir = [Environment]::GetFolderPath("Startup")
    $desktopDir = [Environment]::GetFolderPath("Desktop")
    $wsh = New-Object -ComObject WScript.Shell
    $wscriptExe = Join-Path $env:WINDIR "System32\wscript.exe"
    $wscriptArgs = "//nologo `"$LAUNCH_VBS`""

    $startupLnk = $wsh.CreateShortcut((Join-Path $startupDir "CallGM_Pool_Worker.lnk"))
    $startupLnk.TargetPath = $wscriptExe
    $startupLnk.Arguments = $wscriptArgs
    $startupLnk.WorkingDirectory = $INSTALL_DIR
    $startupLnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
    $startupLnk.Save()

    $desktopLnk = $wsh.CreateShortcut((Join-Path $desktopDir "启动CallGM号池节点.lnk"))
    $desktopLnk.TargetPath = $wscriptExe
    $desktopLnk.Arguments = $wscriptArgs
    $desktopLnk.WorkingDirectory = $INSTALL_DIR
    $desktopLnk.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
    $desktopLnk.Save()

    Write-Host "[5/5] 已配置右下角托盘后台运行、开机自启与桌面快捷方式！" -ForegroundColor Green
} catch {
    Write-Host "[5/5] 托盘启动脚本已生成（跳过快捷方式创建）" -ForegroundColor Yellow
}

# 如果之前已在后台运行旧版托盘或旧版黑框脚本，先平滑结束以便切到最新版
try {
    $oldProcs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and (
            $_.CommandLine -like "*tray_pool_worker.ps1*" -or
            $_.CommandLine -like "*run_pool_worker.bat*"
        )
    }
    foreach ($p in $oldProcs) {
        try { & taskkill.exe /PID $p.ProcessId /T /F 2>$null | Out-Null } catch {}
    }
} catch {}

Write-Host ""
Write-Host "==========================================================" -ForegroundColor Green
Write-Host "  准备就绪！正在以「右下角任务栏小图标」模式启动号池节点..." -ForegroundColor Green
Write-Host "  - 无黑框常驻：图标会出现在桌面右下角系统托盘（隐藏图标折叠区里也可找到）" -ForegroundColor Green
Write-Host "  - 双击托盘图标：随时查看实时日志（关闭日志窗不会停止节点）" -ForegroundColor Green
Write-Host "  - 右键托盘图标：可打开入池状态页、重启节点或彻底退出" -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
Write-Host ""

Start-Process -FilePath (Join-Path $env:WINDIR "System32\wscript.exe") -ArgumentList "//nologo `"$LAUNCH_VBS`"" -WorkingDirectory $INSTALL_DIR
Start-Sleep -Seconds 2
Write-Host "已启动并转入右下角托盘运行，本安装窗口可安全关闭。" -ForegroundColor Cyan
