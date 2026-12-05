<#
.SYNOPSIS
  Lumine Play Studio 新设备一键初始化脚本（Windows PowerShell 5.1 / 7+）。
.DESCRIPTION
  从 references.lock.json 读取锁定版本，自动检查本机环境、拉取官方 Lumine2 服务端基线、
  安装 Node/Python 依赖、构建 CLI/MCP，并可选下载/校验 Lumine 2 权重、安装 WSL2 推理环境
  以及打包独立 Windows 桌面应用。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\setup.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -DownloadModel -InstallWslServer -BuildPackage
#>
[CmdletBinding()]
param(
  [switch]$SkipLumine,
  [switch]$DownloadModel,
  [switch]$InstallWslServer,
  [switch]$BuildPackage,
  [switch]$Verify,
  [string]$LumineDir,
  [string]$ModelDir,
  [int]$CargoJobs = 2
)

$ErrorActionPreference = 'Stop'

$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$RefPath = Join-Path $Root 'references.lock.json'
if (-not (Test-Path $RefPath)) {
  throw "找不到 references.lock.json：$RefPath"
}
$Refs = Get-Content -Path $RefPath -Raw -Encoding UTF8 | ConvertFrom-Json

if (-not $LumineDir) {
  $LumineDir = [System.IO.Path]::GetFullPath((Join-Path $Root $Refs.upstreams.lumine2.default_local_dir))
}
if (-not $ModelDir) {
  $ModelDir = [System.IO.Path]::GetFullPath((Join-Path $Root $Refs.upstreams.lumine2_model.default_local_dir))
}

function Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Require-Cmd([string]$Name, [string]$Hint) {
  $found = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $found) {
    throw "缺少必需命令 '$Name'。$Hint"
  }
  return $found.Source
}

function Run-Checked([string]$File, [string[]]$Arguments, [string]$WorkingDir = $Root) {
  Write-Host "  > $File $($Arguments -join ' ')" -ForegroundColor DarkGray
  Push-Location $WorkingDir
  try {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "命令执行失败（退出码 $LASTEXITCODE）：$File $($Arguments -join ' ')"
    }
  } finally {
    Pop-Location
  }
}

Step '1/5 检查开发与运行环境'
$git = Require-Cmd 'git' '请先安装 Git for Windows。'
$node = Require-Cmd 'node' '请先安装 Node.js 22.x（推荐 22.17.1）。'
$npm = Require-Cmd 'npm' '请确认 npm 已随 Node.js 安装。'
$python = Require-Cmd 'python' '请先安装 Python 3.13（或 3.11+）。'

Write-Host "  git    : $(& $git --version)"
Write-Host "  node   : $(& $node --version)"
Write-Host "  python : $(& $python --version)"

$cargo = Get-Command 'cargo' -ErrorAction SilentlyContinue
if ($cargo) {
  Write-Host "  cargo  : $(& $cargo.Source --version)"
} elseif ($BuildPackage) {
  throw '启用 -BuildPackage 需要安装 Rust / Cargo 与 MSVC Build Tools。'
} else {
  Write-Host '  cargo  : 未安装（仅运行开发/打包 Tauri 桌面壳时需要）' -ForegroundColor Yellow
}

$ffmpeg = Get-Command 'ffmpeg' -ErrorAction SilentlyContinue
if ($ffmpeg) {
  Write-Host "  ffmpeg : 已就绪（$($ffmpeg.Source)）"
} else {
  Write-Host '  ffmpeg : 未安装（录制 MP4 与打包时需要，可从 https://www.gyan.dev/ffmpeg/builds/ 安装）' -ForegroundColor Yellow
}

$nvidiaSmi = Get-Command 'nvidia-smi' -ErrorAction SilentlyContinue
if ($nvidiaSmi) {
  $gpuLine = (& $nvidiaSmi.Source --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1)
  if ($gpuLine) {
    Write-Host "  GPU    : $gpuLine"
    if ($gpuLine -match '(\d+)\s*MiB') {
      $vramMiB = [int]$Matches[1]
      if ($vramMiB -ge 23000) {
        Write-Host '  显存评估: >=24 GB，支持单卡本地运行 Lumine 2（推荐满血 128K 或 32K 档位）并与 3D 游戏共存。' -ForegroundColor Green
      } else {
        Write-Host '  显存评估: <24 GB，单卡与大型 3D 游戏共存易触发显存换页；建议 2D 游戏本地跑，3D 游戏用远端 GPU + SSH 端口转发。' -ForegroundColor Yellow
      }
    }
  }
} else {
  Write-Host '  GPU    : 未检测到 nvidia-smi（如使用远端 Lumine 2 服务可忽略）' -ForegroundColor Yellow
}

Step '2/5 同步官方 Lumine 2 上游仓库（固定版本）'
if ($SkipLumine) {
  Write-Host '  已指定 -SkipLumine，跳过上游克隆。'
} else {
  $lumineRepo = $Refs.upstreams.lumine2.repo
  $lumineCommit = $Refs.upstreams.lumine2.commit
  if (Test-Path (Join-Path $LumineDir '.git')) {
    Write-Host "  已存在 Lumine2 检出：$LumineDir"
    $currentRev = (& $git -C $LumineDir rev-parse --short HEAD).Trim()
    Write-Host "  当前提交：$currentRev（锁定提交：$lumineCommit）"
  } else {
    Write-Host "  克隆 $lumineRepo -> $LumineDir ..."
    Run-Checked $git @('clone', $lumineRepo, $LumineDir)
    Run-Checked $git @('-C', $LumineDir, 'checkout', $lumineCommit)
  }
}

Step '3/5 安装 Node.js 与 Python 依赖并构建 CLI / MCP'
Run-Checked $npm @('--prefix', 'services/control', 'ci', '--no-audit', '--no-fund')
Run-Checked $npm @('--prefix', 'services/planner', 'ci', '--no-audit', '--no-fund')
Run-Checked $npm @('--prefix', 'services/mcp', 'ci', '--no-audit', '--no-fund')
Run-Checked $npm @('--prefix', 'services/mcp', 'run', 'build')
Run-Checked $npm @('--prefix', 'app', 'ci', '--no-audit', '--no-fund')
Run-Checked $python @('-m', 'pip', 'install', '-r', 'services/session/requirements.txt')

if ($DownloadModel) {
  Step '4/5 下载并校验 Lumine 2 模型权重（~18 GiB）'
  $hfRepo = $Refs.upstreams.lumine2_model.repo -replace '^https://huggingface\.co/', ''
  $hfRev = $Refs.upstreams.lumine2_model.revision
  New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null
  $hfCli = Get-Command 'hf' -ErrorAction SilentlyContinue
  if (-not $hfCli) { $hfCli = Get-Command 'huggingface-cli' -ErrorAction SilentlyContinue }
  if ($hfCli) {
    Run-Checked $hfCli.Source @('download', $hfRepo, '--revision', $hfRev, '--local-dir', $ModelDir)
  } else {
    Write-Host '  未找到 hf / huggingface-cli，使用 Python huggingface_hub 下载...'
    Run-Checked $python @('-m', 'pip', 'install', 'huggingface_hub')
    $dlCode = "from huggingface_hub import snapshot_download; snapshot_download('$hfRepo', revision='$hfRev', local_dir=r'$ModelDir')"
    Run-Checked $python @('-c', $dlCode)
  }
  $manifest = Join-Path $Root $Refs.upstreams.lumine2_model.checksums_manifest
  $verifyCode = "import json, sys; sys.path.insert(0, r'$(Join-Path $Root 'services\session')'); from model_assets import inspect_assets; r = inspect_assets(r'$ModelDir', r'$manifest'); print(json.dumps(r, ensure_ascii=False, indent=2)); sys.exit(0 if all(s['verified'] for s in r['shards']) else 1)"
  Run-Checked $python @('-c', $verifyCode)
} else {
  Step '4/5 检查本地模型权重目录'
  if (Test-Path (Join-Path $ModelDir 'config.json')) {
    Write-Host "  已检测到本地权重：$ModelDir" -ForegroundColor Green
  } else {
    Write-Host "  未检测到权重目录（$ModelDir）。如需自动下载请追加 -DownloadModel，或在 Studio「环境」页配置自定义路径/远端端点。" -ForegroundColor Yellow
  }
}

if ($InstallWslServer) {
  Step '附加：在 WSL2 中安装 Lumine 2 CUDA 推理环境'
  $wsl = Require-Cmd 'wsl.exe' '需要启用 WSL2 并安装 Ubuntu。'
  if (-not (Test-Path (Join-Path $LumineDir 'server\install.sh'))) {
    throw "找不到 $LumineDir\server\install.sh，请先确保 Lumine2 仓库已克隆。"
  }
  $wslServerSrc = (& $wsl --exec wslpath -a (Join-Path $LumineDir 'server')).Trim()
  $wslModelDir = (& $wsl --exec wslpath -a $ModelDir).Trim()
  $installCmd = "set -eu; dst=""`${XDG_DATA_HOME:-`$HOME/.local/share}/lumine-play-studio/server""; mkdir -p ""`$dst""; cp -R '$wslServerSrc/.' ""`$dst/""; exec bash ""`$dst/install.sh"" --model-path '$wslModelDir'"
  Run-Checked $wsl @('--exec', 'bash', '-lc', $installCmd)
}

if ($Verify) {
  Step '附加：运行自动化校验'
  Run-Checked $python @('-m', 'py_compile', 'services/session/main.py', 'services/session/model_runtime.py', 'services/session/model_assets.py', 'services/session/profiles.py')
  Run-Checked $npm @('--prefix', 'services/control', 'test')
  Run-Checked $npm @('--prefix', 'services/mcp', 'run', 'typecheck')
  Run-Checked $npm @('--prefix', 'services/mcp', 'test')
  Run-Checked $npm @('--prefix', 'app', 'run', 'typecheck')
}

if ($BuildPackage) {
  Step '5/5 打包独立 Windows 桌面应用与安装程序'
  $embedZip = Join-Path $Root $Refs.windows_packaging_runtime.python_embed_local_path
  if (-not (Test-Path $embedZip)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $embedZip -Parent) | Out-Null
    $embedUrl = $Refs.windows_packaging_runtime.python_embed_url
    Write-Host "  下载嵌入式 Python：$embedUrl -> $embedZip"
    Invoke-WebRequest -Uri $embedUrl -OutFile $embedZip
  }
  $outDir = Join-Path $Root '.local\LuminePlayStudio-release'
  if (Test-Path $outDir) {
    Remove-Item -Recurse -Force $outDir
  }
  $env:CARGO_BUILD_JOBS = [string]$CargoJobs
  Run-Checked $python @('tools/package-windows.py', '--python-embed', $embedZip, '--lumine', $LumineDir, '--output', $outDir)
  Write-Host "  打包完成：$outDir" -ForegroundColor Green
} else {
  Step '5/5 初始化完成'
}

Write-Host @'

后续启动步骤：
  1. 配置本机 Pi 规划模型凭据（~/.pi/agent/auth.json 与 models.json，详见 SETUP.md）
  2. 开发模式启动桌面工作台：
       npm --prefix app run tauri -- dev
     或打包便携版与安装包：
       powershell -ExecutionPolicy Bypass -File tools\setup.ps1 -BuildPackage
  3. 控制管理员权限游戏（如《星布谷地》/ HoYoPlay / WeGame 游戏）时，
     请右键「以管理员身份运行」Lumine Play Studio.exe（否则 Windows UIPI 会拦截键鼠注入）。
'@ -ForegroundColor Green
