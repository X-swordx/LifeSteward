# 进度看板

状态：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已验收

## 阶段 A · 数据进得来

- [x] v1 NestJS 骨架 + 文档 CRUD + PG/Mongo + 雪花 ID（commit cd677ce · tag learn-v1）
- [x] v2 文件上传/解析 + RustFS（commit 8cd8971 · tag learn-v2）
- [x] v3 RabbitMQ + 分块 + Embedding + ES 向量（commit d796d43 · tag learn-v3）
- [ ] v4 ES 文档全文索引
- [ ] v5 LLM 抽取 + Neo4j 图谱
- [ ] v6 审核/发布状态机

## 阶段 B · 权限管得住

- [ ] v7 JWT + 角色守卫
- [ ] v8 用户/角色管理 + 邮件 + Redis
- [ ] v9 RBAC 权限 + 团队
- [ ] v10 读取/搜索/图谱接口 + ACL

## 阶段 C · RAG 与对话

- [ ] v11 混合检索 + RRF + rerank + 非流式问答
- [ ] v12 图谱查询/建图改进
- [ ] v13 会话与消息落库
- [ ] v14 SSE 流式 + 联网搜索

## 阶段 D · Agent 与记忆

- [ ] v15 全链路 ACL
- [ ] v16 短期/长期记忆 + 查询改写
- [ ] v17 Agentic RAG 工具循环
- [ ] v18 图谱与检索调优

## 阶段 E · 上线能力

- [ ] v19 金标评测 + Langfuse
- [ ] v20 MinerU 精准解析
- [ ] v21 分类/评论/点赞/收藏/分享/版本/通知

---

## 当前任务

**v3 已完成** ✅ — 任务卡：[docs/v3-mq-rag.md](docs/v3-mq-rag.md)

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

下一版 **v4 ES 文档全文索引** 待开始（任务卡待写）。

v2 回顾（2026-11-22）：`commit 8cd8971` + `tag learn-v2`。
6 格式 + 图片 PDF 全部 201；错误场景 400/413 全符合；RustFS 匿名读 200；
PG/Mongo 一一对应；v1 回归通过；build/lint/test 通过（9 tests）。
未 push 远端。

v1 回顾：`commit cd677ce` + `tag learn-v1`，五接口验收 23/23 通过。
未提交的临时文件：`README copy.md`、`t7-check.mjs`（故意排除）。

卡住时把你已经尝试的命令、完整报错、相关文件路径发我。
