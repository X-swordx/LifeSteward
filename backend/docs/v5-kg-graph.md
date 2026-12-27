# v5 · LLM 抽取 + Neo4j 知识图谱（发布后第三条管道）

> 目标：文档「发布 / 删除」后，在前两条管道（RAG 向量、Search 全文）之外，
> 再异步维护一份**知识图谱**：
>
> **RabbitMQ → KG 消费者 → 分块 → LLM 抽实体/关系 → Neo4j**
>
> v5 只负责「把文档的实体关系图建对、删干净」；
> 图谱查询接口、ACL、混合检索、Agent 工具分别在 v10 / v11 / v17。

## 0. 先理解：为什么需要知识图谱

v3 的 `kh_chunk` 回答「哪段文字和问题相似」，v4 的 `kh_document` 回答
「哪篇文档包含关键词」。它们都不擅长回答：

- 「差旅报销制度由哪个部门负责？」
- 「入职流程依赖哪些前置审批？」
- 「张三参与了哪些流程？」

这些问题要的是**实体与实体之间的关系**，而不是一段文本的相似度。
v5 的图谱模型：

```text
(KnowledgeDocument)-[:HAS_CHUNK]->(DocumentChunk)-[:MENTIONS]->(KnowledgeEntity)
(KnowledgeEntity)-[:RELATED_TO {relation: "RESPONSIBLE_FOR"}]->(KnowledgeEntity)
```

- 文档节点保存元数据，后续 ACL 可直接在图谱里过滤；
- chunk 节点复用 v3 的分块结果，保证图谱粒度与 RAG 粒度一致；
- 实体按 `name` 全局复用，不同文档提到「财务部」会落到同一个节点；
- 关系边类型统一为 `RELATED_TO`，具体语义放边属性 `relation`，
  避免 Neo4j 关系类型爆炸，也方便后续按关系类型过滤。

### v5 的四条工程原则

1. **先删后建**：重新发布同一篇文档时，先删除旧文档节点、旧 chunk、
   旧关系，再重建；否则重复发布会把边翻倍。
2. **按块抽取、单块失败跳过**：LLM 可能超时、返回坏 JSON；
   一个 chunk 失败只丢这一块的实体，不能让整篇文档建图失败。
3. **派生数据不回滚主数据**：MQ / LLM / Neo4j 失败只记日志；
   文档发布状态以 PG 为准，之后重新发布即可修复图谱。
4. **Neo4j 不可用不阻断启动**：初始化失败只 warn，构建 / 删除直接跳过；
   与 v3 ES、v4 Search 的降级策略保持一致。

### 为什么默认用 mock 抽取？

参考实现直接接 `@langchain/openai`，没有 API Key 时每个 chunk 都抛错，
最后得到「有文档节点和 chunk、但没有实体」的空图，E2E 很难判断是
LLM 配置问题还是建图代码问题。

本版沿用 v3 Embedding 的思路：

- `KG_EXTRACTION_PROVIDER=mock`（默认）：解析正文中的显式标记，
  零成本、确定性，专门用于本地开发和 E2E；
- `KG_EXTRACTION_PROVIDER=openai`：调用任意 OpenAI 兼容
  `/chat/completions`，用 Zod 校验 JSON，真正从自然语言抽取。

mock 标记约定：

```text
[[E:财务部|ORGANIZATION|负责差旅报销审批|财务,Finance]]
[[R:财务部->差旅报销制度|RESPONSIBLE_FOR|0.9]]
```

- `E`：实体；字段依次为 `名称|类型|描述|别名(逗号分隔)`，后三项可省略；
- `R`：关系；字段依次为 `源实体->目标实体|关系类型|权重`，后两项可省略；
- 关系两端必须已经在同一批实体里出现，否则该关系被丢弃；
- 没有任何标记时返回空结果，但文档节点和 chunk 仍会写入 Neo4j。

这看起来「作弊」，但它和 mock embedding 是同一类东西：
**验证工程链路，而不是验证模型效果**。真实抽取质量在 v11/v12 再评估。

### 为什么不用 LangChain？

v5 只需要一个 HTTP 调用：

```text
POST {baseUrl}/chat/completions
{ model, temperature, response_format: {type:"json_object"}, messages }
```

直接 `fetch` 可以少引入 `@langchain/core` / `@langchain/openai` 两层依赖，
且与 `EmbeddingService` 的写法保持一致。Zod 负责运行时校验，
Neo4j 官方 driver 负责图数据库连接。

### 为什么 v5 不提供图谱接口？

参考实现的 v5 没有 `GET /graph`。原因：

- 图谱查询要处理 ACL、深度限制、节点去重、分页、空结果；
- 这些属于 v10「读取/搜索/图谱接口 + ACL」；
- v5 用 `cypher-shell` 手工验收图数据是否正确，接口留到 v10。

### 为什么 compose 里不装 APOC？

参考 compose 配了 `NEO4J_PLUGINS=["apoc"]`，但 v5 的所有 Cypher
（`MERGE` / `MATCH` / `DETACH DELETE` / `UNWIND`）都是 Neo4j 内置能力，
不需要 APOC。少一个插件就少一次启动时的外网下载和失败点。
后续真需要 APOC 再单独加。

---

## 1. 交付范围与目录

```text
package.json                         # + neo4j-driver + zod
docker-compose.yml                   # + neo4j 5.26-community
.env.example                         # + KG_LLM_* / KG_MAX_* / NEO4J_*

src/pipeline/
  kg-extraction.schema.ts            # 新增：实体/关系枚举、Zod、mock 标记解析
  extraction.service.ts              # 新增：mock / openai 两种抽取
  graph-build.service.ts             # 新增：Neo4j driver 生命周期 + 建图/删图
  types/pipeline.types.ts            # + ExtractedEntity / ExtractedRelation / ExtractionResult
  pipeline.orchestrator.ts           # + handleKgBuild / BUILD_ALL 加载
  pipeline.module.ts                 # + ExtractionService + GraphBuildService

src/mq/
  mq.constants.ts                    # + KG exchange / queue / rk
  messages/pipeline.messages.ts      # + KgBuildMessage
  rabbitmq.service.ts                # + KG 拓扑
  document-pipeline.publisher.ts     # afterPublish / afterUnpublish 各 + 1 条 KG 消息
  document-pipeline.consumer.ts      # + KG handler

src/document/
  document.service.ts                # 只更新注释：三条管道

docs/
  v5-kg-graph.md                     # 本任务卡
```

不改：

- `document.controller.ts`：v5 不新增 HTTP 接口；
- `search-index.service.ts` / `vector-index.service.ts`：v4 管道保持不变；
- `document/entities`、`schemas`：不新增表 / collection；
- `chunking.service.ts`：直接复用，保证 RAG 与 KG 分块一致。

---

## 2. T1 依赖与基础设施

### 2.1 依赖

```bash
pnpm add neo4j-driver zod
```

- `neo4j-driver@^6.2.0`：Bolt 协议官方驱动；
- `zod@^4.4.3`：校验 LLM 返回的 JSON，失败时能指出具体字段。

不需要 `@langchain/*`，理由见第 0 节。

### 2.2 `docker-compose.yml` 新增 Neo4j

```yaml
  neo4j:
    image: neo4j:5.26-community
    container_name: knowledge_hub_neo4j
    restart: unless-stopped
    ports:
      - "7474:7474"   # Web 管理界面
      - "7687:7687"   # Bolt（应用连接）
    environment:
      NEO4J_AUTH: neo4j/12345678
      NEO4J_server_memory_heap_initial__size: 256m
      NEO4J_server_memory_heap_max__size: 512m
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/neo4j/data:/data
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/neo4j/logs:/logs
    healthcheck:
      test: [ "CMD-SHELL", "cypher-shell -u neo4j -p 12345678 'RETURN 1' || exit 1" ]
      interval: 15s
      timeout: 10s
      retries: 10
      start_period: 30s
```

启动：

```bash
docker compose up -d neo4j
docker compose ps neo4j
docker logs --tail 20 knowledge_hub_neo4j
```

验收前确认：

```bash
docker exec knowledge_hub_neo4j cypher-shell -u neo4j -p 12345678 \
  "RETURN 'neo4j-ok' AS status"
```

### 2.3 `.env.example` 新增配置

```dotenv
# KG LLM 抽取：mock = 标记解析（默认，无需 Key）；openai = OpenAI 兼容接口
KG_EXTRACTION_PROVIDER=mock
KG_LLM_API_KEY=
KG_LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
KG_LLM_MODEL=qwen-plus
KG_LLM_TIMEOUT_MS=60000
KG_MAX_ENTITIES=12
KG_MAX_RELATIONS=15

# Neo4j（不可用时跳过图谱写入）
NEO4J_ENABLED=true
NEO4J_URI=bolt://localhost:7687
NEO4J_USER=neo4j
NEO4J_PASSWORD=12345678
```

配置解析规则（写进 `ExtractionService`）：

| 配置 | 回退顺序 | 默认 |
|---|---|---|
| API Key | `KG_LLM_API_KEY` → `OPENAI_API_KEY` → `LLM_API_KEY` → `DASHSCOPE_API_KEY` | 空 |
| Base URL | `KG_LLM_BASE_URL` → `OPENAI_BASE_URL` → `LLM_BASE_URL` | DashScope 兼容地址 |
| 模型 | `KG_LLM_MODEL` → `MODEL_NAME` → `LLM_MODEL` | `qwen-plus` |
| 超时 | `KG_LLM_TIMEOUT_MS` | `60000` ms |

`provider=openai` 且没有 Key 时**启动即报错**（与 `EmbeddingService` 一致，
配置错误早点暴露）；`provider=mock` 不需要 Key。

注意：本地 Neo4j 密码 `12345678` 只是 compose 的开发默认值，
生产环境必须换成强密码；不要把真实 Key 写进 `.env.example` 或代码。

---

## 3. T2 抽取 Schema 与两种 Provider

### 3.1 实体 / 关系枚举

`src/pipeline/kg-extraction.schema.ts`：

```ts
export const KG_ENTITY_TYPES = [
  'PERSON', 'ORGANIZATION', 'CONCEPT', 'DOCUMENT', 'PROCESS',
  'PRODUCT', 'LOCATION', 'TIME', 'POLICY', 'RESOURCE',
] as const;

export const KG_RELATION_TYPES = [
  'HAS_PART', 'BELONGS_TO', 'RELATED_TO', 'DEFINES', 'REQUIRES',
  'USES', 'RESPONSIBLE_FOR', 'PARTICIPATES_IN', 'LOCATED_IN',
  'OCCURS_AT', 'CAUSES', 'CONFLICTS_WITH',
] as const;
```

- `normalizeEntityType(raw)`：大写、去空格；不在枚举内回退 `CONCEPT`；
- `normalizeRelationType(raw)`：同上，回退 `RELATED_TO`；
- 不要把 LLM 返回的原始类型直接写进 Neo4j，否则同一类实体会出现
  `organization` / `ORGANIZATION` / `组织` 多种值。

### 3.2 Zod Schema

```ts
const extractedEntitySchema = z.object({
  name: z.string(),
  type: z.string().optional(),
  description: z.string().optional(),
  aliases: z.array(z.string()).optional(),
});

const extractedRelationSchema = z.object({
  source: z.string(),
  target: z.string(),
  relation: z.string().optional(),
  type: z.string().optional(),      // 兼容模型把字段写成 type
  weight: z.number().min(0).max(1).optional(),
});

export const kgExtractionResultSchema = z.object({
  entities: z.array(extractedEntitySchema),
  relations: z.array(extractedRelationSchema),
});
```

为什么 `type` / `relation` 用 `string` 而不是 enum：

- 模型经常返回中文类型或自造类型；
- enum 校验失败会丢掉**整块**抽取结果；
- 先用 string 收下，再 `normalize*` 归类，容错更高。

### 3.3 清洗与限流

`normalizeExtraction(parsed, maxEntities, maxRelations)` 做四件事：

1. 实体 `name.trim()`，空名丢弃；同名实体只保留第一次；
2. 实体数量截断到 `maxEntities`，关系截断到 `maxRelations`；
3. 关系两端必须出现在**清洗后的实体集合**里，否则丢弃（防止空节点）；
4. `weight` 缺省 0.5，`relation` 缺省 `RELATED_TO`。

返回值：

```ts
interface ExtractionResult {
  chunkId?: string;       // 由 GraphBuildService 回填
  entities: ExtractedEntity[];
  relations: ExtractedRelation[];
}
```

### 3.4 mock 解析

`mockExtract(content)`：

- 用正则找 `[[E:...]]` 和 `[[R:...]]`；
- 按 `|` 拆字段，忽略空字段；
- 解析后走同一个 `normalizeExtraction`；
- 没有任何标记返回空数组；
- 不做自然语言理解，不调用网络。

### 3.5 OpenAI 兼容调用

`ExtractionService` 构造：

```ts
this.provider = config.get('KG_EXTRACTION_PROVIDER', 'mock')
  .trim().toLowerCase();
if (this.provider !== 'mock' && this.provider !== 'openai') {
  throw new Error(`KG_EXTRACTION_PROVIDER 只支持 mock / openai：${...}`);
}
if (this.provider === 'openai' && !this.apiKey) {
  throw new Error('KG_EXTRACTION_PROVIDER=openai 时必须配置 KG_LLM_API_KEY');
}
```

`extract(content, heading, documentTitle)`：

1. 空正文 → `{entities:[], relations:[]}`；
2. mock → `mockExtract(content)`；
3. openai → `POST /chat/completions`：

```ts
{
  model,
  temperature: 0.1,
  response_format: { type: 'json_object' },
  messages: [
    { role: 'system', content: buildExtractionSystemPrompt(...) },
    { role: 'user', content: `文档标题...\n章节...\n内容:\n${content.slice(0, 4000)}` },
  ],
}
```

- 用 `AbortSignal.timeout(this.timeoutMs)`，超时直接抛错；
- 不重试：单块失败由 GraphBuildService 捕获，重试会把发布消费拖得更久；
- 兼容模型把 JSON 包在 ```json 代码块里：解析前去掉围栏；
- `JSON.parse` → `kgExtractionResultSchema.safeParse` → 失败时抛错并带前 200 字；
- 日志记录 `elapsed / chars / entities / relations`，不打印正文和 Key。

system prompt 要求：

- 只抽文中明确出现、有实际意义的实体；
- 泛化词（系统、功能、数据、问题）不抽；
- 实体名用原文，别名放 `aliases`；
- 关系必须有同句/邻句依据，`source/target` 必须是已抽实体；
- 每块最多 `maxEntities` / `maxRelations`；
- 未归类实体用 `CONCEPT`，未归类关系用 `RELATED_TO`；
- 只返回 JSON，关系字段名是 `relation`，不要写成 `type`。

---

## 4. T3 GraphBuildService

### 4.1 生命周期

```ts
@Injectable()
export class GraphBuildService implements OnModuleInit, OnModuleDestroy {
  private driver: Driver | null = null;
  private readonly enabled: boolean;
}
```

`onModuleInit`：

1. `NEO4J_ENABLED=false` → warn + return；
2. `neo4j.driver(uri, auth.basic(user, password), { connectionTimeout: 10_000 })`；
3. `verifyConnectivity()` 成功 → log；失败 → warn、`close()`、`driver=null`；
4. 任何日志都不能输出密码。

`onModuleDestroy`：`driver?.close()`。

### 4.2 单篇建图 `buildForDocument(doc)`

顺序非常重要：

```text
driver 不可用? → warn + return 0
正文为空?     → 先 deleteForDocument(doc.id)，再 return 0
deleteForDocument(doc.id)          // 先删旧图
session = driver.session()
MERGE KnowledgeDocument + SET 元数据
chunks = ChunkingService.chunk(...)
for chunk:
  MERGE DocumentChunk + MERGE (d)-[:HAS_CHUNK]->(c)
  try extract(chunk.content, chunk.heading, doc.title)
  catch → log + entities=[], relations=[]
  writeExtraction(session, {...extraction, chunkId})
close session
```

两个容易踩的坑：

- **空正文必须先删旧图**：参考实现直接 return，如果文档先发布、后把正文
  清空再发布，旧图谱会残留。v5 在空正文分支调用 `deleteForDocument`。
- **先删后建**：`MERGE` 只能防节点重复，不能防「旧关系 + 新关系」叠加；
  必须在建图前删除该文档的旧 chunk 和关系。

### 4.3 文档节点

```cypher
MERGE (d:KnowledgeDocument {id: $id})
SET d.title = $title,
    d.summary = $summary,
    d.categoryId = $categoryId,
    d.teamId = $teamId,
    d.authorId = $authorId,
    d.status = $status,
    d.isPublic = $isPublic,
    d.updatedAt = $now,
    d.createdAt = coalesce(d.createdAt, $createdAt)
```

- `id` 用业务雪花 ID 字符串，不用 Neo4j 内部自增 id；
- `teamId` / `isPublic` / `status` 先存下来，v10 ACL 会用到；
- `createdAt` 保留首次建图时间，重复发布不覆盖。

### 4.4 chunk 节点

```cypher
MERGE (c:DocumentChunk {chunkId: $chunkId})
SET c.documentId = $documentId,
    c.content = $content,
    c.heading = $heading,
    c.chunkIndex = $chunkIndex,
    c.totalChunks = $totalChunks,
    c.updatedAt = $now
WITH c
MATCH (d:KnowledgeDocument {id: $documentId})
MERGE (d)-[r:HAS_CHUNK]->(c)
SET r.chunkIndex = $chunkIndex
```

- `chunkId` 与 v3 的 ES `_id` 完全一致，后续可以把图谱 chunk 和向量块对齐；
- `content` 存带标题前缀的实际块文本，方便后续展示证据；
- `HAS_CHUNK` 边带 `chunkIndex`，按序号展示文档结构。

### 4.5 写入抽取结果

实体用一条 `UNWIND`，避免每个实体一次网络往返：

```cypher
UNWIND $entities AS e
MERGE (n:KnowledgeEntity {name: e.name})
ON CREATE SET n.type = e.type, n.description = e.description,
              n.aliases = e.aliases, n.createdAt = $now, n.updatedAt = $now
ON MATCH SET n.type = coalesce(e.type, n.type),
             n.description = CASE WHEN e.description <> ''
                                  THEN e.description ELSE n.description END,
             n.updatedAt = $now
WITH n, e
MATCH (c:DocumentChunk {chunkId: $chunkId})
MERGE (c)-[:MENTIONS]->(n)
```

关系同理：

```cypher
UNWIND $relations AS rel
MATCH (a:KnowledgeEntity {name: rel.source})
MATCH (b:KnowledgeEntity {name: rel.target})
MERGE (a)-[r:RELATED_TO]->(b)
ON CREATE SET r.relation = rel.relation, r.weight = rel.weight,
              r.createdAt = $now
ON MATCH SET r.relation = rel.relation,
             r.weight = coalesce(rel.weight, r.weight),
             r.updatedAt = $now
```

- 不要给每个关系建独立 Neo4j relationship type（如 `:RESPONSIBLE_FOR`），
  否则后续新增关系类型要重建 schema；统一 `RELATED_TO` + 属性 `relation`。
- 同名实体跨文档复用；`MENTIONS` 记录「哪个 chunk 提到它」。

### 4.6 删图 `deleteForDocument(documentId)`

```cypher
MATCH (d:KnowledgeDocument {id: $id})
OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:DocumentChunk)
DETACH DELETE c, d
```

然后清理孤儿实体：

```cypher
MATCH (e:KnowledgeEntity)
WHERE NOT (e)<-[:MENTIONS]-()
DETACH DELETE e
```

- `OPTIONAL MATCH`：没有 chunk 的文档也能删；
- `DETACH DELETE`：先删关系再删节点，避免「节点仍有关系」报错；
- 孤儿清理是**全局**的：只删没有任何 chunk 引用的实体；
  另一个文档还在提「财务部」时，这个实体不会被删；
- Neo4j 不可用时 warn 后 return，不抛错阻断删除消息。

### 4.7 批量建图

`buildBatch(docs)` 逐篇 `try/catch`：

- 一篇失败只记 `documentId` + 错误，继续下一篇；
- Orchestrator 不重复捕获（但 DELETE 分支仍要逐 ID 捕获）。

---

## 5. T4 MQ 契约与拓扑

### 5.1 常量

```ts
export const KG_GRAPH_EXCHANGE = 'kg.graph.exchange';
export const KG_GRAPH_QUEUE = 'kh.kg.graph.queue';
export const KG_RK_BUILD_BY_IDS = 'kg.graph.build.by_ids';
export const KG_RK_DELETE = 'kg.graph.delete';
```

### 5.2 消息

```ts
export type KgBuildType =
  | 'BUILD_ALL'
  | 'BUILD_BY_DOC_IDS'
  | 'DELETE_BY_DOC_IDS';

export interface KgBuildMessage {
  taskId: string;
  type: KgBuildType;
  documentIds?: string[];
}
```

- `BUILD_ALL`：从 PG 加载全部 `status=Published` 且未删除的文档，逐篇建图；
  用于重建整个图谱（v5 没有 HTTP 触发入口，手工投 MQ 或单测覆盖）；
- `BUILD_BY_DOC_IDS`：发布时投递，带 1 个文档 ID；
- `DELETE_BY_DOC_IDS`：删除 / 归档时投递，带 1 个文档 ID。

### 5.3 拓扑

```ts
await ch.assertExchange(KG_GRAPH_EXCHANGE, 'topic', { durable: true });
await ch.assertQueue(KG_GRAPH_QUEUE, { durable: true });
await ch.bindQueue(KG_GRAPH_QUEUE, KG_GRAPH_EXCHANGE, KG_RK_BUILD_BY_IDS);
await ch.bindQueue(KG_GRAPH_QUEUE, KG_GRAPH_EXCHANGE, KG_RK_DELETE);
```

- 构建 / 删除共用一个队列：都是「按文档 ID 操作图谱」，避免顺序问题；
- durable exchange / queue / persistent message，与 v3 保持一致；
- 日志改成 `RAG + Search + KG`。

### 5.4 Publisher

`afterPublish`：

```ts
await Promise.all([
  this.triggerRagReindex(document.id),
  this.triggerSearchIndex(document, content),
  this.triggerKgBuild(document.id),
]);
```

`afterUnpublish`：

```ts
await Promise.all([
  this.triggerRagDelete(documentId),
  this.triggerSearchDelete(documentId),
  this.triggerKgDelete(documentId),
]);
```

- KG 消息只带 ID，正文由消费侧查 Mongo；
- 投递失败只 log，不抛、不回滚；
- 日志格式与 RAG / Search 保持一致：`KG 建图已投递 / 投递失败`。

### 5.5 Consumer

构造函数里登记第三个 handler：

```ts
rabbit.registerHandler(KG_GRAPH_QUEUE, (message) => this.handleKg(message));
```

`handleKg` 解析 `KgBuildMessage`，日志打 `type / taskId / documentIds`，
然后调用 `orchestrator.handleKgBuild(body.type, body.documentIds)`。

---

## 6. T5 Orchestrator 与 Module

### 6.1 `PipelineDocument` 补字段

```ts
viewCount?: number;
likeCount?: number;
commentCount?: number;
```

图谱暂时不用，但统一 DTO 后，后续接口不需要再加一套映射。

### 6.2 `handleKgBuild`

```ts
async handleKgBuild(type: string, documentIds?: string[]) {
  if (type === 'DELETE_BY_DOC_IDS') {
    if (!documentIds?.length) { warn; return; }
    for (const id of documentIds) {
      try { await graph.deleteForDocument(id); }
      catch (e) { log; }       // 一个删除失败不影响其余 ID
    }
    return;
  }

  const docs =
    type === 'BUILD_BY_DOC_IDS' && documentIds?.length
      ? await this.loadDocumentsByIds(documentIds)
      : type === 'BUILD_ALL'
        ? await this.loadAllPublishedDocuments()
        : [];

  if (!docs.length) { warn; return; }
  await graph.buildBatch(docs);   // 内部逐篇 catch
}
```

### 6.3 `loadAllPublishedDocuments`

```ts
const docs = await this.em.find(DocumentEntity, {
  where: { deleted: false, status: DocumentStatus.Published },
  order: { createdAt: 'ASC' },
});
```

- 只建已发布文档，草稿 / 待审核 / 归档不进图；
- 每篇仍走 `contentModel.findOne(...).lean()` 取正文；
- 抽一个 `toPipelineDoc(doc, content)` helper，避免两处重复拼字段。

### 6.4 Module

```ts
providers: [
  ...,
  ExtractionService,
  GraphBuildService,
  PipelineOrchestrator,
],
exports: [
  PipelineOrchestrator,
  VectorIndexService,
  SearchIndexService,
  GraphBuildService,
],
```

`GraphBuildService` 导出给后续版本或管理脚本复用。

### 6.5 DocumentService

只改注释：发布触发「RAG + Search + KG」，删除清理「kh_chunk + kh_document + Neo4j」。
业务逻辑不变，仍然「先落库、再投递、失败只记日志」。

---

## 7. T6 单元测试

### 7.1 `kg-extraction.schema.spec.ts`

至少 6 条：

1. `normalizeEntityType` 大小写 / 未知值 → `CONCEPT`；
2. `normalizeRelationType` 未知值 → `RELATED_TO`；
3. mock 标记解析出实体（含描述、别名）；
4. mock 标记解析出关系，权重默认 0.5；
5. 关系端点不在实体集合 → 丢弃；
6. 实体 / 关系超上限被截断；空标记返回空数组。

### 7.2 `extraction.service.spec.ts`

1. `provider=mock` 且无 Key 时正常构造；
2. `extract` 对带标记正文返回实体关系；
3. 空正文直接返回空结果，不调用解析；
4. `provider=openai` 缺 Key → 构造抛错；
5. 非法 provider → 构造抛错。

### 7.3 `pipeline.orchestrator.kg.spec.ts`

1. `DELETE_BY_DOC_IDS` 逐 ID 调 `deleteForDocument`；
2. 某个 ID 删除抛错时继续删后续 ID；
3. `BUILD_BY_DOC_IDS` 加载文档后调 `buildBatch`；
4. `BUILD_ALL` 调 `em.find` 并加载全部已发布文档；
5. 未知类型 / 空 ID → 不调用 graph，不抛错。

### 7.4 更新已有测试

- `document-pipeline.publisher.spec.ts`：
  - `afterPublish` 从 2 条变 3 条，KG exchange / `BUILD_BY_DOC_IDS`；
  - `afterUnpublish` 从 2 条变 3 条，KG exchange / `DELETE_BY_DOC_IDS`；
- `pipeline.orchestrator.search.spec.ts`：构造器多传 `GraphBuildService` mock。

---

## 8. T7 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

要求：

- build 通过；
- lint exit 0（允许既有 `no-misused-spread` 告警，不新增错误）；
- test 全绿，且新增 KG 测试覆盖上面的分支。

---

## 9. T8 端到端验收

### 9.1 环境

```bash
docker compose up -d neo4j
docker compose ps neo4j
# 应用用 mock 抽取，Neo4j 密码用 compose 的开发值
NEO4J_PASSWORD=12345678 KG_EXTRACTION_PROVIDER=mock \
  PORT=3100 pnpm start:prod
```

不要读取或打印现有 `.env`；验收需要的非敏感配置通过进程环境变量覆盖。

### 9.2 正常建图

文档 A 正文包含：

```text
## 差旅报销

差旅报销制度由财务部负责，适用于全体员工。

[[E:财务部|ORGANIZATION|负责差旅报销审批|财务,Finance]]
[[E:差旅报销制度|POLICY|规定报销标准与审批流程]]
[[E:员工|PERSON|适用对象]]
[[R:财务部->差旅报销制度|RESPONSIBLE_FOR|0.9]]
[[R:差旅报销制度->员工|APPLIES_TO|0.8]]
```

发布 A 后等待消费，验收：

```cypher
MATCH (d:KnowledgeDocument {id:'<A>'}) RETURN d;
MATCH (d:KnowledgeDocument {id:'<A>'})-[:HAS_CHUNK]->(c) RETURN count(c);
MATCH (d:KnowledgeDocument {id:'<A>'})-[:HAS_CHUNK]->(c)-[:MENTIONS]->(e)
RETURN e.name, e.type;
MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b)
RETURN a.name, r.relation, b.name, r.weight;
```

期望：

- 文档节点 1 个，`title/status/teamId/isPublic` 正确；
- chunk 数量与 `kh_chunk` 中该文档的块数一致；
- `财务部`（ORGANIZATION）、`差旅报销制度`（POLICY）、`员工`（PERSON）
  各 1 个节点，均有 `MENTIONS`；
- `财务部 -[RESPONSIBLE_FOR]-> 差旅报销制度` 存在，weight≈0.9；
- `差旅报销制度 -[APPLIES_TO]-> 员工` 存在：`APPLIES_TO` 不在枚举内，
  应被 normalize 成 `RELATED_TO` 边属性，而不是丢弃。

### 9.3 幂等 / 更新

- 重复发布 A：文档 / chunk / 实体 / 关系数量不变，`chunkId` 不变；
- 修改 A 标题后重新发布：同一个文档节点，`title` 更新，节点数不增。

### 9.4 空正文与删除清理

空正文：

1. 文档 B 先带标记发布，确认图存在；
2. PATCH 正文为 `''`，再 `PUT publish`；
3. 期望 B 的文档节点、chunk、MENTIONS 全部删除；
   仅被 B 提及的实体被孤儿清理删掉；仍被 A 提及的实体保留。

删除：

- `DELETE /documents/:id` 后 B 图数据清空；
- 重复删除 HTTP 404；
- 另一篇文档的图不受影响。

### 9.5 共享实体

文档 A、C 都提及 `[[E:财务部|ORGANIZATION]]`：

- 图谱中 `财务部` 只有 1 个节点，`MENTIONS` 来自两个 chunk；
- 删除 C 后 `财务部` 仍在（A 还在引用）；
- 删除 A 后 `财务部` 被孤儿清理删除。

### 9.6 降级

| 场景 | 期望 |
|---|---|
| `NEO4J_ENABLED=false` | 应用正常启动；发布 / 删除 200；无图写入；日志「Neo4j 已禁用」 |
| Neo4j 未启动 | 应用启动 warn「Neo4j 不可用」；发布 / 删除 200；不阻断 RAG / Search |
| 消费过程中 Neo4j 宕机 | 建图 / 删图失败只记日志；消费者不崩溃；消息按策略 nack / ack |
| `RABBITMQ_ENABLED=false` | 发布 / 删除 200；三条管道均不投递；无图写入 |
| `KG_EXTRACTION_PROVIDER=openai` 且无 Key | 启动失败并明确提示缺 Key（配置错误 fail-fast） |

### 9.7 v1–v4 回归

- v1：创建 / 列表 / 详情 / PATCH / 软删 / 删除后 404；
- v2：md / txt / pdf 上传 201，RustFS URL 200；
- v3：`kh_chunk` 写入，kNN 自检索 top1 命中自身；
- v4：`kh_document` 写入，按唯一 token 搜索命中；
- v5 新增第三队列 `kh.kg.graph.queue`：`consumers=1`、`messages=0`、无 unacked。

### 9.8 清理

- 验收文档全部软删；
- ES `kh_chunk` / `kh_document` 测试记录清零；
- Neo4j 中验收文档节点与孤儿实体清零；
- 临时脚本 / JSON 删除；
- 记录 commit 与 tag 前，先确认 queue 无积压。

---

## 10. 推荐实现顺序（照这个做，少返工）

1. **T1 基础设施**：装依赖 → compose 起 Neo4j → cypher-shell 连通；
2. **T2 Schema**：先写纯函数 + 单测，不碰 Neo4j；
3. **T2 Extraction**：mock provider 先通，openai provider 留配置；
4. **T3 GraphBuild**：先用 cypher-shell 手工跑一遍建图/删图 SQL，
   再写 service，最后用 E2E 验证；
5. **T4 MQ**：常量 → 消息 → 拓扑 → publisher → consumer；
6. **T5 Orchestrator**：先写单测覆盖 DELETE / BUILD_ALL 分支；
7. **T6 单测**：补齐全部新测试，更新两个旧测试的构造器；
8. **T7 静态**：build / lint / test 三连；
9. **T8 E2E**：正常 → 幂等 → 空正文 → 删除 → 共享实体 → 降级 → 回归；
10. **收尾**：清数据、更新 PROGRESS、更新画布，等确认后再 commit/tag。

---

## 11. 验收清单（逐项打勾）

- [x] `pnpm build` 通过
- [x] `pnpm lint` exit 0
- [x] `pnpm test` 全绿（新增 KG 用例）
- [x] Neo4j 容器 healthy
- [x] 发布文档 → 图节点 / chunk / 实体 / 关系正确
- [x] 重复发布幂等（数量、chunkId 不变）
- [x] 修改元数据重建 → 同一节点被更新
- [x] 空正文重建 → 旧图删除
- [x] 删除文档 → 图清理 + 孤儿实体清理
- [x] 共享实体不被误删
- [x] Neo4j 禁用 / 宕机降级不阻断发布
- [x] MQ 禁用降级
- [x] v1–v4 回归通过
- [x] 队列无积压、ES / Neo4j 测试数据清零
- [x] PROGRESS 与本任务卡标记完成
- [x] 画布 v5 区块更新

> 验收完成于 2026-12-07；用户确认「v5 完成了」后已执行 `commit 7f9834c` + `tag learn-v5`（2026-12-08）。
