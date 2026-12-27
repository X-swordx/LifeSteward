# v4 · ES 文档全文索引（发布后双管道）

> 目标：文档「发布 / 删除」后，除了已有的 RAG 向量管道，
> 再异步维护一份**文档级全文索引** `kh_document`：
>
> **RabbitMQ → Search 消费者 → Elasticsearch `kh_document`**
>
> v4 只负责「把可搜索的文档快照写进 ES / 从 ES 删除」，
> 真正的搜索接口、ACL、混合检索分别在 v10 / v11。

## 0. 先理解：为什么需要第二个索引

v3 已经有一个 `kh_chunk`：

- 一条记录 = 一个**文本块**
- 有 `embedding`，用于 kNN / 语义检索
- 正文被切碎，适合 RAG，不适合展示「一篇文档」的搜索结果

v4 新增一个 `kh_document`：

- 一条记录 = 一篇**完整文档**（文档级快照）
- 没有 embedding，用于关键词 / 全文检索
- `_id` 直接使用文档的雪花 ID，天然幂等
- 正文只带前 1000 字，控制 MQ 消息体积

两个索引的关系：

```text
                        ┌─────────────────────────────┐
PUT /documents/:id/publish
                        │                             │
                        ├─ RAG 管道 ────────────────►│ kh_chunk（块 + 向量）
                        │   分块 → Embedding → bulk   │
                        │                             │
                        └─ Search 管道 ─────────────►│ kh_document（整篇快照）
                            消息带快照 → index        │
```

删除 / 下架时同理，两条管道分别清理两个索引。

### v4 的四条工程原则

1. **两个索引、两个用途**：`kh_chunk` 给语义检索，`kh_document` 给关键词搜索。
   不要把整篇正文塞进 `kh_chunk`，也不要把 chunk 写进 `kh_document`。
2. **一条文档一条记录**：`kh_document._id = document.id`，
   重复发布是覆盖，不是新增。
3. **消息带快照**：Search 消息直接携带文档快照（标题/摘要/正文前 1000 字），
   消费者不需要再回查 PG + Mongo；消息体要小，但足够写索引。
4. **失败不回滚**：发布 / 删除的主数据状态以 PG / Mongo 为准；
   MQ 或 ES 失败只记日志，之后重新发布（或重新删除）修复派生数据。

### 为什么 v4 不提供搜索接口？

参考实现的 v4 只做「写索引」，没有新增 `GET /documents/search`。
原因：

- 搜索接口还要处理分页、排序、高亮、ACL、空结果、ES 故障降级；
- 这些是 v10「读取 / 搜索接口 + ACL」的内容；
- v4 先用 ES 的 `_search` 手工验收索引是否正确，接口留到 v10。

### 为什么 v4 不装 IK？

`kh_document` 的 `title` / `summary` / `content` 先用 ES 内置 `standard` analyzer。
中文会被拆成单字，能搜到但精度一般；IK 分词（`ik_max_word` / `ik_smart`）
留到 v10 搜索接口一起升级，因为：

- 装 IK 需要 ES 插件、重启容器、重建索引；
- v4 的验收目标是「索引文档写对、能按关键词查到」，不是最终搜索质量；
- 参考实现的 v4 也没有 IK，v10 才加。

如果确实想提前装 IK，见第 10 节的可选说明；默认不装。

---

## 1. 交付范围与目录

```text
src/mq/
  mq.constants.ts                    # + search exchange / queue / rk
  messages/pipeline.messages.ts      # + DELETE_BY_DOC_IDS + SearchIndexMessage
  rabbitmq.service.ts                # 拓扑扩展（新增 search 交换机/队列/绑定）
  document-pipeline.publisher.ts     # afterPublish 双投递 + afterUnpublish
  document-pipeline.consumer.ts      # 新增 search handler
  mq.module.ts                       # 不需要改（provider 已在里面）

src/pipeline/
  search-index.service.ts            # 新增：kh_document 索引
  pipeline.orchestrator.ts           # + handleSearchIndex / RAG delete
  pipeline.module.ts                 # + SearchIndexService

src/document/
  document.service.ts                # publish 传正文；remove 后清索引

docs/
  v4-es-fulltext.md                  # 本任务卡
```

不改：

- `docker-compose.yml`：复用 v3 的 RabbitMQ / ES，不新增容器
- `package.json`：不新增依赖
- `.env.example`：复用现有 `RABBITMQ_*` / `ELASTICSEARCH_*`，不新增变量
- `document.controller.ts`：v4 不新增 HTTP 接口

---

## 2. T1 设计决策

### 2.1 `kh_document` 字段与 mapping

| 字段 | ES 类型 | 说明 |
|---|---|---|
| `id` | `keyword` | 文档雪花 ID 字符串，也是 `_id` |
| `title` | `text` | 标题，后续检索时权重最高 |
| `summary` | `text` | 用户摘要（可空） |
| `content` | `text` | 正文前 1000 字（可空） |
| `tags` | `keyword` | 逗号分隔标签，v4 不拆分 |
| `status` | `integer` | 0 草稿 / 1 发布 / 2 归档 |
| `categoryId` | `keyword` | 分类 ID 字符串 |
| `authorId` | `keyword` | 作者 ID 字符串 |
| `teamId` | `keyword` | 团队 ID 字符串（v10 ACL 会用到） |
| `isPublic` | `boolean` | 是否公开（v4 只存，不做过滤） |
| `publishTime` | `date` | ISO-8601；草稿为 null |
| `createdAt` | `date` | ISO-8601 |
| `updatedAt` | `date` | ISO-8601 |
| `indexedAt` | `date` | 写入时间，由服务生成 |

注意：

- 所有 `*Id` 和 `id` 都用 `keyword`。雪花 ID 是字符串，不要给 ES 当数字。
- `publishTime` / `createdAt` / `updatedAt` 必须是 ISO 字符串。
- `tags` 在 v4 是「整串 keyword」，搜索 `tags` 只能精确匹配整串；
  拆分标签、标签聚合留到后续版本。
- `teamId` / `isPublic` 在 v4 只是写进索引，**不做任何权限过滤**；
  不要误以为写了这两个字段就等于做了 ACL。

### 2.2 消息契约

RAG 消息（扩展 v3 的 `ReindexMessage`）：

```ts
export type ReindexType = 'BY_DOC_IDS' | 'DELETE_BY_DOC_IDS';
```

- `BY_DOC_IDS`：重建向量块
- `DELETE_BY_DOC_IDS`：按文档 ID 删除向量块（文档已软删，不能再查 PG）

Search 消息（新增）：

```ts
export type SearchIndexType = 'INDEX' | 'DELETE';

export interface SearchIndexMessage {
  taskId: string;
  type: SearchIndexType;
  documentId: string;
  /** INDEX 时携带；DELETE 时可省略 */
  document?: Record<string, unknown>;
}
```

为什么 Search 的 `INDEX` 要带快照？

- 消费者不需要再查 PG / Mongo，天然避免「文档已删但消息还在」的竞态；
- 消息体只带 1000 字正文，不会撑爆 MQ；
- 删除消息只带 ID，消费者直接按 `_id` 删 ES。

### 2.3 两个 Exchange / 两个 Queue

| 管道 | Exchange | Queue | Routing Key |
|---|---|---|---|
| RAG 重建 | `rag.reindex.exchange` | `kh.rag.reindex.queue` | `rag.reindex.by_ids` |
| RAG 删除 | 同上 | 同上 | `rag.reindex.delete` |
| Search 写入 | `search.index.exchange` | `kh.search.index.queue` | `search.index.document` |
| Search 删除 | 同上 | 同上 | `search.index.delete` |

设计取舍：

- **每个管道一个 exchange / queue**：RAG 和 Search 的消费速率、失败重试、
  监控指标可以独立演进；
- RAG 删除与重建共用一个队列：都是「按文档 ID 操作 kh_chunk」，
  用一个队列避免顺序问题；
- Search 的写入/删除共用一个队列：按 `_id` upsert / delete，天然幂等。

---

## 3. T2 MQ 拓扑与消息

### 3.1 扩展 `src/mq/mq.constants.ts`

把文件改成：

```ts
/** RAG 重建索引交换机：生产者只投递到这里 */
export const RAG_REINDEX_EXCHANGE = 'rag.reindex.exchange';
/** 文档级搜索索引交换机 */
export const SEARCH_INDEX_EXCHANGE = 'search.index.exchange';

/** 消费者真正读取的队列；kh. 前缀避免和本机其他项目撞名 */
export const RAG_REINDEX_QUEUE = 'kh.rag.reindex.queue';
export const SEARCH_INDEX_QUEUE = 'kh.search.index.queue';

/** RAG：按文档 ID 重建 / 删除 */
export const RAG_RK_BY_IDS = 'rag.reindex.by_ids';
export const RAG_RK_DELETE = 'rag.reindex.delete';

/** Search：写入 / 删除文档快照 */
export const SEARCH_RK_INDEX = 'search.index.document';
export const SEARCH_RK_DELETE = 'search.index.delete';
```

注意 `RAG_RK_DELETE` 和 `SEARCH_RK_DELETE` 是两个不同字符串，
不要图省事复用同一个 routing key。

### 3.2 扩展 `src/mq/messages/pipeline.messages.ts`

```ts
export type ReindexType = 'BY_DOC_IDS' | 'DELETE_BY_DOC_IDS';

export interface ReindexMessage {
  taskId: string;
  type: ReindexType;
  documentIds?: string[];
}

export type SearchIndexType = 'INDEX' | 'DELETE';

export interface SearchIndexMessage {
  taskId: string;
  type: SearchIndexType;
  documentId: string;
  /** INDEX 时附带的文档快照；DELETE 时可省略 */
  document?: Record<string, unknown>;
}
```

保留原来的注释即可，另外补一句：

- `ReindexMessage` 只放 ID，正文由 RAG 消费侧从 Mongo 查；
- `SearchIndexMessage` 的 `INDEX` 必须带快照，`DELETE` 只要 ID。

### 3.3 扩展 `src/mq/rabbitmq.service.ts` 的 `assertTopology`

在现有 RAG 三行后面补：

```ts
// RAG 删除：和重建共用一个队列，多绑一个 routing key
await ch.bindQueue(RAG_REINDEX_QUEUE, RAG_REINDEX_EXCHANGE, RAG_RK_DELETE);

// Search 管道
await ch.assertExchange(SEARCH_INDEX_EXCHANGE, 'topic', { durable: true });
await ch.assertQueue(SEARCH_INDEX_QUEUE, { durable: true });
await ch.bindQueue(
  SEARCH_INDEX_QUEUE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_RK_INDEX,
);
await ch.bindQueue(
  SEARCH_INDEX_QUEUE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_RK_DELETE,
);
```

并把日志改成：

```ts
this.logger.log(
  `RabbitMQ 拓扑已声明（RAG + Search）：rag=${RAG_REINDEX_QUEUE}, search=${SEARCH_INDEX_QUEUE}`,
);
```

要点：

- `assertExchange` / `assertQueue` 都是幂等的，重复声明同名同参数不会报错；
- 已存在的 `kh.rag.reindex.queue` 会自动多一条 `rag.reindex.delete` 绑定；
- 不要为新管道改 `RabbitMqService` 的连接 / ack 逻辑，它已经按 queue 注册 handler。

---

## 4. T3 SearchIndexService

新建 `src/pipeline/search-index.service.ts`。它和 `VectorIndexService` 类似，
但只写 `kh_document`，不碰向量：

```ts
import { Client } from '@elastic/elasticsearch';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

const ES_DOCUMENT_INDEX = 'kh_document';

/**
 * 文档级全文搜索索引。
 *
 * - 一条文档一条记录，_id = document.id
 * - 与 kh_chunk 独立：这里是整篇文档快照，给关键词搜索用
 * - ES 不可用时跳过写入，不影响发布 / 删除
 */
@Injectable()
export class SearchIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchIndexService.name);

  private readonly enabled: boolean;
  private readonly node: string;

  private es: Client | null = null;

  constructor(config: ConfigService) {
    this.enabled =
      config.get<string>('ELASTICSEARCH_ENABLED', 'true') !== 'false';
    this.node = config.get<string>(
      'ELASTICSEARCH_NODE',
      'http://localhost:9200',
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn('Elasticsearch 已禁用，搜索索引将跳过写入');
      return;
    }

    try {
      this.es = new Client({ node: this.node });
      const health = await this.es.cluster.health();
      this.logger.log(
        `SearchIndex Elasticsearch 已连接：status=${health.status}`,
      );
      await this.ensureIndex();
    } catch (error) {
      const message = this.errorMessage(error);
      this.logger.warn(`Elasticsearch 不可用，搜索索引将跳过写入：${message}`);
      await this.es?.close().catch(() => undefined);
      this.es = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.es?.close().catch((error: unknown) => {
      this.logger.warn(
        `关闭 SearchIndex ES 客户端失败：${this.errorMessage(error)}`,
      );
    });
    this.es = null;
  }

  /**
   * Upsert 一篇文档的搜索记录。
   * 同一 document.id 重复写入会覆盖，不会产生第二条记录。
   */
  async indexDocument(doc: Record<string, unknown>): Promise<void> {
    if (!this.es) {
      this.logger.warn(
        `跳过搜索索引写入（ES 不可用）：documentId=${String(doc.id)}`,
      );
      return;
    }

    const id = String(doc.id);
    await this.es.index({
      index: ES_DOCUMENT_INDEX,
      id,
      document: {
        ...doc,
        indexedAt: new Date().toISOString(),
      },
      refresh: true,
    });

    this.logger.log(`搜索索引已写入 ES：documentId=${id}`);
  }

  /** 下架 / 删除时从 ES 移除；文档本来没索引过（404）也算成功 */
  async deleteDocument(documentId: string): Promise<void> {
    if (!this.es) {
      this.logger.warn(
        `跳过搜索索引删除（ES 不可用）：documentId=${documentId}`,
      );
      return;
    }

    try {
      await this.es.delete({
        index: ES_DOCUMENT_INDEX,
        id: documentId,
        refresh: true,
      });
      this.logger.log(`搜索索引已删除：documentId=${documentId}`);
    } catch (error) {
      if (this.isNotFound(error)) {
        this.logger.log(`搜索索引不存在，视为已删除：documentId=${documentId}`);
        return;
      }
      this.logger.error(
        `搜索索引删除失败：documentId=${documentId}，${this.errorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /** 索引不存在则创建 mapping；已有索引不做自动迁移 */
  private async ensureIndex(): Promise<void> {
    if (!this.es) {
      return;
    }

    const exists = await this.es.indices.exists({ index: ES_DOCUMENT_INDEX });
    if (exists) {
      return;
    }

    await this.es.indices.create({
      index: ES_DOCUMENT_INDEX,
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
      },
      mappings: {
        properties: {
          id: { type: 'keyword' },
          title: { type: 'text' },
          summary: { type: 'text' },
          content: { type: 'text' },
          tags: { type: 'keyword' },
          status: { type: 'integer' },
          categoryId: { type: 'keyword' },
          authorId: { type: 'keyword' },
          teamId: { type: 'keyword' },
          isPublic: { type: 'boolean' },
          publishTime: { type: 'date' },
          createdAt: { type: 'date' },
          updatedAt: { type: 'date' },
          indexedAt: { type: 'date' },
        },
      },
    });

    this.logger.log(`ES 文档索引已创建：${ES_DOCUMENT_INDEX}`);
  }

  private isNotFound(error: unknown): boolean {
    const typed = error as {
      meta?: { statusCode?: number };
      statusCode?: number;
    };
    return typed.meta?.statusCode === 404 || typed.statusCode === 404;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
```

几个容易忽略的点：

1. `deleteDocument` 里 404 不报警：
   文档从未发布过、或重复删除时，ES 里本来就没有这条记录，属于幂等成功。
2. `indexDocument` 不做「先查再写」：
   `_id` 固定，ES 的 index API 本身就是 upsert。
3. `refresh: true` 是为了验收立刻可见：
   生产环境可以去掉，改由定时 refresh，不要把它当成常规性能配置。
4. 已有 `kh_document` 不会被自动改 mapping：
   如果之前用旧 mapping 建过，先手工删除索引、重启应用再重建（见第 10 节）。

---

## 5. T4 PipelineOrchestrator

### 5.1 注入 SearchIndexService

构造函数增加一个依赖：

```ts
constructor(
  @InjectEntityManager()
  private readonly em: EntityManager,
  @InjectModel(DocumentContent.name)
  private readonly contentModel: Model<DocumentContentDocument>,
  private readonly chunking: ChunkingService,
  private readonly embedding: EmbeddingService,
  private readonly vectorIndex: VectorIndexService,
  private readonly searchIndex: SearchIndexService,
) {}
```

### 5.2 RAG 处理增加删除分支

`handleRagReindex` 开头加：

```ts
if (type === 'DELETE_BY_DOC_IDS') {
  if (!documentIds?.length) {
    this.logger.warn('RAG 删除消息缺少 documentIds，跳过');
    return;
  }
  for (const id of documentIds) {
    await this.vectorIndex.deleteByDocId(id);
  }
  return;
}
```

顺序很重要：

- **先处理 DELETE_BY_DOC_IDS，再判断 BY_DOC_IDS**；
- 删除消息不能走 `loadDocumentsByIds`：文档已经软删，PG 查不到；
- 删除只按 ID 清理 `kh_chunk`，失败由 `deleteByDocId` 自己记日志。

### 5.3 新增 Search 处理

```ts
/**
 * 处理 Search 索引消息。
 *
 * INDEX：消息已带快照，直接写 kh_document；
 * DELETE：按 documentId 删除 kh_document。
 */
async handleSearchIndex(
  type: string,
  documentId: string,
  document?: Record<string, unknown>,
): Promise<void> {
  if (!documentId) {
    this.logger.warn(`Search 消息缺少 documentId：type=${type}`);
    return;
  }

  if (type === 'DELETE') {
    await this.searchIndex.deleteDocument(documentId);
    return;
  }

  if (type === 'INDEX') {
    if (!document) {
      this.logger.warn(
        `Search INDEX 消息缺少 document 快照：documentId=${documentId}`,
      );
      return;
    }
    await this.searchIndex.indexDocument(document);
    return;
  }

  this.logger.warn(`忽略未支持的 Search 消息：type=${type}`);
}
```

要点：

- Search 消费侧**不加载 PG / Mongo**，避免文档已删时的竞态；
- `INDEX` 缺快照只 warn，不抛错，避免毒消息反复 nack；
- `DELETE` 不要求快照，消息体最小。

### 5.4 注册 SearchIndexService

`src/pipeline/pipeline.module.ts`：

```ts
providers: [
  ChunkingService,
  EmbeddingService,
  VectorIndexService,
  SearchIndexService,
  PipelineOrchestrator,
],
exports: [PipelineOrchestrator, VectorIndexService, SearchIndexService],
```

`MqModule` 已经 `imports: [PipelineModule]`，不需要再改。

---

## 6. T5 Publisher / Consumer

### 6.1 `DocumentPipelinePublisher`

完整替换为：

```ts
import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import {
  RAG_REINDEX_EXCHANGE,
  RAG_RK_BY_IDS,
  RAG_RK_DELETE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_RK_DELETE,
  SEARCH_RK_INDEX,
} from './mq.constants.js';
import type {
  ReindexMessage,
  SearchIndexMessage,
} from './messages/pipeline.messages.js';
import { RabbitMqService } from './rabbitmq.service.js';

@Injectable()
export class DocumentPipelinePublisher {
  private readonly logger = new Logger(DocumentPipelinePublisher.name);

  constructor(private readonly rabbit: RabbitMqService) {}

  /**
   * 发布成功后并行投递 RAG 重建 + Search 写入。
   * content 来自 Mongo 正文，只截前 1000 字放进 Search 快照。
   */
  async afterPublish(
    document: DocumentEntity,
    content?: string | null,
  ): Promise<void> {
    await Promise.all([
      this.triggerRagReindex(document.id),
      this.triggerSearchIndex(document, content),
    ]);
  }

  /** 软删 / 下架后并行投递 RAG 删除 + Search 删除 */
  async afterUnpublish(documentId: string): Promise<void> {
    await Promise.all([
      this.triggerRagDelete(documentId),
      this.triggerSearchDelete(documentId),
    ]);
  }

  private async triggerRagReindex(documentId: string): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),
      type: 'BY_DOC_IDS',
      documentIds: [documentId],
    };
    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_BY_IDS,
      message,
    );
    this.logger.log(
      `RAG 重建索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  private async triggerRagDelete(documentId: string): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),
      type: 'DELETE_BY_DOC_IDS',
      documentIds: [documentId],
    };
    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_DELETE,
      message,
    );
    this.logger.log(
      `RAG 删除索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}`,
    );
  }

  /**
   * Search 消息直接带文档快照，消费者无需回查 PG / Mongo。
   * content 只截前 1000 字，控制消息体积。
   */
  private async triggerSearchIndex(
    document: DocumentEntity,
    content?: string | null,
  ): Promise<void> {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'INDEX',
      documentId: document.id,
      document: this.buildSearchIndexData(document, content),
    };
    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_INDEX,
      message,
    );
    this.logger.log(
      `ES 搜索索引${ok ? '已投递' : '投递失败'}：documentId=${document.id}, taskId=${message.taskId}`,
    );
  }

  private async triggerSearchDelete(documentId: string): Promise<void> {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'DELETE',
      documentId,
    };
    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_DELETE,
      message,
    );
    this.logger.log(
      `ES 搜索索引删除${ok ? '已投递' : '投递失败'}：documentId=${documentId}`,
    );
  }

  /** 组装写入 ES kh_document 的文档快照 */
  private buildSearchIndexData(
    document: DocumentEntity,
    content?: string | null,
  ): Record<string, unknown> {
    const contentPreview =
      content && content.length > 1000
        ? content.substring(0, 1000)
        : content || null;

    return {
      id: document.id,
      title: document.title,
      summary: document.summary ?? null,
      content: contentPreview,
      categoryId: document.categoryId ?? null,
      tags: document.tags ?? null,
      status: document.status,
      isPublic: document.isPublic,
      viewCount: document.viewCount,
      likeCount: document.likeCount,
      commentCount: document.commentCount,
      authorId: document.authorId ?? null,
      teamId: document.teamId ?? null,
      publishTime: document.publishTime?.toISOString() ?? null,
      createdAt: document.createdAt?.toISOString() ?? null,
      updatedAt: document.updatedAt?.toISOString() ?? null,
    };
  }
}
```

注意 `afterPublish` 由 `Promise.all` 并行投递：

- 两条消息互相独立，一条失败不影响另一条；
- `rabbit.publish` 失败返回 `false`，只记日志；
  如果 RabbitMqService 内部抛错，`Promise.all` 会把异常抛给调用方，
  `DocumentService` 已有 try/catch，会让发布照常成功。

### 6.2 `DocumentPipelineConsumer`

构造函数注册两个 queue：

```ts
constructor(
  rabbit: RabbitMqService,
  private readonly orchestrator: PipelineOrchestrator,
) {
  rabbit.registerHandler(RAG_REINDEX_QUEUE, (message) =>
    this.handleRag(message),
  );
  rabbit.registerHandler(SEARCH_INDEX_QUEUE, (message) =>
    this.handleSearch(message),
  );
}
```

新增：

```ts
private async handleSearch(message: ConsumeMessage): Promise<void> {
  const body = this.parseJson<SearchIndexMessage>(message);

  this.logger.log(
    `[Search] 收到索引消息：type=${body.type}, taskId=${body.taskId}, documentId=${body.documentId}`,
  );

  await this.orchestrator.handleSearchIndex(
    body.type,
    body.documentId,
    body.document,
  );
}

private parseJson<T>(message: ConsumeMessage): T {
  return JSON.parse(message.content.toString('utf8')) as T;
}
```

`handleRag` 可以复用同一个 `parseJson`，不用改业务逻辑。

要点：

- 两个 `registerHandler` 都必须在构造函数里执行，
  早于 `RabbitMqService.onModuleInit` 的 `bindConsumers`；
- 不要在 `onModuleInit` 里注册，provider 初始化顺序不保证。

---

## 7. T6 DocumentService 接线

### 7.1 publish 传正文

在 `publish(id)` 中，投递调用从：

```ts
await this.pipelinePublisher.afterPublish(saved);
```

改成：

```ts
await this.pipelinePublisher.afterPublish(saved, content);
```

`content` 已在保存后从 Mongo 读出；Search 消息利用它生成正文前缀。
RAG 消息仍然只带文档 ID，正文由 RAG 消费侧自己查。

### 7.2 remove 后清理两个索引

在 `remove(id)` 的 Mongo 软删之后、`return` 之前加：

```ts
try {
  await this.pipelinePublisher.afterUnpublish(id);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  this.logger.warn(
    `删除后索引清理投递失败（删除状态不回滚）：documentId=${id}，${message}`,
  );
}
```

并更新注释：

```ts
/**
 * 软删除文档。
 *
 * PG / Mongo 两侧 deleted=true（不物理删正文）；
 * 之后再异步清理 ES 的两个索引：kh_chunk + kh_document。
 * MQ 投递失败只记日志，软删状态不回滚。
 */
```

要点：

- 先软删主数据，再投递清理消息；
- 清理消息只带 ID，不依赖 PG 记录还能查到；
- 重复删除同一文档：第二次直接 404，不会重复投递；
- 如果 MQ 关闭，删除仍然成功，ES 里会残留索引，
  后续重新启用 MQ 后重新删除 / 重新发布可修复。

---

## 8. T7 单元测试

v4 建议新增至少 5 条测试，覆盖消息契约和删除分支。
不要求 mock Elasticsearch 客户端（E2E 会验证真实写入）。

### 8.1 `document-pipeline.publisher.spec.ts`

用假的 `RabbitMqService` 捕获 publish 调用：

```ts
import { describe, expect, it, vi } from 'vitest';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import type { RabbitMqService } from './rabbitmq.service.js';
import { DocumentPipelinePublisher } from './document-pipeline.publisher.js';
import {
  RAG_REINDEX_EXCHANGE,
  SEARCH_INDEX_EXCHANGE,
} from './mq.constants.js';
import type {
  ReindexMessage,
  SearchIndexMessage,
} from './messages/pipeline.messages.js';

type PublishCall = {
  exchange: string;
  routingKey: string;
  payload: unknown;
};

function createRabbit() {
  const calls: PublishCall[] = [];
  const rabbit = {
    publish: vi.fn(
      async (exchange: string, routingKey: string, payload: unknown) => {
        calls.push({ exchange, routingKey, payload });
        return true;
      },
    ),
  } as unknown as RabbitMqService;
  return { rabbit, calls };
}
```

用例：

1. **afterPublish 投递两条消息**
   - `calls.length === 2`
   - RAG 消息：exchange / rk 正确，`type='BY_DOC_IDS'`，`documentIds=[id]`
   - Search 消息：exchange / rk 正确，`type='INDEX'`
   - Search 快照：`id/title/status/isPublic/teamId` 正确
   - `content` 长度 1200 时，快照里的 `content` 长度严格等于 1000
2. **content 为空/未传**
   - 快照 `content === null`
3. **afterUnpublish 投递两条删除消息**
   - RAG 消息 `type='DELETE_BY_DOC_IDS'`
   - Search 消息 `type='DELETE'`
   - 两条都只带 ID，不带快照
4. **publish 返回 false 不抛错**
   - 假 rabbit 的 `publish` 返回 false
   - `await expect(publisher.afterPublish(doc, content)).resolves.toBeUndefined()`

### 8.2 `pipeline.orchestrator.search.spec.ts`（可选但推荐）

直接 `new PipelineOrchestrator(...)`，传入空对象 / `vi.fn()` 的依赖：

1. `handleSearchIndex('INDEX', '1', snapshot)` 调用 `searchIndex.indexDocument(snapshot)`
2. `handleSearchIndex('DELETE', '1')` 调用 `searchIndex.deleteDocument('1')`
3. `handleSearchIndex('INDEX', '1')` 缺快照时**不调用** `indexDocument`，也不抛错
4. `handleRagReindex('DELETE_BY_DOC_IDS', ['1', '2'])` 调用 `vectorIndex.deleteByDocId` 两次
5. 未知类型只 warn，不抛错

> 如果不想写 orchestrator 单测，至少保留 publisher 的 4 条：
> 它们能防止「发布只投 RAG」「删除只投 Search」这类最容易回归的接线错误。

---

## 9. T8 端到端验收

### 9.1 基础设施

```bash
docker compose ps
curl.exe -s "http://localhost:9200/_cluster/health?pretty"
```

- RabbitMQ / ES 均 healthy；
- ES 版本 8.17.0，单节点 `status=green`（或 yellow，均可接受）；
- 不需要新容器。

### 9.2 构建与回归

```bash
pnpm build
pnpm lint
pnpm test
```

- v3 原有 21 条 + v4 新增测试全部通过；
- `pnpm lint` 只允许既有的 `no-misused-spread` 风格告警。

启动应用：

```bash
PORT=3100 pnpm start:prod
```

启动日志应出现：

```text
RabbitMQ 拓扑已声明（RAG + Search）：...
RabbitMQ 消费者已绑定：queue=kh.rag.reindex.queue
RabbitMQ 消费者已绑定：queue=kh.search.index.queue
ES 文档索引已创建：kh_document
Elasticsearch 向量索引已就绪：index=kh_chunk dims=1024
Nest application successfully started
```

RabbitMQ 管理 API 检查：

```bash
curl.exe -s -u guest:guest \
  "http://localhost:15672/api/queues/%2F/kh.rag.reindex.queue"
curl.exe -s -u guest:guest \
  "http://localhost:15672/api/queues/%2F/kh.search.index.queue"
```

两个队列都应有 `consumers=1`、`messages=0`。

### 9.3 正常链路

准备两篇文档，正文各放一个唯一 ASCII token：

- 文档 A：标题含「年假制度」，正文含 `xylophone9527`
- 文档 B：标题含「报销制度」，正文含 `zebra1738`

用 `POST /documents` 创建、`PUT /documents/:id/publish` 发布。
为了验收全文检索，正文长度建议 > 1000 字，顺便验证快照截断。

> token 必须是单个连续 ASCII 词，不要用 `v4-search-unique-9527` 这类带连字符的值：
> standard analyzer 会按连字符拆词，两篇文档共享 `v4` / `search` / `unique` 时会互相命中，
> 无法证明检索隔离。中文标题同理，用 `match_phrase` 验证。

逐项确认：

1. 两篇文档发布都返回 HTTP 200、`status=1`、`publishTime` 非空。
2. 等待消费者（上限 30 秒）后：
   - `kh_chunk` 两篇文档的块数分别等于分块结果；
   - `kh_document` 中每篇文档恰好 **1 条**，`_id` 等于文档雪花 ID。
3. `kh_document` 每条记录：
   - `id` 是字符串，且等于 `_id`；
   - `title` / `status` / `publishTime` 正确；
   - `content` 是正文前缀，长度 ≤ 1000；
   - `indexedAt` 是 ISO 时间。
4. mapping 正确：

```bash
curl.exe -s "http://localhost:9200/kh_document/_mapping?pretty"
```

   - `title` / `summary` / `content` 是 `text`
   - `id` / `categoryId` / `authorId` / `teamId` / `tags` 是 `keyword`
   - `status` 是 `integer`
   - `publishTime` / `createdAt` / `updatedAt` / `indexedAt` 是 `date`
5. 关键词检索：
   - 用 token A 做 `multi_match`，只命中文档 A；
   - 用 token B 做 `multi_match`，只命中文档 B；
   - 用 `match_phrase` 搜「年假制度」，文档 A 排在文档 B 前面。

示例：

```bash
curl.exe -s -X POST "http://localhost:9200/kh_document/_search?pretty" \
  -H "content-type: application/json" \
  -d '{
    "size": 5,
    "query": {
      "multi_match": {
        "query": "xylophone9527",
        "fields": ["title^3", "summary^2", "content"]
      }
    },
    "_source": ["id", "title", "publishTime"]
  }'
```

### 9.4 幂等与更新

1. 对文档 A 再次 `PUT publish`；
2. 等消费完成：
   - `kh_document` 中 A 仍然只有 **1 条**，`_id` 不变；
   - `kh_chunk` 中 A 的块数与 chunk `_id` 不变；
3. 修改 A 的标题或正文后重新发布：
   - `kh_document` 同一条记录被覆盖，`title` / `content` 更新；
   - 不产生第二条记录。

### 9.5 删除清理

1. `DELETE /documents/B`，确认 HTTP 200、`{ id, deleted: true }`；
2. 等待消费者（上限 30 秒）；
3. 检查：
   - `kh_document` 中 B 的记录为 0；
   - `kh_chunk` 中 B 的块为 0；
   - A 的两个索引都不受影响；
   - 用 token B 再搜，结果为空；
4. 再删一次 B：接口返回 404（已软删），不会重复投递。

### 9.6 空正文

1. 创建一篇正文为 `'x'` 的文档，PATCH 把 `content` 改成空串 `''`；
2. `PUT publish`：HTTP 200、`status=1`；
3. 检查：
   - `kh_document` 仍有 1 条（标题/元数据仍可搜索，`content=null`）；
   - `kh_chunk` 为 0（RAG 跳过空正文）；
   - 日志出现「文档正文为空，跳过索引」和 Search 写入成功。

这与 v3 空正文行为不冲突：
**Search 索引是文档级快照，空正文不影响文档元数据入索引；RAG 才要求正文非空。**

### 9.7 降级场景

| 场景 | 操作 | 期望 |
|---|---|---|
| MQ 关闭 | `RABBITMQ_ENABLED=false` 重启 | 应用启动；发布 / 删除 HTTP 成功；日志「跳过发消息」；两个 ES 索引都不新增 |
| ES 关闭 | `ELASTICSEARCH_ENABLED=false` 重启 | 应用启动；发布 / 删除成功；日志「跳过搜索索引写入 / 跳过向量索引写入」 |
| ES 启动时不可用 | 停 ES 容器后启动应用 | 应用仍启动；两个 IndexService 各 warn；发布链路不阻塞 |
| 删除时 ES 不可用 | 停 ES 后删除文档 | 软删成功；ES 里可能残留旧索引，重新启用 ES 后重新删除即可 |

### 9.8 v1 / v2 / v3 回归

- v1：创建、列表、详情、PATCH、软删；
- v2：md/txt/pdf 至少各上传一次，RustFS URL 可访问；
- v3：`kh_chunk` 仍能写入，kNN 自检索 top1 命中自身；
- v3 的幂等、空正文、MQ/ES 降级不回归。

### 9.9 清理

```bash
# 软删测试文档
curl.exe -s -X DELETE "http://localhost:3100/documents/<id>"

# 清理两个索引里的测试数据
curl.exe -s -X POST "http://localhost:9200/kh_document/_delete_by_query?refresh=true" \
  -H "content-type: application/json" \
  -d '{"query":{"term":{"id":"<id>"}}}'

curl.exe -s -X POST "http://localhost:9200/kh_chunk/_delete_by_query?refresh=true" \
  -H "content-type: application/json" \
  -d '{"query":{"term":{"document_id":"<id>"}}}'
```

清理后：

```bash
curl.exe -s "http://localhost:9200/kh_document/_count"
curl.exe -s "http://localhost:9200/kh_chunk/_count"
```

- 测试文档对应记录为 0；
- 不要删除 `kh_chunk` / `kh_document` 索引本身（除非在做 mapping 迁移）。

---

## 10. 常见坑（前端视角）

1. **两个索引不要混用**：`kh_document` 是整篇文档，`kh_chunk` 是带向量的块。
   把 chunks 写进 `kh_document` 会让搜索结果出现同一篇文档多次。
2. **`_id` 用文档 ID**：Search 用 `document.id`，RAG 用 `chunkId`。
   两者不要互换，否则重复发布会出现重复记录或覆盖错对象。
3. **Search 消息带快照**：不要为了「省消息体积」改成消费侧回查 Mongo。
   文档软删后消息仍可能到达，回查会查不到正文。
4. **正文截断 1000 字**：`content` 不是全文；需要全文检索时后续版本再扩大或改方案。
5. **不要对 `tags` 做 `match` 分词**：v4 的 `tags` 是整串 `keyword`。
   要按单个标签搜索，后续把 tags 改成数组并重建索引。
6. **refresh 不是常态**：`refresh: true` 仅为验收立刻可见；
   生产可改为定时刷新，避免频繁 refresh 影响性能。
7. **ES 删除 404 是成功**：文档从未发布、或重复删除时，索引本来就不存在。
8. **删除消息不能查 PG**：删除后 PG 已软删，RAG/Search 删除都只按 ID 工作。
9. **中文分词限制**：v4 用 standard analyzer，中文拆成单字；
   搜索精度不足是预期，IK 在 v10 随搜索接口升级。
10. **mapping 不可变**：`text` 改 `text + analyzer`、或字段类型变化，
    需要删索引重建，不能直接改已有字段。
11. **不要提前做 ACL**：v4 只写入 `teamId` / `isPublic`，
    真正的过滤在 v10 搜索接口，别误以为存了字段就安全。
12. **两个 ES 客户端**：v4 的 `VectorIndexService` 和 `SearchIndexService`
    各自持有一个 `Client`；这是为了模块独立性，后续可以合并，不要在本版纠结。
13. **发布 / 删除的 MQ 失败不回滚**：主数据是 PG / Mongo，
    ES 是派生数据；重新发布或重新删除即可修复。
14. **RabbitMQ 拓扑变更要幂等**：不要删除已有 queue 再重建；
    `assertQueue` + `bindQueue` 可以直接给老队列补绑定。
15. **毒消息**：Search INDEX 缺快照只 warn 不抛错；
    真正失败仍由 RabbitMqService `nack(requeue=false)` 兜底。
16. **测试要用唯一 token**：中文 standard analyzer 会拆单字，
    两篇文档容易互相命中；验收用唯一 ASCII token 才能证明隔离。
17. **不要把 `kh_document` 的 `content` 当全文展示**：它是前缀，不是正文源；
    正文仍以 Mongo 为准。
18. **删除索引要两个都清**：只删 `kh_document` 会留下向量块，
    只删 `kh_chunk` 会留下搜索结果。

### 可选：提前安装 IK（不属于 v4 验收）

如果想让中文搜索效果更好，可以在 v4 之后单独做一次 ES 插件升级：

1. 确认 ES 版本 8.17.0，下载同版本 `analysis-ik` 插件；
2. 把插件放进容器 `/usr/share/elasticsearch/plugins/`，重启 ES；
3. 新建 `kh_document` 时把 `title/summary/content` 改为：
   ```json
   {
     "type": "text",
     "analyzer": "ik_max_word",
     "search_analyzer": "ik_smart"
   }
   ```
4. 删除旧 `kh_document` 索引，重新发布所有文档重建。

这一项不是 v4 的必做项；v4 验收仍以 standard analyzer 为准。

---

## 11. 完成标准

全部满足后再进入 v5：

- [ ] `kh_document` 索引创建成功，mapping 字段类型正确
- [ ] 发布一篇文档后，`kh_document` 恰好 1 条，`_id` = 文档 ID
- [ ] Search 消息携带快照，正文前缀 ≤ 1000 字
- [ ] 重复发布覆盖同一条记录，不产生重复
- [ ] 唯一 token 检索只命中对应文档
- [ ] 删除文档后，`kh_document` 与 `kh_chunk` 都被清理
- [ ] 空正文：`kh_document` 有记录，`kh_chunk` 为 0
- [ ] MQ / ES 关闭与 ES 启动时不可用均不阻塞主流程
- [ ] v1 / v2 / v3 回归通过
- [ ] 新增单测 ≥ 5 条，`pnpm build` / `pnpm lint` / `pnpm test` 全绿
- [ ] 测试文档已软删，两个索引测试数据已清理，队列无积压

---

## 12. 对照参考实现

参考 v4 对应的提交：

```bash
git -C ../knowledge-hub-backend show 3199525b:src/pipeline/search-index.service.ts
git -C ../knowledge-hub-backend show 3199525b:src/mq/document-pipeline.publisher.ts
git -C ../knowledge-hub-backend show 3199525b:src/mq/document-pipeline.consumer.ts
git -C ../knowledge-hub-backend show 3199525b:src/pipeline/pipeline.orchestrator.ts
git -C ../knowledge-hub-backend diff 96707be..3199525b -- src
```

已知差异（不是错，是取舍）：

| 我们 | 参考 v4 | 原因 |
|---|---|---|
| 显式 `teamId` / `isPublic` mapping | v4 只有 `isPublic` 动态字段，v10 才补 `teamId` | 提前为 ACL 预留，避免后续 mapping 迁移 |
| 删除时 404 用结构化判断 | 参考用错误消息是否包含 `404` | 结构化状态码更稳 |
| Publisher 为删除消息也打日志 | 参考删除分支不逐条打日志 | 方便排查「删了但索引没清」 |
| 新增 publisher/orchestrator 单测 | 参考 v4 无新增单测 | 学习版要求测试兜底 |
| 不装 IK、不做搜索接口 | 参考 v4 同样不做 | 与 v10 / v11 的节奏保持一致 |
| 自研分块 / mock embedding 沿用 v3 | 参考用 LangChain / 真实 embedding | 学习版既有取舍，v4 不改变 |

---

完成标准全部满足后告诉我「v4 完成了」，
我再 review diff、跑验收；卡住时把命令、完整报错、相关文件路径发我。
