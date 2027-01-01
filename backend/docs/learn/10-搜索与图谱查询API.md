# 第 10 章 · 搜索与图谱查询 API

> 对应分支：**v10**（commit `7744dad`，上一章 `64dedb2`）
> 预计学时：2 小时
> 前置：[第 09 章](09-细粒度权限与团队.md)
> 学完你能：发布一篇文档后，用 `POST /search` 在 Elasticsearch 里做中文关键词检索（BM25 打分、分页、高亮）；用 `GET /graph/search`、`GET /graph/nodes`、`GET /graph/edges` 从 Neo4j 读出实体、关系与文档节点；说清"接口权限"和"数据权限"的边界，知道真正的文档级 ACL 留到第 15 章。

---

## 1. 本章地图

第 03～05 章我们一直在**写索引**：发布文档 → MQ → 分块向量写 `kh_chunk`、整篇全文写 `kh_document`、实体关系写 Neo4j。但写进去的东西一直没人读——除了你在 Kibana/Neo4j Browser 里手敲查询。

本章补上**读取端**：两个新模块，四个新接口。

```
src/
├── search/                                  # 【新】搜索接口模块
│   ├── dto/search.dto.ts                    # 【新】SearchDocumentsDto
│   ├── search.controller.ts                 # 【新】POST /search
│   └── search.module.ts                     # 【新】导入 PipelineModule
├── graph/                                   # 【新】图谱查询接口模块
│   ├── dto/graph-query.dto.ts               # 【新】GraphQueryDto / GraphSearchDto
│   ├── graph.controller.ts                  # 【新】3 个 GET 接口
│   └── graph.module.ts                      # 【新】导入 PipelineModule
├── pipeline/
│   ├── search-index.service.ts              # 改：+169 行，新增 searchDocuments + IK mapping 自愈
│   ├── graph-build.service.ts               # 改：+140 行，新增 listNodes / listEdges / searchGraph
│   ├── pipeline.orchestrator.ts             # 改：Search 消息改为按 ID 回查 PG + Mongo
│   └── pipeline.module.ts                   # 改：导出 EmbeddingService
├── mq/
│   ├── document-pipeline.publisher.ts       # 改：瘦身 53 行，Search 消息只带 documentId
│   ├── document-pipeline.consumer.ts        # 改：handleSearchIndex 少传一个参数
│   └── messages/pipeline.messages.ts        # 改：SearchIndexMessage 删掉 document 快照
├── document/
│   ├── document.controller.ts               # 改：所有接口加 @RequirePermission + 取当前用户
│   ├── document.service.ts                  # 改：actor 必填，作者/更新人只从登录态来
│   ├── document-review.service.ts           # 改：submitForReview 记录操作人；不再读 Mongo
│   └── dto/                                 # 改：删掉 authorId / createBy / updateBy
├── common/constants/permissions.ts          # 改：+PermissionCode.search
└── app.module.ts                            # 改：注册 SearchModule / GraphModule
init-scripts/postgresql/init.sql             # 改：补 3 条角色-权限种子
.env.example                                 # 改：KG_LLM_TIMEOUT_MS 60s → 120s
```

本章结束后，读取类接口长这样：

| 方法 | 路径 | 参数 | 权限 |
|---|---|---|---|
| `POST` | `/search` | body：`keyword`（必填）、`page`、`pageSize`、`categoryId`、`authorId` | 登录 + 权限码 `search` |
| `GET` | `/graph/search` | query：`keyword`（必填）、`limit`（1～200，默认 50） | 登录（无权限码） |
| `GET` | `/graph/nodes` | query：`type`、`limit`（1～1000，默认 200，服务端再封顶 500） | 登录（无权限码） |
| `GET` | `/graph/edges` | query：`limit`（1～1000，默认 500） | 登录（无权限码） |

> ⚠️ 本章的"权限"只到**接口级**：能不能调这个接口。至于"这次搜索/这张图里，哪些文档你有权看"，本章**完全不处理**——搜索会把所有已发布文档都返回给任何有 `search` 权限的人。真正的文档级 ACL 要在第 15 章同时改 ES 查询与 Cypher 路径。本章先把"读得出来"做扎实。

另外本章顺手做了一次**权限收口**：把 `authorId`、`createBy`、`updateBy` 从请求 DTO 里彻底删掉，作者和操作人只从 JWT 登录态写。客户端再也不能自称作者。

---

## 2. 概念课

### 2.1 写路径与读路径：两条互相对称的管道

第 04/05 章建立的是**写路径**；本章新增的是**读路径**。两条路径共用同一批存储，但方向相反：

```mermaid
flowchart LR
  subgraph W["✍️ 写入路径（第 04/05 章已存在）"]
    direction TB
    P["文档发布 / 审核通过"] --> MQ["🟡 RabbitMQ"]
    MQ --> O["PipelineOrchestrator"]
    O --> SI["SearchIndexService"]
    O --> GB["GraphBuildService"]
    SI --> ES[("🔵 Elasticsearch<br/>kh_document")]
    GB --> NEO[("🟣 Neo4j<br/>KnowledgeDocument / Chunk / Entity")]
  end

  subgraph R["🔎 读取路径（本章新增）"]
    direction TB
    UI["🖥️ 前端搜索框 / 图谱页"] --> SC["SearchController<br/>POST /search"]
    UI --> GC["GraphController<br/>GET /graph/*"]
    SC --> SI2["SearchIndexService<br/>searchDocuments()"]
    GC --> GB2["GraphBuildService<br/>searchGraph / listNodes / listEdges"]
    SI2 --> ES
    GB2 --> NEO
  end

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef mq fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  class P,UI,SC,GC input
  class O,SI,GB,SI2,GB2 proc
  class ES,NEO store
  class MQ mq
```

注意一个关键事实：**读路径没有新建任何"查询服务"**。`searchDocuments()` 加在原来的 `SearchIndexService` 里，图查询加在原来的 `GraphBuildService` 里。为什么这样设计，3.1 节会专门讲。

### 2.2 🎓 **知识点 · `match` 与 `term`：一个分词，一个精确**

ES 查询 DSL 里最容易混的一对：

| | `match` / `multi_match` | `term` |
|---|---|---|
| 是否分词 | 会。查询词先过 analyzer，再逐个词条去倒排索引找 | 不会。把整个值当成一个词条精确匹配 |
| 适合字段 | `text`（标题、摘要、正文） | `keyword`（ID、标签、状态枚举） |
| 打分 | 参与 BM25 打分 | 通常放在 `filter` 里，只筛不算分 |
| 前端类比 | `String.includes` + 拼音/分词搜索 | `===` 严格相等 |

本章的查询长这样：

```json
{
  "bool": {
    "must": [
      { "multi_match": {
          "query": "灰度发布",
          "fields": ["title^3", "summary^2", "content"],
          "analyzer": "ik_smart"
      }}
    ],
    "filter": [
      { "term": { "categoryId": "1859..." } }
    ]
  }
}
```

- `multi_match` 负责"相关性"：标题、摘要、正文任意一个命中都算，`^3`/`^2` 是权重；
- `filter` 负责"硬条件"：分类必须是这个 ID、作者必须是这个人。**filter 不参与打分，还能被 ES 缓存**，比把条件塞进 `must` 更快；
- `bool.must` 里的每个子句都要满足，`bool.filter` 同样要满足，但不算分。二者组合就是"既相关、又符合筛选"。

### 2.3 🎓 **知识点 · BM25 与 boost：为什么标题命中排在前面**

**BM25** 是 ES 对 `text` 字段的默认相关性算法。直觉上三件事决定得分：

1. 查询词在文档里出现得越多，分越高（但有饱和，不会无限涨）；
2. 查询词在整个索引里越稀有，分越高（`的`、`是` 这种词贡献极低）；
3. 文档越短，同样的命中越"集中"，分越高。

`fields: ['title^3', 'summary^2', 'content']` 里的 `^3` 是**字段权重（boost）**：标题里出现"灰度发布"比正文里出现"值钱"三倍。因为标题是作者对全文的浓缩，命中标题通常意味着文档主题就是这个。

> 前端类比：你在搜索框输入"发布"，列表里标题叫《生产发布 SOP》的文档应该排在正文某处提了一句"发布"的文档前面。`boost` 就是把这个产品直觉写成数字。

### 2.4 🎓 **知识点 · Cypher：用"画图"的方式查询**

关系型数据库用 SQL 查"表和行"；Neo4j 用 **Cypher** 查"节点和关系"。Cypher 的语法像在纸上画图：

```cypher
// 找所有实体，名字/描述里包含关键词
MATCH (e:KnowledgeEntity)
WHERE toLower(coalesce(e.name, '')) CONTAINS toLower($kw)
RETURN e.name AS name, e.type AS type
LIMIT $limit
```

几个和 SQL 的对应关系：

| Cypher | SQL 里的近似物 | 说明 |
|---|---|---|
| `MATCH (e:KnowledgeEntity)` | `FROM knowledge_entity e` | 圆括号是节点，冒号后是标签（类似表名） |
| `-[r:RELATED_TO]->` | `JOIN relation r ON ...` | 方括号是关系，箭头是方向 |
| `WHERE ... CONTAINS ...` | `WHERE ... LIKE '%...%'` | 字符串包含 |
| `RETURN e.name AS name` | `SELECT e.name AS name` | 返回列 |
| `LIMIT $limit` | `LIMIT ?` | 参数化，防注入 |

本章的图模型（第 05 章已建好）：

```
(KnowledgeDocument)-[:HAS_CHUNK]->(DocumentChunk)-[:MENTIONS]->(KnowledgeEntity)
(KnowledgeEntity)-[:RELATED_TO {relation: "RESPONSIBLE_FOR"}]->(KnowledgeEntity)
```

所以"按关键词搜图"实际上是在**三种节点**上一起找：文档标题/摘要、块标题/正文、实体名/描述。返回结果里的 `label` 字段告诉前端这条命中是哪类节点。

> 前端类比：SQL 查询返回的是扁平的二维表格；Cypher 返回的是"点 + 边"的图结构，天然适合画关系网。`/graph/nodes` 给点，`/graph/edges` 给边，前端用 G6 / ECharts Graph 一拼就是一张图。

### 2.5 🎓 **知识点 · 查询逻辑为什么下沉到 Service，而不是堆在 Controller**

初学者很容易写出这样的 Controller：

```ts
// ❌ 反面教材：Controller 里直接拼 ES DSL / Cypher
@Post()
async search(@Body() dto: any) {
  const es = new Client({ node: 'http://localhost:9200' });
  return es.search({ index: 'kh_document', query: { ... } });
}
```

能跑，但问题很多：

1. **职责错位**：Controller 的职责是"把 HTTP 请求翻译成一次业务调用"，不是"知道 ES 索引名、字段名、分词器、分页上限"；
2. **无法复用**：第 11 章混合检索、第 12 章图谱全景、第 15 章 ACL 都要用同一套查询逻辑，堆在 Controller 里只能复制粘贴；
3. **降级不一致**：ES 挂了要返回空分页、Neo4j 挂了要返回空数组，这些容错逻辑散落在每个 Controller 就会有的地方漏写；
4. **测试困难**：想单测查询逻辑，得先启动一个 HTTP 上下文。

正确姿势是三层：

```mermaid
flowchart LR
  H["HTTP 请求"] --> C["Controller<br/>只做参数搬运"]
  C --> S["Service<br/>查询 DSL / Cypher / 降级 / 上限"]
  S --> D[("ES / Neo4j")]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  class H input
  class C,S proc
  class D store
```

> 前端类比：你不会在 Vue 模板里直接写 `axios.get('/api/...')` 再手动 `map` 字段；你会抽一个 `useDocuments()` / `documentApi.ts`。Controller ≈ 页面事件处理函数，Service ≈ API 层 + 数据转换层。**组件只关心"调用什么"，不关心"怎么查"。**

本章的 `SearchController` 只有 20 来行，所有 ES 细节都在 `SearchIndexService.searchDocuments()`；`GraphController` 同理，Cypher 全在 `GraphBuildService`。

### 2.6 🎓 **知识点 · 接口权限 ≠ 数据权限**

这两个概念在第 07/09 章已经埋下，本章会看得非常清楚：

| | 接口权限（本章） | 数据权限（第 15 章） |
|---|---|---|
| 回答的问题 | 你能不能调 `/search`？ | 这次搜索里，哪些文档你能看？ |
| 实现位置 | `@RequirePermission` + `PermissionsGuard` | ES 查询加 `terms` 过滤、Cypher 加路径过滤 |
| 失败表现 | `403 权限不足` | 接口 200，但结果里**根本不出现**无权文档 |
| 前端类比 | 路由 meta 里 `roles: ['editor']` | 后端返回列表时按 `userId` 过滤，前端拿不到别人的数据 |

```mermaid
flowchart TD
  R["请求 /search"] --> A{"登录了吗？"}
  A -- 否 --> E401["401"]
  A -- 是 --> B{"有 search 权限码？"}
  B -- 否 --> E403["403"]
  B -- 是 --> C["执行 ES 查询"]
  C --> D{"第 15 章：<br/>按用户可见范围过滤"}
  D -- 本章没有 --> ALL["返回所有已发布文档"]
  D -. 第 15 章 .-> SOME["只返回有权文档"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef future fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class R input
  class A,B,C proc
  class E401,E403 sec
  class ALL out
  class D,SOME future
```

> 这一章只做左边两扇门。**不要误以为"接口加了权限码"就等于"数据安全了"**——任何登录用户只要拿到 `search` 权限，就能搜到全公司所有已发布文档。第 15 章会把过滤条件加到召回层，那才是真正的安全边界。

---

## 3. 设计讲解

### 3.1 模块依赖：薄适配层 + 复用管线服务

```mermaid
flowchart TD
  APP["AppModule"] --> SM["SearchModule"]
  APP --> GM["GraphModule"]
  APP --> DM["DocumentModule"]
  APP --> MQ["MqModule（@Global）"]

  SM --> PM["PipelineModule"]
  GM --> PM
  MQ --> PM
  DM --> PUB["DocumentPipelinePublisher"]

  PM --> SIS["SearchIndexService<br/>（ES 客户端 + kh_document）"]
  PM --> GBS["GraphBuildService<br/>（Neo4j Driver）"]
  PM --> ORC["PipelineOrchestrator"]
  PM --> VEC["VectorIndexService / EmbeddingService"]

  SIS --> ES[("🔵 Elasticsearch")]
  GBS --> NEO[("🟣 Neo4j")]

  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef mq fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class APP,SM,GM,DM,PM,SIS,GBS,ORC,VEC proc
  class ES,NEO store
  class MQ mq
  class PUB out
```

三个设计要点：

1. **`SearchModule` / `GraphModule` 不直接 new ES/Neo4j 客户端**，而是 `imports: [PipelineModule]`。`PipelineModule` 的 `exports` 里有 `SearchIndexService` 和 `GraphBuildService`，Nest 会把同一个单例注入进来，整个应用只有一份 ES 连接、一份 Neo4j Driver。
2. **`PipelineModule` 本来就被 `MqModule`（`@Global`）导入**，现在再被 Search/Graph 导入，Nest 不会重复实例化模块——模块是单例的，不会出现"三个人各持一个 Driver"。
3. **查询方法留在原 Service**：
   - `SearchIndexService` 拥有 `ES_INDEX = 'kh_document'`、mapping、analyzer 知识，查询和写入共享同一份索引契约；
   - `GraphBuildService` 拥有 Neo4j Driver 的 `onModuleInit/onModuleDestroy` 生命周期、`enabled` 开关和 session 管理，查询复用同一套连接最自然。
   - 代价是 `GraphBuildService` 承担了"建图 + 查图"两种职责。课程规模下这是合理取舍；如果查询继续膨胀（第 12 章全景、第 18 章社区），可以再拆 `GraphQueryService` 并把 Driver 抽成独立 provider。**不要为了"看起来分层"提前拆。**

### 3.2 为什么 `POST /search` 而 `GET /graph/*`

- 搜索请求带 `keyword` 和多个筛选条件，中文关键词放 JSON body 不用担心 URL 长度与编码；`POST` 只表示"带请求体的查询"，没有副作用。
- 图谱查询参数很少（`keyword`、`type`、`limit`），用 `GET` 更符合直觉：浏览器能直接打开、curl 好写、可被缓存。
- 两者都受全局 `JwtAuthGuard` 保护，**HTTP 方法不影响鉴权**。不要以为 `GET` 就不用登录。
- 严格 REST 会说"查询应该用 GET"。本课程选 POST 是工程取舍：搜索表单往往一次提交很多筛选字段，body 更好扩展。

### 3.3 Search 消息瘦身：从"消息带快照"到"消息只带 ID"

这是本章最值得体会的一次**职责转移**。v4 的做法是：

```text
发布文档 → publisher 组装 SearchIndexMessage { documentId, document: {...快照...} }
        → 消费者直接拿快照写 ES（不查库）
```

v10 改成：

```text
发布文档 → publisher 只投 SearchIndexMessage { documentId }
        → 消费者按 ID 回查 Postgres 元数据 + Mongo 全文 → 组装 → 写 ES
```

为什么改？

| 旧方案（消息带快照） | 新方案（只带 ID） |
|---|---|
| 消息体积大，正文截前 1000 字控制体积 | 消息极小，正文不再截断 |
| 快照是"发布那一刻"的副本，之后改稿会过期 | 消费时回查，永远拿最新数据 |
| 快照字段在 publisher 里组装，字段契约散落 | 组装逻辑收敛到 `PipelineOrchestrator.toSearchIndexDoc()` |
| 重试时只能重放旧快照 | 重试时重新读库，天然幂等/可恢复 |
| 消费者省两次 DB 查询 | 消费者多两次 DB 查询（异步任务，可接受） |

**一句话：消息里不要传"数据"，传"数据的地址"。** 这是消息队列设计的常见原则——消息越薄，一致性越好，演进越容易。

代价也要说清楚：如果消费者处理时文档已经被删除，`loadDocumentsByIds` 查不到，会打一条 warn 并跳过；如果文档刚改过还没提交事务，可能读到旧值——但发布流程本身已经提交，实际不会发生。第 15 章 ACL 需要的 `teamId` 等字段，也会因为"消费时回查"而更容易补齐。

### 3.4 权限收口：作者/操作人只能来自登录态

v10 同时删掉了三处"客户端可伪造"的字段：

- `CreateDocumentDto.authorId` / `createBy`；
- `UpdateDocumentDto.updateBy`（以及继承来的 `authorId`）；
- `UploadParseDto.authorId` / `createBy`。

Service 层把 `actor` 从可选改成必填，写入时统一 `actor.userId`。加上全局 `ValidationPipe` 的 `forbidNonWhitelisted: true`，客户端再传这些字段会直接 **400**，而不是被默默忽略。

这带来一个行为变化：**管理员也不能再通过 API 改作者了**。如果确实需要转移作者，只能走数据库/后台脚本。这是有意的——"作者"是审计字段，不应该由普通业务接口随意改。等第 15 章做完 ACL，"谁能改哪篇文档"才会真正落地；本章只保证"改了之后记录的是真实操作人"。

### 3.5 索引不变量：ES/Neo4j 里只有"已发布"文档

本章的查询**没有** `status = Published` 过滤，因为写路径已经保证了这个不变量：

- 只有 `publish` / 审核通过才投递 INDEX；
- 归档、下架、删除会投递 DELETE，清掉 ES/Neo4j 数据；
- 草稿、待审文档从未进过索引。

所以 `/search` 与 `/graph/*` 天然只返回已发布内容。但这是一个**脆弱的隐式契约**：如果哪天有人绕过 publisher 直接改状态，索引就会脏。第 15 章做 ACL 时，我们会把权限字段也写进索引，并在查询时显式过滤——那时"只靠写路径保证"就会升级成"读路径也校验"。

---

## 4. 动手实现

### 4.1 权限码与种子数据（老数据卷必须手工补）

**改 `src/common/constants/permissions.ts`**

```ts
import { RoleCode } from './roles';

/** 运行时校验用的权限编码 */
export const PermissionCode = {
  documentList: 'document:list',       // 文档列表 / 详情
  documentCreate: 'document:create',   // 创建 / 上传解析
  documentEdit: 'document:edit',       // 更新 / 发布 / 归档 / 存草稿 / 提交审核
  documentDelete: 'document:delete',   // 软删除
  documentReview: 'document:review',   // 审核待办 / 通过 / 驳回
  search: 'search',                    // 全文搜索（本章新增）
} as const;
```

> `as const` 让每个值变成字面量类型，`PermissionCode.search` 的类型就是 `'search'`，拼错会编译报错。权限码字符串同时出现在数据库 `kh_permission.permission_code` 里，**两边必须逐字一致**。

**改 `init-scripts/postgresql/init.sql`**（在 `kh_role_permission` 的 INSERT 末尾追加三行）：

```sql
INSERT INTO kh_role_permission (id, role_id, permission_id) VALUES
    -- ... 前面已有的行 ...
    (4100000000000000009, 2000000000000000003, 4000000000000000013), -- 普通用户 → document:edit
    (4100000000000000010, 2000000000000000003, 4000000000000000014), -- 普通用户 → document:delete
    (4100000000000000011, 2000000000000000002, 4000000000000000003)  -- 审核员 → search 菜单
ON CONFLICT (id) DO NOTHING;
```

为什么需要这三行？

- 本章给文档接口加了 `@RequirePermission(documentEdit/documentDelete)`，如果不给普通用户授这两个权限，普通用户连自己创建的文档都不能改、不能删；
- 搜索接口要求 `search` 权限，而种子里的审核员原本只有 `document:list` / `document:review`，没有 `search` 菜单权限，调 `/search` 会 403。补上后三个预置账号都能搜。

> ⚠️ **老数据卷不会重跑 `init.sql`**。如果你从第 09 章一路做上来，Postgres 容器里的数据还在，必须手工执行上面三行（或整段复制到 psql/pgAdmin）。不执行的表现：普通用户改文档 403、审核员搜索 403。第 7 节会再提醒一次。

`.env` 本章**没有新增变量**。只把 `.env.example` 里的 KG 抽取超时从 60 秒调到 120 秒：

```bash
# qwen-plus + 完整抽取 prompt 常超过 20s；超时后不再重试
KG_LLM_TIMEOUT_MS=120000
```

这会影响发布后的 KG 建图耗时：文档越大、实体越多，越需要等。搜索本身不调模型，不受影响。

### 4.2 SearchDocumentsDto：把 HTTP 输入关进笼子

**🟢 `src/search/dto/search.dto.ts`**

```ts
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** 全文搜索请求 */
export class SearchDocumentsDto {
  @IsString()
  @IsNotEmpty()                 // 空字符串 / 不传都 400
  keyword: string;

  @IsOptional()
  @Type(() => Number)           // JSON 里传 "1" 也转成数字 1
  @IsInt()
  @Min(1)                       // 页码从 1 开始，0 或负数 400
  page?: number = 1;            // 默认第 1 页

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)                      // DTO 层封顶，Service 层还会再 Math.min 一次
  pageSize?: number = 10;

  @IsOptional()
  @IsString()
  categoryId?: string;          // 精确筛选：ES 里是 keyword 类型

  @IsOptional()
  @IsString()
  authorId?: string;            // 精确筛选：雪花 ID 用字符串，避免精度丢失
}
```

逐个装饰器解释：

- `@Type(() => Number)` 来自 `class-transformer`，配合 `main.ts` 里的 `transform: true` 生效。前端 `JSON.stringify` 一般会把数字写成数字，但 curl/表单可能传字符串 `"2"`；没有它，`@IsInt()` 会拒绝 `"2"`。
- `page?: number = 1` 的默认值只在**属性为 `undefined`** 时生效；传 `null` 不会走默认值，但 `@IsOptional()` 会放过 `null`，后续 `params.page ?? 1` 再兜底。两层兜底看起来啰嗦，实际是防御性编程。
- `@Max(50)` 是产品约束：搜索页一屏最多 50 条，防止有人 `pageSize=100000` 拖垮 ES。
- `categoryId` / `authorId` 用 `string`，因为雪花 ID 超过 `Number.MAX_SAFE_INTEGER`，转 number 会丢精度。ES 里这两个字段是 `keyword`，字符串正好。

> 🔍 全局 `ValidationPipe` 开了 `forbidNonWhitelisted: true`，请求体里多传一个 DTO 没声明的字段（比如 `status`）会直接 400。这既防脏参数，也防"客户端偷偷按状态筛未发布文档"。

### 4.3 SearchController：20 行只做参数搬运

**🟢 `src/search/search.controller.ts`**

```ts
import { Body, Controller, Post } from '@nestjs/common';
import { SearchIndexService } from '../pipeline/search-index.service';
import { SearchDocumentsDto } from './dto/search.dto';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { PermissionCode } from '../common/constants/permissions';

@Controller('search')
export class SearchController {
  constructor(private readonly searchIndex: SearchIndexService) {}

  /** 关键词检索已发布文档（ES kh_document） */
  @Post()
  @RequirePermission(PermissionCode.search)   // 登录 + search 权限码
  search(@Body() dto: SearchDocumentsDto) {
    // 显式逐字段传，而不是把 dto 整个透传：
    // 1) Service 的参数是"业务查询对象"，不是 HTTP DTO，避免传输层类型泄漏；
    // 2) 将来 DTO 加字段时，必须在这里显式决定是否下传，防止误把内部字段带进查询。
    return this.searchIndex.searchDocuments({
      keyword: dto.keyword,
      page: dto.page,
      pageSize: dto.pageSize,
      categoryId: dto.categoryId,
      authorId: dto.authorId,
    });
  }
}
```

> `@RequirePermission(PermissionCode.search)` 由第 09 章的 `PermissionsGuard` 读取。规则回顾：未标 → 放行；`ROLE_ADMIN` → 直接放行；否则 `user.permissions` 必须命中其中一个。这里的权限数组只有一个 `search`，所以必须精确拥有它。

**🟢 `src/search/search.module.ts`**

```ts
import { Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module';
import { SearchController } from './search.controller';

@Module({
  imports: [PipelineModule],       // 为了拿到 SearchIndexService（PipelineModule 已 exports）
  controllers: [SearchController],
})
export class SearchModule {}
```

> 注意 `SearchModule` 的 `providers` 是空的。它不自己造 Service，只消费 `PipelineModule` 导出的单例。这就是 3.1 节说的"薄适配层"。

### 4.4 查询下沉的核心：`SearchIndexService.searchDocuments()`

这是本章最长、最值得逐行读的方法。

**🟢 `src/pipeline/search-index.service.ts`（新增方法，完整）**

```ts
  /**
   * 关键词检索 kh_document。
   * ES 不可用时返回空分页，不抛错。
   */
  async searchDocuments(params: {
    keyword: string;
    page?: number;
    pageSize?: number;
    categoryId?: string;
    authorId?: string;
  }) {
    // ① 分页参数在 Service 层再兜一次底：Controller/DTO 可能被未来新调用方绕过
    const page = params.page ?? 1;
    const pageSize = Math.min(params.pageSize ?? 10, 50);
    // from 是"跳过多少条"，不是页码：第 3 页、每页 10 条 → 跳过 20 条
    const from = (page - 1) * pageSize;

    // ② ES 不可用（启动时连接失败 / ELASTICSEARCH_ENABLED=false）→ 空分页
    //    这是"优雅降级"：搜索挂了不应该让前端整页报错
    if (!this.es) {
      this.logger.warn('跳过搜索查询（ES 不可用）');
      return { items: [], total: 0, page, pageSize };
    }

    // ③ 硬筛选条件放 filter：不参与 BM25 打分，还能被 ES 缓存
    const filters: Record<string, unknown>[] = [];
    if (params.categoryId) {
      filters.push({ term: { categoryId: params.categoryId } });
    }
    if (params.authorId) {
      filters.push({ term: { authorId: params.authorId } });
    }

    // ④ 关键词去掉首尾空格；空串在 DTO 已被 @IsNotEmpty 拦掉，这里再防内部调用
    const keyword = params.keyword.trim();

    // ⑤ 有筛选条件时套 bool.must + bool.filter；没有时直接用 multi_match
    //    title^3 / summary^2：标题、摘要命中比正文权重大
    //    analyzer: ik_smart：查询时用粗粒度分词，避免查询被切得太碎
    const query =
      filters.length > 0
        ? {
            bool: {
              must: [
                {
                  multi_match: {
                    query: keyword,
                    fields: ['title^3', 'summary^2', 'content'],
                    analyzer: 'ik_smart',
                  },
                },
              ],
              filter: filters,
            },
          }
        : {
            multi_match: {
              query: keyword,
              fields: ['title^3', 'summary^2', 'content'],
              analyzer: 'ik_smart',
            },
          };

    try {
      // ⑥ 真正发查询
      const response = await this.es.search({
        index: ES_INDEX,             // 'kh_document'
        from,                        // 跳过条数
        size: pageSize,              // 本页条数
        query,                       // 上面拼好的 DSL
        // 列表不回传全文：正文可能几万字，全部返回会撑爆响应体
        // excludes 只影响返回的 _source，不影响匹配与高亮
        _source: {
          excludes: ['content'],
        },
        // 命中片段用 <em> 包起来，前端可直接渲染（真实项目要先做 HTML 转义/白名单防 XSS）
        // title 不切片（number_of_fragments: 0 = 返回整个字段）
        // content 最多 3 段、每段 160 字；summary 最多 1 段、120 字
        highlight: {
          fields: {
            title: { number_of_fragments: 0 },
            content: { fragment_size: 160, number_of_fragments: 3 },
            summary: { fragment_size: 120, number_of_fragments: 1 },
          },
        },
      });

      // ⑦ ES 8 的 hits.total 可能是数字，也可能是 { value, relation } 对象
      //    默认 track_total_hits 下是对象；两种都兼容，避免版本差异踩坑
      const totalRaw = response.hits.total;
      const total =
        typeof totalRaw === 'number' ? totalRaw : (totalRaw?.value ?? 0);

      // ⑧ 把 ES 的 hit 映射成稳定的 API 响应，不把 _source 原样透给前端：
      //    - 隐藏 _index/_type/_id 等 ES 内部字段
      //    - highlight 统一成 { title: [], summary: [], content: [] } 形状
      const items = (response.hits.hits ?? []).map((hit) => {
        const src = (hit._source ?? {}) as Record<string, unknown>;
        const highlight = hit.highlight ?? {};
        return {
          id: String(src.id ?? hit._id),   // 雪花 ID 保持字符串
          title: src.title ?? '',
          summary: src.summary ?? null,
          categoryId: src.categoryId ?? null,
          tags: src.tags ?? null,
          authorId: src.authorId ?? null,
          status: src.status ?? null,
          publishTime: src.publishTime ?? null,
          score: hit._score ?? 0,          // BM25 得分，前端可用于调试/排序展示
          highlight: {
            title: highlight.title ?? [],
            summary: highlight.summary ?? [],
            content: highlight.content ?? [],
          },
        };
      });

      return { items, total, page, pageSize };
    } catch (error) {
      // ⑨ 查询失败不抛 500：记录日志，返回空分页，让前端展示"暂无结果"
      //    常见失败：索引不存在、analyzer 不存在（IK 未装）、DSL 字段类型不符
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`搜索查询失败：${message}`);
      return { items: [], total: 0, page, pageSize };
    }
  }
```

这段代码里有四个"为什么"值得停一下：

1. **为什么 `_source.excludes: ['content']` 但还能高亮正文？**
   排除的是"返回给你的原始文档字段"，ES 内部仍然能读 `_source` 做高亮。高亮片段只返回命中的一小段，不会把整篇正文带回来。这样响应体小、前端又拿得到上下文。
2. **为什么 `pageSize` 在 DTO 已经 `@Max(50)`，Service 还要 `Math.min(..., 50)`？**
   DTO 只保护 HTTP 入口。未来 RAG 内部调用、脚本调用可能绕过 DTO，Service 层是最后一道闸。**边界校验放在最靠近数据的地方，永远不会错。**
3. **为什么 `filter` 不放进 `must`？**
   `must` 里的子句参与打分，`filter` 不参与且可缓存。分类/作者是"是/否"的硬条件，让它影响 BM25 分数没有意义，还会让缓存失效。
4. **为什么 catch 里返回空分页而不是抛异常？**
   搜索是"锦上添花"功能，ES 抖动不应该让整个页面 500。同理 Neo4j 查询失败返回 `[]`。但要注意：**这也会掩盖配置错误**——如果你发现搜索永远为空，先看应用日志里的 `搜索查询失败` 警告。

### 4.5 IK 分词 mapping 与"自愈"

第 04 章埋了一个伏笔：当时 `kh_document` 的 `text` 字段用的是默认分词器，IK 插件已经装进镜像但没启用。本章正式启用：

**🟢 `src/pipeline/search-index.service.ts`（mapping 部分）**

```ts
  /** 中文：写入细切（ik_max_word），检索粗切（ik_smart） */
  private readonly ikText = {
    type: 'text' as const,
    analyzer: 'ik_max_word',        // 写入时尽量多切词，提高召回
    search_analyzer: 'ik_smart',    // 查询时粗切，避免把查询切碎
  };

  /** 索引不存在则创建；已有但未配 IK 则删掉重建（须重新发布文档） */
  private async ensureEsIndex() {
    if (!this.es) return;

    const exists = await this.es.indices.exists({ index: ES_INDEX });
    if (exists) {
      // 读出现有 mapping，检查 title 用的 analyzer
      const mapping = await this.es.indices.getMapping({ index: ES_INDEX });
      const title = mapping[ES_INDEX]?.mappings?.properties?.title as
        | { analyzer?: string }
        | undefined;

      // 已经是 ik_max_word → 什么都不做，保留数据
      if (title?.analyzer === 'ik_max_word') {
        return;
      }

      // 旧 mapping 不可原地修改，只能删索引重建
      // 代价：索引里的文档全没了，必须重新发布才能回来
      this.logger.warn(
        `索引 ${ES_INDEX} 未使用 IK，将删除并重建（请重新发布文档）`,
      );
      await this.es.indices.delete({ index: ES_INDEX });
    }

    // 新建索引：字段类型与查询 DSL 一一对应
    await this.es.indices.create({
      index: ES_INDEX,
      mappings: {
        properties: {
          id: { type: 'keyword' },           // 精确匹配 / 去重
          title: this.ikText,                // 全文检索 + IK
          summary: this.ikText,
          content: this.ikText,
          tags: { type: 'keyword' },         // 标签是整体值，不分词
          status: { type: 'integer' },       // 0/1/2/3
          categoryId: { type: 'keyword' },   // 雪花 ID 字符串
          authorId: { type: 'keyword' },
          publishTime: { type: 'date' },     // 必须是 ISO-8601
        },
      },
    });
    this.logger.log(`已创建 ES 索引：${ES_INDEX}（ik_max_word / ik_smart）`);
  }
```

关键点：

- **mapping 不可原地改**。ES 不允许把 `text` 字段的 analyzer 从 `standard` 改成 `ik_max_word`，只能删索引重建。代码做了"自愈"：启动时发现旧 mapping 就自动删掉重建，避免你手工去 Kibana 里 `DELETE`。
- **自愈的代价是数据丢失**。重建后索引是空的，必须把文档重新发布一遍（或触发全量重建）。日志里那句"请重新发布文档"不是客套。
- **`publishTime` 是 `date`**。如果写入 `new Date().toString()` 这种格式，ES 会拒绝；`PipelineOrchestrator.toIsoDate()` 统一转 ISO 字符串，就是为了这个。
- **`categoryId` / `authorId` 是 `keyword`**。雪花 ID 是 19 位数字，写成 `long` 会丢精度；写成字符串最稳。

写入侧还有一个细节：`indexDocument()` 用了 `refresh: true`，写完立刻对搜索可见。代价是每次写入都触发 refresh，吞吐量会降；课程规模下没问题，生产环境通常改成批量 `_bulk` + 定时 refresh。

### 4.6 图谱查询 DTO：两类参数，两个 DTO

**🟢 `src/graph/dto/graph-query.dto.ts`**

```ts
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min, MinLength } from 'class-validator';

/** 节点 / 边列表的通用查询参数 */
export class GraphQueryDto {
  @IsOptional()
  @IsString()
  type?: string;              // 节点类型过滤，如 PERSON / ORGANIZATION；边接口忽略它

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)                  // DTO 上限 1000；Service 对节点再封顶 500
  limit?: number;
}

/** 图谱关键词检索参数 */
export class GraphSearchDto {
  @IsString()
  @MinLength(1)               // 至少 1 个字符
  keyword: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)                   // 图谱搜索最多 200 条，避免全图扫描结果过大
  limit?: number;
}
```

为什么拆两个 DTO？

- `/graph/search` 必须有关键词，`limit` 上限 200；
- `/graph/nodes` 的关键词不适用，`type` 才有意义，`limit` 上限 1000；
- 用一个 DTO 塞所有字段会让校验规则互相打架（比如 `keyword` 在 nodes 接口可选、在 search 接口必填）。

`@Type(() => Number)` 对 GET query 尤其重要：URL 里的 `limit=50` 永远是字符串 `"50"`，没有它 `@IsInt()` 会 400。

### 4.7 GraphController：三个只读接口

**🟢 `src/graph/graph.controller.ts`**

```ts
import { Controller, Get, Query } from '@nestjs/common';
import { GraphBuildService } from '../pipeline/graph-build.service';
import { GraphQueryDto, GraphSearchDto } from './dto/graph-query.dto';

@Controller('graph')
export class GraphController {
  constructor(private readonly graph: GraphBuildService) {}

  /** 按关键词搜实体 / 文档 / 块节点 */
  @Get('search')
  search(@Query() query: GraphSearchDto) {
    // limit 不传时给 50；Service 里还会再 Math.min(..., 200)
    return this.graph.searchGraph(query.keyword, query.limit ?? 50);
  }

  /** 知识实体节点 */
  @Get('nodes')
  listNodes(@Query() query: GraphQueryDto) {
    // 默认 200；Service 对 KnowledgeEntity 再封顶 500
    return this.graph.listNodes(query.type, query.limit ?? 200);
  }

  /** 实体间 RELATED_TO 边 */
  @Get('edges')
  listEdges(@Query() query: GraphQueryDto) {
    // 默认 500；Service 封顶 1000
    return this.graph.listEdges(query.limit ?? 500);
  }
}
```

注意这里**没有** `@RequirePermission`。这意味着：

- 仍然需要登录（全局 `JwtAuthGuard` 默认拒绝）；
- 但任何登录用户都能调用，不要求额外权限码。

这是有意的粗粒度设计：图谱浏览被视为"登录即可"的基础能力，而搜索被当成一个需要单独授权的功能（种子数据里 `search` 是菜单权限）。你可以不同意这个产品划分，但要知道它的后果：**接口权限只决定"能不能进门"，不决定"能看到哪些节点"**。第 15 章前，任何登录用户都能看到全图。

**🟢 `src/graph/graph.module.ts`**

```ts
import { Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module';
import { GraphController } from './graph.controller';

@Module({
  imports: [PipelineModule],       // 拿到 GraphBuildService（同一个 Neo4j Driver）
  controllers: [GraphController],
})
export class GraphModule {}
```

### 4.8 三个 Cypher 查询：`listNodes` / `listEdges` / `searchGraph`

**🟢 `src/pipeline/graph-build.service.ts`（新增方法，完整）**

```ts
  /**
   * 查询实体节点。Neo4j 不可用时返回 []。
   */
  async listNodes(type?: string, limit = 200) {
    // Neo4j 未连接（启动失败 / NEO4J_ENABLED=false）→ 空数组，不阻断页面
    if (!this.driver) {
      this.logger.warn('跳过图谱节点查询（Neo4j 不可用）');
      return [];
    }

    // 双重封顶：DTO 允许到 1000，但实体节点一次最多给 500，防止前端画爆
    const cap = Math.min(Math.max(limit, 1), 500);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (e:KnowledgeEntity)
        // $type 为空时返回全部；否则按实体类型过滤
        WHERE $type IS NULL OR $type = '' OR e.type = $type
        RETURN e.name AS id, e.name AS name, e.type AS type,
               e.description AS description
        LIMIT $limit
        `,
        // LIMIT 需要 Cypher 整数；JS number 在 driver 里可能被当浮点，必须 neo4j.int()
        { type: type ?? null, limit: neo4j.int(cap) },
      );
      return result.records.map((record) => ({
        // 实体以 name 作为唯一键（第 05 章 MERGE 用的就是 name）
        id: record.get('id') as string,
        name: record.get('name') as string,
        type: (record.get('type') as string) ?? null,
        description: (record.get('description') as string) ?? null,
      }));
    } catch (error) {
      // Cypher 语法错 / 连接断 → 记日志 + 空数组
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`图谱节点查询失败：${message}`);
      return [];
    } finally {
      // 无论成功失败都关 session，否则连接池会被耗尽
      await session.close();
    }
  }

  /**
   * 查询实体间 RELATED_TO 边。Neo4j 不可用时返回 []。
   */
  async listEdges(limit = 500) {
    if (!this.driver) {
      this.logger.warn('跳过图谱边查询（Neo4j 不可用）');
      return [];
    }

    // 边最多 1000 条；前端画布超过这个量级基本不可读
    const cap = Math.min(Math.max(limit, 1), 1000);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
        RETURN a.name AS source, b.name AS target,
               r.relation AS relation, r.weight AS weight
        LIMIT $limit
        `,
        { limit: neo4j.int(cap) },
      );
      return result.records.map((record) => ({
        source: record.get('source') as string,
        target: record.get('target') as string,
        // 统一边类型是 RELATED_TO，具体语义在 r.relation 属性里（第 05 章设计）
        relation: (record.get('relation') as string) ?? 'RELATED_TO',
        // weight 可能是 Neo4j Integer 或 Float，统一转 JS number
        weight: this.toNumber(record.get('weight'), 0.5),
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`图谱边查询失败：${message}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /**
   * 图谱关键词检索：匹配实体名/描述、文档标题/摘要、块标题/正文。
   * Neo4j 不可用或关键词为空时返回 []。
   */
  async searchGraph(keyword: string, limit = 50) {
    if (!this.driver) {
      this.logger.warn('跳过图谱检索（Neo4j 不可用）');
      return [];
    }

    // 空关键词直接返回：MATCH (n) 全图扫描 + CONTAINS '' 会命中所有节点
    const kw = keyword.trim();
    if (!kw) return [];

    const cap = Math.min(Math.max(limit, 1), 200);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (n)
        // 三类节点字段不同：
        // - KnowledgeEntity: name / description
        // - KnowledgeDocument: title / summary
        // - DocumentChunk: heading / content
        // coalesce 把不存在的属性变成空串，toLower 让英文匹配不区分大小写
        WHERE toLower(coalesce(n.name, '')) CONTAINS toLower($kw)
           OR toLower(coalesce(n.title, '')) CONTAINS toLower($kw)
           OR toLower(coalesce(n.heading, '')) CONTAINS toLower($kw)
           OR toLower(coalesce(n.description, '')) CONTAINS toLower($kw)
           OR toLower(coalesce(n.summary, '')) CONTAINS toLower($kw)
           OR toLower(coalesce(n.content, '')) CONTAINS toLower($kw)
        RETURN labels(n)[0] AS label,
               // 文档节点没有 name，用 title；块节点用 heading；实体用 name
               coalesce(n.name, n.title, n.heading, n.id, n.chunkId) AS name,
               // 返回给前端的稳定 ID：文档用业务 id，块用 chunkId，实体用 name
               coalesce(n.id, n.chunkId, n.name) AS id,
               n.type AS type,
               n.title AS title,
               n.description AS description,
               n.heading AS heading,
               n.documentId AS documentId,
               n.summary AS summary,
               // 块正文只截前 160 字，避免把整块内容带回来
               CASE
                 WHEN n.content IS NULL THEN null
                 ELSE substring(n.content, 0, 160)
               END AS snippet
        ORDER BY label, name
        LIMIT $limit
        `,
        { kw, limit: neo4j.int(cap) },
      );
      return result.records.map((record) => ({
        id: record.get('id') as string,
        name: record.get('name') as string,
        label: (record.get('label') as string) ?? null,
        type: (record.get('type') as string) ?? null,
        title: (record.get('title') as string) ?? null,
        description: (record.get('description') as string) ?? null,
        heading: (record.get('heading') as string) ?? null,
        documentId: (record.get('documentId') as string) ?? null,
        summary: (record.get('summary') as string) ?? null,
        snippet: (record.get('snippet') as string) ?? null,
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`图谱检索失败：${message}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /** Neo4j 的 Integer / Float / JS number 统一转 number */
  private toNumber(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (neo4j.isInt(value)) return value.toNumber();   // Neo4j Integer 对象
    return fallback;
  }
```

三个实现细节：

1. **`MATCH (n)` 是全图扫描**。课程数据量小（几篇文档、几十个实体）没问题；生产环境应该建 **full-text index**，用 `db.index.fulltext.queryNodes` 查，而不是 `CONTAINS` 扫全表。第 12 章做全景查询时也可以继续优化。
2. **`snippet` 是"正文前 160 字"，不是"关键词附近的 160 字"**。这是本版的简化：`substring(n.content, 0, 160)` 从 0 开始截。如果关键词出现在块的后半段，片段里可能看不到它。第 12 章可以升级成"按关键词定位窗口"。
3. **参数化查询防 Cypher 注入**。所有用户输入都通过 `$kw` / `$limit` 传，绝不字符串拼接。这和 SQL 预编译是同一个道理。

### 4.9 Publisher 瘦身：消息只带地址，不带数据

**改 `src/mq/messages/pipeline.messages.ts`**

```ts
/** ES 搜索索引消息（只带 documentId，消费者从 Mongo 拉全文） */
export type SearchIndexType = 'INDEX' | 'DELETE';

export interface SearchIndexMessage {
  taskId: string;
  type: SearchIndexType;
  documentId: string;
  // 删除了 document?: Record<string, unknown>;
}
```

**改 `src/mq/document-pipeline.publisher.ts`（关键 diff）**

```ts
  /** 发布成功后调用：并行投递 RAG / Search / KG。 */
  async afterPublish(document: DocumentEntity) {
    await Promise.all([
      this.triggerRagReindex(document.id),
      this.triggerSearchIndex(document.id),   // 不再传 content
      this.triggerKgBuild(document.id),
    ]);
  }

  /**
   * Search：只投 documentId。消费者从 Postgres + Mongo 拉全文再写 ES，
   * 避免 MQ 塞正文、也不再截断前 1000 字。
   */
  private async triggerSearchIndex(documentId: string) {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'INDEX',
      documentId,                             // 消息里只有 ID
    };
    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_INDEX,
      message,
    );
    this.logger.log(
      `ES 搜索索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }
```

同时删掉了整个 `buildSearchIndexData()` 方法（约 53 行），字段组装搬到 `PipelineOrchestrator`。

**改 `src/pipeline/pipeline.orchestrator.ts`**

```ts
  /**
   * 处理 Search 索引消息。
   * INDEX：按 documentId 从 Postgres + Mongo 拉全文，写入 ES kh_document。
   * DELETE：按 documentId 删除。
   */
  async handleSearchIndex(type: string, documentId: string) {
    if (type === 'DELETE') {
      await this.searchIndexService.deleteDocument(documentId);
      return;
    }

    if (type === 'INDEX') {
      // 回查 PG（元数据）+ Mongo（正文），组装成完整索引文档
      const docs = await this.loadDocumentsByIds([documentId]);
      const doc = docs[0];
      if (!doc) {
        // 文档在消息投递后被删了：跳过，不重试（重试也还是没有）
        this.logger.warn(`Search INDEX 文档不存在：documentId=${documentId}`);
        return;
      }
      await this.searchIndexService.indexDocument(this.toSearchIndexDoc(doc));
      return;
    }

    this.logger.warn(`忽略未支持的 Search 消息：type=${type}`);
  }

  /** Postgres 元数据 + Mongo 全文 → ES kh_document 文档 */
  private toSearchIndexDoc(doc: PipelineDocument): Record<string, unknown> {
    return {
      id: doc.id,
      title: doc.title,
      summary: doc.summary ?? null,
      content: doc.content ?? '',              // 全文，不再截 1000 字
      categoryId: doc.categoryId ?? null,
      tags: doc.tags ?? null,
      status: doc.status,
      isPublic: doc.isPublic,
      viewCount: doc.viewCount,
      likeCount: doc.likeCount,
      commentCount: doc.commentCount,
      authorId: doc.authorId ?? null,
      // ES date 字段必须 ISO-8601；Date 对象直接写会被拒
      publishTime: this.toIsoDate(doc.publishTime),
      createdAt: this.toIsoDate(doc.createdAt),
      updatedAt: this.toIsoDate(doc.updatedAt),
    };
  }
```

**改 `src/mq/document-pipeline.consumer.ts`（一行）**

```ts
- await this.orchestrator.handleSearchIndex(
-   body.type,
-   body.documentId,
-   body.document,
- );
+ await this.orchestrator.handleSearchIndex(body.type, body.documentId);
```

为什么值得单独讲？因为这体现了**消息契约的演进**：

- `SearchIndexMessage` 从 `{ id, 快照 }` 变成 `{ id }`，消费者从"信任消息"变成"回源查询"；
- 旧消息如果还躺在队列里（发布后、消费前重启），新消费者会按 `documentId` 回查，仍然能正确索引——**向后兼容**；
- 反过来，如果新 publisher 发消息、旧 consumer 消费，旧代码会 warn "缺少 document 快照" 并跳过。所以滚动发布时要先把消费者升级完，再切生产者，或者直接停服升级（课程环境直接重启即可）。

### 4.10 文档模块权限收口

这一节不是新功能，而是给第 09 章的权限体系"补最后一刀"。

**✏️ 改 `src/document/document.controller.ts`（关键片段，其余路由同理）**

```ts
  /** 创建文档 */
  @Post()
  @RequirePermission(PermissionCode.documentCreate)
  create(@Body() dto: CreateDocumentDto, @CurrentUser() user: AuthUser) {
    return this.documentService.create(dto, user);
  }

  /** 上传文件并解析为 Markdown，创建草稿（form-data 字段名: file） */
  @Post('upload/parse')
  @RequirePermission(PermissionCode.documentCreate)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 50 * 1024 * 1024 },
    }),
  )
  uploadAndParse(
    @UploadedFile() file: Express.Multer.File,
    @Body() meta: UploadParseDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) {
      throw new BadRequestException('请上传文件（form-data 字段名: file）');
    }
    return this.documentService.uploadAndCreateDocument(file, meta, user);
  }

  /** 分页查询文档列表（仅元数据） */
  @Get()
  @RequirePermission(PermissionCode.documentList)
  findAll(@Query() query: QueryDocumentDto) {
    return this.documentService.findAll(query);
  }

  /** 发布文档（需审核时进入待审；免审则直接发布并投递 MQ） */
  @Put(':id/publish')
  @RequirePermission(PermissionCode.documentEdit)
  publish(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.publish(id, user);
  }

  /** 归档：Published → Archived，并清 RAG/Search/KG 索引 */
  @Put(':id/archive')
  @RequirePermission(PermissionCode.documentEdit)
  archive(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.archive(id, user);
  }

  /** 下架编辑：Published → Draft，清索引后可改内容再提审/发布 */
  @Put(':id/save-draft')
  @RequirePermission(PermissionCode.documentEdit)
  saveAsDraft(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.saveAsDraft(id, user);
  }

  /** 软删除文档 */
  @Delete(':id')
  @RequirePermission(PermissionCode.documentDelete)
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.remove(id, user);
  }

  /** 当前待审记录：有列表权限或审核权限都能看 */
  @Get(':id/reviews/current')
  @RequirePermission(PermissionCode.documentList, PermissionCode.documentReview)
  getCurrentReview(@Param('id') id: string) {
    return this.reviewService.getCurrentReview(id);
  }
```

`@RequirePermission` 传多个参数时是 **"满足其一即可"**（`PermissionsGuard` 里用 `required.some(...)`）。所以审核记录接口对"能看列表的人"和"能审核的人"都开放，符合业务直觉。

完整权限矩阵：

| 接口 | 权限码 |
|---|---|
| `POST /documents`、`POST /documents/upload/parse` | `document:create` |
| `GET /documents`、`GET /documents/:id` | `document:list` |
| `PATCH /documents/:id`、`PUT :id/publish`、`PUT :id/archive`、`PUT :id/save-draft`、`POST :id/reviews/submit` | `document:edit` |
| `DELETE /documents/:id` | `document:delete` |
| `GET /documents/reviews/tasks`、`pending-count`、`approve`、`reject` | `document:review` + `@Roles(REVIEWER, ADMIN)` |
| `GET /documents/:id/reviews/current`、`/history` | `document:list` **或** `document:review` |

**✏️ 改 `src/document/document.service.ts`（签名骨架 + 关键行）**

```ts
  async create(dto: CreateDocumentDto, actor: AuthUser) {
    // ...
    const doc = this.em.create(DocumentEntity, {
      // ...
      authorId: actor.userId,       // 作者只能来自登录态
      // ...
      createBy: actor.userId,       // 创建人只能来自登录态
      updateBy: actor.userId,
    });
    const saved = await this.em.save(doc);
    // ...
  }

  async update(id: string, dto: UpdateDocumentDto, actor: AuthUser) {
    // ...
    // 删掉了：if (dto.authorId !== undefined) doc.authorId = dto.authorId;
    doc.updateBy = actor.userId;      // 更新人只能来自登录态
    // ...
  }

  async publish(id: string, actor: AuthUser) { /* ... */ }
  async archive(id: string, actor: AuthUser) { /* ... */ }
  async saveAsDraft(id: string, actor: AuthUser) { /* ... */ }
  async remove(id: string, actor: AuthUser) { /* ... */ }

  async uploadAndCreateDocument(
    file: Express.Multer.File,
    meta: UploadParseDto = {},
    actor: AuthUser,                  // 从可选改成必填
  ) { /* ... */ }
```

**✏️ 改 DTO（删除字段）**

```ts
// create-document.dto.ts
- /** 作者 ID */
- @IsOptional()
- @IsString()
- authorId?: string;
- /** 创建人 ID */
- @IsOptional()
- @IsString()
- createBy?: string;

// update-document.dto.ts
- /** 更新人 ID */
- @IsOptional()
- @IsString()
- updateBy?: string;
```

还有 `document-review.service.ts` 的 `submitForReview(documentId, actor?)`：提交审核时顺手写 `doc.updateBy = actor.userId`，并删掉了原先"为了给 Search 消息带正文"而注入的 `contentModel` 和 `loadContent()`——现在消费者自己回查 Mongo，审核服务不需要再读正文了。这也是 3.3 节"职责转移"带来的连锁简化。

> ⚠️ 行为变化：更新接口不再接受 `authorId`，所以**作者不能通过 API 转移**。同时，本章只校验"你有没有 `document:edit` 权限"，**没有校验"这篇文档是不是你的"**——普通用户理论上能改别人的文档。第 15 章会用 ACL 补上"哪一篇"的判断。

### 4.11 模块装配

**改 `src/app.module.ts`**

```ts
import { SearchModule } from './search/search.module';
import { GraphModule } from './graph/graph.module';

@Module({
  imports: [
    // ... 原有模块 ...
    DocumentModule,
    AuthModule,
    TeamModule,
    SearchModule,     // 新增
    GraphModule,      // 新增
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
```

**改 `src/pipeline/pipeline.module.ts`**

`SearchIndexService` 和 `GraphBuildService` 原本就在 `providers` 里，本章只需确认它们在 `exports` 里（它们从第 04/05 章起就已经导出）。另外本版把 `EmbeddingService` 也加进了 `exports`：

```ts
  exports: [
    PipelineOrchestrator,
    VectorIndexService,
    SearchIndexService,
    GraphBuildService,
    EmbeddingService,     // 本版新增导出，为后续章节复用预留
  ],
```

> 如果忘了 `exports`，Nest 启动时会报 `Nest can't resolve dependencies of the SearchController (?)`。模块的 `providers` 是"私有"的，只有 `exports` 出去的才能被别的模块注入。

---

## 5. 运行验证

### 5.1 启动前检查

```bash
# 1) 中间件都起来了吗
docker compose ps

# 2) ES 健康 + IK 插件
curl -s 'http://localhost:9200/_cluster/health?pretty'
curl -s 'http://localhost:9200/_cat/plugins?v' | grep -i analysis-ik

# 3) Neo4j 能连
docker exec -it knowledge_hub_neo4j cypher-shell -u neo4j -p 12345678 'RETURN 1 AS ok;'
```
然后启动应用：

```bash
pnpm start:dev
```

首次启动（或索引被重建）时，日志里应该能看到：

```text
SearchIndex ES 已连接：http://localhost:9200, status=yellow
已创建 ES 索引：kh_document（ik_max_word / ik_smart）
Neo4j 已连接：bolt://localhost:7687
```

如果看到 `索引 kh_document 未使用 IK，将删除并重建（请重新发布文档）`，说明你从第 04 章升级上来，旧索引被自动删了。**这是预期行为，继续往下走，发布文档后会重新写入。**

> ⚠️ 老数据卷：如果你没执行 4.1 节那三行 `kh_role_permission` 种子，审核员搜不了、普通用户改不了文档。先把 SQL 补上。

### 5.2 登录拿三个 Token

```bash
export BASE=http://localhost:3000

TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq -r '.accessToken')

REVIEWER_TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"reviewer","password":"123456"}' | jq -r '.accessToken')

ADMIN_TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"123456"}' | jq -r '.accessToken')

echo "${TOKEN:0:20}... ${REVIEWER_TOKEN:0:20}... ${ADMIN_TOKEN:0:20}..."
```

三个账号的权限差异（本章关心的部分）：

| 账号 | 角色 | `search` | `document:edit` | `document:delete` | 审核 |
|---|---|---|---|---|---|
| `admin` | ADMIN + REVIEWER | 自动放行 | 自动放行 | 自动放行 | ✅ |
| `reviewer` | REVIEWER | ✅（v10 新增种子） | ❌ | ❌ | ✅ |
| `user` | USER | ✅ | ✅（v10 新增种子） | ✅（v10 新增种子） | ❌ |

### 5.3 走一遍发布：上传 → 提审 → 审核通过 → 等索引

用 `02-production-release-sop.pdf`（正文里有"灰度发布""SRE"等词）：

```bash
DOC_ID=$(curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/02-production-release-sop.pdf' \
  -F 'tags=SOP,生产发布' | jq -r '.documentId')
echo "DOC_ID=$DOC_ID"

# 默认 DOCUMENT_REQUIRE_APPROVAL=true：发布 → 待审，不进索引
curl -s -X PUT "$BASE/documents/${DOC_ID}/publish" \
  -H "Authorization: Bearer $TOKEN" | jq '{id, status}'
# 期望 status=3（PendingReview）
```

此时立刻搜，应该是 **0 条**——待审文档没有进 ES：

```bash
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布"}' | jq '{total, items}'
# 期望 { "total": 0, "items": [] }
```

审核员通过：

```bash
TASK_ID=$(curl -s "$BASE/documents/${DOC_ID}/reviews/current" \
  -H "Authorization: Bearer $TOKEN" | jq -r '.id')
echo "TASK_ID=$TASK_ID"

curl -s -X POST "$BASE/documents/reviews/tasks/${TASK_ID}/approve" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reviewComment":"内容符合规范，准予发布"}' | jq '{id, status, publishTime}'
# 期望 status=1（Published）
```

审核通过后，`safePublish` 会并行投递 RAG / Search / KG 三条消息。给 LLM 抽实体留时间：

```bash
sleep 15
# 文档大、实体多时更久；KG_LLM_TIMEOUT_MS 已调到 120s
```

### 5.4 全文搜索：关键词 / 分页 / 高亮

```bash
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","page":1,"pageSize":10}' | jq
```

期望（ID、分数、时间因文档而异）：

```json
{
  "items": [
    {
      "id": "1859000000000000001",
      "title": "生产发布 SOP",
      "summary": "规范生产环境灰度发布、审批与回滚流程",
      "categoryId": null,
      "tags": "SOP,生产发布",
      "authorId": "1000000000000000003",
      "status": 1,
      "publishTime": "2026-12-24T02:10:33.000Z",
      "score": 7.231,
      "highlight": {
        "title": [],
        "summary": [],
        "content": [
          "生产环境<em>灰度发布</em>必须先在小流量集群验证，观察 30 分钟无异常后再逐步放量……"
        ]
      }
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 10
}
```

要点：

- `total` 是命中总数，不是本页条数；
- `items[].highlight.content` 是**片段数组**，不是整篇正文；`<em>` 是 ES 默认高亮标签；
- `items[].score` 是 BM25 分数，标题命中通常明显高于正文命中；
- 返回体里**没有 `content` 字段**，因为 `_source.excludes` 排除了它。

分页验证：

```bash
# 第 2 页：如果只有 1 篇文档，items 为空但 total 仍是 1
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","page":2,"pageSize":5}' | jq '{total, page, pageSize, count: (.items | length)}'
# 期望 { "total": 1, "page": 2, "pageSize": 5, "count": 0 }
```

分页参数校验：

```bash
# page=0 → 400（Min(1)）
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","page":0}'

# pageSize=100 → 400（Max(50)）
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","pageSize":100}'
```

筛选验证：

```bash
# 按作者筛：作者是 user 自己
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","authorId":"1000000000000000003"}' | jq '.total'

# 换一个不存在的作者 → 0 条
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","authorId":"999"}' | jq '.total'
```

### 5.5 图谱查询：实体 / 关系 / 文档

关键词搜图：

```bash
curl -s --get "$BASE/graph/search" \
  --data-urlencode 'keyword=SRE' \
  --data-urlencode 'limit=50' \
  -H "Authorization: Bearer $TOKEN" | jq
```

期望是一个数组，元素可能是三类节点：

```json
[
  {
    "id": "生产发布 SOP",
    "name": "生产发布 SOP",
    "label": "KnowledgeDocument",
    "type": null,
    "title": "生产发布 SOP",
    "description": null,
    "heading": null,
    "documentId": null,
    "summary": "规范生产环境灰度发布、审批与回滚流程",
    "snippet": null
  },
  {
    "id": "1859000000000000001-0",
    "name": "发布流程",
    "label": "DocumentChunk",
    "type": null,
    "title": null,
    "description": null,
    "heading": "发布流程",
    "documentId": "1859000000000000001",
    "summary": null,
    "snippet": "生产环境灰度发布必须先在小流量集群验证，观察 30 分钟无异常后再逐步放量……"
  },
  {
    "id": "SRE 值班工程师",
    "name": "SRE 值班工程师",
    "label": "KnowledgeEntity",
    "type": "PERSON",
    "title": null,
    "description": "负责生产环境稳定性与值班响应",
    "heading": null,
    "documentId": null,
    "summary": null,
    "snippet": null
  }
]
```

实体节点列表：

```bash
curl -s "$BASE/graph/nodes?limit=5" \
  -H "Authorization: Bearer $TOKEN" | jq

curl -s "$BASE/graph/nodes?type=PERSON&limit=5" \
  -H "Authorization: Bearer $TOKEN" | jq
```

期望：

```json
[
  {
    "id": "SRE 值班工程师",
    "name": "SRE 值班工程师",
    "type": "PERSON",
    "description": "负责生产环境稳定性与值班响应"
  },
  {
    "id": "平台工程部",
    "name": "平台工程部",
    "type": "ORGANIZATION",
    "description": "负责发布平台与基础设施"
  }
]
```

关系边：

```bash
curl -s "$BASE/graph/edges?limit=20" \
  -H "Authorization: Bearer $TOKEN" | jq
```

期望：

```json
[
  {
    "source": "平台工程部",
    "target": "SRE 值班工程师",
    "relation": "RESPONSIBLE_FOR",
    "weight": 0.82
  },
  {
    "source": "SRE 值班工程师",
    "target": "Kubernetes",
    "relation": "USES",
    "weight": 0.75
  }
]
```

### 5.6 权限差异：401 / 403 / 200

先看"没登录"：

```bash
# 不带 Token → 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H 'Content-Type: application/json' -d '{"keyword":"SRE"}'

# 图谱接口同样要登录 → 401
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/graph/nodes?limit=1"
```

再看"登录了但没权限码"：

```bash
# 临时收回 user 的 search 菜单权限
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub -c \
  "DELETE FROM kh_role_permission
   WHERE role_id = 2000000000000000003
     AND permission_id = 4000000000000000003;"

# /search → 403（登录了，但 permissions 里没有 'search'）
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"keyword":"SRE"}'

# /graph/nodes → 200（graph 没有 @RequirePermission，只要求登录）
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/graph/nodes?limit=1" \
  -H "Authorization: Bearer $TOKEN"
```

这个对比非常关键：**`/search` 有权限码，`/graph/*` 只有登录门槛**。同一个用户，搜索 403、图谱 200。

> `PermissionsGuard` 每次请求都通过 `buildAuthUser` 回库查权限（第 07 章的设计），所以你**不需要重新登录**，删完权限下一请求立刻生效。

恢复权限：

```bash
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub -c \
  "INSERT INTO kh_role_permission (id, role_id, permission_id)
   VALUES (4100000000000000012, 2000000000000000003, 4000000000000000003)
   ON CONFLICT (id) DO NOTHING;"
```

管理员验证：

```bash
# admin 角色自动绕过权限码 → 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"keyword":"SRE"}'
```

审核员验证：

```bash
# reviewer 有 search 权限（v10 新种子）→ 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/search" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" -H 'Content-Type: application/json' \
  -d '{"keyword":"SRE"}'

# reviewer 没有 document:create → 上传解析 403
curl -s -o /dev/null -w '%{http_code}\n' -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" -F 'file=@./test-files/example.pdf'
```

最后，数据权限的现状（第 15 章才会变）：

```bash
# 用 reviewer 搜同一个关键词，会和 user 看到一样的结果
curl -s -X POST "$BASE/search" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布"}' | jq '.total'
# 本章：total 与 user 相同；第 15 章：如果 reviewer 无权看该文档，这里会是 0
```

---

## 6. 对照答案

```bash
# 本章全部改动（26 个文件，+705/−193）
git diff 64dedb2 7744dad --stat

# 新增的搜索模块
git show 7744dad:src/search/dto/search.dto.ts
git show 7744dad:src/search/search.controller.ts
git show 7744dad:src/search/search.module.ts

# 新增的图谱模块
git show 7744dad:src/graph/dto/graph-query.dto.ts
git show 7744dad:src/graph/graph.controller.ts
git show 7744dad:src/graph/graph.module.ts

# 查询下沉的两个 Service（重点看新增方法）
git diff 64dedb2 7744dad -- src/pipeline/search-index.service.ts
git diff 64dedb2 7744dad -- src/pipeline/graph-build.service.ts

# 消息瘦身 + 编排器回查
git diff 64dedb2 7744dad -- \
  src/mq/document-pipeline.publisher.ts \
  src/mq/document-pipeline.consumer.ts \
  src/mq/messages/pipeline.messages.ts \
  src/pipeline/pipeline.orchestrator.ts

# 文档权限收口
git diff 64dedb2 7744dad -- src/document/

# 权限码与种子
git diff 64dedb2 7744dad -- \
  src/common/constants/permissions.ts \
  init-scripts/postgresql/init.sql

# 模块装配
git diff 64dedb2 7744dad -- src/app.module.ts src/pipeline/pipeline.module.ts
```

对照时重点看五处：

1. `search-index.service.ts` 里 `searchDocuments()` 的 `bool.must + filter` 结构，以及 `_source.excludes` 与 `highlight` 的配合；
2. `graph-build.service.ts` 里 `LIMIT $limit` 为什么必须 `neo4j.int(cap)`；
3. `publisher` 删掉的 `buildSearchIndexData()`，以及 `orchestrator.toSearchIndexDoc()` 如何接住字段组装；
4. `document.controller.ts` 每个接口上的权限码，以及 `document.service.ts` 里 `actor` 从可选变必填；
5. `init.sql` 新增的三行角色-权限（普通用户 edit/delete、审核员 search）。

> 📌 计划与代码的一处小差异：课程计划只点名了 `src/graph/` 下的 dto/controller/module，但代码事实是 **`graph-build.service.ts` 也新增了 140 行查询方法**（`listNodes/listEdges/searchGraph`）。本章按代码写。计划里说的"search-index 增约 169 行"与 diff 完全一致；"publisher 瘦身约 53 行"也一致。

---

## 7. 踩坑点 & 方舟适配

### 7.1 ES 没启动 / 被禁用：搜索永远 0 条

现象：接口 200，但 `{ total: 0, items: [] }`，应用日志有：

```text
Elasticsearch 不可用，搜索索引将跳过写入：...
跳过搜索查询（ES 不可用）
```

排查：

```bash
docker compose ps elasticsearch
curl -s http://localhost:9200/_cluster/health?pretty
```

如果 `ELASTICSEARCH_ENABLED=false`，写入和查询都会跳过。改回 `true` 并**重启应用**——`SearchIndexService` 的 `onModuleInit` 只跑一次，运行中改 `.env` 不会重连。

### 7.2 索引没建 / mapping 字段类型不符

现象：日志 `搜索查询失败：...`，或者搜索结果字段缺失。

排查：

```bash
curl -s 'http://localhost:9200/kh_document/_mapping?pretty'
curl -s 'http://localhost:9200/kh_document/_count?pretty'
```

常见原因：

- **旧索引是 standard 分词器**：v10 启动时会自动删掉重建，日志有"未使用 IK，将删除并重建"。重建后必须**重新发布文档**，否则 `_count` 是 0；
- **字段类型不对**：`status` 写成 `text`、`categoryId` 写成 `long`，`term` 查询就会失效。本课程的 mapping 由 `ensureEsIndex()` 统一创建，不要手工改；
- **IK 插件没装**：查询里 `analyzer: 'ik_smart'` 会报 `analyzer [ik_smart] not found`，被 catch 成空结果。用 5.1 节的 `_cat/plugins` 确认。

记住：**mapping 不能原地改 analyzer**，只能删索引重建。学习阶段数据可弃；生产环境要做 reindex。

### 7.3 `publishTime` / 雪花 ID 的类型坑

- `publishTime` 是 `date` 字段，只接受 ISO-8601 字符串或 epoch millis。直接写 `new Date().toString()`（`Wed Dec 24 2026...`）会被 ES 拒绝。`toIsoDate()` 就是干这个的；
- `id`、`categoryId`、`authorId` 是 `keyword`，必须写字符串。雪花 ID 转 `number` 会丢精度，`term` 查询也会对不上；
- `status` 是 `integer`，写 `"1"` 字符串可能被 ES 强制转换，但不要依赖隐式转换。

### 7.4 Cypher 语法：`LIMIT` 必须整数

现象：

```text
图谱节点查询失败：Unable to convert ... to a Neo4j integer
```

原因：`LIMIT $limit` 需要 Cypher 整数，而 JS `number` 通过 driver 传过去可能是浮点。解决：

```ts
{ limit: neo4j.int(cap) }
```

另外几个常见 Cypher 错误：

- `ORDER BY label, name` 里的 `label` 是 `RETURN` 的别名，别写成 `ORDER BY labels(n)[0]`（能用但容易和别名混淆）；
- `substring(n.content, 0, 160)` 的第二个参数是**起始下标**，不是长度；
- `MATCH (n)` 会扫描所有标签；如果你的库里有大量无关节点，查询会慢，生产环境应建 full-text index。

### 7.5 分页参数类型：`"2"` 与 `2` 不一样

- 没有 `@Type(() => Number)` + `transform: true`，query/body 里的 `"2"` 过不了 `@IsInt()`；
- `page=0`、`pageSize=100` 会被 `@Min/@Max` 拦成 400，这是预期；
- `pageSize` 在 DTO 上限 50、Service 又 `Math.min(..., 50)`，两层都别删；
- 深分页超过 ES 默认 `max_result_window`（10000）会报错，被 catch 成空结果。课程数据量不会遇到；生产要用 `search_after` 游标。

### 7.6 新接口被全局 JWT 拦截：401 不是 bug

`SearchController` / `GraphController` 没有加 `@Public()`，所以全局 `JwtAuthGuard` 默认要求登录。这是第 07 章"默认拒绝"的设计。验证时所有 curl 都要带 `Authorization: Bearer ...`。

如果你确实要公开某个接口（比如健康检查），才加 `@Public()`；搜索/图谱不应该公开。

### 7.7 403 与 401 再看一遍

- 没带 Token / Token 过期 / 签名错 → **401**；
- 带了合法 Token，但 `permissions` 里没有 `search` → **403**；
- `ROLE_ADMIN` → 权限码自动放行；
- `/graph/*` 没有权限码，所以登录后不会 403（除非 JWT 失效）。

### 7.8 路由顺序：`reviews/tasks` 必须在 `:id` 前面

Nest 按 Controller 内方法声明顺序注册路由。`GET /documents/reviews/tasks` 如果写在 `GET /documents/:id` 后面，会被 `:id` 当成 `id="reviews"` 吃掉，返回 404/400。代码里的注释和顺序都是刻意保留的：

```ts
@Get('reviews/tasks')     // 先注册具体路径
...
@Get(':id')               // 再注册通配参数
```

本章新增的 `/graph/search`、`/graph/nodes`、`/graph/edges` 都是静态路径，没有 `:id` 冲突；但如果你以后加 `GET /graph/:id`，记得把静态路径放前面。

### 7.9 老数据卷：`init.sql` 不会自动重跑

这是本课程反复出现的坑。`init.sql` 只在 Postgres 数据卷**首次初始化**时执行。你从 v9 升级到 v10，容器里的数据还在，新增的三行 `kh_role_permission` 不会自动出现。

症状：审核员 `/search` → 403；普通用户 `PATCH /documents/:id` / `DELETE` → 403；普通用户上传后改不了自己的文档。

处理：手工执行 4.1 节的三行 INSERT，或者清空 PG 数据卷重来（数据全丢）。执行后不需要重启应用，权限是每请求实时查的。

### 7.10 MQ 消息契约变更：滚动发布要小心

`SearchIndexMessage` 删掉了 `document` 字段。三种组合：

| publisher | consumer | 结果 |
|---|---|---|
| 旧（带快照） | 新（只读 ID） | ✅ 新消费者忽略多余字段，按 ID 回查 |
| 新（只带 ID） | 旧（要求快照） | ❌ 旧消费者 warn "缺少 document 快照" 并跳过 |
| 新 | 新 | ✅ 正常 |

课程环境直接重启整个应用即可。生产环境要先升级消费者、再升级生产者，或者停服窗口内一起切。

另一个相关现象：升级后第一次搜索发现旧文档的正文高亮不全——因为旧索引里只有前 1000 字快照。**重新发布一次**该文档，新消费者会写入全文。

### 7.11 Neo4j 不可用 / 空图

现象：`/graph/*` 返回 `[]`，但 ES 搜索正常。

排查：

```bash
docker compose ps neo4j
docker exec -it knowledge_hub_neo4j cypher-shell -u neo4j -p 12345678 \
  'MATCH (n) RETURN labels(n) AS label, count(*) AS c;'
```

- `NEO4J_ENABLED=false` → 启动时就不会连，查询直接返回 `[]`；
- 密码错 → 日志 `Neo4j 不可用，KG 写入将跳过`，`driver=null`，查询也返回 `[]`；
- 图是空的 → 发布后 KG 抽取失败（LLM Key/超时/JSON 解析），看 `KG 抽取失败，跳过该块` 日志；
- `nodes` 有、`edges` 空 → 关系抽取为空，不是查询问题。

### 7.12 方舟适配：本章无需改动

本章**不新增任何模型调用**。搜索是 ES 查询，图谱查询是 Neo4j Cypher，都不经过大模型。你现有的方舟配置（`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL_NAME`）保持第 05 章的样子即可。

唯一相关的是 `.env` 里 `KG_LLM_TIMEOUT_MS=120000`：方舟上的 `qwen-plus` 在长文档抽取时可能超过 60 秒，调到 120 秒能减少"抽取超时→图里没实体"的情况。这是环境参数，不是代码改动。

---

## 8. 课后练习

1. **给搜索加 `isPublic` 筛选**：在 `SearchDocumentsDto` 加 `isPublic?: boolean`（注意 `@Type(() => Boolean)` 对字符串 `"false"` 会转成 `true`，需要自定义 `@Transform`），在 `searchDocuments()` 的 `filters` 里加 `term: { isPublic }`，并在 mapping 里补 `isPublic: { type: 'boolean' }`。改完 mapping 记得删索引重建 + 重新发布。
2. **给图谱加"邻居"接口**：新增 `GET /graph/neighbors?name=平台工程部&depth=1`，用 Cypher `MATCH (e:KnowledgeEntity {name:$name})-[r]-(n) RETURN ...` 返回一跳邻居。注意限制 `depth`（1～2）和返回条数，防止大图爆炸。这个接口第 12 章的全景图会用到类似思路。
3. **把 `snippet` 升级成"关键词附近窗口"**：现在 `searchGraph()` 固定截前 160 字。试着在 Neo4j 里用 `toLower(n.content)` 找到关键词位置，再用 `substring` 取前后各 80 字。如果 Cypher 写起来太别扭，也可以把 `content` 一起返回、在 Node 里截——体会"数据库擅长过滤、应用层擅长字符串处理"的分工。
4. **给 `/graph/*` 加权限码**：在 `PermissionCode` 加 `graph: 'graph:query'`，给三个接口加 `@RequirePermission(PermissionCode.graph)`，在 `init.sql` 里给三个角色授这个权限。然后用 reviewer/user/admin 各测一遍 200/403。思考：为什么本章作者选择"图谱只要求登录"？如果图谱里包含敏感实体名，这个选择还安全吗？
5. **（选做）手工验证 ACL 缺口**：用 `user` 和 `reviewer` 各搜同一个词，确认本章两人看到完全相同的结果。然后读第 15 章的代码 diff，找到 `search-index.service.ts` 里新增的 ACL filter，理解"为什么过滤必须做在召回层，而不是返回前删数据"。

---

> 下一章：[第 11 章 · RAG 对话](11-RAG对话.md)。搜索和图谱查询是"给人看的读接口"；下一章我们会把 ES 的向量通道 + BM25 通道 + Neo4j 图谱合成一条**混合检索**流水线，再用 RRF 融合、Rerank 精排，最后把上下文塞进 Prompt——真正的 RAG 从这里开始。
