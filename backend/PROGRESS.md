# 进度看板

状态：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已验收

## 阶段 A · 数据进得来

- [x] v1 NestJS 骨架 + 文档 CRUD + PG/Mongo + 雪花 ID（commit cd677ce · tag learn-v1）
- [x] v2 文件上传/解析 + RustFS（commit 8cd8971 · tag learn-v2）
- [x] v3 RabbitMQ + 分块 + Embedding + ES 向量（commit d796d43 · tag learn-v3）
- [x] v4 ES 文档全文索引（commit d236653 · tag learn-v4；任务卡：[docs/v4-es-fulltext.md](docs/v4-es-fulltext.md)）
- [x] v5 LLM 抽取 + Neo4j 图谱（commit 7f9834c · tag learn-v5；任务卡：[docs/v5-kg-graph.md](docs/v5-kg-graph.md)）
- [x] v6 审核/发布状态机（commit 7df38c2 · tag learn-v6；任务卡：[docs/v6-review-workflow.md](docs/v6-review-workflow.md)）

## 阶段 B · 权限管得住

- [x] v7 JWT + 角色守卫（commit 1c7565f · tag learn-v7；任务卡：[docs/v7-jwt-auth.md](docs/v7-jwt-auth.md)）
- [x] v8 用户/角色管理 + 邮件 + Redis（commit 76fb896 · tag learn-v8；任务卡：[docs/v8-user-role-management.md](docs/v8-user-role-management.md)）
- [x] v9 RBAC 权限 + 团队（commit 70ae0ad · tag learn-v9；任务卡：[docs/v9-rbac-team.md](docs/v9-rbac-team.md)）
- [x] v10 读取/搜索/图谱接口 + ACL（commit d5204fa · tag learn-v10；任务卡：[docs/v10-read-search-acl.md](docs/v10-read-search-acl.md)）

## 阶段 C · RAG 与对话

- [x] v11 混合检索 + RRF + rerank + 非流式问答（commit 8ac008e · tag learn-v11；任务卡：[docs/v11-hybrid-retrieval-qa.md](docs/v11-hybrid-retrieval-qa.md)）
- [x] v12 图谱全景接口 / 建图改进（commit 0175467 · tag learn-v12；任务卡：[docs/v12-graph-overview.md](docs/v12-graph-overview.md)）
- [x] v13 会话与消息落库（commit 4a796f2 · tag learn-v13；任务卡：[docs/v13-chat-sessions.md](docs/v13-chat-sessions.md)）
- [x] v14 SSE 流式 + 联网搜索（commit 58239ba · tag learn-v14；任务卡：[docs/v14-sse-web-search.md](docs/v14-sse-web-search.md)）

## 阶段 D · Agent 与记忆

- [x] v15 全链路 ACL（commit 5279efe · tag learn-v15；任务卡：[docs/v15-full-chain-acl.md](docs/v15-full-chain-acl.md)）
- [x] v16 短期/长期记忆 + 查询改写（commit 37e1abb · tag learn-v16；任务卡：[docs/v16-memory-query-rewrite.md](docs/v16-memory-query-rewrite.md)）
- [x] v17 Agentic RAG 工具循环（commit de5f070 · tag learn-v17；任务卡：[docs/v17-agentic-rag.md](docs/v17-agentic-rag.md)）
- [x] v18 图谱与检索调优（commit 6a3be43 · tag learn-v18；任务卡：[docs/v18-graph-retrieval.md](docs/v18-graph-retrieval.md)）

## 阶段 E · 上线能力

- [x] v19 金标评测 + Langfuse（commit f2484dd · tag learn-v19；任务卡：[docs/v19-eval-langfuse.md](docs/v19-eval-langfuse.md)）
- [x] v20 MinerU 精准解析（commit 181481c · tag learn-v20；任务卡：[docs/v20-mineru-parse.md](docs/v20-mineru-parse.md)）
- [x] v21 分类/评论/点赞/收藏/分享/版本/通知（commit 40ce478 · tag learn-v21；任务卡：[docs/v21-community-features.md](docs/v21-community-features.md)）

---

## 当前任务

**v21 已完成** ✅ — 任务卡：[docs/v21-community-features.md](docs/v21-community-features.md)（commit 40ce478 · tag learn-v21）

目标：补齐知识库社区能力——分类树（种子 制度规范 / 技术文档 / 操作手册，3 个新
权限）、文档分类 + `mine` 我的文档、点赞 / 收藏（计数 + 详情 flags + 我的收藏 ACL）、
一层评论（级联软删 + 通知）、公开分享（密码 / 过期 / 关闭 / 下架保护）、版本历史
（v1 初始 / 正文变更双快照 / 回滚生成新版本）、站内通知（已读 / 全部已读 / 管理员
广播）；新增 7 张 PG 表、3 个权限码（权限总数 20）；不引入新依赖。

- [x] T1 数据库 / 权限 / NUL 工具 / 实体与 DTO（`init.sql` 7 张表 / 索引 / 3 种子分类 / 3 权限幂等；`stripNullBytes` + `cleanMarkdown` 清 NUL；`PermissionCode` 新增 `document:category` / `document:category:query` / `document:version`；ESM `.js` 导入与 `bigintTransformer`）
- [x] T2 `CategoryService` + `CategoryController`（树 / CRUD / `namesByIds` / `assertActive` / 父级与循环校验 / 子分类与文档删除保护 / `categoryName` 列表与详情注入）
- [x] T3 `NotificationModule`（notify / list / unreadCount / markRead / markAllRead / 广播；仅 JWT，广播仅管理员）
- [x] T4 `DocumentSocialService` + 互动控制器（点赞 / 收藏 toggle、计数 clamp、详情 flags、我的收藏分页 ACL；评论顶层 / 一层回复 / 软删级联 / 计数 / 通知；admin 可删他人评论、非作者 reviewer 403）
- [x] T5 `DocumentShareService` + `ShareController`（公开 preview / access、密码 bcrypt 校验、过期 / 关闭 / 下架保护、token 5 次查重、列表无 `passwordHash`）
- [x] T6 版本历史 + `DocumentService` / 控制器 / 模块接线（v1 初始快照、正文变更 previous+next、回滚生成新版本、唯一冲突 23505 忽略；`mine` 优先 `authorId`；版本表不存 wordCount）
- [x] T7 单元测试 + build / lint / test（46 个文件 / 585 条全绿（v20 基线 41 / 524，+5 文件 / +61 条）；`pnpm build` 通过；`pnpm lint` 仅剩既有 4 条 `document.service.ts` `no-misused-spread` 告警）
- [x] T8 E2E / 清理（真实基础设施：PG / Mongo / Redis / ES / Neo4j / RustFS，`RABBITMQ_ENABLED=false`、`DOCUMENT_REQUIRE_APPROVAL=false`，app3100 显式非密钥 env；194 / 194 断言全通过：第 1 页 63 / 第 2 页 98 / 第 3 页 33，0 失败；真实 stdout 209 行渲染 3 张终端截图并 push 到画布「22 · v21 E2E 实测截图」区块（`wgt_y1ar6eze` / `wgt_jtwjxo3w` / `wgt_vq7j3m2n`）；清理后 PG activeUsers 3 / activeTeams 2 / teamMembers 3 / activeDocs 0 / allDocs 159 / sessions 0 / messages 0 / userRoles 4 / permissions 20 / rolePermissions 11 / roles 3 / reviews 0 / activeCategories 3 / allCategories 3 / comments 0 / likes 0 / favorites 0 / shares 0 / versions 0 / notifications 0，Mongo 163 / 活跃 1，Redis 0，ES 0，Neo4j 0，RustFS 11 keys；3100 端口释放，临时目录已删）
- [x] T9 文档 / PROGRESS / 画布（任务卡 §8 / §11 / §12、PROGRESS v21 小节、画布 v21 业务区块 28 元素与阶段 E 版本行 `v21 · 分类/评论/点赞/收藏/分享/版本/通知 ✅`、E2E 截图区块 6 文字 + 3 图片已同步；`--measure` 0 文本溢出；重拉后画布版本 257 / 元素 573；commit 40ce478 · tag learn-v21）

v21 规划要点：

- **社交能力与文档主流程解耦**：互动 / 分享 / 版本 / 通知各自独立 Service + Controller，`DocumentService` 只接分类校验与 `categoryName` 注入、`mine` 过滤和版本记录钩子；正文更新前统一 `stripNullBytes`，版本快照与正文一致；
- **分类是软引用**：种子分类 3 个（sort 1 / 2 / 3），文档只存 `categoryId`；创建 / 更新校验分类存在且启用，删除前检查子分类与该分类下文档；分类名通过 `namesByIds` 批量注入列表 / 详情；
- **互动与通知一体**：点赞 / 评论触发站内通知（自己给自己不通知），收藏不通知；评论只允许一层回复，删顶层评论软删级联；评论空字符串由 DTO 拦截、纯空格由 service 兜底；参考实现允许 admin 删除他人评论；
- **分享安全边界**：公开接口 `@Public()` 但只返回预览字段 / 校验后正文；密码只存 bcrypt hash 且列表不返回；过期、关闭、文档下架分别返回明确 4xx；token 12 位 base64url、5 次查重；
- **版本不可变**：创建写 v1，正文变化写 previous + next 双快照，仅元数据变化不写；回滚复用 `DocumentService.update` 生成新版本而不是改历史；同版本唯一冲突 23505 忽略；
- **E2E 决策与实测口径**：`RABBITMQ_ENABLED=false` 跳过 MQ 索引投递（ES / Neo4j 保持基线 0），仍用真实 PG / Mongo / Redis / ES / Neo4j / RustFS 与显式非密钥环境变量；发布 / 下架、分享、版本、通知、清理均走真实数据库；
- 已知限制：点赞 / 收藏计数非严格事务、评论仅一层且无编辑 / 分页、分类同层可重名、分享无访问统计 / 防爆破限流、版本全量快照无清理 / diff、回滚受文档状态限制、通知仅站内落库、我的收藏内存过滤分页（详见任务卡 §13）。

**v20 已完成** ✅ — 任务卡：[docs/v20-mineru-parse.md](docs/v20-mineru-parse.md)（commit 181481c · tag learn-v20）

目标：接入 MinerU v4 精准解析（申请上传链接 → PUT 文件 → 轮询结果 → 下载 zip
解包 `full.md` → 仅引用的 `images/*` 上传 RustFS 并替换 Markdown 相对路径），
支持 14 种 MinerU 扩展名 + txt/md 本地解析、单文件 200MB；同时移除 AI 上下文 /
grade 摘要 800 字截断与改写摘要 180 字截断，回答上下文保留完整正文，来源
`sources[].excerpt` 仍为 200 字展示摘要；不引入新依赖、不改数据库。

- [x] T1 `MineruParser`（v4 `/api/v4/file-urls/batch` 申请上传链接 → PUT 不带 Content-Type → 轮询 `/api/v4/extract-results/batch/{batchId}` → 下载 `full_zip_url` → JSZip 读 `full.md`（支持嵌套目录）→ 仅引用图片上传 RustFS `document-images` → `rewriteImageUrls` → `cleanMarkdown`；token / base / model / language / formula / table / interval / timeout 配置与默认值；200MB 校验；学习版修复参考实现顺序替换导致的二次替换缺陷，改为单次扫描 regex）
- [x] T2 `FileParserService`（16 个扩展名：14 种 MinerU + txt/md 本地 `parsePlainText`；空文件 / 不支持格式 / 空结果 400；日志含耗时与字符数；旧 parser 文件保留不再使用）
- [x] T3 模块 / 控制器 / env / `DocumentService`（`DocumentModule` 注册 `MineruParser`；上传 multer 限制 50MB→200MB；`.env.example` 新增 `MINERU_*` 注释块；上传成功日志移前并记录 preview，行为不变）
- [x] T4 AI 正文不截断（`ai-chat.service.ts` `buildContext` 去掉 800 字截断、`ai-stream.service.ts` `packRetrieveResult` 去掉 800 字截断、`chat-query-rewrite.service.ts` `summarizeHits` 保留完整正文与多行；`GRADE_PROMPT` 文案改「标题和正文」；`excerpt()` 仍 200 字）
- [x] T5 单元测试 + build / lint / test（新增 `mineru.parser.spec.ts` / `file-parser.service.spec.ts`，扩展 AI 3 个 spec；41 个文件 / 524 条全绿（v19 基线 39 / 488，+2 文件 / +36 条）；`pnpm build` 通过；`pnpm lint` 仅剩既有 5 条 `document.service.ts` `no-misused-spread` 告警）
- [x] T6 E2E / 清理（真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS + stub LLM 4011 / stub MinerU 4015；3100 完整 / 3101 无 MinerU token / 3102 RustFS 禁用；73/73 断言全通过：基线+启动 10 / 成功上传 20 / 错误路径 9 / 发布 ES+KG 5 / AI 不截断 19 / 清理恢复 10，0 失败；真实 E2E stdout 渲染 3 张终端截图并 push 到画布「21 · v20 E2E 实测截图」区块（`wgt_n3yw8m7w` / `wgt_4y2a57qp` / `wgt_3q9ti15b`）；清理后 PG activeUsers 3 / activeTeams 2 / teamMembers 3 / activeDocs 0 / allDocs 159 / sessions 0 / messages 0 / userRoles 4 / permissions 17 / rolePermissions 11 / roles 3 / reviews 0，Mongo 总数 163 / 活跃 1，Redis DBSIZE 0，ES `kh_chunk` / `kh_document` 0，Neo4j 0，RustFS 11 keys；3100/3101/3102/4011/4015 端口释放，临时目录已删）
- [x] T7 文档 / PROGRESS / 画布（任务卡 §9 验收清单与 §10 实测结果、PROGRESS v20 小节、画布 v20 区块 28 元素与阶段 E 版本行 `v20 · MinerU 精准解析 ✅`、E2E 截图区块 6 文字 + 3 图片已同步；`--measure` 0 文本溢出；重拉后画布版本 243 / 元素 536；commit 181481c · tag learn-v20）

v20 规划要点：

- **MinerU 只在解析层**：文件上传 → `FileParserService` 按扩展名路由（14 种 MinerU + txt/md 本地），MinerU 客户端只负责提交 / 轮询 / 解包 / 图片落 RustFS，不改变文档 CRUD / 审核 / 发布 / ES / KG 流程；
- **图片地址安全改写**：zip 内仅上传 Markdown 实际引用的 `images/*`，`rewriteImageUrls` 用单次扫描 regex 替代顺序 `split/join`，修复参考实现把已插入 RustFS URL 中的 `document-images/fig.png` 再次替换成畸形 URL 的缺陷；
- **失败快速返回**：未配置 token / 提交或轮询报错 / state=failed / 超时 / zip 缺 `full.md` / 空白 / 非法 zip / 含图但 RustFS 禁用全部 400 且不创建文档；
- **AI 不截断但不增大展示摘要**：grade 摘要、非流式 `buildContext`、流式 `packRetrieveResult` 保留完整正文，来源 `excerpt` 仍是 200 字展示摘要；`GRADE_PROMPT` 明确只根据「标题和正文」判断；
- 已知限制：一次只提交 1 个文件、不解析 `content_list.json` 等中间产物、失败不自动重试、轮询内存 sleep 重启丢失、图片上传失败无补偿删除；200MB 内存解析占用较高；取消截断后长文档 prompt 变长，后续应按 token 预算裁剪；旧本地 parser 文件保留待清理（详见任务卡 §11）。

**v19 已完成** ✅ — 任务卡：[docs/v19-eval-langfuse.md](docs/v19-eval-langfuse.md)（commit f2484dd · tag learn-v19）

目标：建立 9 条金标评测集与 9 个离线评测器（6 确定性 + 3 judge），用原生
fetch + AsyncLocalStorage 实现最小 Langfuse Ingestion 客户端（trace / span /
score，Basic Auth）；在线 `/ai/chat` 与 `/ai/chat/stream` 自动埋点，离线
`eval:rag` 并发跑金标并输出指标 / 上报分数，未配置 `LANGFUSE_*` 时降级为仅终端
打印；不引入新依赖、不改数据库。

- [x] T1 `eval.types.ts` + `golden-dataset.ts`（9 条金标：chitchat / kb-hit / kb-empty / web / rewrite，含 expectedOutput 路由·标题·要点·禁用事实）
- [x] T2 `evaluators.ts`（6 确定性 + 3 judge：intent_match / tool_policy / rewrite_loop / hit_at_5 / precision_at_5 / false_hit / refusal_quality / completeness / groundedness；`toEvaluator` 过滤 null，`AGENT_EVALUATORS` 9 项）
- [x] T3 `observability/langfuse.ts`（AsyncLocalStorage 传播、trace/span/score、Basic Auth ingestion、500ms 防抖 / 50 条 flush、失败仅 warn、未配置 no-op；`main.ts` 启动 / 关闭接入）
- [x] T4 在线埋点（`agentic-retrieve`、`chat-query-rewrite` 的 intent / retrieve / grade / rewrite 子 span；异常标 ERROR 原样抛）
- [x] T5 `AiChatService`（`persist` / `includeEval` 选项、`eval` 快照、默认 HTTP 响应不变）+ `agentic-retrieve` 返回 `rawHits` / `retrieveCount` + `AiStreamService.runForEval`（复用 Agent 循环、不建会话不写记忆、无副作用快照）
- [x] T6 `run-experiment.ts` + `.env.example` + `package.json`（`pnpm eval:rag`；`EVAL_FILTER / EVAL_CONCURRENCY / EVAL_JUDGE_MODEL / EVAL_USER_ID`；汇总输出；配置 Langfuse 上报 trace + score，未配置只打终端）
- [x] T7 单元测试 + build / lint / test（新增 `langfuse.spec.ts` / `evaluators.spec.ts` 并扩展 `agentic-retrieve` / `ai-chat` / `ai-stream` spec；39 个文件 / 488 条全绿（v18 基线 37 / 455，+2 文件 / +33 条）；build 通过；lint 仅剩既有 5 条 `document.service.ts` 告警）
- [x] T8 E2E / 清理（真实基础设施 + 3100 带 Langfuse / 3101 无 Langfuse + stub 4011 LLM / 4012 Mem0 / 4013 Bocha / 4014 Langfuse ingestion；54 项断言全通过：基线 6 / 启动 3 / 文档 2 / 在线追踪 18 / 禁用 3 / 会话回归 4 / eval#1 3 / eval#2 7 / eval#3 2 / 清理 6，0 失败；真实 E2E stdout 渲染 3 张终端截图并 push 到画布「20 · v19 E2E 实测截图」区块（`wgt_pr8v0waf` / `wgt_yzyhcm62` / `wgt_973m2yqq`）；清理后 PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 全部文档 159 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11 / 角色 3 / 审核 0，Mongo 总数 163 / 活跃 1，ES 0、Neo4j 0、Redis DBSIZE 0；3100/3101/4011–4014 端口释放，临时目录已删）
- [x] T9 文档 / PROGRESS / 画布（任务卡 §10 实测、§13 验收清单与 §14 实测结果、PROGRESS v19 小节、画布 v19 区块 28 元素与阶段 E 版本行 `v19 · 金标评测 + Langfuse ✅`、E2E 截图区块 6 文字 + 3 图片已同步；`--measure` 0 文本溢出；画布版本 233 / 元素 499；commit f2484dd · tag learn-v19）

v19 规划要点：

- **金标是回归尺子**：9 条金标覆盖 chitchat / kb-hit / kb-empty / web / rewrite / 拒答，`expectedOutput` 驱动 9 个评测器；无对应期望的指标返回 null，实验输出与 Langfuse score 都跳过；
- **离线评测无副作用**：`eval:rag` 走独立 Nest application context，经 `runForEval` 复用线上 Agent 工具循环但不建会话、不写短 / 长期记忆；`EVAL_FILTER` 支持 id 或 suite，`EVAL_CONCURRENCY` 默认 2，无匹配输出 `（没有匹配的金标题目）`；
- **Langfuse 是最小原生实现**：`AsyncLocalStorage` 传播 trace，`withTraceAttrs` 建 / 合并 trace，`withObservation` 建 span 并记录 input/output/metadata，异常标 ERROR；500ms 防抖 / 50 条立即 flush，Basic Auth 上报 `/api/public/ingestion`，失败只 warn 丢弃本批；
- **默认行为不变**：未配置 `LANGFUSE_*` 全链路 no-op；`/ai/chat` 默认响应不新增 `eval`；`/ai/chat/stream` 事件序列与 v18 回归保持一致；
- 已知限制：无 OTel 自动埋点、不抓 token 级 generation 与 usage / cost；上报失败不做本地持久化重试；judge 失败跳过该指标；金标集 9 条为本地开发回归集；标题金标依赖文档标题含指定子串（详见任务卡 §15）。

**v18 已完成** ✅ — 任务卡：[docs/v18-graph-retrieval.md](docs/v18-graph-retrieval.md)（commit 6a3be43 · tag learn-v18）

目标：让图谱参与对话——意图路由新增 `graph_queries` 短实体名与 `allowGraph`，
非流式在 classify 后并行检索知识库与图谱，把图谱摘要作为「非制度原文」注入
system（知识库不足但图谱命中时不再固定话术）；流式新增 `retrieve_graph` 工具
并下发 `data-graph`；图谱实体 / 关系 / 来源文档全程遵守 ACL；
`MAX_MODEL_CALLS=8`，有工具时开启 `parallel_tool_calls`；Neo4j 不可用 /
查询失败 / 无命中均安全降级，不引入新依赖、不改数据库。

- [x] T1 ChatQueryRewriteService（`ChatRoutePlan` 新增 `graphQueries` / `allowGraph`，路由 schema 与 prompt 增加 `graph_queries`；kb / kb_then_web 保留并清洗短实体名，非 kb 清空；缺失 / 非法字段安全回退，回退 kb 时 `graphQueries=[]`、`allowGraph=true`，build 通过）
- [x] T2 GraphBuildService（新增 `retrieveForChat`：短实体名拆词 + 实体相等 / 前缀 / 后缀 / 别名 / 书名号匹配；关系查询仅保留两端可见路径，来源文档按 `neo4jDocumentAccessWhere` 做 ACL 过滤；新增 `formatGraphContext` / `formatGraphSystemText` / `mergeGraphHits`；无 driver / 空词 / 无实体 / 异常返回空结构，limit 安全 clamp，build 通过）
- [x] T3 AiChatService 非流式图谱接入（classify 后 `Promise.all` 并行检索知识库与图谱；图谱 system 位于主 system + 记忆块之后、历史之前；图谱作非制度原文，`sources` 仍只来自知识库；固定话术仅在 `intent=kb` 且知识库不足且图谱无命中时触发；无 user / 非 kb 不查图谱；无 Key 且图谱有结果仍 503，build 通过）
- [x] T4 AiStreamService 图谱工具（新增 `retrieve_graph` 工具与 `data-graph` 事件；仅 `allowGraph` 挂载，web / chitchat / profile 不挂；工具输出 `query / entities / relations / documents / context / insufficient`；`MAX_MODEL_CALLS=8`；有工具时请求体带 `parallel_tool_calls: true`，无工具时 `tools` / `tool_choice` / `parallel_tool_calls` 均不出现；web 意图硬调返回「未知工具：retrieve_graph」；上游失败仍不落库，build 通过）
- [x] T5 AiStreamService 流程与事件协议（system 含图谱建议词与首轮并行调用两工具要求；human 消息仅原问题；`data-intent` 扩展 `graphQueries` / `allowGraph`；记忆搜索与 classify 并行；`data-graph` 与 `tool-output-available` 同步下发；知识库最多两次检索与 6 次调用外循环不受影响；引用过滤、短 / 长期记忆与删除清理不回归，build 通过）
- [x] T6 单元测试 + build / lint / test（更新 `chat-query-rewrite` / `graph-build` / `ai-chat` / `ai-stream` 4 个 spec；37 个文件 / 455 条用例全绿（v17 基线 433 条，+22）；build 通过；lint 仅剩既有 5 条 `document.service.ts` `no-misused-spread` 告警）
- [x] T7 E2E / 清理（真实基础设施 + 3100 完整 / 3101 Neo4j 降级 / 3102 无 Key + stub 4011 LLM / 4012 Mem0 / 4013 Bocha；122 项断言全通过：启动 5 / 基线 3 / 登录 1 / 无 Key 3102 5 / 文档 7 / 图谱种子 2 / ACL 3 / 非流式意图 26 / 图谱非流式 8 / 图谱 ACL 5 / 流式 34 / 流式图谱 10 / 回归 4 / 降级 5 / 清理 4，0 失败；真实 E2E stdout 渲染 3 张终端截图并 push 到画布「19 · v18 E2E 实测截图」区块（`wgt_9jz60bns` / `wgt_zyxnobha` / `wgt_3emoayas`）；清理后 PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 全部文档 159 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11 / 角色 3 / 审核 0，Mongo 总数 163 / 活跃 1，ES 0、Neo4j 0、Redis 测试前缀为空且 DBSIZE 0；3100/3101/3102/4011/4012/4013 端口释放，临时目录已删）
- [x] T8 文档 / PROGRESS / 画布（任务卡 §10 验收清单与 §11.1 实测结果、PROGRESS v18 小节、画布 v18 区块 28 元素与阶段 D 版本行 `v18 · 图谱与检索调优 ✅`、E2E 截图区块 6 文字 + 3 图片已同步；`--measure` 0 文本溢出；画布版本 223 / 元素 462；commit 6a3be43 · tag learn-v18）

v18 规划要点：

- **图谱是补充不是来源**：路由产出 `graph_queries` 短实体名，非流式 KB 与图谱并行检索；图谱摘要以「非制度原文」注入 system，位于主 system + 记忆块之后、历史之前；`sources` 仍只来自知识库，图谱关系只作背景，制度原文以知识库为准；
- **固定话术让位图谱**：仅当 `intent=kb` 且知识库不足且图谱也无命中时才返回无命中话术；知识库不足但图谱命中时由模型结合图谱作答；`kb_then_web` 图谱存在但库不足仍按 v17 联网；
- **流式工具与调优**：仅 `allowGraph` 挂载 `retrieve_graph`，工具输出 `query / entities / relations / documents / context / insufficient`，`data-graph` 与 `tool-output-available` 同步下发；`MAX_MODEL_CALLS=8`（v17 为 6），有工具时请求体带 `parallel_tool_calls: true`，无工具时不带 `tools` / `tool_choice` / `parallel_tool_calls`；system 要求首轮并行调用 `retrieve_knowledge` + `retrieve_graph`，但不强制拦截；
- **ACL 与降级是底线**：图谱实体 / 关系 / 来源文档按 `neo4jDocumentAccessWhere` 与可见路径过滤，普通用户 / 团队隔离不可越权；Neo4j 未启用 / 查询失败 / 无匹配返回空结构，仅记录日志不中断回答；
- 已知限制：图谱检索依赖 classify 拆词质量，实体匹配只做相等 / 前后缀 / 别名 / 书名号，不做模糊 / 同义词；流式首轮并行调用靠系统提示 + `parallel_tool_calls` 引导；非流式图谱固定 `limit=8` 且不参与 `sources` 引用编号；`mergeGraphHits` 目前仅工具函数 + 单测；图谱结果只按文档级 ACL 过滤，不改变实体自身全局可见性（详见任务卡 §12）。

**v17 已完成** ✅ — 任务卡：[docs/v17-agentic-rag.md](docs/v17-agentic-rag.md)（commit de5f070 · tag learn-v17）

目标：把 RAG 对话从「单次改写 + 单次检索」升级为 Agentic RAG 工具循环——
前置意图路由（chitchat / profile / kb / web / kb_then_web）决定可检索 /
可联网工具集与检索词；检索后由 LLM 评估命中是否切题，不切题时改写换词
最多再查一次（共两次）；普通与流式对话统一按意图走检索、评估、改写、
按需联网，流式以原生 function calling 暴露 `retrieve_knowledge` /
`rewrite_query` / `web_search` 并下发 `data-intent` / `data-eval` /
工具事件 / 累计 `data-sources`；未配置 LLM / 评估或改写失败全部安全回退；
不引入新依赖、不改数据库。

- [x] T1 ChatQueryRewriteService（五意图 `CHAT_INTENTS` + zod schema；`classify` 无历史也调用 LLM，失败 / 非 JSON / 无 Key 回退 `kb` + 原问题；`gradeHits` 空命中不调 LLM、无 Key 放行、调用失败按有召回放行；`rewriteAfterRetrieve` 归一化空白并用 `distinctQuery` 拒绝同词 / 空词，失败回退原问题；保留 `rewrite` 兼容，build 通过）
- [x] T2 agentic-retrieve（`retrieveAndGrade` 单次检索 + 评估，空 query 回退问题，检索抛错返回 `eval.reason='error'` 不调评估；`retrieveUntilRelevant` 最多两次、ok / error 即停、改写为空不二查；`RetrieveEval` 原因枚举 `ok | retried_ok | empty | retried_empty | irrelevant | retried_irrelevant | error`，build 通过）
- [x] T3 AiChatService 非流式 Agentic RAG（classify → `retrieveUntilRelevant` → `allowWeb && (!allowRetrieve || kbInsufficient)` 时联网 → 固定话术仅 `intent==='kb' && kbInsufficient` 触发且仍落库 / 短记忆 / rememberTurn；按意图拼 system prompt 与知识库 / 联网上下文；长期记忆 search 使用 `plan.query`；无 Key 503 语义不变；构造注入 WebSearchService，build 通过）
- [x] T4 AiStreamService 工具与循环（按 `allowRetrieve` 挂 `retrieve_knowledge` + `rewrite_query`、按 `allowWeb` 挂 `web_search`，无工具时请求体不带 `tools` / `tool_choice`；`MAX_MODEL_CALLS=6`；单轮最多两次知识库检索，第三次直接返回上限 error 且不调检索；rewrite 未先检索 / 已切题 / 改不出新词返回 error；检索结果编号接续累计 `persistSources` 并更新 `data-sources` + 新增 `source-document`；上下文摘录 800 字，build 通过）
- [x] T5 AiStreamService 事件协议与收尾（移除 `data-retrieve`，顺序 `start → data-session → data-status(intent) → data-intent → tool-* → data-eval → data-sources → source-document → tool-output-available → text-* → finish → [DONE]`；`data-status(rewrite)` 仅在真正改写时发；长期记忆 search 用原问题，human 消息含建议检索词；最终引用严格按回答 `[n]` 过滤 `persistSources`，空回答兜底「未能生成回答。」；上游失败发 `error + finish` 不落库；appendTurn 异常只 warn 仍 rememberTurn，build 通过）
- [x] T6 单元测试 + build / lint / test（新增 `agentic-retrieve.spec.ts`，更新 `chat-query-rewrite` / `ai-chat` / `ai-stream` spec；37 个文件 / 433 条用例全绿；build 通过；lint 仅剩既有 5 条 `document.service.ts` `no-misused-spread` 告警）
- [x] T7 E2E / 清理（91 项断言全通过：基线 3 / 启动 2 / 登录 1 / 无 Key 3102 5 / 测试文档 7 / ACL 3 / 非流式意图 26 / 流式 33 / 回归 4 / 降级 3 / 清理 4；覆盖五意图、评估 / 改写回退、Bocha / 上游 500、流式事件顺序、工具挂载、两轮检索、次数上限、6 次模型调用、引用过滤、长期 / 短期记忆与删除清理；真实 E2E 日志已生成 3 张终端截图并 push 到画布「18 · v17 E2E 实测截图」区块；清理后 PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 全部文档 159 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11 / 角色 3 / 审核 0，Mongo 总数 163 / 活跃 1，ES `kh_chunk` / `kh_document` 0、Neo4j 0、Redis 测试前缀为空且 DBSIZE 0；3100/3101/3102/4011/4012/4013 端口释放，临时目录已删）
- [x] T8 文档 / PROGRESS / 画布（任务卡 §11.1 实测结果、PROGRESS v17 小节、画布 v17 区块、阶段 D 版本行与 E2E 实测截图区块已同步；后续版本 E2E 验证都要把截图 push 到画布；commit de5f070 · tag learn-v17）

v17 规划要点：

- **意图先路由，工具按意图挂载**：`classify` 输出五意图与 `standalone_query`，`allowRetrieve = kb | kb_then_web`、`allowWeb = web | kb_then_web`；无 LLM Key / 超时 / 非 JSON / 字段错误回退 `kb` + 原问题，非流式与流式都先 classify（流式无历史也 classify）；记忆检索：非流式用 `plan.query`，流式长期记忆用原问题；
- **检索评估是增强不是依赖**：`gradeHits` 空命中直接 `empty` 不调 LLM、无 Key / 调用失败放行；不切题才 `rewriteAfterRetrieve` 换词（归一化空白、拒绝空词与同词、失败回退原问题），最多两次检索：`ok/error` 即停，改写为空不二查；非流式 `retrieveUntilRelevant` 与流式工具循环都遵守此上限；
- **非流式与流式职责分离**：非流式在服务端跑完「检索 → 评估 → 改写 → 再查」再决定联网，固定无命中话术只在 `intent==='kb' && kbInsufficient` 触发；流式不预检索，由模型驱动工具循环（最多 6 次模型调用、最多 2 次 `retrieve_knowledge`，第 3 次返回上限 error 不产生 `data-eval`），`data-eval` / `data-sources` / `source-document` 由工具执行产生，`data-sources` 每次下发累计来源，编号跨轮续接；
- **流式引用严格过滤**：最终只保存回答中实际 `[n]` 命中的 `persistSources`，无引用 / 越界为 `[]`；非流式无有效引用沿用回退全部 hits；上游失败不落库 / 不写短记忆 / 不 rememberTurn，落库异常只 warn 仍 rememberTurn；
- 已知限制：意图与评估均为额外 LLM 调用增加首轮延迟、评估只看标题 + 180 字摘录可能误判、改写仅一次最多两次检索、流式工具循环由提示约束不做强制拦截、非流式与流式两套实现存在细微差异、`data-retrieve` 移除需前端改用 `data-intent` + `data-eval` + 工具事件、图谱仍不参与对话（详见任务卡 §12）。

**v16 已完成** ✅ — 任务卡：[docs/v16-memory-query-rewrite.md](docs/v16-memory-query-rewrite.md)（commit 37e1abb · tag learn-v16）

目标：给 RAG 对话补上三层上下文能力——短期记忆（Redis 热窗口，miss 时从
Postgres 最近消息回填）、查询改写（有历史时用 LLM 把追问改写成独立检索
query 并判断是否需要检索，失败 / 无 Key 回退原问题）、长期记忆（Mem0 REST
user / session 两层，LLM 分类写入，记忆只作背景、制度以资料为准）。普通
与流式对话统一接入，删除会话同时清理短记忆与会话层长期记忆；不引入新依赖。

- [x] T1 配置 + 工作消息 / JSON 工具（`.env.example` 新增 `CHAT_SHORT_MEMORY_*` / `AI_QUERY_REWRITE_TIMEOUT_MS` / `MEM0_*`；`chat-memory.util.ts` 提供 `WorkingMessage`、`isWorkingMessage` / `normalizeWorkingMessages` / `dbRowsToMessages` / `compactRewriteContext`；`chat-json.util.ts` 提供 `extractCompletionContent` / `parseJsonObject` 兼容代码围栏，build 通过）
- [x] T2 ChatShortMemoryService（Redis key `${prefix}:${userId}:${sessionId}:messages`，TTL 86400 / 窗口 20 配置化；`tryLoad` miss / 异常 / 非数组返回 null；`save` / `appendTurn` / `clear` 异常只 warn 不抛出，build 通过）
- [x] T3 ChatQueryRewriteService（仅在有历史且配置 LLM Key 时调用 OpenAI 兼容 `/chat/completions`，`temperature:0` + `json_object`；zod 校验 `{standalone_query, need_retrieve}`；无历史 / 无 Key / 异常 / 字段错误回退 `{query: question, needRetrieve: true}`；日志 `检索改写：needRetrieve=... query=...`，build 通过）
- [x] T4 ChatLongMemoryService（`MEM0_API_KEY` 未配置则全部跳过；Mem0 REST search 并发 user / session filter、add 仅用户问题 + `custom_instructions` + `infer:true`、`clearSession` DELETE；LLM 分类 `{write_user, write_session, reason}`；`buildSystemMessage` 两块 + 尾注；所有失败只 warn，build 通过）
- [x] T5 ChatSessionService（新增 `listRecentMessages` 归属 404 + `createdAt DESC, id DESC` 取最近 limit 再 reverse；`remove` 清理消息 / 会话并调用短记忆 clear 与会话层 `clearSession`，build 通过）
- [x] T6 AiChatService 非流式接入（历史加载 Redis 命中 / DB 回填 → 改写 → `Promise.all` 检索 / 长期记忆搜索 → 新 system prompt + 记忆块 + 历史 + userTurn；`needRetrieve=false` 不检索且不返回固定无命中话术；固定话术分支与成功分支都写短记忆与 `rememberTurn`；无 Key 503 语义不变，build 通过）
- [x] T7 AiStreamService 流式接入 + 模块注册（同上；有历史才发 rewrite 状态、needRetrieve 才发 retrieve 状态；`data-retrieve.query` 用改写 query；检索失败降级；成功收尾写短记忆 / `rememberTurn`，上游失败不写；`AiModule` 注册新 provider，Controller / DTO 不变，build 通过）
- [x] T8 单元测试 + build / lint / test（新增 `chat-memory.util` / `chat-json.util` / `chat-short-memory` / `chat-query-rewrite` / `chat-long-memory` 5 个 spec，更新 `chat-session` / `ai-chat` / `ai-stream` spec；36 个文件 / 392 条用例全绿；build 通过；lint 仅剩既有 5 条 `document.service.ts` 告警）
- [x] T9 E2E / 清理 / PROGRESS / 画布（258 项断言全通过：基线 6 / 启动 3 / 登录 8 / 非流式无命中 13 / 测试文档 8 / 流式改写 58 / 短期记忆 32 / 长期 user 27 / 长期 session 27 / 降级 21 / 回归 38 / 清理 17；清理后 PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11，ES `kh_chunk` / `kh_document` 0、Neo4j 0、Mongo 活跃内容 1、Redis 测试前缀为空；3100/3101/3102/4011/4012 端口释放，临时目录已删；画布 v16 区块与阶段 D 版本行已同步；commit 37e1abb · tag learn-v16）

v16 规划要点：

- **短期记忆是热窗口不是真相源**：Redis key `${prefix}:${userId}:${sessionId}:messages`，value 为时间正序 JSON 数组且只含 user / assistant 原文；TTL 默认 86400s、窗口默认 20 条，窗口按最后 `maxMessages` 条截断；miss / 异常回退 Postgres `listRecentMessages` 并回填；
- **改写是增强不是依赖**：压缩历史取最后 4 条（user 200 / assistant 120 字），LLM 返回 `{standalone_query, need_retrieve}`；无历史 / 无 Key / 超时 / 非 JSON / 字段类型错误都回退原问题并保留检索；`needRetrieve=false` 时跳过检索、不返回固定无命中话术，仍正常调用模型；
- **长期记忆分层**：Mem0 user 层跨会话（filter `{user_id}`、add 不带 `run_id`），session 层仅当前会话（filter `{AND:[{user_id},{run_id}]}`、add 带 `run_id`）；`rememberTurn` fire-and-forget，仅发送用户问题，分类 / 写入失败只 warn；记忆块放在主 system 之后、历史之前并带「以本轮检索资料为准」尾注；删除会话只清 session 层；
- **流式协议兼容 v14**：有历史才发 `data-status{stage:'rewrite'}`，needRetrieve 才发 `retrieve` 状态；`data-retrieve.query` 为改写 query；始终发 `data-retrieve` / `data-sources` / `source-document` / `[DONE]`；上游失败不落库、不写短记忆与长期记忆；
- 已知限制：窗口按消息条数截断可能切半轮、Redis 与 DB 弱一致、Redis 重试延迟、改写只看最近 4 条、改写质量无二次检索、记忆分类异步且可能误判、Mem0 REST v3/v1 兼容与 add 异步、记忆只作背景、无跨会话记忆管理接口（详见任务卡 §12）。

**v15 已完成** ✅ — 任务卡：[docs/v15-full-chain-acl.md](docs/v15-full-chain-acl.md)（commit 5279efe · tag learn-v15）

目标：把文档级 ACL 下沉到检索与对话全链路——`VectorIndexService` 的
`keywordSearch` / `knnSearch` / `searchHybrid` 接收 `scope?`，`kh_chunk`
查询走 `bool.filter` / `knn.filter` 块级过滤并补 `is_public` / `author_id` /
`team_id` mapping；`HybridRetrievalService.retrieve(query, topK, user?)`
构造 `DocumentAccessScope`（无用户 fail closed 空 scope）；`/rag/search`、
`/ai/chat`、`/ai/chat/stream` 全部传当前用户；团队接口收敛为
`GET /teams/mine` 登录可用、`GET /teams/tree` 等管理接口要求
admin + `system:team`；`kh_document` 启动时 `ensureVisibilityMapping` 兜底。

- [x] T1 VectorIndexService 块级 ACL（`ensureVisibilityMapping` 补 `is_public` / `author_id` / `team_id`；`keywordSearch` 可见性放 `bool.filter`、`knnSearch` 放 `knn.filter`；`searchHybrid` 同时传 `scope`；`unrestricted` 不加过滤，build 通过）
- [x] T2 HybridRetrievalService user scope（`retrieve(query, topK, user?)` 用 `accessFromUser(user)` 构造 scope，不传 user 时 fail closed 空 scope；rerank / minScore / topK 逻辑不变，build 通过）
- [x] T3 AI 三入口传当前用户（`AiController.search` 注入 `@CurrentUser()`；`AiChatService.chat` 与 `AiStreamService` 把 user 传到 `retrieve`，build 通过）
- [x] T4 团队接口收敛（`TeamService.listMine` 返回成员 ∪ 负责人团队并按 `sort` / `createdAt` 排序；`GET /teams/mine` 登录即可；`/teams/tree` 及管理接口统一 admin + `system:team`，匿名 401 / 非管理员 403，build 通过）
- [x] T5 ES 可见性 mapping 兜底（`SearchIndexService.ensureVisibilityMapping` 启动 `putMapping` 补 `isPublic` / `teamId` / `authorId`，失败仅 warn；复核 `updateVisibility` 链路，build 通过）
- [x] T6 单元测试（新增 / 更新 `vector-index`、`hybrid-retrieval`、`ai-chat`、`ai-stream`、`team.service`、`search-index` spec；31 个文件 / 344 条全绿）
- [x] T7 build / lint / test（`pnpm build` 通过；`pnpm lint` 仅剩既有 5 条 `document.service.ts` 告警；`pnpm test` 344 条全绿）
- [x] T8 E2E / 清理 / PROGRESS / 画布（119 项断言全通过：基线 / 启动、团队接口收敛、测试文档准备、`/rag/search` 块级 ACL 与权限回收、`/ai/chat`、`/ai/chat/stream`、可见性变更实时生效（`/rag/search` / `/search` / `/graph/search`）、回归（文档列表 / 详情、DTO、会话权限、空白 SSE、无 Key 503）、清理与基线；清理后 PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11，ES `kh_chunk` / `kh_document` 0、Neo4j 0；3100/3101/4011 端口释放，临时目录已删；画布 v15 区块与阶段 D 版本行已同步；commit 5279efe · tag learn-v15）

v15 规划要点：

- ACL 单一来源 `src/document/document-access.ts`：`accessFromUser` 中 ADMIN / REVIEWER 为 unrestricted，普通用户按 `isPublic` / `authorId` / `teamIds` 判定；
- 检索侧 fail closed：无用户上下文时构造空 scope（`userId: ''`, `teamIds: []`），只可能命中 `is_public=true`，不会越权；
- 块级过滤字段为 snake_case（`is_public` / `author_id` / `team_id`），文档索引为 camelCase（`isPublic` / `authorId` / `teamId`），分别由 `ES_CHUNK_VISIBILITY_FIELDS` / `ES_DOC_VISIBILITY_FIELDS` 提供；
- 可见性变更沿用 `DocumentService.update` → `pipeline.updateVisibility` 同步刷新 ES 文档、ES 块（`updateByQuery(refresh: true)`）与 Neo4j，三方在 PATCH 返回前已尽力更新；
- 团队接口：`/teams/mine` 登录可用；`/teams/tree` 不再公开，与其他管理接口一致要求 admin + `system:team`；
- 已知限制：团队可见性不继承父子关系、索引字段新鲜度依赖同步链路、ES 查询不判断 `doc_status`、历史会话来源不回查 ACL、联网结果不受 ACL 约束、无缓存层（详见任务卡 §12）。

**v14 已完成** ✅ — 任务卡：[docs/v14-sse-web-search.md](docs/v14-sse-web-search.md)（commit 58239ba · tag learn-v14）

目标：在 v13 会话落库之上补齐流式问答与联网搜索——`POST /ai/chat/stream`
以 SSE（`data: <json>\n\n` + `[DONE]`）输出 start / data-session /
data-status / data-retrieve / data-sources / source-document / reasoning-* /
text-* / tool-* / error / finish 事件；复用混合检索与 appendTurn 落库；
原生 function calling 接入 `web_search` 工具（Bocha），最多 4 轮模型调用；
`RAG_MIN_SCORE` 默认 0.4 过滤低分召回并兼容 reranker 顶层 `results`；
不引入 LangChain / AI SDK。

- [x] T1 配置 + ChatSessionService.touchTitle（`.env.example` 增加 `RAG_MIN_SCORE` / `LLM_ENABLE_THINKING` / `BOCHA_*`；`touchTitle` 默认标题覆盖、自定义保留、归属 404，build 通过）
- [x] T2 RAG_MIN_SCORE + Rerank 兼容（rerank 全量结果先按 `RAG_MIN_SCORE` 过滤再 topK，`0` 不过滤，rerank null 回退 RRF；`RerankerService` 兼容 `output.results` 与顶层 `results`，build 通过）
- [x] T3 WebSearchService（Bocha `/v1/web-search`，Bearer 鉴权，count 1–10 默认 5；缺失 Key / 非 2xx / 业务异常 / 网络异常 / JSON 异常均返回 `{ query, items, error }` 不抛出；支持可选 `BOCHA_BASE_URL`，build 通过）
- [x] T4 ChatStreamDto（校验 `messages` / `sessionId` / `topK` / `id`，放行 `trigger` / `messageId`，topK 字符串转换与 1–10 范围，build 通过）
- [x] T5 AiStreamService（空白问题 / 无 Key 503 / 会话归属 404 前置；SSE 事件协议；检索失败降级空结果；原生上游 SSE 解析、reasoning/content 增量与分片 tool_calls 累积；web_search 循环上限 4 轮与异常降级；`[n]` 引用过滤落库、上游失败不落库，build 通过）
- [x] T6 Controller 路由与 Module（`POST /ai/chat/stream` 挂 `search` 权限并注入 Express `Response`；`AiModule` 注册 `AiStreamService` / `WebSearchService`，build 通过）
- [x] T7 单元测试 + build / lint / test（新增 `web-search.service.spec` 8 条、`ai-stream.service.spec` 17 条，扩展 session / retrieval / reranker spec；总数 331 / 31 文件全绿；build 通过；lint 仅剩 5 条既有 `document.service.ts` 告警）
- [x] T8 E2E / 清理 / PROGRESS / 画布（327 项断言全通过：基线 11、进程 4、登录 6、测试文档准备 14、鉴权与权限 20、DTO 12、SSE 主链路 41、同会话第二轮 15、touchTitle 8、超长标题 3、空白问题 17、跨用户/不存在会话 404 8、工具调用循环 27、无 Bocha Key 9、无 LLM Key 11、上游失败 6、Rerank/minScore 10、回归 40、删除后无命中 27、清理与基线 38；清理后 PG 活跃文档 / 会话 / 消息归零，ES `kh_chunk` / `kh_document` 与 Neo4j 节点归零，11 角色绑定 / 17 权限 / 3 活跃用户 / 2 团队 / 3 成员基线恢复；3100/3101/3102/4011/4012/4013 端口释放，临时脚本与日志已删；画布 v14 区块与阶段 C 版本行已同步；commit 58239ba / tag learn-v14）

v14 规划要点：

- 流开始前完成空白问题、无 Key 503、会话归属 404 判断：空白直接 SSE「请输入问题。」且不建会话、不调 LLM；无 Key 返回 503 JSON 不建会话；别人的 / 不存在 sessionId 返回 404 JSON；
- 事件协议为参考实现子集，思考内容仅通过 reasoning-* 事件转发不落库，正文增量与思考不混入；
- 原生 function calling：工具参数 JSON 分片累积、最多 4 次模型请求；工具失败 / 非法 JSON / 未知工具降级为 tool output error，模型仍可基于知识库回答；第 4 轮仍返回 tool_calls 时执行工具后停止并落「未能生成回答。」；
- 落库复用 `appendTurn`：仅在成功结束时写 user + assistant，引用 `[n]` 过滤 sources，无引用 / 越界落 `[]`（DB 为 NULL），上游失败不落库；
- `RAG_MIN_SCORE` 默认 0.4，rerank 返回 null 时回退 RRF 不受影响；
- 已知限制：流式未接 ACL（v15）、不处理多轮上下文、客户端断开不 abort 上游、工具循环上限固定、联网结果不入 ChatSource、无心跳、appendTurn 无事务（详见任务卡 §12）。

**v13 已完成** ✅ — 任务卡：[docs/v13-chat-sessions.md](docs/v13-chat-sessions.md)（commit 4a796f2 · tag learn-v13）

目标：给 RAG 对话补上会话与消息持久化——新增 `kh_ai_session` /
`kh_ai_message` 两张表与实体；`ChatSessionService` 提供分页列表 / 新建 /
重命名 / 删除 / 历史消息 / `appendTurn`（按 userId 归属隔离，别人的或不存在的
会话统一 404）；`POST /ai/chat` 接收可选 `sessionId` 并在无命中或正常回答
落库时自动建会话、生成标题、写入一问一答与引用来源；新增 `/ai/sessions`
5 个 REST 接口，全部要求登录 + `search` 权限。保持 v11 原生 fetch，不引入
LangChain；响应只新增 `sessionId`，`answer` / `sources` 形状不变。

- [x] T1 表结构与实体（`init.sql` 追加 `kh_ai_session` / `kh_ai_message` + 两个索引；`AiSessionEntity` / `AiMessageEntity` 挂 `bigintTransformer`；已有库应用 DDL 并验证表 / 索引 / 外键）
- [x] T2 ChatSource 与 DTO（`chat.types.ts` 抽出并重导出；`ChatDto.sessionId` 可选；`Query/Create/UpdateSessionDto` 校验通过，build 通过）
- [x] T3 ChatSessionService（`pageMine` / `create` / `rename` / `remove` / `listMessages` / `appendTurn` / `getOwned` / `titleFromQuestion`，归属 404、默认标题与 30 字截断、sources 空数组落 null，build 通过）
- [x] T4 AiChatService 接入落库（`chat(question, topK, user?, sessionId?)`；空白不落库、无命中已登录可落库、无 Key / LLM 失败不落库、返回 `sessionId`；更新既有 spec mock，build 通过）
- [x] T5 Controller 路由（`chat` 传 `CurrentUser` 与 `sessionId`；新增 GET/POST `/ai/sessions`、GET `/:id/messages`、PATCH/DELETE `/:id`，全部挂 `search` 权限，build 通过）
- [x] T6 模块与实体注册（`AiModule` providers 加 `ChatSessionService`；`AppModule` entities 注册两个 AI 实体，build 通过）
- [x] T7 单元测试 + build / lint / test（`chat-session.service.spec.ts` 新增 15 条，`ai-chat.service.spec.ts` 扩展 9 条并更新既有 mock；总数 299/29 全绿；build 通过；lint 仅剩既有 5 条告警）
- [x] T8 E2E / 清理 / PROGRESS / 画布（167 项断言全通过：鉴权与权限回收/恢复、DTO 校验、CRUD 与跨用户归属、对话落库与自动标题、无命中/无 Key 变体、空白不落库、不存在的 sessionId 404、v7/v10/v11/v12 回归；测试文档软删，ES `kh_chunk`/`kh_document`、Neo4j 节点、活跃文档与会话/消息表归零，11 角色绑定 / 17 权限 / 3 活跃用户 / 2 团队 / 3 成员基线恢复；3100/3101/stub 进程释放，临时脚本与日志已删；画布 v13 区块与阶段 C 版本行已同步；commit 4a796f2 / tag learn-v13）

v13 规划要点：

- 会话是私有数据：所有查询带 `{ id, userId }`，管理员无跨用户特权，别人的 / 不存在的会话统一 404；
- 落库边界：空白问题不落库；检索无命中已登录也落库（无 Key 也可）；有命中但无 Key 先 503 不落库；LLM 失败不落库；
- 自动标题：默认「新对话」，首次问答空白折叠 + 超 30 字截断加 `…`；手动改名后不再覆盖；
- 消息顺序 `createdAt ASC, id ASC`；会话列表 `updatedAt DESC` 分页；每次 `appendTurn` 刷新 `updatedAt`；
- 全部 `/ai/*` 接口复用 `search` 权限，不新增权限种子；参考实现基于 LangChain，学习版保持 v11 原生 fetch；
- 已知限制：历史消息暂不喂给 LLM、非命中分支 sessionId 校验在检索之后、重命名纯空白可成空串、无事务包裹（详见任务卡 §12）。

**v12 已完成** ✅ — 任务卡：[docs/v12-graph-overview.md](docs/v12-graph-overview.md)（commit 0175467 · tag learn-v12）

目标：补齐前端力导向图需要的图谱全景接口，并修两处建图 / 接入缺口——
`GET /graph/overview`（文档 + 实体 + 标签节点、三类边、全局统计、关键词 /
时间 / 实体类型 / docLimit 筛选，全部按 v10 ACL 过滤）；`buildForDocument`
给文档节点补写 `tags`；`main.ts` 开启 CORS。

- [x] T1 CORS + GraphOverviewDto（`main.ts` 开启 `origin: true, credentials: true`；`GraphOverviewDto` 校验 `docLimit` 1–80、`keyword/entityType/from/to` 可选字符串，build 通过）
- [x] T2 buildForDocument 文档节点写 tags（MERGE 文档节点 SET `d.tags = $tags`，缺省空串，build 通过）
- [x] T3 getOverview 入口 / 空结构 / 统计查询（ACL 过滤 stats / entityTypes / topEntities / recentNodes；Neo4j 不可用或异常返回完整空全景，session 在 finally 关闭，build 通过）
- [x] T4 主文档查询 + keyword 补查 + 节点边装配 + RELATED_TO（`doc:`/`entity:`/`tag:` 节点，`mentions`/`related`/`tagged` 边去重；tags 中英文逗号切分；from/to/entityType/docLimit clamp；keyword 补查命中实体文档；RELATED_TO 仅保留两端均可见的实体，build 通过）
- [x] T5 GraphController `GET /graph/overview` + scope 传递（类级 `search` 权限，传 `accessFromUser(user)`，build 通过）
- [x] T6 graph-build.service.spec 扩展（新增 10 条：tags 写入、空全景、ACL 传参、装配去重、clamp/空白归一、keyword 补查、异常关闭 session；总数 275/28 全绿）
- [x] T7 build / lint / test（build 通过；lint 仅剩 5 条既有 `document.service.ts` 告警；275/275 全绿）
- [x] T8 E2E / 清理 / PROGRESS / 画布（130 项断言全通过：CORS、参数校验、全景与筛选、ACL、v10/v11 回归、NEO4J_ENABLED=false 降级；7 篇测试文档软删，ES `kh_chunk`/`kh_document`、Neo4j 节点归零，PG 无活跃文档，11 条角色绑定 / 17 权限 / 3 活跃用户基线恢复；USER search 权限临时回收已恢复；3100/3101/stub 进程已释放，临时脚本与日志已删；画布 v12 区块与阶段 C 版本行已同步；commit 0175467 / tag learn-v12）

v12 规划要点：

- 全景接口在 Cypher 侧按 v10 ACL 统一过滤，控制器只传 `DocumentAccessScope`；
- 节点 id 前缀 `doc:` / `entity:` / `tag:`，边 kind 为 `mentions` / `related` / `tagged`，装配阶段按节点/边键去重；
- tags 按 `/[,，]/` 切分并去空白；RELATED_TO 仅限当前可见实体集合，最多 400 条；
- Neo4j 不可用或查询异常返回结构完整的空对象（不是 `[]`），不抛 500；
- 已知限制：tags 仅在重新发布建图时刷新；并发建图无唯一约束可能产生重复实体（详见任务卡 §12）。

**v11 已完成** ✅ — 任务卡：[docs/v11-hybrid-retrieval-qa.md](docs/v11-hybrid-retrieval-qa.md)（commit 8ac008e · tag learn-v11）

目标：在 v10 文档检索之上补齐 RAG 链路——kh_chunk 关键词 BM25 + 向量 kNN
并行召回 → RRF 融合 → reranker 精排 → `POST /rag/search` 只召回 →
`POST /ai/chat` 带引用非流式问答。本版不引入 LangChain，用原生 fetch；
块级 ACL 留给 v15。

- [x] T1 配置 + ChunkHit + PipelineModule 导出 EmbeddingService（`.env.example` 加 `RAG_*` / `AI_CHAT_TIMEOUT_MS`，`ChunkHit` 贯穿检索链路，build 通过）
- [x] T2 VectorIndexService 检索方法 + RRF 融合（`keywordSearch` / `knnSearch` 并行 + `rrfFuse`，保留 `bm25Score` / `vectorScore`，失败返回 `[]`，build 通过）
- [x] T3 kh_chunk mapping IK + 探测与回退（`detectIk`，旧 mapping 无 IK 时删索引重建，无 IK 回退 standard 且不传 analyzer，build 通过）
- [x] T4 RerankerService（含全路径降级）（DashScope text-rerank，未启用 / 无 Key / 非 2xx / 空结果 / 异常均返回 null，build 通过）
- [x] T5 HybridRetrievalService（嵌入失败降级 + rerank 覆盖）（embedding 失败走纯关键词，rerank 为空回退 RRF，build 通过）
- [x] T6 AiChatService / DTO / Controller / Module 接线（原生 fetch 调 LLM，`POST /rag/search`、`POST /ai/chat` 均挂 `search` 权限，引用来源过滤，build 通过）
- [x] T7 单元测试 + build / lint / test（新增 4 个 spec 33 条，265/265 全绿；build 通过；lint 仅剩 5 条既有 `document.service.ts` 告警）
- [x] T8 E2E / 清理 / PROGRESS / 画布（92 项断言全通过：主链路 68 = 鉴权与参数校验 18 + 混合检索 22 + 问答 13 + 索引/分词/重复发布 10 + v10 回归 7，另起进程变体 7 = rerank 关闭回退 RRF / 无 LLM Key 503 / ES 不可用空结果，清理与数据库基线 17；4 篇测试文档软删，ES kh_chunk / kh_document、Neo4j 节点归零，PG 无活跃文档；USER search 权限绑定与 11 条角色绑定 / 17 权限 / 3 活跃用户基线恢复；stub 与 3100/3101/3102/3103 进程已释放；画布阶段 C 版本行、v11 区块更新并推送重拉验证；完成后更新顶部路线图与 v11 状态为已完成，画布同步 commit / tag 并重拉验证；commit 8ac008e / tag learn-v11）

v11 规划要点：

- 两路各自按原始分排序后做 RRF：`score = Σ 1/(C+rank)`，同时保留
  `bm25Score` / `vectorScore`；`rrfFuse` 为纯函数，不原地修改入参；
- rerank 未配 Key / 非 2xx / 空结果 / 超时全部返回 null，上层回退 RRF；
- query 向量化失败只走关键词；
- kh_chunk 复用 v10 的 IK 探测与回退逻辑，旧 mapping 检测到 IK 后重建；
- `/rag/search`、`/ai/chat` 仅要求 `search` 功能权限；block 级 ACL 留 v15；
- 问答用系统提示词约束「只依据资料 + [n] 标注」，sources 只返回被引用摘录。

**v10 已完成** ✅ — 任务卡：[docs/v10-read-search-acl.md](docs/v10-read-search-acl.md)（commit d5204fa · tag learn-v10）

目标：把 v9 的「功能权限」补成「数据权限」——文档列表 / 详情 / 写归属按
「管理员 ∪ 作者 ∪ 公开已发布 ∪ 团队已发布」判断；新增 ES 全文搜索与
Neo4j 图谱读取接口，两者复用同一套 ACL；已发布文档改可见性后同步三套索引。

- [x] T1 权限码 / 种子 / 控制器注解 / DTO 去身份字段（`PermissionCode` 六码、admin + search、USER edit/delete、REVIEWER search；文档接口 16 处权限码；authorId/createBy/updateBy 已从 DTO 移除，build 通过）
- [x] T2 `AuthUser.teamIds` / `listAccessibleTeamIds` / `document-access.ts`（成员 ∪ 负责人、去重、软删过滤；build 通过，user/auth 43 项测试通过）
- [x] T3 文档读 ACL / 写归属 / 403 语义（列表 SQL 过滤、详情 403、作者或 admin 可写；publish/archive/save-draft/remove/submit-review 均带 actor，build 通过）
- [x] T4 Search 模块 / 全文回查 / ES ACL / IK 回退（消息只带 ID、消费侧回查 PG+Mongo 全文、title^3 summary^2 content、highlight、无插件回退 standard；ES 镜像已装 analysis-ik 并验证插件列表，build 通过）
- [x] T5 Graph 读接口 / Neo4j ACL / 三套可见性同步（`/graph/nodes|edges|search` 类级 search 权限；实体经可见文档 `EXISTS` 过滤、边两端都可见才返回；ES 文档 / kh_chunk / Neo4j 文档节点三处 `updateVisibility`，PATCH 已发布文档改 isPublic/teamId 即增量生效；build 通过）
- [x] T6 单元测试（232 条全绿，v9 基线 183 + 新增 49：document-access 纯函数矩阵、DocumentService 读 / 写 ACL 与可见性同步、review submit actor、user teamIds、team `listAccessibleTeamIds`、searchIndex 查询组装 / 可见性、orchestrator 全文回查、publisher 消息瘦身、graph 不可用降级）
- [x] T7 build / lint / test（build 通过；lint 仅剩 v8 前已有的 5 条 document.service warning；24 个测试文件 / 232 条全绿）
- [x] T8 E2E / 清理 / PROGRESS / 画布（Node ESM 脚本 138 项断言全通过：登录/权限矩阵 13、文档创建 1、文档列表+详情 4 账号 × 5 文档 = 44、写归属/审核归属 8、索引等待 2、搜索 ACL 21、图谱 ACL 21、可见性变更实时生效 13、权限实时生效 + v7–v9 回归 15；测试数据已清理，DB 回到 11 绑定 / 17 权限 / 2 团队 / 3 成员 / 3 活跃用户基线，Mongo / ES / Neo4j 对应数据归零；临时脚本与 3100 服务已清；画布更新 6 个 v10 文本并推送 v156 重拉验证；完成后更新顶部路线图与 v10 状态为已完成，推送 v160 重拉验证；commit d5204fa / tag learn-v10）

v10 规划要点：

- ACL 规则单一来源 `document-access.ts`，SQL / ES `bool.filter` / Neo4j
  `EXISTS` 三处翻译同一套判定；
- admin / reviewer 读侧 unrestricted（审核需要全量），写侧仍只允许
  admin 或作者；
- README 参考提交 `7744dad v10` 没有读 ACL；本版合并后端 v15 的
  `document-access.ts`，并把写归属校验提前到本版；
- Search 消息只带 `documentId`，消费侧从 PG + Mongo 拉全文，不再截断 1000 字；
- ES 镜像装 IK（`elasticsearch/Dockerfile`），代码检测插件，缺失时回退
  standard analyzer；
- `/graph/overview` 留给 v12，本版只做 `nodes / edges / search`。

**v9 已完成** ✅ — 任务卡：[docs/v9-rbac-team.md](docs/v9-rbac-team.md)（commit 70ae0ad · tag learn-v9）

目标：RBAC 权限点（菜单 / 按钮 / 接口）+ 角色绑权限 + 用户直接绑权限 +
团队树 / 成员；登录态携带合并后的 `permissions`，权限变更下一次请求生效。

- [x] T1 数据模型 / 常量 / 装饰器 / 守卫（三张权限表 + 两张团队表；17 权限 / 8 角色绑定 / 2 团队 / 3 成员种子；JwtAuthGuard → RolesGuard → PermissionsGuard，三守卫识别 @Public）
- [x] T2 权限管理接口（tree / page / list / children / CRUD；重复 code 409、父权限自己 400、有子权限 / 仍被绑定删除 400；未删除唯一部分索引支持软删后编码复用）
- [x] T3 角色 / 用户授权接口与登录态（先校验后删除，非法 ID 404 且不清旧绑定；permissionIds 用 new Set 去重；/auth/me 合并 直接 ∪ 角色 ∪ admin 常量，每请求重算，不落 JWT）
- [x] T4 团队模块（CRUD / tree / rootOnly / 成员增删幂等；匿名 GET /teams/tree 200，其余团队接口 admin-only）
- [x] T5 单元测试（183 条全绿：权限服务 17、团队服务 11、守卫与 auth 改造）
- [x] T6 build / lint / test（全绿；lint 仅剩 v8 之前已有的 5 条 document.service 告警）
- [x] T7 E2E（权限 / 授权 / 团队 / RBAC 矩阵 / v7+v8 回归；77 项断言全通过，admin 18 / reviewer 2 / user 6）
- [x] T8 清理 + PROGRESS + 画布（E2E 权限/团队数据已清，DB 回到 17 权限 / 2 团队基线；画布 v9 区块按 v7/v8 版式重建，121 个文本 0 溢出，推送 v141 后重拉 v142 验证 25 个 v9 元素；完成后更新顶部路线图与 v9 状态，推送 v147 重拉验证；commit 70ae0ad / tag learn-v9）

v9 规划要点：

- 三张权限表：`kh_permission` / `kh_role_permission` / `kh_user_permission`；
  两张团队表：`kh_team` / `kh_team_member`；17 条权限种子 + 2 个团队种子；
- 过滤器顺序：`JwtAuthGuard → RolesGuard → PermissionsGuard`；
  `@RequirePermission(...)` 方法级权限码，admin 由代码常量全量放行；
- 有效权限 = 直接权限 ∪ 角色权限 ∪ admin 增强，随 `AuthUser.permissions`
  每请求重算，不塞 JWT；
- 学习版两处差异：`RolesGuard` 也识别 `@Public()`（团队树匿名可读）；
  `permission_code` 用「未删除唯一」部分索引，软删后编码可复用；
- 管理接口仍保留类级 `@Roles(ADMIN)`，PermissionsGuard 本版为 v10 铺线；
- 已有 PG 数据卷需重放 `init.sql`（全部新增语句幂等）。

**v8 已完成** ✅ — 任务卡：[docs/v8-user-role-management.md](docs/v8-user-role-management.md)（commit 76fb896 · tag learn-v8）

目标：用户 / 角色管理 + 邮箱激活 + 邮箱验证码重置密码；首次引入 Redis 与 SMTP。

- [x] T1 依赖 / docker Redis / env / `email_verified` 列与实体 / RedisModule / MailerModule（依赖已装，Redis PONG，列已迁移，build 通过）
- [x] T2 用户 DTO/VO + UserService 扩展 + UserController（8 个 DTO/VO + 全量服务方法 + 路由顺序已保证，build 通过）
- [x] T3 RoleService / RoleController / UserModule 拆分（类级 ADMIN 守卫、关联用户删除保护、AuthModule 改为 import UserModule，build 通过）
- [x] T4 Email / EmailActivation / PasswordReset + Auth 接入（注册开关/激活/发送验证码 60s 冷却/重置/登出，build 通过）
- [x] T5 单元测试（user/role/email-activation/password-reset/auth 五组，150 条全绿）
- [x] T6 build / lint / test（全绿；lint 仅剩 v8 之前已有的 5 条 document.service 告警）
- [x] T7 E2E（RBAC / CRUD / 激活 / 重置 / v7 回归；116 项断言全通过，mock SMTP 捕获 token/验证码，ES 双索引就绪并随删除清理）
- [x] T8 清理 + PROGRESS + 画布（测试用户/回归文档/Redis/临时脚本已清，3100/2525 已释放，队列与索引归零；画布：v8 区块已按 v7 版式重建（标题 / 副标题 / 四段流程 + 三条箭头 / 规则栏 / 凭证框 / T1–T8 / E2E / 页脚），旧紧凑摘要卡删除，渲染 107 个文本 0 溢出，推送 v136 后重拉 v137 验证；commit 76fb896 / tag learn-v8）

v8 规划要点：

- 用户接口：本人 `me` / `me/stats` / `password/change`；管理端分页、
  CRUD、角色全量替换、管理员重置密码，全部 `@Roles(ROLE_ADMIN)`；
- 角色接口：`/roles/*` 全部 ADMIN；有关联用户的角色禁止删除；
- 邮箱验证：`REQUIRE_EMAIL_VERIFICATION=true` 时注册 → status=0 /
  email_verified=0 → 邮件 token（Redis 24h）→ 激活后才能登录；
- 密码重置：邮箱验证码（Redis 10min TTL + 60s 冷却），成功后删除验证码；
- 激活用双 key（token→user / user→token），重发作废旧 token；
- 一次性凭证不落库，Redis key 过期自动清理；
- 已有 PG 数据卷需手动 `ALTER TABLE kh_user ADD COLUMN email_verified ...`。

**v7 已完成** ✅ — 任务卡：[docs/v7-jwt-auth.md](docs/v7-jwt-auth.md)（commit 1c7565f · tag learn-v7）

目标：全站默认 JWT 登录 + `@Public()` 白名单 + `@Roles()` 角色守卫；
审核人身份改从 token 取，删除请求体里的 `reviewerId/reviewerName`。

- [x] T1 依赖 / env / 用户角色表与种子 / 实体 / AppModule
- [x] T2 UserService（登录校验 / 注册 / 角色查询）
- [x] T3 Auth 模块（双 token / JwtStrategy / 全局守卫 / 装饰器）
- [x] T4 文档接口接入 `@CurrentUser` 与 `@Roles`
- [x] T5 单元测试（新增 user / auth / 双守卫 4 个 spec，既有测试适配；15 文件 / 109 tests）
- [x] T6 build / lint / test（build 通过；lint 仅 5 条既有告警）
- [x] T7 E2E（登录 / 注册 / 刷新 / 401 / 403 / 审核全流程 / 免审模式 / 索引一致性 / v6 回归全部通过；ES / Neo4j / MQ 归零）
- [x] T8 清理 + PROGRESS + 画布（测试数据 / 临时脚本 / 测试进程已清理；commit 1c7565f / tag learn-v7）

v7 规划要点：

- 守卫顺序：`JwtAuthGuard`（APP_GUARD #1）→ `RolesGuard`（APP_GUARD #2）；
- 公开接口：`GET /`、`POST /auth/login`、`/auth/register`、`/auth/refresh`；
- 预置账号：admin / reviewer / user，密码均 `123456`；
- 新用户注册默认 `ROLE_USER`；
- 审核接口（tasks / pending-count / approve / reject）限
  `ROLE_REVIEWER | ROLE_ADMIN`；
- access token 2h、refresh token 7d；refresh 只接受 `type=refresh`；
- 已有 PG 数据卷需手动执行新增建表 SQL（`init.sql` 不会自动重跑）。

v7 E2E 验收（2026-12-11，全部通过）：

- §8.2–8.4 认证与权限：登录 / 注册 / refresh / 篡改 token / 错误密码 /
  不存在用户；user 调审核接口 403、reviewer/admin 200、无 token 401
  （JWT 先于 Roles）；access 2h、refresh 7d，refresh 只接受 `type=refresh`。
- §8.5 文档写入登录态：`POST /documents` / `PATCH` / 上传自动填充
  `authorId` / `createBy` / `updateBy`；body 显式传值优先。
- §8.6 审核全流程：发布 → status=3 → 待办 → approve → status=1 +
  `publishTime`；reject → status=0、空驳回意见 400；审核历史
  `reviewer_id` / `reviewer_name` 来自 JWT；body 传 reviewer 字段 → 400
  （forbidNonWhitelisted）。
- §8.7 v6 回归：`kh_document` / `kh_chunk` 发布后出现、删除后归零；
  RAG / Search / KG 日志与 MQ 消费确认；免审模式
  （`DOCUMENT_REQUIRE_APPROVAL=false`）publish 直接 status=1、不进待办、
  索引正常。
- §8.8 清理：测试文档 / 审核行 / `zhangsan` 用户及关联清理；ES 两索引
  count=0、Neo4j 测试节点 0、三队列 `0/0/0`；临时脚本删除；`.env` 未读写。
- 收尾：v7 代码已 `commit 1c7565f` + `tag learn-v7`；推送仍按用户决定暂缓。

**v6 已完成** ✅ — 任务卡：
[docs/v6-review-workflow.md](docs/v6-review-workflow.md)（commit 7df38c2 · tag learn-v6）

- [x] T1 数据模型与配置（审核表 / 实体 / AppModule / env 开关）
- [x] T2 审核服务 + DTO（submit / approve / reject / tasks / current / history）
- [x] T3 文档状态机重构（create / update / publish / archive / save-draft / remove）
- [x] T4 控制器与模块接线（路由顺序 / providers）
- [x] T5 单元测试（review service + document service，新增 31 条）
- [x] T6 build / lint / test（11 文件 / 81 tests；lint 仅 5 条既有告警）
- [x] T7 E2E（审核主流程 / 驳回 / 状态变更 / 免审 / 索引一致性 / 回归）
- [x] T8 清理 + PROGRESS + 画布（commit / tag 等用户确认「v6 完成了」后执行）

v6 规划要点：

- 状态机：`Draft(0) → PendingReview(3) → Published(1) → Archived(2)`；
  驳回回 `Draft`，已发布可 `save-draft` 回 `Draft`。
- 审核表：一次 submit 一行，`review_result` NULL=待审 / 1=通过 / 2=驳回；
  同一文档同时最多一条待审。
- 索引不变式：只有 `Published` 有 RAG/Search/KG；离开 `Published` 清索引，
  审核通过重建；需审模式下已发布改正文暂留旧索引，提审时清。
- 开关：`DOCUMENT_REQUIRE_APPROVAL=true`（默认）；只有字面量 `false` 关闭。
- 审核人身份暂由请求体传入，v7 JWT 接管。

v6 E2E 验收（2026-12-09，全部通过）：

- §8.3/§8.4 审核主流程：草稿 / 已发布提审 → 待审；通过 → 已发布并重建
  RAG/Search/KG；驳回 → 草稿且不建索引；重复提审、重复审核、待审直发、
  归档 / 重复归档、`save-draft` / 重复 `save-draft`、待审删除、审核行保留、
  残留待审行守卫均符合 400 预期（50 项断言）。
- §8.5 免审模式（`DOCUMENT_REQUIRE_APPROVAL=false`）：创建即发布、
  草稿发布、已发布改正文即时重建索引、归档 / 归档后重发、删除清理，
  全程无审核行、待办为 0（47 项断言）。
- §8.6 核心回归：CRUD / 软删 404；md / txt / 手写 PDF 上传、RustFS URL
  可读、正文解析正确；`kh_document` 快照、RAG 分块 embedding 1024 维、
  kNN top1 命中自身；KG `KnowledgeDocument`/`DocumentChunk`/
  `KnowledgeEntity`/`RELATED_TO` 计数正确；已发布删除后 ES / Neo4j
  归零；空正文可发布且 RAG 跳过（80 项断言通过，最终全局计数复核为 0）。
- 降级：`RABBITMQ_ENABLED=false` 下提审 / 通过仍 200、状态不回滚、
  索引不写；`NEO4J_ENABLED=false` 下通过 / 删除仍 200、KG 跳过、
  RAG/Search 正常（各 14 项断言）。
- §8.7 清理：v6 验收文档全部软删，`kh_document_review` 按测试
  `document_id` 清空；ES `kh_document` / `kh_chunk` 与 Neo4j 全部归零；
  三队列 `consumers=1 / messages=0 / unacked=0`；临时 E2E 脚本删除；
  `.env` 未读写。
- 收尾：v6 代码已 `commit 7df38c2` + `tag learn-v6`；推送仍按用户决定暂缓。

**v5 已完成** ✅ — 任务卡：
[docs/v5-kg-graph.md](docs/v5-kg-graph.md)（commit 7f9834c · tag learn-v5）

- [x] T1 依赖 + Neo4j 容器 + 配置（neo4j-driver 6.3.2 / zod 4.6.7；Neo4j healthy）
- [x] T2 抽取 Schema / mock / OpenAI 兼容
- [x] T3 GraphBuildService
- [x] T4 KG MQ 契约与拓扑
- [x] T5 Orchestrator / Module / DocumentService 注释
- [x] T6 单元测试（9 文件 / 50 tests）
- [x] T7 build / lint / test（lint 仅 5 条既有告警）
- [x] T8 E2E 验收与清理

v5 E2E 验收（全部通过，2026-12-07）：

- **静态**：`pnpm build` 通过；`pnpm lint` exit 0（仅 5 条既有
  `no-misused-spread` 告警）；`pnpm test` 9 文件 / 50 tests 全绿。
- **正常建图**：文档 A 发布后图谱恰有 1 个 `KnowledgeDocument`、1 个
  `DocumentChunk`、3 个 `KnowledgeEntity`（财务部 ORGANIZATION /
  差旅报销制度 POLICY / 员工 PERSON）；2 条 `RELATED_TO`，边属性
  `relation=RESPONSIBLE_FOR`（weight 0.9）、`RELATED_TO`（weight 0.8，
  未登记关系类型按设计归一）；文档节点 `teamId/status/isPublic/updatedAt`
  与 PG 元数据一致。
- **幂等 / 更新**：重复发布 A 后节点、chunk、实体、关系数量不变，
  `chunkId` 不变，`updatedAt` 变化证明重建确实执行；PATCH 标题后重新发布，
  同一文档节点 title 更新，无新增节点。
- **空正文**：B 先带标记发布，确认图存在；PATCH 正文为 `''` 后重新发布，
  B 的文档节点、chunk、MENTIONS 全部删除，仅被 B 提及的
  `临时项目组/临时流程` 被孤儿清理删除。注：RAG 对空正文沿用 v3/v4
  「跳过重建」语义，旧向量块在文档删除时清理；v5 图分支显式先删旧图。
- **共享实体**：A、C 都提及 `财务部`，图谱中只有 1 个节点、MENTIONS 来自
  2 个 chunk；删除 C 后 `财务部` 保留，`采购制度` 被孤儿清理；删除 A 后
  共享实体按预期清理。
- **删除清理**：DELETE A/B/C/R 后图谱文档节点、chunk、实体全部归零；
  ES `kh_chunk` / `kh_document` 按 ID 归零；重复删除 A 返回 404。
- **v1–v4 回归**：创建 / 列表 / 详情 / PATCH / 软删后 404；md 上传 201、
  RustFS URL 可用、正文解析正确；`kh_chunk` 写入且 embedding 1024 维，
  kNN 自检索 top1 命中自身；`kh_document` 唯一 token 命中且 `_id` 正确。
- **降级**：`NEO4J_ENABLED=false` 启动 warn「已禁用」，发布/删除 200，
  RAG/Search 正常写入，图 0，日志「跳过 KG 构建」；Neo4j 未启动时应用
  正常启动并 warn「Neo4j 不可用」，发布/删除 200，RAG/Search 不受阻；
  运行中停 Neo4j 后发布/删除 200，KG 构建与删除仅记 ERROR，消费者不中断；
  `RABBITMQ_ENABLED=false` 启动 warn，发布/删除 200，三条管道均跳过投递，
  ES/Neo4j 无数据；`KG_EXTRACTION_PROVIDER=openai` 且无 Key 时启动
  fail-fast 并明确提示缺 Key。
- **恢复与队列**：Neo4j 重启后 healthy，应用重新连接成功；三个队列
  `kh.rag.reindex.queue` / `kh.search.index.queue` / `kh.kg.graph.queue`
  均为 `consumers=1`、`messages=0`、`unacked=0`。
- **清理**：验收文档全部软删；`kh_chunk` / `kh_document` 总计数 0；
  Neo4j 总节点数 0；临时脚本 `.v5-e2e.mjs` / `.v5-degrade-check.mjs`
  已删除。
- 运行环境：应用以 `PORT=3100` 启动，`KG_EXTRACTION_PROVIDER=mock`；
  PG/Mongo/RabbitMQ/ES/RustFS/Neo4j 均正常。
- 收尾：v5 代码已 `commit 7f9834c` + `tag learn-v5`；推送仍按用户决定暂缓。

**v4 已完成** ✅ — 任务卡：
[docs/v4-es-fulltext.md](docs/v4-es-fulltext.md)（commit d236653 · tag learn-v4）

v4 实现（2026-12-06）：

- **T1/T2 索引与消息契约**：新增 `kh_document` 文档级全文索引（`_id =
  document.id`，一条文档一条记录）；新增 Search 交换机 / 队列 / 两个
  routing key；RAG 交换机补绑 `rag.reindex.delete`。消息类型扩展为 RAG
  `DELETE_BY_DOC_IDS` 与 Search `INDEX` / `DELETE`。
- **T3 SearchIndexService**：`title/summary/content` 使用 standard 分词，
  元数据按 keyword/integer/date 建 mapping；快照正文截断 1000 字；
  写入 / 删除 `refresh:true`，删除 404 视为成功；ES 初始化失败只 warn。
- **T4 编排**：`handleRagReindex` 增加 RAG 删除分支；新增
  `handleSearchIndex(type, documentId, document)`，缺 ID / 缺快照只告警。
- **T5 发布 / 删除接线**：发布并行投递 RAG 重建 + Search INDEX；删除并行
  投递 RAG DELETE + Search DELETE。MQ/ES 失败均只记日志，不回滚主数据。
- **T6/T7 文档服务与单测**：DocumentService 发布 / 软删调用双管道；
  新增 Publisher 4 条、Orchestrator Search 5 条测试。

v4 E2E 验收（全部通过）：

- 静态：`pnpm build` 通过；`pnpm lint` exit 0（仅 5 条既有
  `no-misused-spread` 告警）；`pnpm test` 6 文件 / 30 tests 全绿。
- 正常链路：两篇 > 1000 字文档发布 200 / `status=1`；`kh_document`
  每篇恰好 1 条，`_id` = 雪花 ID，`content` 恰好 1000 字，`indexedAt`
  ISO；`kh_chunk` 每篇 4 块。mapping 字段类型与设计一致。
- 检索隔离：`xylophone9527` 只命中 A，`zebra1738` 只命中 B；
  `match_phrase` 中文标题各自命中对应文档。
- 幂等 / 更新：重复发布后 `kh_document` 仍 1 条、`_id` 不变、版本递增；
  修改标题后重新发布，同一条记录被覆盖，无第二条记录。
- 删除清理：删除 B 后 1 秒内 `kh_document` / `kh_chunk` 均归零，A 不受
  影响；token B 搜索为空；重复删除返回 404。
- 空正文：正文置空后发布 200；`kh_document` 1 条且 `content=null`，
  `kh_chunk` 0 条（Search 仍是文档级快照，RAG 跳过空正文）。
- 降级：`RABBITMQ_ENABLED=false` 与 `ELASTICSEARCH_ENABLED=false` 下应用
  均正常启动、发布/删除 200、两个索引均不新增；停 ES 后启动应用仍成功
  （两个 IndexService 各 warn）；ES 宕机时删除 200，日志记录两个索引删除
  失败，消费者不中断。
- v1/v2/v3 回归：创建/列表/详情/PATCH/软删 404；md/txt/pdf 上传 201 且
  RustFS URL 200；`kh_chunk` 写入与 kNN 自检索 top1 命中自身；v3 清理正常。
- 清理：v4 验收文档已软删；两个索引测试记录已清零（`_count=0`）；
  两个队列均为 `consumers=1` / `messages=0` / 无 unacked。
- 临时文件 `.v4-e2e.json` 已删除；v4 代码已 commit d236653 + tag learn-v4。

以下为 v3 历史记录。v3 已完成 ✅ — 任务卡：
[docs/v3-mq-rag.md](docs/v3-mq-rag.md)

T1 基础设施（已由我完成）：

- 依赖：`@elastic/elasticsearch@8.19.2`、`amqp-connection-manager@5.0.1`、
  `amqplib@2.4.0`、`@types/amqplib@0.10.8`
- `docker-compose.yml` 新增 `rabbitmq:3.13-management`、`elasticsearch:8.17.0`
  （无 IK、无 Kibana，v4 再上全文检索）
- `.env` / `.env.example` 新增 RABBITMQ、RAG 分块、Embedding、ES 配置；
  修正 `RUSTFS_PUBLIC_READ=falsse` 拼写
- RabbitMQ 与 ES 8.17.0 均已启动且 healthy（ES 集群 green、版本已验证）
- Docker Hub 直连超时；ES 镜像经 `docker.1panel.live` 逐层下载、sha256 校验后
  `docker load` 成功（大层反复 `unexpected EOF`，未用官方 pull）

T2 MQ 基础层（已完成 2026-12-06）：

- `src/mq/mq.constants.ts`、`src/mq/messages/pipeline.messages.ts`、
  `src/mq/rabbitmq.service.ts`、`src/mq/mq.module.ts`（`@Global()`），
  并在 `AppModule` 挂载 `MqModule`
- 连接、ConfirmChannel、拓扑声明、publish（persistent/失败返回 false）、
  registerHandler、ack/nack、onModuleDestroy 均已实现；日志隐藏 AMQP 密码
- `pnpm build` / `pnpm lint` / `pnpm test`（9 tests）通过
- 启动自测：应用正常监听，日志出现连接 / 拓扑 / channel 就绪；
  RabbitMQ 中 exchange（topic/durable）、queue（durable）、binding（rk
  `rag.reindex.by_ids`）正确；T2 阶段 consumers=0 符合预期

T3–T7 实现（已完成 2026-12-06）：

- **T3 分块**：`src/pipeline/chunking.service.ts` + 6 条单测。按 Markdown 标题
  分节、空行分段贪心装箱、超长硬切、相邻块尾部 overlap；`chunkId =
  sha256(documentId:chunkIndex)` 稳定可覆盖。配置 `RAG_CHUNK_SIZE=1024`、
  `RAG_CHUNK_OVERLAP=128`，标题前缀不计入块长度。
- **T4 Embedding**：`src/pipeline/embedding.service.ts` + 6 条单测。默认
  `mock`（token sha256 → 定维向量 + L2 归一化），可选 `openai` 兼容
  `/embeddings`；批量、维度校验、429/5xx 重试一次。
- **T5 向量索引**：`src/pipeline/vector-index.service.ts`。`kh_chunk` mapping
  `dense_vector(dims=1024, cosine)`；bulk 检查 `response.errors`；按
  `document_id` 的 deleteByQuery 先删后写；ES 初始化失败只 warn，不阻止启动。
- **T6 编排**：`src/pipeline/pipeline.orchestrator.ts`。加载 PG 元数据 + Mongo
  正文 → 空正文跳过 → 删旧块 → 分块 → 嵌入 → bulk 写入；每篇文档独立
  try/catch，一篇失败不中断同批。
- **T7 接线**：`document-pipeline.publisher.ts` / `.consumer.ts`、
  `PipelineModule`、`MqModule`（`@Global`）接线；`PUT /documents/:id/publish`
  只允许 Draft/Published，发布先落库再投递，MQ 失败不回滚，重新发布可重建。

T8 端到端验收（全部通过）：

- 静态：`pnpm build` 通过；`pnpm lint` exit 0（仅既有
  `no-misused-spread` 风格告警）；`pnpm test` 4 文件 / 21 tests 全绿。
- 正常链路：5732 字、6 个 `##` 标题的文档发布返回 200、`status=1`、
  `publishTime` 非空；消费后 `kh_chunk` 得到 7 块，`chunk_index` 0–6 连续，
  `total_chunks=7`，每条 embedding 长度 1024，`document_id` 为字符串，
  块内容以对应标题开头；mapping `dims=1024`、`similarity=cosine`。
- 幂等：重复 publish 后仍为 7 块，chunk `_id` 与首次完全一致，无重复。
- kNN：取首块向量自检索，top hit 即同一文档 chunk 0（int8_hnsw 量化，
  cosine 分数 0.9603），前 3 条均来自该文档。
- 降级：`RABBITMQ_ENABLED=false` 启动正常，发布 200/status=1，日志
  「跳过发消息（MQ 不可用）」，无新增块；`ELASTICSEARCH_ENABLED=false`
  启动正常，发布 200，日志「ES 不可用，跳过删除旧块 / 跳过向量索引写入」，
  无新块；停 ES 容器后启动应用仍成功（warn 后继续）；正文为空时发布 200，
  consumer warn「文档正文为空，跳过索引」，0 块、无异常堆积。空白串 POST
  与字面空串（POST 创建后 PATCH 置空）两条路径均已验证。注：POST
  `content:''` 会被 Mongoose `required` 拒绝（与 v20 参考实现一致），
  故字面空串经 PATCH 验证。
- v1/v2 回归：列表、详情、PATCH、上传 md 解析（RustFS 文件 URL 返回）、
  软删除及删除后 404 全部通过。
- 清理：验收文档已软删；按 `document_id` 删除 ES 块后 `_count=0`；
  RabbitMQ 队列 `consumers=1`（消费者正常在线），无积压。
- 运行环境：应用以 `PORT=3100` 启动，PG/Mongo/RabbitMQ/ES/RustFS 均正常。

v3 回顾（2026-12-06）：`commit d796d43` + `tag learn-v3`。
T1–T8 全部实现并通过验收，未 push 远端。

v4 已完成（2026-12-07）：`commit d236653` + `tag learn-v4`；T1–T8 全部实现
并通过 E2E 验收。推送仍按用户决定暂缓。

**v11 混合检索 + RRF + rerank + 非流式问答** 已完成并通过 E2E 验收（2026-12-16）：
`commit 8ac008e` + `tag learn-v11`；推送仍按用户决定暂缓。任务卡：
[docs/v11-hybrid-retrieval-qa.md](docs/v11-hybrid-retrieval-qa.md)。

**v10 读取/搜索/图谱接口 + ACL** 已完成并通过 E2E 验收（2026-12-16）：
`commit d5204fa` + `tag learn-v10`；推送仍按用户决定暂缓。任务卡：
[docs/v10-read-search-acl.md](docs/v10-read-search-acl.md)。

**v9 RBAC 权限 + 团队** 已完成并通过 E2E 验收（2026-12-14）：
`commit 70ae0ad` + `tag learn-v9`；推送仍按用户决定暂缓。任务卡：
[docs/v9-rbac-team.md](docs/v9-rbac-team.md)。

**v8 用户/角色管理 + 邮箱激活 + 重置密码** 已完成并通过 E2E 验收（2026-12-13）：
`commit 76fb896` + `tag learn-v8`；推送仍按用户决定暂缓。任务卡：
[docs/v8-user-role-management.md](docs/v8-user-role-management.md)。

**v7 JWT 认证 + 角色守卫** 已完成并通过 E2E 验收（2026-12-11）：
`commit 1c7565f` + `tag learn-v7`；推送仍按用户决定暂缓。任务卡：
[docs/v7-jwt-auth.md](docs/v7-jwt-auth.md)。

**v6 审核/发布状态机** 已完成并通过 E2E 验收（2026-12-09）：
`commit 7df38c2` + `tag learn-v6`；推送仍按用户决定暂缓。任务卡：
[docs/v6-review-workflow.md](docs/v6-review-workflow.md)。

v2 回顾（2026-11-22）：`commit 8cd8971` + `tag learn-v2`。
6 格式 + 图片 PDF 全部 201；错误场景 400/413 全符合；RustFS 匿名读 200；
PG/Mongo 一一对应；v1 回归通过；build/lint/test 通过（9 tests）。
未 push 远端。

v1 回顾：`commit cd677ce` + `tag learn-v1`，五接口验收 23/23 通过。
未提交的临时文件：`README copy.md`、`t7-check.mjs`（故意排除）。

卡住时把你已经尝试的命令、完整报错、相关文件路径发我。
