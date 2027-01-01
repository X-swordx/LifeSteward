# LifeSteward

LifeSteward 是一个面向团队的知识库。成员可以上传文档、提交审核、搜索已发布的内容，也可以直接提问，沿着回答中的引用回到原文。搜索、问答和知识图谱都按当前用户的文档访问权限筛选结果。

## 从文档到回答

以团队的差旅制度为例，作者上传文件，审核员确认发布。成员随后可以搜索“差旅”，也可以问“出差回来几天内要报销？”，并打开命中的制度条款核对答案。

| 环节 | 实现 |
| --- | --- |
| 编辑与浏览 | React 19、TypeScript 和 Ant Design 提供文档、审核和问答页面。ECharts 展示知识图谱。 |
| 审核与存储 | NestJS 通过 JWT、角色和团队权限控制访问。PostgreSQL 保存文档元数据、权限与会话，MongoDB 保存正文，RustFS 保存原文件。 |
| 发布与索引 | RabbitMQ 分发异步任务。Elasticsearch 建立全文和分块向量索引，Neo4j 保存实体关系。 |
| 检索与回答 | 后端在用户可见范围内融合关键词和向量检索结果，按配置重排。前端通过 SSE 逐步显示模型回答和文档来源。 |

## 本地启动

两个子项目各自维护依赖和锁文件。准备 Node.js 22.20、pnpm 10 和 Docker Compose，在仓库根目录打开两个 PowerShell 终端。

**终端一 · 后端**

```powershell
cd backend
pnpm install --frozen-lockfile
if (!(Test-Path .env)) { Copy-Item .env.example .env }
docker compose up -d postgres mongodb redis rabbitmq es neo4j rustfs
docker compose ps
```

等待数据库和索引服务就绪后，在同一终端执行 `pnpm start:dev`。首次创建 PostgreSQL 数据卷时，容器会自动执行[初始化脚本](backend/init-scripts/postgresql/init.sql)，建立表和开发账号。访问 [后端首页](http://localhost:3000/) 可以检查服务是否返回 `Hello World!`。

**终端二 · 前端**

```powershell
cd frontend
pnpm install --frozen-lockfile
pnpm dev
```

打开 [本地应用](http://localhost:5173/)，使用登录页预填的普通用户体验文档功能。初始数据还包含审核员 `reviewer` 和管理员 `admin`，可用于体验发布流程。

开发时，Vite 会将 `/api` 请求转发到 `127.0.0.1:3000` 并移除前缀。例如，浏览器发起的 `POST /api/ai/chat/stream` 对应后端的 `POST /ai/chat/stream`。

### 移动端 H5

移动端访问根路径 `/` 或刷新其他非登录页面会自动进入 `/m`，桌面端仍进入 `/dashboard`。`/m` 是 H5 唯一的业务页面，按权限提供「AI 智能录入」与「问管家」两种模式：前者支持文字、图片、文件附件以及小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页链接整理成草稿后保存或提交，并自动生成可编辑的「速览卡片」与核心观点；小红书图文笔记与直接图片链接会下载图片并 OCR 提取图片中的文字；后者复用 PC 问管家的流式问答、引用阅读、历史会话与新对话，不提供关键词检索。登录页 `/login` 与桌面端共用，未登录访问 `/m` 会在登录后回到原地址。

完整的交互稿与验收标准见 [H5 线稿](docs/wireframes/h5-ai-intake.html)、[H5 需求规格](docs/specs/2026-12-27-h5-ai-intake.md) 和 [链接与音视频解析规格](docs/specs/2026-12-29-link-media-intake.md)。

### PC 端智能录入

桌面端在顶部导航「录入」和知识库「智能录入」页签（`/intake`）提供同一套 AI 智能录入能力：支持输入文字、粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页链接、添加或拖拽图片与文件附件，AI 整理为可编辑的速览卡片与草稿后保存草稿或保存并提交；需要 `document:create` 权限，保存并提交还需要 `document:edit` 权限。录入状态与 `/m` 共享，刷新页面会恢复未提交的文字与草稿。

### 启用 AI 问答与录入

[示例配置](backend/.env.example)默认使用模拟向量和模拟实体抽取。要生成真实回答与录入草稿，在本机 `backend/.env` 中设置 `LLM_API_KEY`、`LLM_BASE_URL` 和 `LLM_MODEL`，然后重启后端；录入解析图片 / PDF / Office 附件以及链接中的图片文字（小红书图文笔记、直接图片链接）依赖 `MINERU_API_TOKEN`，草稿生成超时可通过 `AI_INTAKE_TIMEOUT_MS` 调整（默认 120000 毫秒）。录入框粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页链接时会自动提取正文、字幕或简介；小红书图文笔记会批量 OCR 图片并将图片中的文字并入整理来源；如需对无字幕视频与播客做语音转写，在 `backend/.env` 配置 `ASR_API_KEY`（OpenAI 兼容 `ASR_BASE_URL`、`ASR_MODEL` 可选，默认 `https://api.openai.com/v1` 与 `whisper-1`），未配置时自动回退到字幕、简介或 Show Notes。链接抓取超时与大小上限可通过 `LINK_FETCH_TIMEOUT_MS`、`LINK_FETCH_MAX_BYTES` 调整（默认 15 秒 / 5 MB）。要使用语义检索，按示例配置 `EMBEDDING_PROVIDER`、模型、向量维度和密钥，再发布用于检索的文档。

## 部署到 NAS

生产部署使用仓库根目录的 `docker-compose.prod.yml`：本地代码推送到 Git 仓库，NAS 上拉取后一键重建前后端容器。完整步骤（含绿联 DH2300 / ARM64 注意事项、域名 HTTPS、日常更新与备份）见 [NAS 部署指南](docs/deploy-nas.md)。

```powershell
# 本地推送
git push origin main
```

```bash
# NAS 上更新
bash deploy/update.sh --caddy
```

## 开发与验证

从仓库根目录运行以下命令。

```powershell
pnpm --dir backend test
pnpm --dir backend build
pnpm --dir frontend test
pnpm --dir frontend lint
pnpm --dir frontend build
```

- [后端源码](backend/src/) · [文档处理管线](backend/src/pipeline/) · [检索与问答](backend/src/ai/)
- [前端页面](frontend/src/pages/) · [H5 页面与组件](frontend/src/h5/) · [接口客户端](frontend/src/api/) · [开发代理](frontend/vite.config.ts)
- [后端分阶段文档](backend/docs/) · [MIT 许可证](LICENSE)
