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

### 启用 AI 问答

[示例配置](backend/.env.example)默认使用模拟向量和模拟实体抽取。要生成真实回答，在本机 `backend/.env` 中设置 `LLM_API_KEY`、`LLM_BASE_URL` 和 `LLM_MODEL`，然后重启后端。要使用语义检索，按示例配置 `EMBEDDING_PROVIDER`、模型、向量维度和密钥，再发布用于检索的文档。

## 开发与验证

从仓库根目录运行以下命令。

```powershell
pnpm --dir backend test
pnpm --dir backend build
pnpm --dir frontend build
```

- [后端源码](backend/src/) · [文档处理管线](backend/src/pipeline/) · [检索与问答](backend/src/ai/)
- [前端页面](frontend/src/pages/) · [接口客户端](frontend/src/api/) · [开发代理](frontend/vite.config.ts)
- [后端分阶段文档](backend/docs/) · [MIT 许可证](LICENSE)
