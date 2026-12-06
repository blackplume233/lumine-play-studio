#!/usr/bin/env bash
# Lumine 2 远端 GPU 一键部署与启动脚本（适用于优云智算 / AutoDL / 恒源云 / 阿里云等 Ubuntu 22.04/24.04 GPU 主机）
# 上游引用：部署并启动 LumineResearch/Lumine2 (commit 149cc3e, Apache-2.0) 及 Hugging Face 权重（见 ../THIRD_PARTY_NOTICES.md）
# 用法：
#   bash deploy-remote-gpu.sh                  # 自动检查、下载校验权重、安装并前台启动
#   bash deploy-remote-gpu.sh --daemon         # 后台启动并等待 /health 就绪
#   bash deploy-remote-gpu.sh --install-only   # 仅安装与下载权重，不启动服务
# 可选环境变量覆盖：
#   BASE_DIR=/data/lumine PORT=8000 SERVER_HOST=127.0.0.1 MAX_LEN=65536 KV_CACHE_DTYPE=fp8 MODE=reasoning HF_ENDPOINT=https://hf-mirror.com
set -euo pipefail

LUMINE_REPO="https://github.com/LumineResearch/Lumine2.git"
LUMINE_COMMIT="149cc3e"
HF_REPO="LumineResearch/Lumine2"
HF_REVISION="64536d015fde3c5b519b05b314ada4c64beb646f"

DAEMON=0
INSTALL_ONLY=0
CHECK_ONLY=0
REINSTALL=0
FORCE=0
CUSTOM_DIR="${BASE_DIR:-}"

while (($#)); do
  case "$1" in
    --daemon|-d) DAEMON=1; shift ;;
    --install-only) INSTALL_ONLY=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --reinstall) REINSTALL=1; shift ;;
    --force) FORCE=1; shift ;;
    --dir) CUSTOM_DIR="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *) echo "未知参数: $1" >&2; exit 2 ;;
  esac
done

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[提示] %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m[错误] %s\033[0m\n' "$*" >&2; exit 1; }

# 1. 基础环境与 GPU 自检
log "1/5 检查 GPU、驱动 CUDA 版本与系统环境"
[[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]] || die "请在 Linux x86_64 GPU 主机上运行此脚本。"
command -v nvidia-smi >/dev/null || die "未检测到 nvidia-smi，当前实例可能没有挂载 NVIDIA GPU。"

SMI_OUT=$(nvidia-smi 2>&1 || true)
GPU_NAME=$(nvidia-smi --query-gpu=name --format=csv,noheader | awk 'NR==1 {gsub(/^[ \t]+|[ \t]+$/, ""); print}')
VRAM_MIB=$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | awk 'NR==1 {gsub(/[^0-9]/, ""); print}')
DRIVER_VER=$(printf '%s\n' "$SMI_OUT" | awk 'match($0, /(Driver|KMD) Version:[ \t]*[0-9.]+/) { s = substr($0, RSTART, RLENGTH); sub(/^(Driver|KMD) Version:[ \t]*/, "", s); print s; exit }')
CUDA_DRV=$(printf '%s\n' "$SMI_OUT" | awk 'match($0, /CUDA( UMD)? Version:[ \t]*[0-9]+\.[0-9]+/) { s = substr($0, RSTART, RLENGTH); sub(/^CUDA( UMD)? Version:[ \t]*/, "", s); print s; exit }')
[[ -n "$CUDA_DRV" ]] || CUDA_DRV="unknown"
CUDA_MAJOR=${CUDA_DRV%%.*}

echo "  GPU 型号      : ${GPU_NAME}"
echo "  总显存        : ${VRAM_MIB} MiB"
echo "  驱动版本      : ${DRIVER_VER:-unknown}"
echo "  驱动支持 CUDA : ${CUDA_DRV}"
grep -E '^(PRETTY_NAME)=' /etc/os-release 2>/dev/null || true

if (( VRAM_MIB < 22000 )); then
  if (( FORCE == 0 )); then
    die "当前显卡仅 ${VRAM_MIB} MiB 显存，Lumine 2 权重大约 18 GiB，需要 >= 24 GB 显卡（如 4090 / 5090 / A10 / L20）。如坚持尝试请加 --force。"
  fi
  warn "显存低于 24 GB，已由 --force 继续。"
fi

if [[ "$CUDA_DRV" == "unknown" ]]; then
  warn "未能从 nvidia-smi 解析到 CUDA Version（部分容器显示 N/A），继续尝试安装；如后续报 CUDA 驱动版本不足请换较新机房。"
elif (( CUDA_MAJOR < 13 )); then
  if (( FORCE == 0 )); then
    die "宿主机驱动仅支持 CUDA ${CUDA_DRV}（驱动 ${DRIVER_VER:-unknown}），但官方 Lumine 2 install.sh 需要 CUDA 13.0+（驱动 >= 580.x）。请更换较新机房/5090 实例，或加 --force 强制尝试。"
  fi
  warn "驱动 CUDA 版本低于 13.0，已由 --force 继续。"
fi

if (( CHECK_ONLY == 1 )); then
  echo "  [通过] GPU 与 CUDA 驱动检查完成。"
  exit 0
fi

# 2. 自动选择最大可用持久化数据盘
log "2/5 选择持久化数据目录"
if [[ -n "$CUSTOM_DIR" ]]; then
  BASE_DIR="$CUSTOM_DIR"
else
  BASE_DIR=""
  BEST_AVAIL=0
  for candidate in /root/autodl-tmp /mnt/workspace /data /workspace /root; do
    if [[ -d "$candidate" && -w "$candidate" ]]; then
      AVAIL_KB=$(df -Pk "$candidate" | awk 'NR==2 {print $4}')
      if (( AVAIL_KB > BEST_AVAIL )); then
        BEST_AVAIL=$AVAIL_KB
        BASE_DIR="${candidate%/}/lumine"
      fi
    fi
  done
  [[ -n "$BASE_DIR" ]] || BASE_DIR="$HOME/lumine"
fi

mkdir -p "$BASE_DIR"
AVAIL_GB=$(df -BG "$BASE_DIR" | awk 'NR==2 {gsub(/G/,"",$4); print $4}')
echo "  部署根目录    : ${BASE_DIR}（剩余空间约 ${AVAIL_GB} GB）"
if (( AVAIL_GB < 28 && FORCE == 0 )); then
  warn "磁盘剩余空间不足 28 GB（下载 18 GB 权重 + 环境建议预留 >= 35 GB），如磁盘不够请用 --dir 指定更大挂载盘。"
fi

# 若是 AutoDL，启用内置学术加速以加快 GitHub 访问
if [[ -f /etc/network_turbo ]]; then
  # shellcheck disable=SC1091
  source /etc/network_turbo || true
fi

LUMINE_DIR="$BASE_DIR/Lumine2"
MODEL_DIR="$BASE_DIR/Lumine2-model"

# 若缺少基础工具（精简 Ubuntu 容器常见），自动用 apt-get 补齐
as_root() {
  if (( EUID == 0 )); then "$@"; else sudo "$@"; fi
}
MISSING_PKGS=()
command -v git >/dev/null 2>&1 || MISSING_PKGS+=(git)
command -v curl >/dev/null 2>&1 || MISSING_PKGS+=(curl ca-certificates)
command -v python3 >/dev/null 2>&1 || MISSING_PKGS+=(python3)
python3 -m pip --version >/dev/null 2>&1 || MISSING_PKGS+=(python3-pip)
if (( ${#MISSING_PKGS[@]} > 0 )); then
  log "补齐基础工具：${MISSING_PKGS[*]}"
  as_root apt-get update -qq
  as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${MISSING_PKGS[@]}"
fi

# 3. 克隆固定版本 Lumine 2 服务端源码
log "3/5 同步官方 Lumine 2 服务端（固定提交 ${LUMINE_COMMIT}）"
if [[ -d "$LUMINE_DIR/.git" ]]; then
  echo "  已存在源码目录：${LUMINE_DIR}"
else
  git clone "$LUMINE_REPO" "$LUMINE_DIR"
fi
git -C "$LUMINE_DIR" checkout "$LUMINE_COMMIT"

# 4. 下载并校验 18 GB 模型权重
log "4/5 下载并校验 Lumine 2 权重（国内默认走 hf-mirror.com）"
export HF_ENDPOINT="${HF_ENDPOINT:-https://hf-mirror.com}"
mkdir -p "$MODEL_DIR"

verify_shards() {
  python3 - "$MODEL_DIR" <<'PYEOF'
import hashlib, json, sys
from pathlib import Path

model_dir = Path(sys.argv[1])
expected = {
    "model-00001-of-00004.safetensors": "b31664ea80b74bef833009a542d0a29508d7126d60023ed552eb2edb4c568432",
    "model-00002-of-00004.safetensors": "4ee9f9620faca49f55dca2c1d8ddba381564a1551e3cecebfa9136aa1777f7f9",
    "model-00003-of-00004.safetensors": "f4d09e8feb6b9f48ea31aeb772d75243fba04efea0806b6e2b3b42b676ee2a84",
    "model-00004-of-00004.safetensors": "96aade7bae4b664e662381a864336acf11cac2d7af452966e51ffdde3ff4c328",
}
if not (model_dir / "config.json").is_file():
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
sys.exit(0)
PYEOF
}

if verify_shards; then
  echo "  本地 4 个模型分片均已存在且 SHA-256 校验通过，跳过下载。"
else
  python3 -m pip install -q -U huggingface_hub
  if command -v hf >/dev/null 2>&1; then
    hf download "$HF_REPO" --revision "$HF_REVISION" --local-dir "$MODEL_DIR"
  elif command -v huggingface-cli >/dev/null 2>&1; then
    huggingface-cli download "$HF_REPO" --revision "$HF_REVISION" --local-dir "$MODEL_DIR"
  else
    python3 - "$HF_REPO" "$HF_REVISION" "$MODEL_DIR" <<'PYEOF'
import sys
from huggingface_hub import snapshot_download
snapshot_download(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3])
PYEOF
  fi
  echo "  正在校验下载的分片 SHA-256..."
  verify_shards || die "模型分片校验失败，请重新运行脚本续传修复。"
fi

# 5. 安装服务端环境（CUDA 13.0 Toolkit + Python 3.13 + sash）
log "5/5 安装并准备 Lumine 2 服务端"
SERVER_DIR="$LUMINE_DIR/server"
VENV_READY=0
if (( REINSTALL == 0 )) && [[ -x "$SERVER_DIR/.venv/bin/python" ]]; then
  if PYTHONPATH="$SERVER_DIR" "$SERVER_DIR/.venv/bin/python" -c "import torch, sash" >/dev/null 2>&1; then
    VENV_READY=1
  fi
fi
if (( VENV_READY == 0 )); then
  bash "$SERVER_DIR/install.sh" --model-path "$MODEL_DIR"
else
  echo "  已检测到完整可用的虚拟环境：$SERVER_DIR/.venv（如需重装请加 --reinstall）"
fi

# 按显卡显存自动推荐参数（均可通过环境变量覆盖）
if (( VRAM_MIB >= 30000 )); then
  DEFAULT_MAX_LEN=131072
  DEFAULT_WIN=120
  DEFAULT_ROUNDS=15
  DEFAULT_FORCE=120
else
  DEFAULT_MAX_LEN=65536
  DEFAULT_WIN=90
  DEFAULT_ROUNDS=12
  DEFAULT_FORCE=90
fi

PORT="${PORT:-8000}"
SERVER_HOST="${SERVER_HOST:-127.0.0.1}"
MAX_LEN="${MAX_LEN:-$DEFAULT_MAX_LEN}"
KV_CACHE_DTYPE="${KV_CACHE_DTYPE:-fp8}"
MODE="${MODE:-reasoning}"
ACTION_WINDOW_FRAMES="${ACTION_WINDOW_FRAMES:-$DEFAULT_WIN}"
REASONING_HISTORY_ROUNDS="${REASONING_HISTORY_ROUNDS:-$DEFAULT_ROUNDS}"
FORCE_THINKING_STEPS="${FORCE_THINKING_STEPS:-$DEFAULT_FORCE}"
IDLE_RESET_SECS="${IDLE_RESET_SECS:-3600}"

# 生成后续快速启动脚本（云主机关机重启后直接跑它即可）
RUN_SCRIPT="$BASE_DIR/run-lumine.sh"
cat > "$RUN_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
cd "$SERVER_DIR"
export MODEL_PATH="$MODEL_DIR"
export SERVER_HOST="\${SERVER_HOST:-$SERVER_HOST}"
export PORT="\${PORT:-$PORT}"
export MAX_LEN="\${MAX_LEN:-$MAX_LEN}"
export KV_CACHE_DTYPE="\${KV_CACHE_DTYPE:-$KV_CACHE_DTYPE}"
MODE="\${MODE:-$MODE}"
args=(--action-window-frames "\${ACTION_WINDOW_FRAMES:-$ACTION_WINDOW_FRAMES}" --idle-reset-secs "\${IDLE_RESET_SECS:-$IDLE_RESET_SECS}")
if [[ "\$MODE" == "instant" ]]; then
  args+=(--no-reasoning)
else
  args+=(--reasoning --reasoning-history-rounds "\${REASONING_HISTORY_ROUNDS:-$REASONING_HISTORY_ROUNDS}" --force-thinking-steps "\${FORCE_THINKING_STEPS:-$FORCE_THINKING_STEPS}")
fi
exec bash "$SERVER_DIR/start.sh" "\${args[@]}"
EOF
chmod +x "$RUN_SCRIPT"

echo ""
echo "============================================================"
echo " 部署完成！后续重启实例只需运行："
echo "   bash $RUN_SCRIPT"
echo " 当前配置：${GPU_NAME} (${VRAM_MIB} MiB) | ${SERVER_HOST}:${PORT} | MAX_LEN=${MAX_LEN} | ${KV_CACHE_DTYPE} | ${MODE}"
echo "============================================================"

if (( INSTALL_ONLY == 1 )); then
  exit 0
fi

if (( DAEMON == 1 )); then
  LOG_FILE="$BASE_DIR/lumine-server.log"
  PID_FILE="$BASE_DIR/lumine-server.pid"
  if [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    warn "检测到已有运行中的服务端 (PID $(cat "$PID_FILE"))，先停止旧进程..."
    kill -TERM "$(cat "$PID_FILE")" 2>/dev/null || true
    sleep 2
  fi
  nohup bash "$RUN_SCRIPT" > "$LOG_FILE" 2>&1 &
  echo $! > "$PID_FILE"
  echo "已在后台启动 (PID $(cat "$PID_FILE"))，日志：$LOG_FILE"
  echo "正在等待 http://127.0.0.1:${PORT}/health 就绪（首次预热约 2~3 分钟）..."
  for i in $(seq 1 90); do
    if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
      echo ""
      echo "[就绪] Lumine 2 健康检查通过："
      curl -fsS "http://127.0.0.1:${PORT}/health"
      echo ""
      exit 0
    fi
    if ! kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo ""
      tail -n 30 "$LOG_FILE" >&2 || true
      die "服务端提前退出，请查看上方日志。"
    fi
    sleep 3
  done
  warn "超过 270 秒仍在预热中，请用 tail -f $LOG_FILE 查看实时进度。"
else
  exec bash "$RUN_SCRIPT"
fi
