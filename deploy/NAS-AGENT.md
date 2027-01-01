# 交给 NAS Agent 的自动部署说明

本文件是给运行在绿联 DH2300（UGOS Pro，ARM64，8GB 内存，支持 Docker）上的 AI agent / 运维人员执行的部署交接单。目标是把 LifeSteward 完整栈（应用 + PostgreSQL、MongoDB、Redis、RabbitMQ、Elasticsearch、Neo4j、RustFS）部署到 NAS，并验证可用。

仓库地址：`https://github.com/X-swordx/LifeSteward.git`
默认部署目录：`/volume1/docker/lifesteward`（按实际 Volume 调整，如 `/volume2/docker/lifesteward`）

---

## 一、执行前先向用户确认这些信息

| 参数 | 是否必填 | 说明 |
| --- | --- | --- |
| 域名 `DOMAIN` | 必填 | 公网访问域名，如 `wiki.example.com`。若域名暂时未就绪，可先用 `nas.local` 并且**不要**启用 Caddy，之后改域名再更新 |
| 邮箱 `ACME_EMAIL` | 启用 Caddy 时必填 | Let's Encrypt 证书通知邮箱 |
| 是否启用内置 Caddy | 确认 | 能占用 80/443 且域名已解析到公网 IP、路由器已把 80/443 转发到 NAS → 启用；已有反向代理（Nginx Proxy Manager 等）→ 不启用，由用户把反代指向 `http://<NAS内网IP>:8080` |
| `LLM_API_KEY`（可选） | 可选 | AI 问答 / 录入使用。没有也可以先部署，稍后填入 `/volume1/docker/lifesteward/.env.prod` 后重启 `backend` |

以下密钥**不需要问用户**：`deploy/bootstrap.sh` 会自动生成随机值写入 `.env.prod`（文件权限 600，已被 Git 忽略）。

**不要**在对话、日志或汇报中回显完整密钥。

---

## 二、开始前检查（不要跳过）

```bash
# 1. 部署目录所在磁盘（建议预留 20GB 以上）
df -h /volume1

# 2. Docker / Compose / git
docker --version
docker compose version
git --version

# 3. 内存与架构（应为 aarch64，约 8GB）
uname -m
free -h
```

如果 `sudo` 需要密码且无法无密码执行，先向用户说明需要 root 权限调整 `vm.max_map_count`（Elasticsearch 必需），不要反复尝试。

---

## 三、自动部署步骤

### 场景 A：NAS 上还没有部署目录

```bash
mkdir -p /volume1/docker/lifesteward
cd /volume1/docker/lifesteward

# 仓库需为私有或可访问；若 git 提示鉴权失败，请让用户提供仓库访问方式
git clone https://github.com/X-swordx/LifeSteward.git .
```

> 如果 clone 后找不到 `deploy/bootstrap.sh`，说明最新部署文件还没推到 GitHub，**停止操作并通知用户先在自己的电脑上 commit + push**，不要自行改代码或手工补脚本。

### 场景 B：NAS 上已有部署目录

```bash
cd /volume1/docker/lifesteward
git pull --ff-only
```

### 首次部署（一条命令）

启用内置 Caddy（公网域名 + 自动 HTTPS）：

```bash
bash deploy/bootstrap.sh --domain <DOMAIN> --email <ACME_EMAIL> --caddy
```

已有反向代理 / 暂时只用局域网（不加 `--caddy`）：

```bash
bash deploy/bootstrap.sh --domain <DOMAIN> --email <ACME_EMAIL>
```

脚本会自动完成：

1. 检查 docker / compose / git / 架构 / 内存 / 磁盘 / 端口占用
2. 首次生成 `.env.prod`（以 `.env.prod.example` 为模板，自动填充随机的数据库密码、RustFS 密钥、JWT 密钥）
3. 尝试设置 `vm.max_map_count=262144`（失败会告警）
4. 执行 `docker compose --env-file .env.prod -f docker-compose.prod.yml [--profile caddy] up -d --build --remove-orphans`
5. 轮询 `http://127.0.0.1:8080/api/` 直到返回 `Hello World!`（最多 15 分钟），并输出容器状态

首次构建在 ARM64 上通常需要 10–20 分钟（拉取镜像 + 编译前后端 + 下载 IK 插件），请耐心等待，不要中途杀掉容器。

### 可选：配置 LLM Key

若用户提供了 `LLM_API_KEY`（以及可选的 `LLM_BASE_URL`、`LLM_MODEL`、`EMBEDDING_API_KEY`、`RERANK_API_KEY`、`MINERU_API_TOKEN` 等），在部署前或部署后写入 `.env.prod`，例如：

```bash
cd /volume1/docker/lifesteward
# 用编辑器或 sed 修改 .env.prod，注意不要 echo 到日志
sed -i 's|^LLM_API_KEY=.*|LLM_API_KEY=<key>|' .env.prod
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d backend
```

---

## 四、验收标准（全部执行并把结果写进汇报）

在部署目录执行：

```bash
cd /volume1/docker/lifesteward

# 1. 容器全部 running/healthy（除 caddy 未启用外，应看到 10 个容器；启用 caddy 为 11 个）
docker compose --env-file .env.prod -f docker-compose.prod.yml ps

# 2. 后端经 Nginx 返回 Hello World!
curl -fsS http://127.0.0.1:8080/api/ ; echo

# 3. 前端首页返回 200
curl -fsSI http://127.0.0.1:8080/ | head -1

# 4. 基础服务健康状态
docker compose --env-file .env.prod -f docker-compose.prod.yml ps --format '{{.Name}}  {{.State}}  {{.Health}}'

# 5. Elasticsearch 集群状态（黄色或绿色均可）
docker compose --env-file .env.prod -f docker-compose.prod.yml exec -T es curl -s http://127.0.0.1:9200/_cluster/health

# 6. 若启用了 Caddy：查看证书申请日志
docker compose --env-file .env.prod -f docker-compose.prod.yml logs --tail=50 caddy
```

通过条件：

- [ ] 所有容器为 `running`，带健康检查的容器为 `healthy`（ES 首次启动可能需 1–2 分钟）
- [ ] `curl http://127.0.0.1:8080/api/` 返回 `Hello World!`
- [ ] 前端首页返回 `HTTP/1.1 200 OK`
- [ ] ES `_cluster/health` 返回 `status` 为 `green` 或 `yellow`
- [ ] 启用 Caddy 时，日志无持续报错，且 `https://<DOMAIN>` 能打开登录页（需要用户已完成 DNS 解析和 80/443 端口转发）

安全提醒（写进最终汇报）：初始账号为 `user` / `reviewer` / `admin`，密码均为 `123456`，提醒用户上线后立即修改。

---

## 五、失败处理

| 现象 | 处理 |
| --- | --- |
| `vm.max_map_count` 调整失败 / ES 启动失败 | 需要 root 执行 `sysctl -w vm.max_map_count=262144` 并写入 `/etc/sysctl.conf`，然后重启 `es`；无法提权时报告用户 |
| 端口 80/443 被占用 | 去掉 `--caddy` 重新运行，改为已有反向代理方式 |
| 镜像拉取超时 | 检查 NAS 网络 / DNS；可重试 `bash deploy/bootstrap.sh ...`，脚本幂等，会复用已有 `.env.prod` 与 `data/` |
| IK 插件下载失败 | 构建不会中断，应用回退 standard analyzer；搜索可用但中文分词较弱。网络恢复后可重建 es：`docker compose --env-file .env.prod -f docker-compose.prod.yml build --no-cache es && docker compose --env-file .env.prod -f docker-compose.prod.yml up -d es` |
| 后端健康检查超时 | 执行 `docker compose --env-file .env.prod -f docker-compose.prod.yml logs --tail=100 backend`，重点检查 `.env.prod` 中数据库密码是否与服务一致 |
| `.env.prod` 已存在但密码与数据卷不一致 | **不要删除 `data/`**。这通常意味着用户手动改过 `.env.prod`；恢复原密码或询问用户，不要重置数据卷 |
| Caddy 证书申请失败 | 确认域名 DNS 已指向本机公网 IP、路由器 80/443 已转发到 NAS、运营商未封锁 80/443；先把 Caddy 日志发给用户 |

**禁止事项：**

- 不要删除或清空 `data/`、`volumes/`、`.env.prod`
- 不要提交 `.env.prod` 或任何密钥到 Git
- 不要在部署目录直接修改业务代码；更新走 `bash deploy/update.sh`（或 `--caddy`）
- 不要占用或改动 NAS 上与本项目无关的容器、目录、端口

---

## 六、完成后给用户的汇报模板

```
LifeSteward 部署结果
- 部署目录：/volume1/docker/lifesteward
- 访问地址：https://<DOMAIN>（或 http://<NAS_IP>:8080 + 反向代理）
- 容器状态：X/Y running，healthy
- 验收：/api/ 返回 Hello World! ✓；前端 200 ✓；ES 状态 yellow/green ✓
- 初始账号：user / reviewer / admin（密码 123456，请登录后立即修改）
- AI Key：已配置 / 未配置（影响：问答与智能录入暂不可用）
- 后续更新：本地 git push 后，在 NAS 执行 `cd /volume1/docker/lifesteward && bash deploy/update.sh --caddy`
- 待用户处理：DNS 解析 / 80&443 端口转发 / 配置 LLM_API_KEY / 修改初始密码
```

---

## 七、可直接粘贴给 NAS Agent 的提示词

```text
你是部署在绿联 NAS（UGOS Pro，ARM64，8GB 内存，支持 Docker）上的运维 agent。请帮我把 LifeSteward 项目自动部署到 NAS 上。

项目仓库：https://github.com/X-swordx/LifeSteward.git
部署目录：/volume1/docker/lifesteward（如该 Volume 不存在，请用实际数据卷路径）
交接文档：仓库内的 deploy/NAS-AGENT.md，请先阅读并严格按它执行。

开始前请先问我以下信息（如果我没有提供就停下来问，不要猜）：
1. 公网访问域名（DOMAIN）
2. Let's Encrypt 证书邮箱（ACME_EMAIL）
3. 是否使用内置 Caddy 自动 HTTPS（能占用 80/443 就用；已有反向代理就不启用）
4. 是否现在提供 LLM_API_KEY（也可稍后自己填）

执行要求：
- 先检查 docker、docker compose、git、架构、内存和磁盘空间。
- 没有部署目录就 git clone 到部署目录；已有就 git pull --ff-only。
- 如果仓库里找不到 deploy/bootstrap.sh，说明部署文件还未推送，请停止并告诉我，不要手改代码。
- 运行 deploy/bootstrap.sh 完成首次部署（需要 Caddy 时加 --caddy）。脚本会自动生成随机数据库密码和 JWT 密钥并写入 .env.prod，请勿把密钥内容打印出来。
- 部署完成后按 deploy/NAS-AGENT.md 的验收清单逐项验证：容器 healthy、/api/ 返回 Hello World!、前端首页 200、ES 集群状态正常、Caddy 日志正常（如启用）。
- 任何失败先收集日志定位，不要删除 data/ 目录、不要清空数据卷、不要提交 .env.prod。
- 最后按交接文档里的汇报模板告诉我部署结果、访问地址、初始账号提醒和需要我后续处理的事项（如 DNS、端口转发、修改初始密码、配置 AI Key）。
```
