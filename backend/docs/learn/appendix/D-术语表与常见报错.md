# 附录 D · 术语表与常见报错

> 两件事：把课程里出现的中英名词用一句话讲清；把学习者真实会撞上的报错按"现象 → 原因 → 处置"列出来。
> 首次出现章号对应 README 路线表。

---

## 1. 术语表

### 1.1 RAG 与检索

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| 检索增强生成 | RAG (Retrieval-Augmented Generation) | 先从文档库检索相关片段，再把片段塞进 Prompt 让模型基于材料作答，减少幻觉 | 第 00 章 |
| 分块 | Chunking | 把长文档切成适合检索与上下文窗口的小段（本课程默认 512 token / 64 重叠） | 第 03 章 |
| 向量 / 嵌入 | Embedding | 把文本映射成一串数字（如 1024 维），语义相近的文本向量距离近 | 第 03 章 |
| 稠密向量索引 | `dense_vector` / kNN | Elasticsearch 里存向量的字段类型；检索时找最近邻 | 第 03 章 |
| 关键词检索 / BM25 | BM25 | 基于词频与逆文档频率的相关性打分，擅长精确词（代号、术语） | 第 04 章 |
| 倒排索引 | Inverted Index | 从"词 → 文档列表"的索引结构，关键词检索的底座 | 第 04 章 |
| 分词器 | Analyzer / IK | 把句子切成词；中文用 IK 分词器（`ik_max_word` / `ik_smart`） | 第 03/04 章 |
| 双通道 / 混合检索 | Hybrid Retrieval | 同时走向量召回与 BM25 召回，再融合两路结果 | 第 04/11 章 |
| 倒数排名融合 | RRF (Reciprocal Rank Fusion) | 用 `1/(k+rank)` 把多路排名融合成一个分数，`k` 默认 60 | 第 11 章 |
| 精排 | Rerank | 对召回候选做更精细的二次排序，取 topN；本课程 DashScope 私有协议，方舟需适配或关闭 | 第 11 章 |
| 召回 / 精排漏斗 | Recall → Rerank | 先多路召回较宽（如 20 条），再精排缩小到最终几条 | 第 11 章 |
| 上下文窗口 | Context Window | 模型单次能读入的 token 上限；历史、记忆、检索片段都要算进去 | 第 11/13/16 章 |
| 幻觉 | Hallucination | 模型编造没有依据的内容 | 第 00 章 |
| 引用来源 | Citation / Sources | 回答里标注 [n] 对应哪篇文档/哪个片段，便于核查 | 第 11 章 |

### 1.2 知识图谱

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| 知识图谱 | Knowledge Graph | 用"实体 + 关系"组成的图结构表达知识 | 第 05 章 |
| 实体 / 关系 | Entity / Relation | 图中的节点与边，如（差旅制度）-[:MENTIONS]->（报销） | 第 05 章 |
| 属性图 | Property Graph | Neo4j 的模型：节点和边都可以带属性（如 `relation`、`weight`） | 第 05 章 |
| Cypher | Cypher | Neo4j 的查询语言，形如 `MATCH (a)-[:RELATED_TO]->(b) RETURN a,b` | 第 05 章 |
| MERGE | MERGE | "有就复用、没有就创建"，用于多文档同名实体合并 | 第 05/12 章 |
| 结构化输出 | Structured Output | 让模型按 JSON Schema / Zod 返回结构化数据（function calling / jsonMode） | 第 05 章 |
| GraphRAG | GraphRAG | 把图谱检索接进 RAG，补充关系类、跨文档类问题 | 第 05/18 章 |
| 图谱全景 | Graph Overview | 一次返回一批文档相关的节点与边，供前端画力导向图 | 第 12 章 |

### 1.3 Agent 与记忆

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| Agentic RAG | Agentic RAG | 模型像研究员一样自主决定搜几次、走哪条通道、信息够不够 | 第 17 章 |
| 工具调用 | Tool Calling / Function Calling | 模型返回"要调用哪个工具、参数是什么"，由后端执行后把结果回灌 | 第 17 章 |
| Agent 循环 | Agent Loop | "模型思考 → 调工具 → 看结果 → 再决定"的多轮循环，需终止条件 | 第 17 章 |
| 查询改写 | Query Rewrite | 把"那它呢？"这类追问补全成可独立检索的短句 | 第 16 章 |
| 短期记忆 | Short-term Memory | Redis 热窗口缓存最近几轮消息（TTL + 条数上限），miss 回填 PG | 第 16 章 |
| 长期记忆 | Long-term Memory | 跨会话的用户画像/偏好（本课程接 Mem0，未配 Key 可降级） | 第 16 章 |
| 会话持久化 | Session Persistence | 把会话与消息落 PostgreSQL，重开仍能看到历史（不等于记忆） | 第 13 章 |
| 流式输出 | Streaming | 模型逐 token 返回，前端边收边显示 | 第 14 章 |
| SSE | Server-Sent Events | 服务端单向推送的长连接 HTTP 响应，帧格式 `data: ...` + 空行 | 第 14 章 |
| 联网搜索工具 | Web Search Tool | 知识库不够时让模型调用外部搜索（本课程 Bocha 风格，无 Key 降级） | 第 14 章 |

### 1.4 后端与安全

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| 依赖注入 | DI (Dependency Injection) | 类不自己 new 依赖，由 Nest 容器注入；前端类比 props/Context | 第 01 章 |
| 守卫 | Guard | 在 Controller 之前执行的拦截器，用于认证与授权 | 第 07 章 |
| 管道 | Pipe | 在进入 Controller 前校验/转换参数（本课程全局 ValidationPipe） | 第 01 章 |
| 装饰器 | Decorator | 给类/方法/参数附加元数据或行为的语法 | 第 01 章 |
| 认证 | Authentication | 回答"你是谁"；失败返回 401 | 第 07 章 |
| 授权 | Authorization | 回答"你能干什么"；失败返回 403 | 第 07 章 |
| JWT | JSON Web Token | Header.Payload.Signature 三段式签名令牌，Payload 可被解出但不可篡改 | 第 07 章 |
| AccessToken / RefreshToken | 双 Token | 短命访问令牌 + 长命刷新令牌，各带 `type` 防混用 | 第 07 章 |
| RBAC | Role-Based Access Control | 用户 → 角色 → 权限的授权模型 | 第 07/09 章 |
| 权限码 | Permission Code | 细粒度操作权限，如 `document:create`、`search` | 第 09/10 章 |
| ACL | Access Control List | 数据级访问控制：这篇文档谁能看（本人/公开/团队/特权） | 第 15 章 |
| 默认拒绝 | Deny by Default | 全局守卫保护所有接口，公开接口必须显式 `@Public()` | 第 07 章 |
| 密码哈希 | bcrypt | 单向、加盐、慢哈希；库里只存哈希，不存明文 | 第 07 章 |
| 软删除 | Soft Delete | 用 `deleted=true` 标记而不是物理删除 | 第 01 章 |
| 雪花 ID | Snowflake ID | 分布式趋势递增 ID，超过 JS 安全整数，必须用字符串 | 第 01 章 |
| 状态机 | FSM | 有限状态 + 合法转移规则；非法跳转一律拒绝 | 第 06 章 |
| 补偿写 | Compensating Write | 写 A 成功后写 B 失败，回滚/删除 A，避免脏数据 | 第 01 章 |
| 幂等 | Idempotent | 同一请求执行多次结果一致（如点赞切换、重复分配角色） | 第 07/21 章 |

### 1.5 评测与可观测（第 19 章）

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| 黄金评测集 | Golden Dataset | 预先标注期望的问题集（意图、相关文档标题、关键点、是否应拒答） | 第 19 章 |
| Hit@K | Hit@K | 前 K 个召回结果里是否命中至少一篇相关文档 | 第 19 章 |
| Precision@K | Precision@K | 前 K 个召回结果中相关文档所占比例 | 第 19 章 |
| LLM-as-judge | LLM 评审 | 用另一个模型按标准给回答打分（groundedness / completeness / refusal） | 第 19 章 |
| 评测实验 | Experiment | 一次在评测集上的批量运行及各项得分 | 第 19 章 |
| 链路追踪 | Tracing / Trace | 记录一次请求经过的每一步（检索、工具、模型）与耗时 | 第 19 章 |
| OpenTelemetry | OTEL | 可观测性标准与 SDK，本课程用于初始化 tracing | 第 19 章 |
| Langfuse | Langfuse | 可选的 LLM 可观测平台，未配 Key 时只打终端报告 | 第 19 章 |

### 1.6 解析与产品化（第 20/21 章）

| 术语 | 英文 | 一句话解释 | 首次出现 |
|---|---|---|---|
| MinerU | MinerU | 云端文档解析服务：PDF/图片/Office 转 Markdown，支持 OCR、公式、表格 | 第 20 章 |
| 异步解析协议 | Batch Upload → Poll | 申请上传 URL → PUT 文件 → 轮询任务 → 下载 zip | 第 20 章 |
| OCR | Optical Character Recognition | 识别扫描件/图片中的文字 | 第 20 章 |
| 分类树 | Category Tree | 用 `parentId` 组织的层级分类 | 第 21 章 |
| 能力型凭证 | Capability Token | 分享链接里的随机 token：拿到链接即可访问，可加密码与过期时间 | 第 21 章 |
| 版本快照 | Version Snapshot | 文档内容变更前保存的旧版本，可回看历史 | 第 21 章 |
| 站内通知 | Notification | 点赞/评论等事件给作者写入通知，支持未读数与已读 | 第 21 章 |

---

## 2. 常见报错库

### 2.1 环境与中间件

| 现象 | 可能原因 | 处置 |
|---|---|---|
| `ECONNREFUSED 127.0.0.1:5432/9200/6379/5672/7687/9000/27017` | 对应容器没起 | `docker compose ps` 看状态，`docker compose up -d <服务>` |
| `relation "kh_xxx" does not exist` | 老数据卷没执行新表 DDL（init.sql 只在首次初始化跑） | 按对应章的手工 DDL 在 `psql` 里建表；不要指望 `down -v`（本项目是 bind mount） |
| `password authentication failed` / `MongoServerError: Authentication failed` | 用户名/密码或 `authSource=admin` 不一致 | 对照 `.env` 与 `docker-compose.yml`；Mongo URI 末尾要有 `?authSource=admin` |
| `Neo4j` 连接报 `ServiceUnavailable` / 认证失败 | Neo4j 未就绪或密码不对 | 等 Browser 可打开；默认 `neo4j/12345678` |
| 端口被占用 | 本机已有同名服务 | 改 compose 端口映射或停掉占用进程 |
| ES 启动报 `max virtual memory areas vm.max_map_count` | WSL/Docker 资源限制 | 按 Elasticsearch 官方说明调整 `vm.max_map_count` |
| `docker compose down -v` 后数据还在 | 本项目用宿主机目录 bind mount | 手工删 `./volumes/...` 下对应目录或执行 DDL/清表 |

### 2.2 上传、解析与索引

| 现象 | 可能原因 | 处置 |
|---|---|---|
| 上传报 `请上传文件（form-data 字段名: file）` | curl 没带 `-F 'file=@...'` | 检查字段名必须是 `file` |
| `文件超过 MinerU 限制（200MB）` | 第 20 章 MinerU 分支限制 | 压缩文件或改走本地可解析格式 |
| `未配置 MINERU_API_TOKEN，无法解析文件` | `.env` 没配 Token | 配 `MINERU_API_TOKEN` 后重启；txt/md 仍可本地解析 |
| `MinerU 未返回上传链接` / `MinerU 结果中没有 full.md` / `MinerU 解析结果压缩包为空` | MinerU 返回异常或任务失败 | 看 MinerU 返回体与轮询日志；检查 Token、文件格式、轮询超时 `MINERU_POLL_TIMEOUT_MS` |
| 上传成功但搜不到 | 文档未发布 / MQ 没消费 / ES 未起 / 索引维度不对 | 看状态是否为 Published；看 RabbitMQ 队列；看应用日志；核对 `EMBEDDING_DIMENSION` 与索引 `dims` |
| ES 报 `mapper_parsing_exception` / 维度不匹配 | 换 embedding 模型后旧索引维度不同 | `DELETE /kh_chunk` 后重新发布文档重建索引 |
| 检索命中很差、中文切词奇怪 | IK 未安装或 mapping 未使用 IK | 确认 ES 镜像装了 IK 插件，索引 mapping 使用 `ik_max_word`/`ik_smart` |
| `错误: 解析失败` 且正文为空 | 解析器不支持该扩展名或文件损坏 | 看 `file-parser.service.ts` 支持的扩展名与日志 |

### 2.3 鉴权、权限与 ACL

| 现象 | 可能原因 | 处置 |
|---|---|---|
| 所有接口都 401 | 没带 `Authorization: Bearer <token>` 或 Token 过期 | 重新登录；检查前缀与大小写 |
| 401 `invalid signature` | 签发与验签的 `JWT_SECRET` 不一致（改 env 未重启/两份 env） | 统一 `.env` 并重启；旧 Token 全部作废 |
| 401 `账户已禁用` | `status != 1`（未激活或管理员禁用） | 激活/启用账号；第 08 章注意未激活账号提示文案 |
| 401 `无效的 access token` | 拿 RefreshToken 当 AccessToken 用 | 用 `/auth/refresh` 换新 AccessToken |
| 401 `refresh token 无效或已过期` | 过期或拿 AccessToken 去刷新 | 重新登录 |
| 403 `权限不足` | 角色不够或权限码未分配 | 查 `kh_user_role` / `kh_role_permission` / `kh_user_permission`；管理员自动放行 |
| 403 但用户明明有角色 | 角色被禁用（`status=0`）或权限码拼错 | 查 `kh_role.status` 与权限码常量 |
| 匿名访问 `/teams/tree` 得 403 | 类上有 `@Roles(ADMIN)`，`@Public()` 只跳过 JWT 守卫 | 按第 09 章代码事实理解；需要公开就要调整守卫设计 |
| 有权限但检索不到文档 | ACL scope 过滤（非本人/非公开/非团队） | 用文档所有者或管理员验证；检查 `isPublic` 与 `teamId` |
| `GET /documents/:id` 无权返回 403 而不是 404 | 代码按 403 实现，会暴露文档存在性 | 第 15 章练习讨论改进方案 |

### 2.4 RAG、对话与流式

| 现象 | 可能原因 | 处置 |
|---|---|---|
| `POST /ai/chat` 返回 503 / 未配置 Key | `OPENAI_API_KEY` 等模型 Key 缺失 | 在 `.env` 配方舟 Key 与 base URL 后重启 |
| 回答泛泛而谈 | 召回不对 / rerank 未生效 / 阈值过严 | 先调 `/rag/search` 看召回；再调 `RAG_RERANK_ENABLED`、`RAG_MIN_SCORE`、`RAG_RRF_C` |
| 回答没有引用来源 | 召回为空或 Prompt 未带片段 | 看检索日志与来源数组 |
| 模型超时 `timeout` / `aborted` | 模型慢或长 prompt | 调大 `AI_CHAT_TIMEOUT_MS` / `KG_LLM_TIMEOUT_MS`；减小上下文 |
| 结构化抽取报 schema 参数错误 | 方舟模型不认 LangChain structured output | 按附录 A §2 的 JSON mode + zod 降级 |
| 追问"那它呢？"检索不到 | 没走查询改写或改写失败 | 看第 16 章改写日志与 `CHAT_*` 配置 |
| 记忆/历史没生效 | Redis 未起、TTL/条数配置、会话 ID 没传 | 检查 `CHAT_SHORT_MEMORY_*`、Redis key 与 TTL |
| 无 Mem0 Key 报错 | 长期记忆未做降级或被误改 | 对照第 16 章降级路径，确认 `MEM0_API_KEY` 为空时跳过 |
| SSE 一次性吐出全部内容 | 代理/压缩缓冲，或响应头不对 | 关掉代理缓冲，设置 `text/event-stream` 与 `no-cache`（第 14 章） |
| `curl -N` 看不到 `data:` 帧 | 端点/权限/参数错误 | 带 token；确认请求体是 `{ messages }` 而不是 `{ content }` |
| 联网搜索无结果 | 没配 `BOCHA_API_KEY` | 属预期降级，工具会返回提示；需要真实联网再配 Key |
| Agent 打转不结束 | 终止条件被改坏 / 工具总返回新信息 | 检查最大轮数与终止判断（第 17 章） |

### 2.5 评测与可观测（第 19 章）

| 现象 | 可能原因 | 处置 |
|---|---|---|
| `pnpm eval:rag` 报找不到模块 | 没装依赖或 ts-node 参数不对 | 重新 `pnpm install`，使用 package.json 里的 `eval:rag` 脚本 |
| 评测没有上报 Langfuse | 未配 `LANGFUSE_*` | 属预期：只打终端；需要 UI 时配 Key |
| 评测 judge 解析失败 | 模型没按 JSON 输出 | 换更稳的 `EVAL_JUDGE_MODEL`，或按第 19 章容错处理 |
| 指标全 0 / 很低 | 评测前文档没发布/索引没建，或标题不匹配 | 先准备文档并发布，确认 `relevantDocTitles` 与文档标题一致 |

### 2.6 分类、互动、分享、版本与通知（第 21 章）

| 现象 | 可能原因 | 处置 |
|---|---|---|
| `分享不存在` / `分享链接不存在或已关闭` | token 错、已关闭或过期 | 重新生成分享链接；检查 `expireDays` |
| `分享密码不正确` | 分享带密码但请求未带或密码错 | 用正确密码访问；注意前端/接口字段名 |
| `只有已发布的文档可以分享` / `文档未发布，分享暂不可用` | 文档不是 Published | 先发布文档 |
| `只有作者或管理员可以关闭分享` / 查看版本 | 权限不足 | 用作者或管理员账号 |
| 点赞数不对/重复 | 并发或绕过唯一索引 | 看 `kh_document_like` 唯一约束与计数回写逻辑 |
| 版本列表为空 | 文档没有内容变更，或首次更新前的快照逻辑未触发 | 编辑正文两次后再查版本 |
| 通知未读数不涨 | 评论/点赞没有触发通知，或接收人不对 | 看 `notification.service` 的触发点与 `kh_notification` 表 |
| 分类树报 `不能把分类移动到自己的子分类下` | 循环父子关系 | 换一个非子孙节点作父级 |

### 2.7 方舟（Ark）适配通用

| 现象 | 可能原因 | 处置 |
|---|---|---|
| 401 AuthenticationError | Key 错、没加载、复制不全 | 检查 `.env` 与重启；用 curl 单测 |
| `model not found` / 404 | 模型 ID 或接入点错 | 用第 00 章 curl 验证模型 ID |
| 回答里夹英文/风格异常 | 模型差异 | system prompt 明确"使用简体中文回答" |
| Rerank 报协议错误 | DashScope 私有协议不能直接用方舟 | 设 `RAG_RERANK_ENABLED=false` 走 RRF；或按第 11 章选做适配器 |
| Embedding 维度不一致 | `EMBEDDING_DIMENSION` 与 ES `dims`、模型输出不一致 | 三者对齐；换模型后删索引重建 |
| 限流 429 | 调用频率/配额 | 降低并发（如 `EVAL_CONCURRENCY`），重试；查看方舟控制台配额 |

---

## 3. 怎么用这份附录

1. 遇到报错先按**现象关键词**搜本页表格；
2. 表里没有：带上「章号 + 执行的命令 + 完整报错 + `docker compose ps` 状态」去提问（见 README 学习方法）；
3. 术语看不懂时回到对应章节的 🎓 知识卡片，那里有前端类比和图示。
