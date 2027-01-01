#!/usr/bin/env bash
# 首次自动部署脚本（可在 NAS 上由 agent 或人工执行）。
#
# 用法：
#   bash deploy/bootstrap.sh --domain wiki.example.com --email you@example.com --caddy
#   bash deploy/bootstrap.sh --domain wiki.example.com --email you@example.com   # 已有反向代理
#   bash deploy/bootstrap.sh --domain wiki.example.com --email you@example.com --prepare-only
#
# 作用：
#   1. 检查 Docker / Compose / git / 架构 / 内存 / 磁盘
#   2. 如果缺少 .env.prod，则从模板生成并自动填充随机密码与 JWT 密钥
#   3. 调整 Elasticsearch 所需内核参数 vm.max_map_count（尽力而为）
#   4. 构建并启动容器，等待后端健康检查通过
#   5. 打印访问地址与验收结果
set -euo pipefail

cd "$(dirname "$0")/.."

DOMAIN=""
EMAIL=""
USE_CADDY=0
PREPARE_ONLY=0

usage() {
  cat <<'EOF'
用法：bash deploy/bootstrap.sh --domain <域名> --email <证书邮箱> [--caddy] [--prepare-only]

  --domain <域名>     必填。公网访问域名，如 wiki.example.com（暂未就绪可先用 nas.local 且不加 --caddy）
  --email <邮箱>      必填。Let's Encrypt 通知邮箱（仅 --caddy 时使用）
  --caddy             启用内置 Caddy 自动 HTTPS（占用 80/443）
  --prepare-only      只做预检、生成 .env.prod，不启动容器
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain 需要值}"; shift 2 ;;
    --email) EMAIL="${2:?--email 需要值}"; shift 2 ;;
    --caddy) USE_CADDY=1; shift ;;
    --prepare-only) PREPARE_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数：$1" >&2; usage; exit 2 ;;
  esac
done

if [ -z "$DOMAIN" ] || [ "$DOMAIN" = "wiki.example.com" ]; then
  echo "错误：必须通过 --domain 指定真实域名（或临时用 nas.local，且不要加 --caddy）" >&2
  exit 2
fi
if [ "$USE_CADDY" -eq 1 ] && [ -z "$EMAIL" ]; then
  echo "错误：使用 --caddy 时必须通过 --email 提供证书通知邮箱" >&2
  exit 2
fi

echo "==> 1/5 环境预检"
if ! command -v docker >/dev/null 2>&1; then
  echo "错误：未找到 docker。请先在绿联 UGOS 应用中心安装 Docker 并开启 SSH。" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "错误：未找到 docker compose v2。" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1 && [ ! -d .git ]; then
  echo "错误：未找到 git，部署目录也不是完整的 git 仓库。" >&2
  exit 1
fi

ARCH="$(uname -m)"
echo "    架构：${ARCH}"
if [ "$ARCH" != "aarch64" ] && [ "$ARCH" != "x86_64" ]; then
  echo "    警告：非 aarch64 / x86_64 架构，基础镜像可能不可用。" >&2
fi

MEM_MB="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)"
if [ "$MEM_MB" -gt 0 ]; then
  echo "    内存：约 ${MEM_MB} MB"
  if [ "$MEM_MB" -lt 6000 ]; then
    echo "    警告：内存低于 6GB，完整栈可能 OOM。建议在 .env.prod 下调 ES_JAVA_OPTS / NEO4J_* 内存参数。" >&2
  fi
fi

AVAIL_KB="$(df -Pk . 2>/dev/null | awk 'NR==2 {print $4}' || echo 0)"
if [ "${AVAIL_KB:-0}" -gt 0 ] && [ "$AVAIL_KB" -lt 15728640 ]; then
  echo "    警告：当前磁盘可用空间小于 15GB：$((AVAIL_KB / 1024)) MB（镜像+数据建议预留 20GB 以上）。" >&2
fi

if [ "$USE_CADDY" -eq 1 ]; then
  if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -Eq ':(80|443)[[:space:]]'; then
    echo "    警告：80 或 443 端口已被占用，Caddy 可能启动失败。已有反向代理时请不要加 --caddy。" >&2
  fi
fi

echo "==> 2/5 检查 .env.prod"
gen_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

set_env() {
  local key="$1" value="$2"
  if grep -q "^${key}=" .env.prod; then
    sed -i "s|^${key}=.*|${key}=${value}|" .env.prod
  else
    printf '%s=%s\n' "$key" "$value" >> .env.prod
  fi
}

if [ ! -f .env.prod ]; then
  echo "    未找到 .env.prod，从模板生成并自动填充随机密钥"
  cp .env.prod.example .env.prod
  chmod 600 .env.prod || true
  set_env DOMAIN "$DOMAIN"
  set_env ACME_EMAIL "${EMAIL:-you@example.com}"
  set_env POSTGRES_PASSWORD "$(gen_secret)"
  set_env MONGO_ROOT_PASSWORD "$(gen_secret)"
  set_env RABBITMQ_PASSWORD "$(gen_secret)"
  set_env NEO4J_PASSWORD "$(gen_secret)"
  set_env RUSTFS_SECRET_KEY "$(gen_secret)"
  set_env JWT_SECRET "$(openssl rand -hex 32 2>/dev/null || gen_secret)"
else
  echo "    复用已有 .env.prod（不会覆盖已有密码；仅同步域名/邮箱）"
  set_env DOMAIN "$DOMAIN"
  if [ -n "$EMAIL" ]; then set_env ACME_EMAIL "$EMAIL"; fi
fi

if grep -Eq '^(POSTGRES_PASSWORD|MONGO_ROOT_PASSWORD|RABBITMQ_PASSWORD|NEO4J_PASSWORD|RUSTFS_SECRET_KEY|JWT_SECRET)=change-me' .env.prod; then
  echo "    警告：.env.prod 中仍有 change-me 占位密码，建议尽快修改。" >&2
fi
if ! grep -q '^LLM_API_KEY=.\+' .env.prod; then
  echo "    提示：LLM_API_KEY 为空，AI 问答暂不可用；可稍后填入 .env.prod 并重启 backend。"
fi

WEB_PORT="$(grep '^WEB_PORT=' .env.prod | head -1 | cut -d= -f2- || true)"
WEB_PORT="${WEB_PORT:-8080}"

if [ "$PREPARE_ONLY" -eq 1 ]; then
  echo "==> --prepare-only 已只生成 .env.prod 并完成预检。"
  echo "    下一步：bash deploy/bootstrap.sh --domain '$DOMAIN' --email '${EMAIL:-}'$(if [ "$USE_CADDY" -eq 1 ]; then echo " --caddy"; fi)"
  exit 0
fi

echo "==> 3/5 调整 Elasticsearch 内核参数"
max_map_count="$(cat /proc/sys/vm/max_map_count 2>/dev/null || echo 0)"
if [ "$max_map_count" -lt 262144 ]; then
  echo "    当前 vm.max_map_count=${max_map_count}，尝试调整到 262144..."
  if [ "$(id -u)" -eq 0 ]; then
    sysctl -w vm.max_map_count=262144 || echo "    警告：sysctl 调整失败，ES 可能无法启动。" >&2
  elif command -v sudo >/dev/null 2>&1; then
    sudo sysctl -w vm.max_map_count=262144 || echo "    警告：sysctl 调整失败，ES 可能无法启动。" >&2
  else
    echo "    警告：需要 root/sudo 执行 sysctl -w vm.max_map_count=262144，ES 可能无法启动。" >&2
  fi
else
  echo "    vm.max_map_count=${max_map_count}，无需调整"
fi

echo "==> 4/5 构建并启动容器（首次在 ARM 上约 10–20 分钟）"
COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)
if [ "$USE_CADDY" -eq 1 ]; then
  COMPOSE+=(--profile caddy)
fi
"${COMPOSE[@]}" up -d --build --remove-orphans

echo "==> 5/5 等待服务健康检查（最多 15 分钟）"
http_get() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 5 "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --timeout=5 "$1"
  else
    return 127
  fi
}

ready=0
for _ in $(seq 1 90); do
  body="$(http_get http://127.0.0.1:"${WEB_PORT:-8080}"/api/ 2>/dev/null || true)"
  if printf '%s' "$body" | grep -q 'Hello World'; then
    ready=1
    break
  fi
  sleep 10
done

"${COMPOSE[@]}" ps

if [ "$ready" -ne 1 ]; then
  echo "错误：后端健康检查未通过（15 分钟内 /api/ 未返回 Hello World）。" >&2
  echo "请查看日志：${COMPOSE[*]} logs --tail=100 backend es" >&2
  exit 1
fi

echo
echo "========================================"
echo "部署完成"
if [ "$USE_CADDY" -eq 1 ]; then
  echo "访问地址：https://${DOMAIN}（需域名已解析并转发 80/443 到本机）"
else
  echo "访问地址：http://<NAS内网IP>:${WEB_PORT:-8080}（请将反向代理指向此地址）"
fi
echo "初始账号：user / reviewer / admin，密码 123456（上线后立即修改！）"
echo "常用命令："
echo "  查看状态：${COMPOSE[*]} ps"
echo "  查看日志：${COMPOSE[*]} logs -f backend"
echo "  日常更新：bash deploy/update.sh$([ "$USE_CADDY" -eq 1 ] && echo ' --caddy')"
echo "========================================"
