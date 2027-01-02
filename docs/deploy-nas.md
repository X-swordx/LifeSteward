# 绿联 DH2300（NAS）部署指南

适用于绿联 DH2300 国内版（RK3576 / ARM64、8GB 内存、支持 Docker）或任意 ARM64 / x86 Linux Docker 主机。部署完整栈：应用 + PostgreSQL、MongoDB、Redis、RabbitMQ、Elasticsearch、Neo4j、RustFS 七个基础服务。

代码在本地电脑开发，通过 Git 推送到远程仓库，NAS 拉取后重建容器。

## 目录与文件

| 文件 | 作用 |
| --- | --- |
| `docker-compose.prod.yml` | 生产编排：仅 `web` 暴露 `8080`，Caddy 按需暴露 `80/443`，其余服务只在内网 |
| `backend/Dockerfile` | NestJS 多阶段构建，仅保留生产依赖 |
| `frontend/Dockerfile` + `frontend/nginx.conf` | 构建前端静态资源，Nginx 托管 SPA 并反代 `/api`（SSE 不缓冲）与 `/rustfs` |
| `deploy/Caddyfile` | 内置 HTTPS 入口，自动申请 Let's Encrypt 证书 |
| `deploy/bootstrap.sh` | 首次自动部署：预检、生成 `.env.prod` 随机密钥、启动并做健康检查 |
| `deploy/update.sh` | NAS 上一条命令完成 `git pull` + 重建启动 |
| `deploy/NAS-AGENT.md` | 可直接交给 NAS 上的 AI agent 的自动部署交接单（含可粘贴提示词） |
| `.env.prod.example` | 生产环境变量模板；复制为 `.env.prod`（已被 Git 忽略） |

## 首次部署

### 1. 本地电脑

确认修改已提交并推送到远程仓库（当前 `origin` 为 GitHub 仓库）：

```powershell
git add -A
git commit -m "chore: add NAS production deployment"
git push origin main
```

> 注意：`.env.prod` 和 `data/` 不会进仓库。代码仓库建议设为私有，避免 AI 配置以外的业务数据外泄。

### 2. NAS 准备

在绿联 UGOS Pro 的「应用中心」安装 Docker，开启 SSH（或在 UGOS 终端中操作）。确认：

```bash
git --version            # 没有 git 时可通过 UGOS 终端 / 包管理安装，或先在本机安装
docker --version
docker compose version   # 需要 Compose v2
```

Elasticsearch 需要调大内核参数：

```bash
sudo sysctl -w vm.max_map_count=262144
# 持久化，重启 NAS 后仍生效
echo 'vm.max_map_count=262144' | sudo tee -a /etc/sysctl.conf
```

选择数据盘上的目录（下面以 `/volume1/docker/lifesteward` 为例，按实际 Volume 名称调整）：

```bash
mkdir -p /volume1/docker/lifesteward
cd /volume1/docker/lifesteward
git clone https://github.com/X-swordx/LifeSteward.git .
cp .env.prod.example .env.prod
vi .env.prod
```

必须修改 `.env.prod` 中的：`DOMAIN`、`ACME_EMAIL`、`POSTGRES_PASSWORD`、`MONGO_ROOT_PASSWORD`、`RABBITMQ_PASSWORD`、`NEO4J_PASSWORD`、`RUSTFS_SECRET_KEY`、`JWT_SECRET`，以及按需配置 `LLM_API_KEY` 等 AI 配置。

### 3. 启动

```bash
# 方式 A（推荐）：内置 Caddy 自动申请 HTTPS 证书
bash deploy/bootstrap.sh --domain <你的域名> --email <证书邮箱> --caddy

# 方式 B：已有反向代理（Nginx Proxy Manager 等），不用内置 Caddy
bash deploy/bootstrap.sh --domain <你的域名> --email <证书邮箱>
# 然后将你的反向代理指向 http://<NAS内网IP>:8080
```

首次部署也可以把 [NAS Agent 交接单](NAS-AGENT.md) 交给 NAS 上的 AI agent 自动执行；`bootstrap.sh` 会自动生成随机数据库密码与 JWT 密钥并等待健康检查通过。之后日常更新仍使用 `bash deploy/update.sh --caddy`。

首次构建在 ARM64 上需要拉取镜像并编译前后端，通常约 10–20 分钟。之后查看状态与日志：

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml ps
docker compose --env-file .env.prod -f docker-compose.prod.yml logs -f backend
```

### 4. 域名与网络（方式 A）

1. 把 `DOMAIN` 的 DNS 解析到家庭宽带的公网 IP（或 DDNS）。
2. 路由器把公网 `80`、`443` 端口转发到 NAS 的内网 IP。
3. 等待 Caddy 申请证书完成后访问 `https://<DOMAIN>`。

若运营商无法提供 80/443，改用方式 B 或通过反向代理 / 内网穿透转发到 `http://<NAS内网IP>:8080`。

### 5. 初始账号

首次创建数据库卷时会自动执行 `backend/init-scripts/postgresql/init.sql`，包含初始账号（`admin`、`reviewer` 等，密码见登录页提示）。**上线后请立即修改密码**，并关闭或替换演示账号。

## 日常更新（本地改代码 → NAS 生效）

本地：

```powershell
git add -A
git commit -m "feat: ..."
git push origin main
```

NAS 上：

```bash
cd /volume1/docker/lifesteward
bash deploy/update.sh --caddy   # 若使用方式 B 则去掉 --caddy
```

脚本会快进拉取代码并 `docker compose up -d --build`，只有构建内容变化的容器会重建；数据库、索引与上传文件都保存在 `./data`，不会受影响。若只改了后端或前端，Compose 会利用构建缓存，通常只需几分钟。

## 内存与资源（8GB 内存）

完整栈运行占用约 3.5–4.5GB，8GB 机型可行但不要同时跑其他重负载服务。内存紧张时在 `.env.prod` 下调：

```env
ES_JAVA_OPTS=-Xms384m -Xmx384m
NEO4J_HEAP_MAX=256m
NEO4J_PAGECACHE=256m
```

## 数据目录与备份

所有持久化数据都在部署目录的 `data/` 下：

| 目录 | 内容 |
| --- | --- |
| `data/postgres` | 用户、文档元数据、权限、会话 |
| `data/mongo` | 文档正文 |
| `data/es` | 全文与向量索引 |
| `data/neo4j` | 知识图谱 |
| `data/rustfs0` | 上传的原文件 |
| `data/redis`、`data/rabbitmq` | 缓存与消息 |
| `data/caddy` | HTTPS 证书 |

备份前先 `docker compose --env-file .env.prod -f docker-compose.prod.yml stop`，再备份整个 `data/` 与 `.env.prod`。

## 常见问题

- **Elasticsearch 启动失败**：检查 `vm.max_map_count` 是否 ≥ 262144；查看 `docker compose --env-file .env.prod -f docker-compose.prod.yml logs es`。
- **IK 中文分词插件下载失败**：构建脚本已容错，应用会回退到 standard analyzer；搜索仍可用但中文分词效果差。网络恢复后重建 `es`：`docker compose --env-file .env.prod -f docker-compose.prod.yml build --no-cache es && docker compose --env-file .env.prod -f docker-compose.prod.yml up -d es`。
- **上传的图片 / 附件打不开（403）**：确认 `RUSTFS_PUBLIC_URL` 为 `https://<DOMAIN>/rustfs`（未设置时默认如此），且通过域名访问而不是直接访问 8080。
- **手机上无法「安装到桌面」**：Android Chrome 只在 HTTPS 下允许安装，需用 `https://<DOMAIN>` 打开（`http://<NAS_IP>:8080` 不行），且不要在微信 / 飞书等内置浏览器里操作；用 Chrome 打开后从右上角菜单选「安装应用 / 添加到主屏幕」。若之前装过旧版本图标或打不开独立窗口，卸载旧快捷方式后重新安装。
- **流式问答中途断开**：确认入口经过的是 `web` 容器的 Nginx（已关闭 `proxy_buffering`）；若在 Caddy 外再加一层代理，也要关闭响应缓冲。
- **NAS 上 `git pull` 冲突**：部署目录只用来部署，不要直接在上面改代码；执行 `git reset --hard origin/main` 后再运行更新脚本（不影响 `./data` 和 `.env.prod`）。
- **MongoDB 启动失败（ARMv8.0 机型）**：绿联 DH2300（RK3576）等 ARMv8.0 机型缺少 `mongo:7` 依赖的 ARMv8.2 指令，编排固定使用 `mongo:4.4.18`，健康检查相应使用 `mongo` 命令；不要自行改回 `mongo:7-jammy`。
