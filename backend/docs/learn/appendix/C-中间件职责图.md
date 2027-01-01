# 附录 C · 中间件职责图

> 七个本地中间件 + 两个外部服务，各自存什么、谁在读写、去掉会怎样、怎么查看。
> 配套：各中间件的首次登场章节见 README 路线表；端口与 `docker-compose.yml` 对齐。

---

## 1. 一张图看懂：写路径 vs 读路径

```mermaid
flowchart TB
  subgraph WRITE["✍️ 写路径（上传/发布文档时）"]
    direction TB
    W1["POST /documents/upload/parse"] --> W2["RustFS 存原文件 + 图片"]
    W1 --> W3["MongoDB 存 Markdown 正文"]
    W1 --> W4["PostgreSQL 存文档元数据/状态/审核"]
    W4 --> W5["RabbitMQ 发布 rag.reindex.by_ids"]
    W5 --> W6["Consumer 消费"]
    W6 --> W7["Elasticsearch kh_chunk 向量 + kh_document 全文"]
    W6 --> W8["Neo4j 文档/块/实体/关系"]
    W7 --> W9["PostgreSQL 回写索引状态/计数"]
  end

  subgraph READ["📖 读路径（提问/搜索时）"]
    direction TB
    R1["用户提问 / 搜索"] --> R2["JWT + 权限码 + ACL scope"]
    R2 --> R3["Redis 短期记忆热窗口"]
    R3 --> R4["Elasticsearch 向量 kNN + BM25"]
    R4 --> R5["Neo4j 图谱检索"]
    R5 --> R6["RRF → Rerank → Prompt"]
    R6 --> R7["大模型生成回答"]
    R7 --> R8["PostgreSQL 会话/消息落库"]
    R7 --> R9["Langfuse Trace（可选）"]
  end

  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef mq fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  class W2,W3,W4,W7,W8,R3,R4,R5,R8 store
  class W1,W5,W6,W9,R2,R6,R7 proc
  class R1 input
  class W5 mq
  class R9 out
```

> 🎓 **知识点 · "中间件"到底中间了什么？**
>
> 中间件 = 业务代码和应用之间的**通用能力**：存储、搜索、消息、缓存、图计算。NestJS 业务代码不关心它们怎么实现，只通过 SDK/驱动调用。前端类比：你调 `localStorage`、`IndexedDB`、`fetch`，不需要自己写浏览器存储引擎——后端同理，只是这些"引擎"跑在 Docker 容器里。

---

## 2. 七个本地中间件

### 2.1 PostgreSQL（元数据与关系的主库）

| 项 | 内容 |
|---|---|
| 端口 | `5432`（容器 `knowledge_hub_postgres`），pgAdmin `8088` |
| 存什么 | `kh_document` 元数据与状态、`kh_document_review` 审核流水、用户/角色/权限/团队、会话与消息、分类/评论/点赞/收藏/分享/版本/通知 |
| 谁读写 | `document`、`auth`、`user`、`team`、`ai`（会话）、`notification` 等模块（TypeORM） |
| 首次登场 | 第 01 章 |
| 去掉会怎样 | 系统无法启动：几乎所有业务实体都依赖它 |
| 常用命令 | `docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub`；GUI：`http://localhost:8088` |

> ⚠️ `init-scripts/postgresql/init.sql` 只在数据卷**首次初始化**时执行；老数据卷新增表要手工执行 DDL（第 06/07/09/13/21 章都提醒过）。

### 2.2 MongoDB（文档正文）

| 项 | 内容 |
|---|---|
| 端口 | `27017`（容器 `knowledge_hub_mongodb`），mongo-express `8081` |
| 存什么 | `document_content` 集合：每篇文档的 Markdown 正文（`contentId` 与 PG 关联） |
| 谁读写 | `document` 模块（Mongoose）；`ai` 模块在需要正文时经 DocumentService 读取 |
| 首次登场 | 第 01 章 |
| 去掉会怎样 | 正文读写失败；文档元数据还在但内容为空 |
| 常用命令 | `docker exec -it knowledge_hub_mongodb mongosh -u mongo_user -p mongo_pass123 --authenticationDatabase admin knowledge_hub`；GUI：`http://localhost:8081` |

### 2.3 Elasticsearch（向量 + 全文检索）

| 项 | 内容 |
|---|---|
| 端口 | `9200`（容器 `knowledge_hub_elasticsearch`），Kibana `5601` |
| 存什么 | `kh_chunk`：分块 + `dense_vector`（维度由 `EMBEDDING_DIMENSION` 决定）+ 元数据；`kh_document`：整篇全文（BM25） |
| 谁读写 | `pipeline/vector-index`、`pipeline/search-index`、`search`、`ai/hybrid-retrieval` |
| 首次登场 | 第 03 章（向量）；第 04 章（关键词）；第 10 章（查询接口）；第 15 章（ACL filter） |
| 去掉会怎样 | 混合检索无结果；RAG 退化为"无依据回答"（或直接报错，取决于降级开关） |
| 常用命令 | `curl -s http://localhost:9200/kh_chunk/_count`；Kibana Dev Tools：`http://localhost:5601` |

> ⚠️ 索引维度写死在 mapping 里。换 embedding 模型后必须先删除旧索引再重建（第 03 章、附录 A §3）。

### 2.4 RabbitMQ（异步流水线）

| 项 | 内容 |
|---|---|
| 端口 | `5672` AMQP，管理台 `15672`（`guest` / `guest`） |
| 存什么 | 消息队列：`rag.reindex.exchange` + `kh.rag.reindex.queue`、`search.index.exchange` + `kh.search.index.queue`，以及 KG 相关消息 |
| 谁读写 | `mq` 模块（publisher/consumer）；`document` 发布/下架时投递；`pipeline` 消费 |
| 首次登场 | 第 03 章；第 04 章加关键词通道；第 05 章加 KG 通道 |
| 去掉会怎样 | 上传/发布变慢但能成功（发布接口只投消息），索引不会更新——"文档在库里但搜不到" |
| 常用命令 | 管理台 `http://localhost:15672` 看队列深度与消费速率 |

### 2.5 Neo4j（知识图谱）

| 项 | 内容 |
|---|---|
| 端口 | `7687` Bolt（代码连接），Browser `7474`（`neo4j` / `12345678`） |
| 存什么 | `(KnowledgeDocument)-[:HAS_CHUNK]->(DocumentChunk)-[:MENTIONS]->(KnowledgeEntity)`，实体间 `[:RELATED_TO {relation}]` |
| 谁读写 | `pipeline/graph-build`（抽取写入/查询）、`graph`（查询接口）、`ai`（Agent 图谱工具） |
| 首次登场 | 第 05 章；第 12 章全景查询；第 18 章图谱对话检索 |
| 去掉会怎样 | 图谱检索为空；Agent 的图谱工具返回空结果，主问答仍可走 ES |
| 常用命令 | Browser `http://localhost:7474`；`MATCH (n) RETURN count(n)` |

### 2.6 Redis（缓存与短期记忆）

| 项 | 内容 |
|---|---|
| 端口 | `6379`（容器 `knowledge_hub_redis`），RedisInsight `5540` |
| 存什么 | 邮箱激活 token、密码重置验证码（TTL 自动过期）、对话短期记忆热窗口（`CHAT_SHORT_MEMORY_*`） |
| 谁读写 | `auth`（激活/重置）、`ai/chat-short-memory` |
| 首次登场 | 第 08 章；第 16 章用于短期记忆 |
| 去掉会怎样 | 验证码/激活失败；短期记忆每次回源 PG，回答仍可用但变慢 |
| 常用命令 | `docker exec -it knowledge_hub_redis redis-cli KEYS 'kh:*'`；`TTL <key>` |

### 2.7 RustFS（S3 兼容对象存储）

| 项 | 内容 |
|---|---|
| 端口 | `9000` S3 API，控制台 `9001`（`rustfsadmin` / `rustfsadmin`） |
| 存什么 | 上传的原始文件（PDF/Office/图片等）、MinerU 解析出的图片；文档正文不在这里（正文在 MongoDB） |
| 谁读写 | `storage/rustfs.service`、`document/parser`（MinerU 图片回填） |
| 首次登场 | 第 02 章；第 20 章 MinerU 产物回填 |
| 去掉会怎样 | 上传接口在存原文件时失败或跳过（取决于开关）；文档仍可能落库但无原文件 |
| 常用命令 | 控制台 `http://localhost:9001`；或 `curl` 走 S3 API |

---

## 3. 两个外部服务（可选）

### 3.1 Langfuse（可观测，第 19 章）

- 不是本地容器：通过 `LANGFUSE_PUBLIC_KEY / SECRET_KEY / BASE_URL` 上报 trace 与 experiment 结果；
- 不配 Key 时不上报，`pnpm eval:rag` 只打终端报告——**主流程不受影响**；
- 用途：看一次问答的检索轨迹、每步耗时、评测分数。

### 3.2 MinerU（云端解析，第 20 章）

- 通过 `MINERU_API_TOKEN` 调用 `https://mineru.net` 的解析 API；
- 不是中间件，是"外部计算服务"：PDF/图片/Office 上传后交给它转 Markdown；
- 不配 Token 时这些格式无法走 MinerU 分支，txt/md 仍本地解析（以第 20 章代码为准）。

---

## 4. 一页速查

| 中间件 | 端口 | 一句话职责 | 首次出现 |
|---|---|---|---|
| PostgreSQL | 5432 / 8088 | 元数据、权限、会话、互动 | 第 01 章 |
| MongoDB | 27017 / 8081 | 文档正文 | 第 01 章 |
| RustFS | 9000 / 9001 | 原始文件与图片 | 第 02 章 |
| RabbitMQ | 5672 / 15672 | 异步索引任务 | 第 03 章 |
| Elasticsearch | 9200 / 5601 | 向量 + 全文检索 | 第 03 章 |
| Neo4j | 7687 / 7474 | 知识图谱 | 第 05 章 |
| Redis | 6379 / 5540 | 验证码、短期记忆 | 第 08 章 |

---

## 5. 练习

1. 停掉 Elasticsearch（`docker compose stop elasticsearch`），再调用 `/ai/chat`，观察系统是报错还是降级；恢复后重新发布一篇文档，确认索引回来。
2. 在 RabbitMQ 管理台暂停 `kh.rag.reindex.queue` 的消费，上传一篇文档，观察接口返回与队列堆积；恢复消费后看 ES 是否补上。
3. 不看本附录，画出"一篇文档从上传到可被 Agent 检索"经过的每一个中间件，再对照第 1 节的双路径图。
