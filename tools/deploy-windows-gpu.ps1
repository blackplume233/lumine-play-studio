<#
.SYNOPSIS
  Lumine 2 推理模型 Windows 一键部署、启停与局域网开放脚本（Windows PowerShell 5.1 / 7+）。
.DESCRIPTION
  面向纯新或已配置好的 Windows GPU 主机（支持自动检测/安装 WSL2 + Ubuntu 24.04）：
  1. 检查 NVIDIA GPU / 显存 / 驱动 CUDA 版本，以及 WSL2 + Ubuntu 状态（未安装时自动安装）。
  2. 在 WSL2 原生 Linux 目录同步官方固定版本 Lumine2（commit 149cc3e）。
  3. 下载并 SHA-256 校验 Lumine 2 权重（~18 GiB，默认使用 hf-mirror.com 镜像）。
  4. 运行官方 server/install.sh 安装 CUDA Toolkit 13.0、Python 3.13 与 sash 推理引擎。
  5. 配置局域网开放（自动识别 WSL2 NAT / Mirrored 模式：配置 netsh portproxy 与 Windows 防火墙规则）。
  6. 支持后台启停、重启、状态健康检查、日志查看与关闭局域网映射。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1
  （不传 -Action 时默认进入交互式命令行菜单）
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1 -Action deploy
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1 -Action start -Port 8000
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1 -Action stop
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1 -Action status
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\deploy-windows-gpu.ps1 -Action logs -Follow
#>
[CmdletBinding()]
param(
  [ValidateSet('menu', 'deploy', 'install', 'start', 'stop', 'restart', 'status', 'logs', 'check', 'disable-lan')]
  [string]$Action = 'menu',

  [switch]$Interactive,

  [ValidateRange(1024, 65535)]
  [int]$Port = 8000,

  [string]$Distro = '',
  [string]$BaseDir = '',
  [string]$ModelDir = '',
  [string]$WslDeployDir = '/opt/lumine2-lan',
  [string]$HfEndpoint = 'https://hf-mirror.com',

  [ValidateSet('reasoning', 'instant')]
  [string]$Mode = 'reasoning',

  [int]$MaxLen = 0,

  [ValidateSet('fp8', 'bf16')]
  [string]$KvCacheDtype = 'fp8',

  [int]$ActionWindowFrames = 0,
  [int]$ReasoningHistoryRounds = 0,
  [int]$ForceThinkingSteps = 0,
  [int]$IdleResetSecs = 3600,

  [ValidateRange(30, 1800)]
  [int]$WaitHealthSeconds = 300,

  [string]$RemoteAddress = 'LocalSubnet',
  [switch]$AllowAllSubnets,
  [switch]$Follow,
  [switch]$Reinstall,
  [switch]$Force,
  [switch]$NoElevate
)

$ErrorActionPreference = 'Stop'

# 固定上游基线（优先读取仓库 docs/references.lock.json 与 models/lumine2-checksums.sha256.json，独立拷贝亦可运行）
$LumineRepo = 'https://github.com/LumineResearch/Lumine2.git'
$LumineCommit = '149cc3e'
$HfRepo = 'LumineResearch/Lumine2'
$HfRevision = '64536d015fde3c5b519b05b314ada4c64beb646f'

$ShardChecksums = [ordered]@{
  'model-00001-of-00004.safetensors' = 'b31664ea80b74bef833009a542d0a29508d7126d60023ed552eb2edb4c568432'
  'model-00002-of-00004.safetensors' = '4ee9f9620faca49f55dca2c1d8ddba381564a1551e3cecebfa9136aa1777f7f9'
  'model-00003-of-00004.safetensors' = 'f4d09e8feb6b9f48ea31aeb772d75243fba04efea0806b6e2b3b42b676ee2a84'
  'model-00004-of-00004.safetensors' = '96aade7bae4b664e662381a864336acf11cac2d7af452966e51ffdde3ff4c328'
}

$RepoRoot = $null
if ($PSScriptRoot) {
  $candidateRoot = Split-Path -Parent $PSScriptRoot
  $refFile = Join-Path $candidateRoot 'docs\references.lock.json'
  if (Test-Path $refFile) {
    $RepoRoot = $candidateRoot
    try {
      $refs = Get-Content -Path $refFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($refs.upstreams.lumine2.repo) { $LumineRepo = [string]$refs.upstreams.lumine2.repo }
      if ($refs.upstreams.lumine2.commit) { $LumineCommit = [string]$refs.upstreams.lumine2.commit }
      if ($refs.upstreams.lumine2_model.repo) {
        $HfRepo = ([string]$refs.upstreams.lumine2_model.repo) -replace '^https://huggingface\.co/', ''
      }
      if ($refs.upstreams.lumine2_model.revision) { $HfRevision = [string]$refs.upstreams.lumine2_model.revision }
    } catch {
      Write-Warning "读取 references.lock.json 失败，使用内置锁定版本：$($_.Exception.Message)"
    }
  }
  $checksumFile = Join-Path $candidateRoot 'models\lumine2-checksums.sha256.json'
  if (Test-Path $checksumFile) {
    try {
      $manifest = Get-Content -Path $checksumFile -Raw -Encoding UTF8 | ConvertFrom-Json
      $parsed = [ordered]@{}
      foreach ($prop in $manifest.PSObject.Properties) {
        if ($prop.Value -and $prop.Value.sha256) {
          $parsed[$prop.Name] = [string]$prop.Value.sha256
        }
      }
      if ($parsed.Count -gt 0) {
        $ShardChecksums = $parsed
      }
    } catch {
      Write-Warning "读取 lumine2-checksums.sha256.json 失败，使用内置校验表：$($_.Exception.Message)"
    }
  }
}

if ($Interactive) {
  $Action = 'menu'
}

if ($AllowAllSubnets) {
  $RemoteAddress = 'Any'
}

$StateDir = Join-Path $env:LOCALAPPDATA 'LuminePlayStudio\lan-inference'
$script:FirewallRuleName = ''
$script:HyperVRuleName = ''
$script:WinPidFile = ''
$script:ConfigFile = ''
$script:LastWslExitCode = 0

function Sync-PortDerivedVars {
  $script:FirewallRuleName = "Lumine2 Inference Server (TCP-$Port)"
  $script:HyperVRuleName = "Lumine2-Inference-TCP-$Port"
  $script:WinPidFile = Join-Path $StateDir "server-$Port.pid"
  $script:ConfigFile = Join-Path $StateDir "config-$Port.json"
}

Sync-PortDerivedVars

function Write-Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Write-WarnLine([string]$Message) {
  Write-Host "  [提示] $Message" -ForegroundColor Yellow
}

function Fail([string]$Message) {
  throw [System.InvalidOperationException]::new($Message)
}

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Format-WinArg([string]$Value) {
  if ($Value -eq '') { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = $Value -replace '(\\*)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return "`"$escaped`""
}

function Start-ElevatedSelf([string]$TargetAction, [switch]$KeepOpen) {
  $argList = @()
  if ($KeepOpen) { $argList += '-NoExit' }
  $argList += @('-ExecutionPolicy', 'Bypass', '-File', (Format-WinArg $PSCommandPath), '-Action', $TargetAction)
  foreach ($kv in $PSBoundParameters.GetEnumerator()) {
    $key = $kv.Key
    if ($key -in @('Action', 'Interactive')) { continue }
    $val = $kv.Value
    if ($val -is [switch]) {
      if ($val.IsPresent) { $argList += "-$key" }
    } elseif ($null -ne $val -and "$val" -ne '') {
      $argList += "-$key"
      $argList += (Format-WinArg "$val")
    }
  }
  $shellExe = (Get-Process -Id $PID).Path
  if (-not $shellExe) { $shellExe = 'powershell.exe' }
  $proc = Start-Process -FilePath $shellExe -ArgumentList $argList -Verb RunAs -PassThru
  return $proc
}

function Ensure-AdminIfNeeded {
  $needsAdmin = $Action -in @('deploy', 'install', 'start', 'stop', 'restart', 'disable-lan')
  if (-not $needsAdmin -or (Test-IsAdmin)) {
    return
  }
  if ($NoElevate) {
    Fail "操作 '$Action' 需要管理员权限（用于配置 WSL2、端口转发与 Windows 防火墙）。请以管理员身份运行 PowerShell。"
  }
  Write-Host "操作 '$Action' 需要管理员权限，正在请求 UAC 提权并打开管理员 PowerShell 窗口..." -ForegroundColor Yellow
  $proc = Start-ElevatedSelf -TargetAction $Action -KeepOpen
  if ($proc) {
    Write-Host "已在管理员窗口启动（PID $($proc.Id)），请在新窗口查看执行进度。" -ForegroundColor Green
  }
  exit 0
}

function Resolve-Paths {
  if (-not $script:ModelDir) {
    if ($script:BaseDir) {
      $script:ModelDir = Join-Path $script:BaseDir 'Lumine2-model'
    } elseif ($RepoRoot) {
      $script:ModelDir = [System.IO.Path]::GetFullPath((Join-Path $RepoRoot '..\Lumine2-model'))
    } else {
      $bestDrive = Get-PSDrive -PSProvider FileSystem |
        Where-Object { $_.Free -gt 0 -and $_.Root -match '^[A-Z]:\\$' } |
        Sort-Object -Property Free -Descending |
        Select-Object -First 1
      $rootDrive = if ($bestDrive) { $bestDrive.Root } else { "$env:SystemDrive\" }
      $script:BaseDir = Join-Path $rootDrive 'lumine'
      $script:ModelDir = Join-Path $script:BaseDir 'Lumine2-model'
    }
  }
  if (-not $script:BaseDir) {
    $script:BaseDir = Split-Path -Parent $script:ModelDir
  }
  $script:ModelDir = [System.IO.Path]::GetFullPath($script:ModelDir)
  $script:BaseDir = [System.IO.Path]::GetFullPath($script:BaseDir)
}

function Get-GpuInfo {
  $smi = Get-Command 'nvidia-smi.exe' -ErrorAction SilentlyContinue
  if (-not $smi) { $smi = Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue }
  if (-not $smi) {
    Fail '未检测到 nvidia-smi。请先在 Windows 安装支持 CUDA 13.0+ 的 NVIDIA 显卡驱动（>= 580.x）。'
  }
  $smiText = (& $smi.Source 2>&1 | Out-String)
  $queryLine = (& $smi.Source --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
  if (-not $queryLine) {
    Fail "无法从 nvidia-smi 获取 GPU 信息。输出：`n$smiText"
  }
  $parts = $queryLine -split ','
  $gpuName = $parts[0].Trim()
  $vramMiB = 0
  if ($parts.Count -ge 2 -and ($parts[1].Trim() -match '(\d+)')) {
    $vramMiB = [int]$Matches[1]
  }
  $driverVer = 'unknown'
  if ($smiText -match '(?:Driver|KMD)\s+Version:\s*([0-9.]+)') {
    $driverVer = $Matches[1]
  }
  $cudaVer = 'unknown'
  $cudaMajor = 0
  if ($smiText -match 'CUDA(?:\s+UMD)?\s+Version:\s*([0-9]+)\.([0-9]+)') {
    $cudaMajor = [int]$Matches[1]
    $cudaVer = "$($Matches[1]).$($Matches[2])"
  }

  Write-Host "  GPU 型号      : $gpuName"
  Write-Host "  总显存        : $vramMiB MiB"
  Write-Host "  驱动版本      : $driverVer"
  Write-Host "  驱动支持 CUDA : $cudaVer"

  if ($vramMiB -lt 22000) {
    if (-not $Force) {
      Fail "当前显卡显存仅 $vramMiB MiB，Lumine 2 BF16 权重大约 18 GiB，需要 >= 24 GB 显卡（如 RTX 4090 / 5090 / 3090）。如坚持尝试请加 -Force。"
    }
    Write-WarnLine '显存低于 24 GB，已由 -Force 继续。'
  }
  if ($cudaVer -ne 'unknown' -and $cudaMajor -lt 13) {
    if (-not $Force) {
      Fail "当前 NVIDIA 驱动仅支持 CUDA $cudaVer，官方 Lumine 2 需要 CUDA 13.0+（驱动 >= 580.x）。请升级 Windows NVIDIA 驱动，或加 -Force 强制尝试。"
    }
    Write-WarnLine '驱动 CUDA 版本低于 13.0，已由 -Force 继续。'
  }

  return @{
    Name = $gpuName
    VramMiB = $vramMiB
    Driver = $driverVer
    Cuda = $cudaVer
  }
}

function Get-WslLines([string[]]$WslArgs) {
  $prevEnc = [Console]::OutputEncoding
  try {
    [Console]::OutputEncoding = [System.Text.Encoding]::Unicode
    $raw = & wsl.exe @WslArgs 2>&1
    $script:LastWslExitCode = $LASTEXITCODE
    $lines = @()
    foreach ($item in $raw) {
      $clean = ("$item" -replace "`0", '').Trim()
      if ($clean) { $lines += $clean }
    }
    return $lines
  } finally {
    [Console]::OutputEncoding = $prevEnc
  }
}

function Get-InstalledWslDistros {
  $wslCmd = Get-Command 'wsl.exe' -ErrorAction SilentlyContinue
  if (-not $wslCmd) { return @() }
  try {
    $prevEnc = [Console]::OutputEncoding
    [Console]::OutputEncoding = [System.Text.Encoding]::Unicode
    $out = & wsl.exe -l -q 2>$null
    $list = @()
    foreach ($line in $out) {
      $name = ("$line" -replace "`0", '').Trim()
      if ($name -and $name -notmatch '^docker-desktop') {
        $list += $name
      }
    }
    return $list
  } catch {
    return @()
  } finally {
    [Console]::OutputEncoding = $prevEnc
  }
}

function Invoke-WslBash {
  param(
    [Parameter(Mandatory = $true)][string]$TargetDistro,
    [Parameter(Mandatory = $true)][string]$Script,
    [string[]]$Arguments = @(),
    [string]$User = 'root',
    [switch]$CaptureOutput,
    [switch]$IgnoreExitCode
  )
  # 对参数逐个 Base64 编码后在 bash 内重建 "$@"，彻底规避 PS 5.1 Win32 引号/空格/JSON 转义问题
  $argLines = New-Object System.Collections.Generic.List[string]
  $argLines.Add('__lumine_args=()')
  foreach ($a in $Arguments) {
    $aStr = if ($null -eq $a) { '' } else { [string]$a }
    $aB64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($aStr))
    $argLines.Add("__lumine_args+=(""$(printf '%s' '$aB64' | base64 -d)"")")
  }
  $argLines.Add('set -- "${__lumine_args[@]}"')
  $argPrelude = ($argLines -join "`n")

  $fullScript = $argPrelude + "`n" + $Script.Replace("`r`n", "`n")
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($fullScript)
  $b64 = [Convert]::ToBase64String($bytes)
  $cmdArgs = @('-d', $TargetDistro, '-u', $User, '--', 'bash', '-c', "echo '$b64' | base64 -d | bash")

  if ($CaptureOutput) {
    $output = & wsl.exe @cmdArgs 2>&1
    $code = $LASTEXITCODE
    $script:LastWslExitCode = $code
    $text = (($output | Out-String) -replace "`0", '' -replace "`r`n", "`n" -replace "`r", '').Trim()
    if (-not $IgnoreExitCode -and $code -ne 0) {
      Fail "WSL 命令执行失败（退出码 $code）：`n$text"
    }
    return $text
  } else {
    & wsl.exe @cmdArgs
    $code = $LASTEXITCODE
    $script:LastWslExitCode = $code
    if (-not $IgnoreExitCode -and $code -ne 0) {
      Fail "WSL 命令执行失败（退出码 $code）。"
    }
  }
}

function Ensure-WslAndUbuntu([switch]$AllowInstall) {
  $wslCmd = Get-Command 'wsl.exe' -ErrorAction SilentlyContinue
  $needInstallFeature = $false

  if (-not $wslCmd) {
    $needInstallFeature = $true
  } else {
    $statusLines = Get-WslLines @('--status')
    $statusText = ($statusLines -join "`n")
    if ($script:LastWslExitCode -ne 0 -and $statusText -match 'Virtual Machine Platform|虚拟机平台|0x80370102|WSL 2 requires|wsl\.exe --install') {
      $needInstallFeature = $true
    }
  }

  $distros = Get-InstalledWslDistros
  $chosen = $null
  if ($Distro) {
    if ($distros -contains $Distro) {
      $chosen = $Distro
    }
  } else {
    foreach ($preferred in @('Ubuntu-24.04', 'Ubuntu-22.04', 'Ubuntu')) {
      if ($distros -contains $preferred) {
        $chosen = $preferred
        break
      }
    }
    if (-not $chosen) {
      $anyUbuntu = $distros | Where-Object { $_ -match '^Ubuntu' } | Select-Object -First 1
      if ($anyUbuntu) { $chosen = $anyUbuntu }
    }
  }

  if ($needInstallFeature -or -not $chosen) {
    if (-not $AllowInstall) {
      Fail '未检测到可用的 WSL2 Ubuntu 发行版。请先运行默认 deploy/install 自动安装，或用 -Distro 指定已有发行版。'
    }
    $targetToInstall = if ($Distro) { $Distro } else { 'Ubuntu-24.04' }
    Write-Step "自动安装 WSL2 与 $targetToInstall（首次安装若提示需重启电脑，请重启后再次执行本脚本）"

    $wslFeature = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -ErrorAction SilentlyContinue
    $vmpFeature = Get-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -ErrorAction SilentlyContinue
    $restartNeeded = $false
    if ($wslFeature -and $wslFeature.State -ne 'Enabled') {
      Write-Host '  启用 Microsoft-Windows-Subsystem-Linux...'
      $res = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -NoRestart
      if ($res.RestartNeeded) { $restartNeeded = $true }
    }
    if ($vmpFeature -and $vmpFeature.State -ne 'Enabled') {
      Write-Host '  启用 VirtualMachinePlatform...'
      $res = Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -NoRestart
      if ($res.RestartNeeded) { $restartNeeded = $true }
    }
    if ($restartNeeded) {
      Write-WarnLine 'WSL2 系统组件已启用，必须重启 Windows 后才能继续安装 Ubuntu 与 CUDA 推理环境。'
      Write-Host '  请重启电脑后重新运行相同命令继续一键部署。' -ForegroundColor Cyan
      exit 0
    }

    & wsl.exe --set-default-version 2 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Host '  更新 WSL2 内核组件 (wsl --update)...'
      & wsl.exe --update
    }
    & wsl.exe --set-default-version 2 2>$null | Out-Null

    Write-Host "  正在下载并注册 $targetToInstall（--no-launch，不弹出交互建用户窗口）..."
    & wsl.exe --install -d $targetToInstall --no-launch
    if ($LASTEXITCODE -ne 0) {
      Write-WarnLine 'wsl --install --no-launch 返回非零状态，尝试使用 --web-download 重试...'
      & wsl.exe --install -d $targetToInstall --web-download --no-launch
      if ($LASTEXITCODE -ne 0) {
        Fail "安装 $targetToInstall 失败（退出码 $LASTEXITCODE）。如果刚刚首次启用 WSL2，请重启 Windows 后再运行本脚本。"
      }
    }

    $distrosAfter = Get-InstalledWslDistros
    if (-not ($distrosAfter -contains $targetToInstall)) {
      $launcher = Get-Command 'ubuntu2404.exe' -ErrorAction SilentlyContinue
      if (-not $launcher -and $targetToInstall -eq 'Ubuntu-22.04') {
        $launcher = Get-Command 'ubuntu2204.exe' -ErrorAction SilentlyContinue
      }
      if ($launcher) {
        Write-Host "  初始化 $($launcher.Name)..."
        & $launcher.Source install --root | Out-Null
      }
    }
    $chosen = $targetToInstall
  }

  Write-Host "  使用 WSL2 发行版: $chosen"
  $checkProbe = Invoke-WslBash -TargetDistro $chosen -CaptureOutput -IgnoreExitCode -Script @'
set -e
source /etc/os-release 2>/dev/null || true
echo "OS=${ID:-unknown}:${VERSION_ID:-unknown}"
echo "ARCH=$(uname -m)"
if command -v nvidia-smi >/dev/null 2>&1; then
  echo "WSL_GPU=ok"
else
  echo "WSL_GPU=missing"
fi
awk '/MemTotal/ {printf "WSL_MEM_MIB=%d\n", $2/1024}' /proc/meminfo
'@
  if ($script:LastWslExitCode -ne 0) {
    Fail "无法进入 WSL2 发行版 '$chosen'。如刚完成 WSL2 首次安装，请先重启电脑后再运行；或执行 'wsl --update' 更新 WSL 内核。`n详情：$checkProbe"
  }

  $probeLines = $checkProbe -split "`n" | ForEach-Object { $_.Trim() }
  $osLine = ($probeLines | Where-Object { $_ -match '^OS=' } | Select-Object -First 1)
  $gpuLine = ($probeLines | Where-Object { $_ -match '^WSL_GPU=' } | Select-Object -First 1)
  $memLine = ($probeLines | Where-Object { $_ -match '^WSL_MEM_MIB=' } | Select-Object -First 1)
  Write-Host "  WSL 系统信息  : $osLine | $memLine"

  if ($osLine -notmatch '^OS=ubuntu:(22\.04|24\.04)') {
    Write-WarnLine "当前 WSL 发行版为 $osLine（官方 install.sh 自动安装仅针对 Ubuntu 22.04/24.04）。"
  }
  if ($gpuLine -ne 'WSL_GPU=ok') {
    Fail 'WSL2 内未检测到 nvidia-smi。请确认 Windows 已安装最新 NVIDIA 驱动并重启过 WSL（wsl --shutdown）。'
  }
  if ($memLine -match 'WSL_MEM_MIB=(\d+)') {
    $wslMemMiB = [int]$Matches[1]
    if ($wslMemMiB -lt 20000) {
      Write-WarnLine "WSL2 当前可用内存仅 $wslMemMiB MiB（加载 18 GB 模型权重阶段可能需要 >= 24 GB 系统内存/swap；如 OOM 可在 $env:USERPROFILE\.wslconfig 调大 memory= 与 swap= 后执行 wsl --shutdown）。"
    }
  }
  return $chosen
}

function Ensure-ModelAndServer([string]$TargetDistro) {
  $winModelDir = $script:ModelDir
  New-Item -ItemType Directory -Force -Path $winModelDir | Out-Null
  $wslModelDir = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -Script 'wslpath -a "$1"' -Arguments @($winModelDir)

  Write-Step '3/5 在 WSL2 内同步 Lumine 2 服务端源码与校验模型权重'
  Write-Host "  WSL 部署目录  : $WslDeployDir"
  Write-Host "  Windows 权重  : $winModelDir -> $wslModelDir"

  $checksumJson = ($ShardChecksums | ConvertTo-Json -Compress)
  $reinstallFlag = if ($Reinstall) { '1' } else { '0' }

  $deployScript = @'
set -euo pipefail
DEPLOY_DIR="$1"
LUMINE_REPO="$2"
LUMINE_COMMIT="$3"
HF_REPO="$4"
HF_REVISION="$5"
MODEL_DIR="$6"
HF_ENDPOINT_VAL="$7"
CHECKSUMS_JSON="$8"
REINSTALL="$9"

LUMINE_DIR="$DEPLOY_DIR/Lumine2"
SERVER_DIR="$LUMINE_DIR/server"
mkdir -p "$DEPLOY_DIR" "$MODEL_DIR"

MISSING=()
command -v git >/dev/null 2>&1 || MISSING+=(git)
command -v curl >/dev/null 2>&1 || MISSING+=(curl ca-certificates)
command -v python3 >/dev/null 2>&1 || MISSING+=(python3)
python3 -m pip --version >/dev/null 2>&1 || MISSING+=(python3-pip)
if (( ${#MISSING[@]} > 0 )); then
  echo "  补齐 WSL 基础依赖: ${MISSING[*]}"
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${MISSING[@]}"
fi

if [[ -d "$LUMINE_DIR/.git" ]]; then
  echo "  已存在源码目录: $LUMINE_DIR"
else
  echo "  克隆 $LUMINE_REPO -> $LUMINE_DIR"
  git clone "$LUMINE_REPO" "$LUMINE_DIR"
fi
git -C "$LUMINE_DIR" fetch --all --tags -q || true
git -C "$LUMINE_DIR" checkout -q "$LUMINE_COMMIT"

export HF_ENDPOINT="$HF_ENDPOINT_VAL"
verify_shards() {
  python3 - "$MODEL_DIR" "$CHECKSUMS_JSON" <<'PYEOF'
import hashlib, json, sys
from pathlib import Path

model_dir = Path(sys.argv[1])
expected = json.loads(sys.argv[2])
if not (model_dir / "config.json").is_file():
    print("  [缺失] config.json")
    sys.exit(1)
for name, want in expected.items():
    p = model_dir / name
    if not p.is_file():
        print(f"  [缺失] {name}")
        sys.exit(1)
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(chunk)
    got = h.hexdigest()
    if got != want:
        print(f"  [损坏] {name}: got={got[:16]} want={want[:16]}")
        sys.exit(1)
    print(f"  [通过] {name}")
PYEOF
}

if verify_shards; then
  echo "  本地模型权重与 SHA-256 校验全部通过，跳过下载。"
else
  echo "  开始下载 Lumine 2 权重（HF_ENDPOINT=$HF_ENDPOINT，约 18 GiB）..."
  python3 -m pip install -q --break-system-packages -U huggingface_hub 2>/dev/null || python3 -m pip install -q -U huggingface_hub
  python3 - "$HF_REPO" "$HF_REVISION" "$MODEL_DIR" <<'PYEOF'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])
PYEOF
  echo "  校验下载分片 SHA-256..."
  verify_shards
fi

VENV_READY=0
if [[ "$REINSTALL" == "0" && -x "$SERVER_DIR/.venv/bin/python" ]]; then
  if PYTHONPATH="$SERVER_DIR" "$SERVER_DIR/.venv/bin/python" -c "import torch, sash" >/dev/null 2>&1; then
    VENV_READY=1
  fi
fi

if [[ "$VENV_READY" == "0" ]]; then
  echo "  执行官方 install.sh 安装 CUDA 13.0 / Python 3.13 / sash..."
  bash "$SERVER_DIR/install.sh" --model-path "$MODEL_DIR"
else
  echo "  已检测到完整可用的 sash 环境: $SERVER_DIR/.venv（如需重装请加 -Reinstall）"
fi
'@

  Invoke-WslBash -TargetDistro $TargetDistro -Script $deployScript -Arguments @(
    $WslDeployDir, $LumineRepo, $LumineCommit, $HfRepo, $HfRevision, $wslModelDir, $HfEndpoint, $checksumJson, $reinstallFlag
  )
}

function Get-WslNetworkingMode([string]$TargetDistro) {
  $mode = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -IgnoreExitCode -Script 'wslinfo --networking-mode 2>/dev/null || echo nat'
  if ($script:LastWslExitCode -ne 0 -or -not $mode) { return 'nat' }
  $first = ($mode -split "`n" | Select-Object -First 1).Trim().ToLowerInvariant()
  if ($first -eq 'mirrored') { return 'mirrored' }
  return 'nat'
}

function Get-WslIpAddress([string]$TargetDistro) {
  $out = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -Script "hostname -I | awk '{print `$1}'"
  $ip = ($out -split '\s+' | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1)
  if (-not $ip) {
    Fail "无法获取 WSL2 发行版 '$TargetDistro' 的 IPv4 地址。"
  }
  return $ip
}

function Ensure-PortProxyAndFirewall([string]$TargetDistro) {
  Write-Step "4/5 配置局域网网络映射与 Windows 防火墙（端口 $Port）"
  $netMode = Get-WslNetworkingMode $TargetDistro
  Write-Host "  WSL2 网络模式 : $netMode"

  & netsh.exe interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$Port 2>$null | Out-Null

  if ($netMode -eq 'nat') {
    $iphlp = Get-Service -Name 'iphlpsvc' -ErrorAction SilentlyContinue
    if ($iphlp -and $iphlp.Status -ne 'Running') {
      Write-Host '  启动 Windows IP Helper (iphlpsvc) 服务以支持端口转发...'
      Start-Service -Name 'iphlpsvc'
    }
    $wslIp = Get-WslIpAddress $TargetDistro
    Write-Host "  配置端口转发  : 0.0.0.0:$Port -> ${wslIp}:$Port"
    & netsh.exe interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=$Port connectaddress=$wslIp connectport=$Port | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Fail "配置 netsh portproxy 失败（退出码 $LASTEXITCODE）。"
    }
  } else {
    Write-Host '  Mirrored 模式下 WSL2 直接绑定宿主机网卡，无需 netsh portproxy。'
    if (Get-Command 'Get-NetFirewallHyperVRule' -ErrorAction SilentlyContinue) {
      Get-NetFirewallHyperVRule -DisplayName $script:HyperVRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule -ErrorAction SilentlyContinue
      $hvVm = Get-NetFirewallHyperVVMSetting -Name '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -ErrorAction SilentlyContinue
      if ($hvVm) {
        New-NetFirewallHyperVRule -Name $script:HyperVRuleName -DisplayName $script:HyperVRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPorts $Port -RemoteAddresses $RemoteAddress -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' | Out-Null
        Write-Host "  已添加 Hyper-V WSL 防火墙放行规则（RemoteAddresses=$RemoteAddress）"
      }
    }
  }

  $existingFw = Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue
  if ($existingFw) {
    $existingFw | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  }
  New-NetFirewallRule `
    -DisplayName $script:FirewallRuleName `
    -Direction Inbound `
    -Action Allow `
    -Protocol TCP `
    -LocalPort $Port `
    -Profile Any `
    -RemoteAddress $RemoteAddress `
    -Description 'Allow LAN access to Lumine 2 inference server running in WSL2' | Out-Null
  Write-Host "  已配置防火墙  : $($script:FirewallRuleName) (Profile=Any, RemoteAddress=$RemoteAddress, TCP/$Port)"
}

function Disable-LanExposure {
  Write-Step "清理端口 $Port 的局域网映射与防火墙规则"
  & netsh.exe interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$Port 2>$null | Out-Null
  Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
  if (Get-Command 'Get-NetFirewallHyperVRule' -ErrorAction SilentlyContinue) {
    Get-NetFirewallHyperVRule -DisplayName $script:HyperVRuleName -ErrorAction SilentlyContinue | Remove-NetFirewallHyperVRule -ErrorAction SilentlyContinue
  }
  Write-Host '  已移除 portproxy 转发与防火墙规则。' -ForegroundColor Green
}

function Get-LanEndpoints {
  $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
      $_.IPAddress -ne '127.0.0.1' -and
      $_.IPAddress -notlike '169.254.*' -and
      $_.AddressState -eq 'Preferred' -and
      $_.InterfaceAlias -notmatch 'vEthernet|WSL|Loopback|Teredo|isatap'
    } |
    Select-Object -ExpandProperty IPAddress -Unique
  if (-not $ips) {
    $ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.IPAddress -notlike '169.254.*' } |
      Select-Object -ExpandProperty IPAddress -Unique
  }
  return @($ips | ForEach-Object { "http://${_}:$Port" })
}

function Format-HealthSummary([string]$HealthJson) {
  if (-not $HealthJson) { return '未响应' }
  try {
    $obj = $HealthJson | ConvertFrom-Json
    $parts = @()
    if ($obj.status) { $parts += "status=$($obj.status)" }
    if ($obj.engine) { $parts += "engine=$($obj.engine)" }
    if ($null -ne $obj.max_len) { $parts += "max_len=$($obj.max_len)" }
    if ($obj.kv_backend) { $parts += "kv=$($obj.kv_backend)" }
    if ($null -ne $obj.reasoning) { $parts += "reasoning=$($obj.reasoning)" }
    if ($null -ne $obj.total_turns) { $parts += "turns=$($obj.total_turns)" }
    if ($parts.Count -gt 0) { return ($parts -join ' | ') }
  } catch {
  }
  return $HealthJson
}

function Test-PortInUse([int]$CheckPort) {
  $conn = Get-NetTCPConnection -LocalPort $CheckPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  return ($null -ne $conn)
}

function Test-HealthEndpoint([string]$Url, [int]$TimeoutMs = 3000) {
  try {
    $req = [System.Net.HttpWebRequest]::Create("$Url/health")
    $req.Method = 'GET'
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.Proxy = $null
    $resp = $req.GetResponse()
    try {
      if ($resp.StatusCode -eq [System.Net.HttpStatusCode]::OK) {
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        try {
          return $reader.ReadToEnd()
        } finally {
          $reader.Dispose()
        }
      }
    } finally {
      $resp.Close()
    }
  } catch {
  }
  return $null
}

function Stop-InferenceServer([string]$TargetDistro, [switch]$Quiet) {
  if (-not $Quiet) {
    Write-Step "停止 Lumine 2 推理服务（端口 $Port）"
  }
  if ($TargetDistro) {
    $stopBash = @'
set -euo pipefail
DEPLOY_DIR="$1"
PORT_NUM="$2"
PID_FILE="$DEPLOY_DIR/lumine-server-${PORT_NUM}.pid"

if [[ -f "$PID_FILE" ]]; then
  PID_VAL=$(tr -d '[:space:]' < "$PID_FILE" || true)
  if [[ "$PID_VAL" =~ ^[0-9]+$ ]] && kill -0 "$PID_VAL" 2>/dev/null; then
    echo "  发送 SIGTERM 到 WSL 进程组 -$PID_VAL..."
    kill -TERM -- "-$PID_VAL" 2>/dev/null || kill -TERM "$PID_VAL" 2>/dev/null || true
    for _ in $(seq 1 15); do
      if ! kill -0 "$PID_VAL" 2>/dev/null; then
        break
      fi
      sleep 1
    done
    if kill -0 "$PID_VAL" 2>/dev/null; then
      echo "  进程未在 15s 内退出，发送 SIGKILL..."
      kill -KILL -- "-$PID_VAL" 2>/dev/null || kill -KILL "$PID_VAL" 2>/dev/null || true
    fi
  fi
  rm -f "$PID_FILE"
fi

pkill -TERM -f "sash\.server.*--port ${PORT_NUM}([[:space:]]|$)" 2>/dev/null || true
'@
    Invoke-WslBash -TargetDistro $TargetDistro -IgnoreExitCode -Script $stopBash -Arguments @($WslDeployDir, "$Port")
  }

  if (Test-Path $script:WinPidFile) {
    $winPidRaw = (Get-Content -Path $script:WinPidFile -Raw -ErrorAction SilentlyContinue)
    if ($winPidRaw -and ($winPidRaw.Trim() -match '^\d+$')) {
      $winPid = [int]$Matches[0]
      $proc = Get-Process -Id $winPid -ErrorAction SilentlyContinue
      if ($proc) {
        try {
          $proc.WaitForExit(3000) | Out-Null
          if (-not $proc.HasExited) {
            Stop-Process -Id $winPid -Force -ErrorAction SilentlyContinue
          }
        } catch {
        }
      }
    }
    Remove-Item -Path $script:WinPidFile -Force -ErrorAction SilentlyContinue
  }

  & netsh.exe interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=$Port 2>$null | Out-Null

  if (-not $Quiet) {
    Write-Host '  推理服务已停止。' -ForegroundColor Green
  }
}

function Start-InferenceServer([string]$TargetDistro, [hashtable]$GpuInfo) {
  $vramMiB = if ($GpuInfo) { [int]$GpuInfo.VramMiB } else { 24576 }
  if ($MaxLen -le 0) {
    $MaxLen = if ($vramMiB -ge 30000) { 131072 } else { 65536 }
  }
  if ($ActionWindowFrames -le 0) {
    $ActionWindowFrames = if ($vramMiB -ge 30000) { 120 } else { 90 }
  }
  if ($ReasoningHistoryRounds -le 0) {
    $ReasoningHistoryRounds = if ($vramMiB -ge 30000) { 15 } else { 12 }
  }
  if ($ForceThinkingSteps -le 0) {
    $ForceThinkingSteps = if ($vramMiB -ge 30000) { 120 } else { 90 }
  }

  $hasManagedPid = Test-Path $script:WinPidFile
  $existingHealth = Test-HealthEndpoint "http://127.0.0.1:$Port"
  if ($existingHealth -or (Test-PortInUse $Port)) {
    if ($hasManagedPid) {
      Write-WarnLine "检测到本脚本托管的端口 $Port 服务正在运行，先停止旧实例再重启..."
    } elseif (-not $Force) {
      Fail "端口 $Port 已被其他未托管进程占用（例如 Studio 本地模型或 SSH 隧道）。请先停止占用服务、换用 -Port <其他端口>，或加 -Force 尝试接管。"
    } else {
      Write-WarnLine "端口 $Port 已被占用，已由 -Force 尝试清理并重启..."
    }
  }
  Stop-InferenceServer -TargetDistro $TargetDistro -Quiet

  $winModelDir = $script:ModelDir
  $wslModelDir = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -Script 'wslpath -a "$1"' -Arguments @($winModelDir)

  $prepScript = @'
set -euo pipefail
DEPLOY_DIR="$1"
MODEL_DIR="$2"
PORT_NUM="$3"
MAX_LEN_VAL="$4"
KV_DTYPE="$5"
MODE_VAL="$6"
WIN_FRAMES="$7"
HIST_ROUNDS="$8"
FORCE_STEPS="$9"
IDLE_SECS="${10}"

SERVER_DIR="$DEPLOY_DIR/Lumine2/server"
if [[ ! -x "$SERVER_DIR/.venv/bin/python" || ! -f "$SERVER_DIR/start.sh" ]]; then
  echo "未找到已安装的 Lumine2 服务端环境（$SERVER_DIR/.venv），请先执行 -Action deploy 或 -Action install。" >&2
  exit 1
fi
if [[ ! -f "$MODEL_DIR/config.json" ]]; then
  echo "模型目录缺少 config.json: $MODEL_DIR" >&2
  exit 1
fi

RUN_SH="$DEPLOY_DIR/run-lumine-${PORT_NUM}.sh"
cat > "$RUN_SH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd "$SERVER_DIR"
export MODEL_PATH="$MODEL_DIR"
export SERVER_HOST="0.0.0.0"
export PORT="$PORT_NUM"
export MAX_LEN="$MAX_LEN_VAL"
export KV_CACHE_DTYPE="$KV_DTYPE"
args=(--action-window-frames "$WIN_FRAMES" --idle-reset-secs "$IDLE_SECS")
if [[ "$MODE_VAL" == "instant" ]]; then
  args+=(--no-reasoning)
else
  args+=(--reasoning --reasoning-history-rounds "$HIST_ROUNDS" --force-thinking-steps "$FORCE_STEPS")
fi
exec bash "$SERVER_DIR/start.sh" "\${args[@]}"
EOF
chmod +x "$RUN_SH"

# 生成专用启动包装器，确保 exec 替换进程后 $$ == PGID == sash.server PID
LAUNCH_SH="$DEPLOY_DIR/launch-lumine-${PORT_NUM}.sh"
cat > "$LAUNCH_SH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "\$\$" > "$DEPLOY_DIR/lumine-server-${PORT_NUM}.pid"
exec > "$DEPLOY_DIR/lumine-server-${PORT_NUM}.log" 2>&1
exec "$RUN_SH"
EOF
chmod +x "$LAUNCH_SH"
'@

  Invoke-WslBash -TargetDistro $TargetDistro -Script $prepScript -Arguments @(
    $WslDeployDir, $wslModelDir, "$Port", "$MaxLen", $KvCacheDtype, $Mode,
    "$ActionWindowFrames", "$ReasoningHistoryRounds", "$ForceThinkingSteps", "$IdleResetSecs"
  )

  Ensure-PortProxyAndFirewall $TargetDistro

  Write-Step "5/5 启动 Lumine 2 推理服务（后台保活模式，监听 0.0.0.0:$Port）"
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null

  $wslArgs = @(
    '-d', $TargetDistro,
    '-u', 'root',
    '--', 'setsid', '--fork', '--wait', 'bash', "$WslDeployDir/launch-lumine-$Port.sh"
  )

  # 保持隐藏 wsl.exe 进程存活，防止 Windows WSL2 空闲自动休眠销毁后台推理进程
  $winProc = Start-Process -FilePath 'wsl.exe' -ArgumentList $wslArgs -WindowStyle Hidden -PassThru
  Set-Content -Path $script:WinPidFile -Value $winProc.Id -Encoding Ascii

  $savedConfig = [ordered]@{
    distro = $TargetDistro
    port = $Port
    wsl_deploy_dir = $WslDeployDir
    model_dir = $winModelDir
    mode = $Mode
    max_len = $MaxLen
    kv_cache_dtype = $KvCacheDtype
    remote_address = $RemoteAddress
  }
  Set-Content -Path $script:ConfigFile -Value ($savedConfig | ConvertTo-Json -Depth 4) -Encoding UTF8

  Write-Host "  Windows 托管进程 PID: $($winProc.Id)"
  Write-Host "  正在等待 http://127.0.0.1:$Port/health 就绪（首次预热 CUDA Graph / Triton 约需 1~3 分钟）..."

  $deadline = (Get-Date).AddSeconds($WaitHealthSeconds)
  $healthJson = $null
  while ((Get-Date) -lt $deadline) {
    $healthJson = Test-HealthEndpoint "http://127.0.0.1:$Port"
    if ($healthJson) {
      break
    }
    $alive = Get-Process -Id $winProc.Id -ErrorAction SilentlyContinue
    if (-not $alive -or $alive.HasExited) {
      Write-Host ''
      Write-Host '--- 服务端近期日志 ---' -ForegroundColor Red
      Invoke-WslBash -TargetDistro $TargetDistro -IgnoreExitCode -Script "tail -n 40 `"$WslDeployDir/lumine-server-$Port.log`" 2>/dev/null || true"
      Fail 'Lumine 2 服务端提前退出，请检查上方日志。'
    }
    Write-Host '.' -NoNewline
    Start-Sleep -Seconds 3
  }
  Write-Host ''

  if (-not $healthJson) {
    Write-WarnLine "超过 ${WaitHealthSeconds} 秒仍在预热中，可使用 '-Action logs -Follow' 查看实时进度。"
    return
  }

  $lanEndpoints = Get-LanEndpoints
  Write-Host "`n============================================================" -ForegroundColor Green
  Write-Host ' [就绪] Lumine 2 推理服务已启动并开放局域网访问！' -ForegroundColor Green
  Write-Host "  本机地址      : http://127.0.0.1:$Port"
  if ($lanEndpoints.Count -gt 0) {
    Write-Host "  局域网地址    : $($lanEndpoints -join ', ')" -ForegroundColor Cyan
  } else {
    Write-WarnLine '未检测到活跃物理网卡 IPv4，请用 ipconfig 确认本机局域网 IP。'
  }
  Write-Host "  运行配置      : MAX_LEN=$MaxLen | $KvCacheDtype | $Mode | RemoteAddress=$RemoteAddress"
  Write-Host "  健康检查      : $(Format-HealthSummary $healthJson)"
  Write-Host '  启停命令      :'
  Write-Host "    停止: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action stop -Port $Port"
  Write-Host "    重启: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action restart -Port $Port"
  Write-Host "    状态: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action status -Port $Port"
  Write-Host "    日志: powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action logs -Port $Port -Follow"
  if ($lanEndpoints.Count -gt 0) {
    Write-Host '  局域网客户端（Lumine Play Studio → 环境 → 推理 API）填写：'
    Write-Host "    $($lanEndpoints[0])" -ForegroundColor Yellow
  }
  Write-Host '============================================================' -ForegroundColor Green
}

function Show-Status([string]$TargetDistro) {
  Write-Step "Lumine 2 局域网推理服务状态（端口 $Port）"
  $winAlive = $false
  $winPid = $null
  if (Test-Path $script:WinPidFile) {
    $raw = (Get-Content -Path $script:WinPidFile -Raw -ErrorAction SilentlyContinue)
    if ($raw -and ($raw.Trim() -match '^\d+$')) {
      $winPid = [int]$Matches[0]
      if (Get-Process -Id $winPid -ErrorAction SilentlyContinue) {
        $winAlive = $true
      }
    }
  }
  Write-Host "  Windows 托管进程 : $(if ($winAlive) { "运行中 (PID $winPid)" } else { '未运行' })"

  if ($TargetDistro) {
    $wslState = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -IgnoreExitCode -Script @"
PID_FILE="$WslDeployDir/lumine-server-$Port.pid"
if [[ -f "`$PID_FILE" ]]; then
  P=`$(tr -d '[:space:]' < "`$PID_FILE" || true)
  if [[ "`$P" =~ ^[0-9]+`$ ]] && kill -0 "`$P" 2>/dev/null; then
    echo "运行中 (WSL PID `$P)"
  else
    echo "PID 文件残留 (`$P 已退出)"
  fi
else
  echo "未运行"
fi
"@
    Write-Host "  WSL 推理进程     : $wslState ($TargetDistro)"
    $netMode = Get-WslNetworkingMode $TargetDistro
    Write-Host "  WSL 网络模式     : $netMode"
  }

  $proxyOut = (& netsh.exe interface portproxy show v4tov4 2>$null | Out-String)
  $proxyLine = ($proxyOut -split "`r?`n" | Where-Object { $_ -match "\b$Port\b" } | Select-Object -First 1)
  Write-Host "  PortProxy 转发   : $(if ($proxyLine) { $proxyLine.Trim() } else { '未配置（Mirrored 模式无需此项）' })"

  $fw = Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue
  Write-Host "  防火墙规则       : $(if ($fw) { "已启用 ($($fw.DisplayName))" } else { '未配置' })"

  $health = Test-HealthEndpoint "http://127.0.0.1:$Port"
  Write-Host "  健康检查 /health : $(Format-HealthSummary $health)"

  $lanEndpoints = Get-LanEndpoints
  if ($lanEndpoints.Count -gt 0) {
    Write-Host "  局域网访问地址   : $($lanEndpoints -join ', ')"
  }
}

function Show-Logs([string]$TargetDistro) {
  if (-not $TargetDistro) {
    Fail '未检测到 WSL2 Ubuntu 发行版，无法读取日志。'
  }
  $logPath = "$WslDeployDir/lumine-server-$Port.log"
  if ($Follow) {
    Write-Host "实时跟踪日志 $logPath（按 Ctrl+C 退出）..." -ForegroundColor Cyan
    Invoke-WslBash -TargetDistro $TargetDistro -IgnoreExitCode -Script "tail -n 60 -f `"$logPath`""
  } else {
    Invoke-WslBash -TargetDistro $TargetDistro -IgnoreExitCode -Script "if [[ -f `"$logPath`" ]]; then tail -n 80 `"$logPath`"; else echo '日志文件尚未生成: $logPath'; fi"
  }
}

function Load-SavedConfig {
  if (Test-Path $script:ConfigFile) {
    try {
      $lastCfg = Get-Content -Path $script:ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if (-not $script:Distro -and $lastCfg.distro) { $script:Distro = [string]$lastCfg.distro }
      if (-not $script:ModelDir -and $lastCfg.model_dir) { $script:ModelDir = [string]$lastCfg.model_dir }
    } catch {
    }
  }
}

function Get-GpuSummaryQuiet {
  $smi = Get-Command 'nvidia-smi.exe' -ErrorAction SilentlyContinue
  if (-not $smi) { $smi = Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue }
  if (-not $smi) {
    return @{ Available = $false; Name = '未检测到 nvidia-smi'; VramMiB = 0; Driver = 'unknown'; Cuda = 'unknown'; CudaMajor = 0 }
  }
  try {
    $smiText = (& $smi.Source 2>&1 | Out-String)
    $queryLine = (& $smi.Source --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
    if (-not $queryLine) {
      return @{ Available = $false; Name = 'GPU 查询失败'; VramMiB = 0; Driver = 'unknown'; Cuda = 'unknown'; CudaMajor = 0 }
    }
    $parts = $queryLine -split ','
    $gpuName = $parts[0].Trim()
    $vramMiB = if ($parts.Count -ge 2 -and ($parts[1].Trim() -match '(\d+)')) { [int]$Matches[1] } else { 0 }
    $driverVer = if ($smiText -match '(?:Driver|KMD)\s+Version:\s*([0-9.]+)') { $Matches[1] } else { 'unknown' }
    $cudaMajor = 0
    $cudaVer = 'unknown'
    if ($smiText -match 'CUDA(?:\s+UMD)?\s+Version:\s*([0-9]+)\.([0-9]+)') {
      $cudaMajor = [int]$Matches[1]
      $cudaVer = "$($Matches[1]).$($Matches[2])"
    }
    return @{ Available = $true; Name = $gpuName; VramMiB = $vramMiB; Driver = $driverVer; Cuda = $cudaVer; CudaMajor = $cudaMajor }
  } catch {
    return @{ Available = $false; Name = 'GPU 查询失败'; VramMiB = 0; Driver = 'unknown'; Cuda = 'unknown'; CudaMajor = 0 }
  }
}

function Confirm-InteractiveCompat([hashtable]$GpuSummary) {
  if ($script:Force -or -not $GpuSummary -or -not $GpuSummary.Available) { return }
  $needConfirm = $false
  if ($GpuSummary.VramMiB -lt 22000) {
    Write-WarnLine "当前显卡显存为 $($GpuSummary.VramMiB) MiB（推荐 >= 24 GB）。"
    $needConfirm = $true
  }
  if ($GpuSummary.Cuda -ne 'unknown' -and $GpuSummary.CudaMajor -lt 13) {
    Write-WarnLine "当前驱动支持 CUDA $($GpuSummary.Cuda)（官方要求 >= 13.0）。"
    $needConfirm = $true
  }
  if ($needConfirm) {
    $ans = Read-Host '是否启用兼容模式继续尝试（等价于 -Force）？[y/N]'
    if ($ans -match '^(y|yes)$') {
      $script:Force = $true
    }
  }
}

function Prompt-WithDefault([string]$Label, [string]$DefaultValue) {
  $inputVal = Read-Host "$Label [当前: $DefaultValue]"
  if ([string]::IsNullOrWhiteSpace($inputVal)) {
    return $DefaultValue
  }
  return $inputVal.Trim()
}

function Edit-InteractiveConfig {
  Write-Step '修改运行与局域网配置（直接回车保留当前值）'
  $portStr = Prompt-WithDefault '1) 监听端口 (1024-65535)' "$($script:Port)"
  if ($portStr -match '^\d+$') {
    $pVal = [int]$portStr
    if ($pVal -ge 1024 -and $pVal -le 65535) {
      $script:Port = $pVal
      Sync-PortDerivedVars
    } else {
      Write-WarnLine '端口超出范围，保持原值。'
    }
  }

  $modeInput = Prompt-WithDefault '2) 推理模式 (reasoning / instant)' $script:Mode
  if ($modeInput -in @('reasoning', 'instant')) {
    $script:Mode = $modeInput
  } else {
    Write-WarnLine '无效模式，保持原值。'
  }

  $maxLenInput = Prompt-WithDefault '3) 上下文长度 MAX_LEN (0=按显存自动, 如 32768/65536/131072)' "$($script:MaxLen)"
  if ($maxLenInput -match '^\d+$') {
    $script:MaxLen = [int]$maxLenInput
  }

  $kvInput = Prompt-WithDefault '4) KV Cache 类型 (fp8 / bf16)' $script:KvCacheDtype
  if ($kvInput -in @('fp8', 'bf16')) {
    $script:KvCacheDtype = $kvInput
  }

  $hfInput = Prompt-WithDefault '5) HuggingFace 下载源' $script:HfEndpoint
  if ($hfInput) { $script:HfEndpoint = $hfInput }

  $modelInput = Prompt-WithDefault '6) Windows 模型权重目录' $script:ModelDir
  if ($modelInput) { $script:ModelDir = [System.IO.Path]::GetFullPath($modelInput) }

  $remoteInput = Prompt-WithDefault '7) 防火墙允许来源 (LocalSubnet=同网段局域网 / Any=跨网段或VPN)' $script:RemoteAddress
  if ($remoteInput) { $script:RemoteAddress = $remoteInput }

  $forceDefault = if ($script:Force) { 'y' } else { 'n' }
  $forceInput = Prompt-WithDefault '8) 显存<24GB或CUDA<13时强制继续 (-Force: y/n)' $forceDefault
  $script:Force = ($forceInput -match '^(y|yes|true|1)$')

  Write-Host '  配置已更新（启动或部署时自动生效）。' -ForegroundColor Green
}

function Show-InteractiveLogs([string]$TargetDistro) {
  if (-not $TargetDistro) {
    Fail '未检测到 WSL2 Ubuntu 发行版，无法读取日志。'
  }
  $logPath = "$WslDeployDir/lumine-server-$Port.log"
  while ($true) {
    Write-Step "服务端日志（$TargetDistro : $logPath）"
    Invoke-WslBash -TargetDistro $TargetDistro -IgnoreExitCode -Script "if [[ -f `"$logPath`" ]]; then tail -n 60 `"$logPath`"; else echo '日志文件尚未生成: $logPath'; fi"
    Write-Host ''
    $choice = Read-Host '[R] 刷新日志  |  [F] 实时滚动跟踪(按 Q 停止跟踪)  |  [Enter] 返回主菜单'
    if ($choice -match '^(r|R)$') {
      continue
    }
    if ($choice -match '^(f|F)$') {
      Write-Host '正在实时跟踪日志，按 Q 或 Esc 返回菜单...' -ForegroundColor Cyan
      $lastCountRaw = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -IgnoreExitCode -Script "if [[ -f `"$logPath`" ]]; then wc -l < `"$logPath`"; else echo 0; fi"
      $lineOffset = 0
      if ($lastCountRaw -match '^\d+$') {
        $total = [int]$lastCountRaw
        $lineOffset = [Math]::Max(0, $total - 20)
      }
      while ($true) {
        if ([Console]::KeyAvailable) {
          $keyInfo = [Console]::ReadKey($true)
          if ($keyInfo.Key -eq [ConsoleKey]::Q -or $keyInfo.Key -eq [ConsoleKey]::Escape) {
            break
          }
        }
        $chunk = Invoke-WslBash -TargetDistro $TargetDistro -CaptureOutput -IgnoreExitCode -Script @"
if [[ -f "$logPath" ]]; then
  TOTAL=`$(wc -l < "$logPath")
  if (( TOTAL > $lineOffset )); then
    sed -n "$(( $lineOffset + 1 )),`${TOTAL}p" "$logPath"
    echo "__LUMINE_TOTAL__=`${TOTAL}"
  fi
fi
"@
        if ($chunk) {
          foreach ($line in ($chunk -split "`n")) {
            if ($line -match '^__LUMINE_TOTAL__=(\d+)$') {
              $lineOffset = [int]$Matches[1]
            } else {
              Write-Host $line
            }
          }
        }
        Start-Sleep -Milliseconds 1000
      }
      return
    }
    return
  }
}

function Invoke-ActionOnce([string]$Act) {
  switch ($Act) {
    'check' {
      Write-Step '1/2 检查 Windows NVIDIA GPU 与驱动'
      $null = Get-GpuInfo
      Write-Step '2/2 检查 WSL2 与网络环境'
      $d = Ensure-WslAndUbuntu
      $m = Get-WslNetworkingMode $d
      Write-Host "  WSL2 网络模式 : $m"
      Write-Host "  计划模型目录  : $ModelDir"
      Write-Host "  局域网地址    : $((Get-LanEndpoints) -join ', ')"
      Write-Host "`n[通过] 检查完成。" -ForegroundColor Green
    }
    'install' {
      Write-Step '1/5 检查 Windows NVIDIA GPU 与驱动'
      $null = Get-GpuInfo
      Write-Step '2/5 检查或安装 WSL2 + Ubuntu 环境'
      $d = Ensure-WslAndUbuntu -AllowInstall
      Ensure-ModelAndServer $d
      Ensure-PortProxyAndFirewall $d
      Write-Host "`n============================================================" -ForegroundColor Green
      Write-Host ' 部署与安装完成（未启动服务）。如需启动并开放局域网访问请运行：' -ForegroundColor Green
      Write-Host "   powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Action start -Port $Port"
      Write-Host '============================================================' -ForegroundColor Green
    }
    'deploy' {
      Write-Step '1/5 检查 Windows NVIDIA GPU 与驱动'
      $gpu = Get-GpuInfo
      Write-Step '2/5 检查或安装 WSL2 + Ubuntu 环境'
      $d = Ensure-WslAndUbuntu -AllowInstall
      Ensure-ModelAndServer $d
      Start-InferenceServer $d $gpu
    }
    'start' {
      Write-Step '1/2 检查 GPU 与 WSL2 环境'
      $gpu = Get-GpuInfo
      $d = Ensure-WslAndUbuntu
      Start-InferenceServer $d $gpu
    }
    'stop' {
      $d = $null
      try { $d = Ensure-WslAndUbuntu } catch { Write-WarnLine $_.Exception.Message }
      Stop-InferenceServer $d
    }
    'restart' {
      $gpu = Get-GpuInfo
      $d = Ensure-WslAndUbuntu
      Stop-InferenceServer $d
      Start-InferenceServer $d $gpu
    }
    'status' {
      $d = $null
      try { $d = Ensure-WslAndUbuntu } catch { }
      Show-Status $d
    }
    'logs' {
      $d = Ensure-WslAndUbuntu
      Show-Logs $d
    }
    'disable-lan' {
      Disable-LanExposure
    }
  }
}

function Show-InteractiveMenu {
  if (-not (Test-IsAdmin) -and -not $NoElevate) {
    Write-WarnLine '当前不是管理员权限，部署 WSL2、端口转发与防火墙放行需要管理员权限。'
    $elev = Read-Host '是否立即以管理员权限重新打开交互式控制台？[Y/n]'
    if ([string]::IsNullOrWhiteSpace($elev) -or $elev -match '^(y|yes)$') {
      $proc = Start-ElevatedSelf -TargetAction 'menu'
      if ($proc) {
        Write-Host "已在管理员窗口打开交互控制台（PID $($proc.Id)）。" -ForegroundColor Green
      }
      exit 0
    }
  }

  $gpuSummary = Get-GpuSummaryQuiet
  while ($true) {
    $isAdmin = Test-IsAdmin
    $distros = Get-InstalledWslDistros
    $distroLabel = if ($script:Distro) { $script:Distro } elseif ($distros.Count -gt 0) { ($distros -join ', ') } else { '未安装（部署时将自动安装 Ubuntu-24.04）' }
    $winManaged = $false
    if (Test-Path $script:WinPidFile) {
      $raw = (Get-Content -Path $script:WinPidFile -Raw -ErrorAction SilentlyContinue)
      if ($raw -and ($raw.Trim() -match '^\d+$') -and (Get-Process -Id ([int]$Matches[0]) -ErrorAction SilentlyContinue)) {
        $winManaged = $true
      }
    }
    $healthRaw = Test-HealthEndpoint "http://127.0.0.1:$Port" -TimeoutMs 500
    $healthLabel = if ($healthRaw) { Format-HealthSummary $healthRaw } else { '未响应' }
    $lanList = Get-LanEndpoints
    $lanLabel = if ($lanList.Count -gt 0) { $lanList -join ', ' } else { '未检测到活跃网卡' }
    $maxLenLabel = if ($MaxLen -le 0) { '自动' } else { "$MaxLen" }
    $gpuLabel = if ($gpuSummary.Available) { "$($gpuSummary.Name) ($($gpuSummary.VramMiB) MiB | CUDA $($gpuSummary.Cuda))" } else { $gpuSummary.Name }

    Write-Host ''
    Write-Host '====================================================================' -ForegroundColor Cyan
    Write-Host '   Lumine 2 推理服务 · Windows 局域网一键部署与管理控制台' -ForegroundColor Cyan
    Write-Host '====================================================================' -ForegroundColor Cyan
    Write-Host "  权限状态   : $(if ($isAdmin) { '管理员 (可执行全部操作)' } else { '普通权限 (部署/启停需提权)' })"
    Write-Host "  本机 GPU   : $gpuLabel"
    Write-Host "  WSL2 发行版: $distroLabel"
    Write-Host "  服务状态   : 托管=$(if ($winManaged) { '运行中' } else { '未运行' }) | /health: $healthLabel"
    Write-Host "  当前配置   : 端口=$Port | 模式=$Mode | MAX_LEN=$maxLenLabel | KV=$KvCacheDtype | Force=$Force"
    Write-Host "  权重与镜像 : $ModelDir  ($HfEndpoint)"
    Write-Host "  局域网地址 : $lanLabel  (放行来源=$RemoteAddress)"
    Write-Host '--------------------------------------------------------------------' -ForegroundColor DarkGray
    Write-Host '  [1] 一键部署并启动（装 WSL2/Ubuntu + 下权重 + 装服务端 + 开局域网 + 启动）'
    Write-Host '  [2] 仅安装环境与模型（不启动服务）'
    Write-Host '  [3] 启动服务并开放局域网'
    Write-Host '  [4] 停止服务'
    Write-Host '  [5] 重启服务'
    Write-Host '  [6] 查看详细状态与局域网接入信息'
    Write-Host '  [7] 查看 / 实时跟踪服务日志'
    Write-Host '  [8] 修改运行与局域网配置'
    Write-Host '  [9] 关闭局域网映射与防火墙规则'
    Write-Host '  [0] 环境自检'
    Write-Host '  [q] 退出'
    Write-Host '====================================================================' -ForegroundColor Cyan

    $sel = (Read-Host '请输入选项编号').Trim().ToLowerInvariant()
    if ($sel -eq 'q' -or $sel -eq 'exit') {
      break
    }

    try {
      switch ($sel) {
        '1' {
          Confirm-InteractiveCompat $gpuSummary
          if (-not (Test-IsAdmin) -and $NoElevate) { Fail '当前为普通权限，无法部署。' }
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'deploy' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'deploy'
        }
        '2' {
          Confirm-InteractiveCompat $gpuSummary
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'install' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'install'
        }
        '3' {
          Confirm-InteractiveCompat $gpuSummary
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'start' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'start'
        }
        '4' {
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'stop' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'stop'
        }
        '5' {
          Confirm-InteractiveCompat $gpuSummary
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'restart' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'restart'
        }
        '6' {
          Invoke-ActionOnce 'status'
        }
        '7' {
          $d = Ensure-WslAndUbuntu
          Show-InteractiveLogs $d
          continue
        }
        '8' {
          Edit-InteractiveConfig
          Load-SavedConfig
          Resolve-Paths
          continue
        }
        '9' {
          if (-not (Test-IsAdmin)) { Start-ElevatedSelf -TargetAction 'disable-lan' -KeepOpen | Out-Null; break }
          Invoke-ActionOnce 'disable-lan'
        }
        '0' {
          $gpuSummary = Get-GpuSummaryQuiet
          Confirm-InteractiveCompat $gpuSummary
          Invoke-ActionOnce 'check'
        }
        default {
          Write-WarnLine "无效选项 '$sel'，请输入 0-9 或 q。"
          continue
        }
      }
    } catch {
      Write-Host "`n[错误] $($_.Exception.Message)" -ForegroundColor Red
    }

    $null = Read-Host "`n按回车键返回主菜单"
  }
}

Load-SavedConfig
Resolve-Paths

if ($Action -eq 'menu') {
  Show-InteractiveMenu
} else {
  Ensure-AdminIfNeeded
  Invoke-ActionOnce $Action
}
