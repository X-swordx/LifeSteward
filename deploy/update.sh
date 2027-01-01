#!/usr/bin/env bash
# 在 NAS 上执行：拉取最新代码并重建、重启应用容器。
# 用法：
#   bash deploy/update.sh            # 已有反向代理，只更新应用
#   bash deploy/update.sh --caddy    # 使用内置 Caddy 自动 HTTPS
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> 拉取最新代码"
git pull --ff-only

if [ ! -f .env.prod ]; then
  echo "缺少 .env.prod，请先执行：cp .env.prod.example .env.prod 并修改配置" >&2
  exit 1
fi

max_map_count=$(cat /proc/sys/vm/max_map_count 2>/dev/null || echo 0)
if [ "$max_map_count" -lt 262144 ]; then
  echo "警告：vm.max_map_count=${max_map_count}，小于 262144，Elasticsearch 可能无法启动。" >&2
  echo "请在 NAS 上执行：sudo sysctl -w vm.max_map_count=262144，并写入 /etc/sysctl.conf 持久化。" >&2
fi

if [ "${1:-}" = "--caddy" ]; then
  echo "==> 重建并启动（含 Caddy HTTPS）"
  docker compose --env-file .env.prod -f docker-compose.prod.yml --profile caddy up -d --build --remove-orphans
else
  echo "==> 重建并启动"
  docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build --remove-orphans
fi

echo "==> 当前状态"
docker compose --env-file .env.prod -f docker-compose.prod.yml ps
