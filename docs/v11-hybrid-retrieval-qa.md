# v11 · 混合检索 + RRF + rerank + 非流式问答

> 目标：v10 已经有了文档级全文搜索和图谱读取，但 RAG 还只有「发布会写入
> kh_chunk」这一半——没有任何读接口。本版补齐检索与问答链路：
>
> **关键词 BM25 召回 + 向量 kNN 召回 → RRF 粗融合 → rerank 精排 →
> `POST /rag/search` 只召回 → `POST /ai/chat` 带引用作答**
>
> 参考提交是后端 `2b25985 v11`（`src/ai/*` + `vector-index.service.ts` 检索方法）。
> 本版沿用 v10 的学习版约定：不引入 LangChain，直接用原生 `fetch` 调
> OpenAI 兼容接口；IK 插件探测与回退与 v10 保持一致。

## 0. 先理解：v10 之后还缺什么

### 0.1 五个缺口

```text
1. kh_chunk 只写不读：没有任何按关键词或向量检索知识块的接口
2. 单一召回路子不够：
   - 只用关键词：换一种说法（「小流量验证」vs「灰度发布」）就搜不到
   - 只用向量：mock 向量没有语义，专有名词 / 编号 / 人名容易漏
3. 即使两路都召回，也缺少把两路排名合并的规则，且两路分数不可直接相加
   （BM25 是任意正数，cosine 在 0–1）
4. 粗排 topK 里常有噪声块，需要 reranker 按 query 与候选块的相关性精排
5. 没有对话接口：检索到资料后没有提示词约束、引用编号、来源摘录
```

v10 的 `/search` 搜的是 `kh_document`（文档级快照，给搜索页用）；
v11 的 `/rag/search` 搜的是 `kh_chunk`（知识块级，给 RAG 用）。
两者索引、粒度、消费者都不同，不要混用。

### 0.2 本版方案总览

```text
HTTP POST /rag/search 或 /ai/chat
  └─ JwtAuthGuard → PermissionsGuard（@RequirePermission(PermissionCode.search)）
       └─ AiController
            ├─ /rag/search → HybridRetrievalService.retrieve(query, topK)
            └─ /ai/chat    → AiChatService.chat(question, topK)
                                └─ HybridRetrievalService.retrieve(query, topK)

HybridRetrievalService.retrieve(query, topK)
  ├─ EmbeddingService.embed(query) ──失败?──► null（降级为只走关键词）
  └─ VectorIndexService.searchHybrid({ query, queryVector, hybridTopK, rrfC })
       ├─ keywordSearch  ─► ES kh_chunk multi_match（BM25）
       ├─ knnSearch      ─► ES kh_chunk dense_vector kNN
       └─ rrfFuse        ─► 按 chunkId 合并：Σ 1 / (C + rank)
            │
            ▼
       RerankerService.rerank(query, fused, topK)
            ├─ 未配置 Key / 调用失败 / 空结果 ─► null（降级用 RRF 顺序）
            └─ 成功 ─► 用 relevance_score 覆盖 score 并重排
            │
            ▼
       topK 个 ChunkHit 返回给调用方（/rag/search 直接返回 JSON）

AiChatService.chat(question, topK)
  ├─ 检索为空 → { answer: '知识库里没有相关内容。', sources: [] }
  ├─ 未配置 LLM Key → 503
  ├─ buildContext(hits) → SystemMessage（只依据资料 + 标注 [n]）+ 问题
  ├─ fetch {LLM_BASE_URL}/chat/completions
  └─ toCitedSources(answer, hits)：解析回答里的 [n] → 只返回被引用的来源摘录
```

### 0.3 四个关键设计

**1. RRF 只看排名，不看原始分数**

两路检索的分数量纲不同，不能直接相加。Reciprocal Rank Fusion：

```text
score(d) = Σ_channel 1 / (C + rank_channel(d))     C 默认 60，rank 从 1 开始
```

- 某块只被一路召回：score = 1 / (60 + rank)
- 某块两路都靠前：score 累加，自然排到最前
- 同时保留 `bm25Score` 与 `vectorScore` 便于排查（融合后 `score` 是 RRF 分）

**2. rerank 永远是「增强」，不是「必需」**

未配置 Key、开关关闭、HTTP 非 2xx、返回空、网络异常——全部返回 `null`，
`HybridRetrievalService` 回退为 RRF 顺序。检索主链路不能因为 rerank 挂掉。

**3. 查询向量化失败同样降级**

`EmbeddingService.embed(query)` 抛错时（如 openai provider 临时 429），
记录 warn 并传 `queryVector = null`，`searchHybrid` 只走关键词路。
两路都空才返回 `[]`。

**4. 问答只信检索资料，来源只列引用过的**

- 系统提示词要求「只根据检索到的资料回答，不足以回答就说不知道」；
- 资料编号 `[1]..[n]` 与 `sources[].index` 一一对应；
- 回答里出现 `[n]` 时只返回被引用的来源；一个都没标时回退为全部召回
  （摘录截 200 字，不回传整块正文）。

### 0.4 与参考实现的关系

| 项目 | 参考实现 `2b25985` | 学习版 v11 |
|------|-------------------|------------|
| 聊天的 LLM 客户端 | `ChatOpenAI`（`@langchain/openai`） | 原生 `fetch` 调 `/chat/completions`，与 `ExtractionService` / `EmbeddingService` 风格一致，不新增依赖 |
| 无 LLM Key 时 | 仍先检索；有命中才 503 | 一致 |
| kh_chunk mapping | `document_title` / `content` 直接写 IK | 一致，但沿用 v10 的「探测插件、缺失回退 standard」逻辑 |
| 旧 kh_chunk 索引迁移 | 不处理 | 检测到 IK 可用但旧 mapping 无 IK 时删除重建并 warn（需重新发布文档） |
| `search-index.service.ts` | 删掉了 v10 的 IK 检测重建 | **不删**：学习版 v10 的回退逻辑保留，不回退已有能力 |
| 空白 query | `.trim()` 后空串仍可能走 kNN | 检索入口统一判空，空白串直接返回 `[]`（避免 mock embedding 召回随机块） |
| rerank 超时 | 无超时 | `AbortSignal.timeout(30s)`，超时按失败降级 |
| ACL | v11 不做 block 级 ACL，v15 再补 | 一致：本版只做功能门 `search`；`kh_chunk` 已有 `is_public/author_id/team_id`，v15 直接把 `esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)` 接进两路检索即可 |
| 全量重建入口 | 本版没有 | 本版不做；仍靠重新发布文档，列为 v12 前待办 |

### 0.5 四条工程原则

1. **读接口故障降级**：ES 不可用、rerank 不可用、embedding 失败都返回空 /
   回退，不把整个 `/rag/search` 变成 500；LLM 不可用才 503（确实无法生成回答）。
2. **两路召回并行**：`Promise.all([keywordSearch, knnSearch])`，不要串行等待。
3. **过滤只筛不打分（留给 v15 的接口形状）**：本版两路查询不加 ACL filter；
   v15 接入时 `multi_match` 仍放 `must`，可见性放 `filter`；kNN 的 filter
   放进 `knn.filter`，不能先取 topK 再过滤。
4. **类型贯穿**：两路结果统一转成 `ChunkHit`，后续 RRF / rerank / 问答都只认
   `ChunkHit`，不再区分来源。

### 0.6 为什么 RRF 放在 VectorIndexService

`keywordSearch` / `knnSearch` 都是 ES 查询，放在 `VectorIndexService` 里；
`rrfFuse` 是纯函数（数组进、数组出），放在同一个文件里便于单测。
上层 `HybridRetrievalService` 只负责「嵌入 query → 调混合检索 → rerank」，
不接触 ES DSL。这样如果以后换检索引擎，只改 `VectorIndexService`。

## 1. 交付范围与目录

```text
.env.example                                  # 修改：+ RAG_HYBRID_TOP_K / RAG_RRF_C / RERANK_* / AI_CHAT_TIMEOUT_MS
src/
├── app.module.ts                             # 修改：import AiModule
├── pipeline/
│   ├── pipeline.module.ts                    # 修改：exports 增加 EmbeddingService
│   ├── types/pipeline.types.ts               # 修改：+ ChunkHit
│   └── vector-index.service.ts               # 修改：IK mapping + keywordSearch / knnSearch / searchHybrid / rrfFuse
└── ai/                                       # 新增模块
    ├── ai.module.ts
    ├── ai.controller.ts
    ├── ai-chat.service.ts
    ├── hybrid-retrieval.service.ts
    ├── reranker.service.ts
    └── dto/
        ├── chat.dto.ts
        └── rag-search.dto.ts
test-files/
├── rag-canary.json                           # 新增：灰度发布 SOP
├── rag-onboarding.json                       # 新增：新员工入职指南
├── rag-incident.json                         # 新增：故障应急与值班手册
└── rag-visibility.json                       # 新增：知识库可见性说明
```

单测文件：

```text
src/pipeline/vector-index.service.spec.ts     # 关键词 / kNN / RRF / IK 探测
src/ai/reranker.service.spec.ts               # 启用 / 失败 / 空结果 / 请求体
src/ai/hybrid-retrieval.service.spec.ts       # 降级 / rerank 覆盖 / topK
src/ai/ai-chat.service.spec.ts                # 空问题 / 无结果 / 503 / 引用解析
```

## 2. T1 配置、ChunkHit 与模块导出

### 2.1 `.env.example` 追加

```dotenv
# RAG 混合检索（/rag/search、/ai/chat：关键词 + 向量 → RRF → rerank）
RAG_HYBRID_TOP_K=20
RAG_RRF_C=60
RAG_RERANK_ENABLED=true
RAG_RERANK_MODEL=qwen3-rerank
# RERANK_API_KEY=
# RERANK_BASE_URL=https://dashscope.aliyuncs.com
# AI_CHAT_TIMEOUT_MS=60000
```

说明：

- `RAG_HYBRID_TOP_K`：每一路召回条数（也是 RRF 候选池大小），默认 20；
- `RAG_RRF_C`：RRF 平滑常数，默认 60；
- `RAG_RERANK_ENABLED=false` 可强制走 RRF；不配 `RERANK_API_KEY` 时即使
  `true` 也会跳过并 warn；
- `RERANK_API_KEY` 回退顺序：`RERANK_API_KEY → DASHSCOPE_API_KEY → OPENAI_API_KEY`；
- LLM 对话 Key 回退顺序：`OPENAI_API_KEY → LLM_API_KEY → DASHSCOPE_API_KEY`；
- LLM Base URL 回退：`OPENAI_BASE_URL → LLM_BASE_URL → DashScope 兼容模式`；
- LLM 模型回退：`MODEL_NAME → LLM_MODEL → qwen-plus`。

> 本地 `.env` 不需要改也能跑：所有项都有默认值，未配 Key 时 rerank 自动
> 降级、`/ai/chat` 返回 503；E2E 用进程环境变量覆盖即可，不要读/打印 `.env`。

### 2.2 `ChunkHit` 类型

`src/pipeline/types/pipeline.types.ts` 在 `DocumentChunk` 后新增：

```ts
/** kh_chunk 检索命中（关键词 / 向量 / RRF 融合后共用） */
export interface ChunkHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  content: string;
  heading: string | null;
  /** 当前阶段得分：原始检索分、RRF 分或 rerank 分 */
  score: number;
  /** 关键词路原始 BM25 分（仅被关键词召回时有值） */
  bm25Score?: number;
  /** 向量路原始 cosine 分（仅被向量召回时有值） */
  vectorScore?: number;
}
```

注意不要破坏现有 `DocumentChunk` / `PipelineDocument` 的字段。

### 2.3 `PipelineModule` 导出 `EmbeddingService`

`src/pipeline/pipeline.module.ts`：

```ts
exports: [
  PipelineOrchestrator,
  VectorIndexService,
  SearchIndexService,
  GraphBuildService,
  EmbeddingService, // ← v11：AiModule 通过 HybridRetrievalService 注入
],
```

`AiModule` 只 import `PipelineModule` 即可拿到 `EmbeddingService` 和
`VectorIndexService`；`ConfigService` 是全局模块，不用重复 import。

### 2.4 T1 验收

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm build
# 现有测试不应被类型改动破坏
pnpm test
```

## 3. T2 `VectorIndexService` 检索方法 + RRF 融合

这是本版的核心。在 `vector-index.service.ts` 中新增以下内容（现有写入 /
删除 / 可见性方法保持不动）。

### 3.1 导入与字段

```ts
import type { estypes } from '@elastic/elasticsearch';
import type { ChunkHit, DocumentChunk } from './types/pipeline.types.js';

export class VectorIndexService implements OnModuleInit, OnModuleDestroy {
  // 现有字段...
  /** ES 是否装了 analysis-ik；缺失时 kh_chunk 使用 standard analyzer */
  private ikEnabled = false;
```

ES 返回的 `_source` 字段沿用写入时的下划线命名：
`chunk_id / document_id / document_title / content / heading`。

### 3.2 `keywordSearch(query, topK = 20)`

```ts
/**
 * BM25 关键词检索（document_title^2 + content）。
 * ES 不可用时返回 []，不抛错。
 */
async keywordSearch(query: string, topK = 20): Promise<ChunkHit[]> {
  if (!this.es) {
    this.logger.warn('跳过关键词检索（ES 不可用）');
    return [];
  }
  const trimmed = query.trim();
  if (!trimmed) return [];

  const k = this.clampTopK(topK);
  try {
    const response = await this.es.search({
      index: this.index,
      size: k,
      query: {
        multi_match: {
          query: trimmed,
          fields: ['document_title^2', 'content'],
          ...(this.ikEnabled ? { analyzer: 'ik_smart' } : {}),
        },
      },
      _source: [
        'chunk_id',
        'document_id',
        'document_title',
        'content',
        'heading',
      ],
    });
    return this.mapHits(response.hits.hits);
  } catch (error) {
    this.logger.warn(`关键词检索失败：${this.errorMessage(error)}`);
    return [];
  }
}
```

三个坑：

1. `analyzer: 'ik_smart'` 只能在 `ikEnabled` 为 true 时传；ES 没装 IK 时传
   未注册的 analyzer 会直接 400；
2. `document_title^2` 提升标题权重，字段名是下划线（与 `kh_document` 的驼峰
   不同）；
3. `_source` 只取需要的 5 个字段，不把 `embedding`（1024 维）拉回来。

### 3.3 `knnSearch(queryVector, topK = 20)`

```ts
/**
 * kNN 检索知识块（cosine）。ES 不可用或索引为空时返回 []。
 */
async knnSearch(queryVector: number[], topK = 20): Promise<ChunkHit[]> {
  if (!this.es) {
    this.logger.warn('跳过向量检索（ES 不可用）');
    return [];
  }
  if (!queryVector.length) return [];

  const k = this.clampTopK(topK);
  try {
    const response = await this.es.search({
      index: this.index,
      size: k,
      knn: {
        field: 'embedding',
        query_vector: queryVector,
        k,
        num_candidates: Math.max(k * 10, 50),
      },
      _source: [
        'chunk_id',
        'document_id',
        'document_title',
        'content',
        'heading',
      ],
    });
    return this.mapHits(response.hits.hits);
  } catch (error) {
    this.logger.warn(`向量检索失败：${this.errorMessage(error)}`);
    return [];
  }
}
```

注意：

- `num_candidates` 必须 ≥ k，`Math.max(k * 10, 50)` 给 HNSW 足够候选；
- `query_vector` 长度必须等于 mapping 的 `dims`（1024），否则 ES 400 被 catch
  降级为空；
- `knn` 查询时 `hits._score` 是 kNN 相似度分（cosine 转换后的分），直接作为
  `vectorScore`。

### 3.4 `searchHybrid`

```ts
/**
 * 混合检索粗排：关键词 + 向量并行召回，再按 chunkId 做 RRF 融合。
 * 嵌入失败或未传入时只走关键词。
 */
async searchHybrid(params: {
  query: string;
  queryVector?: number[] | null;
  hybridTopK?: number;
  rrfC?: number;
}): Promise<ChunkHit[]> {
  const hybridTopK = this.clampTopK(params.hybridTopK ?? 20);
  const rrfC = params.rrfC && params.rrfC > 0 ? params.rrfC : 60;

  const [keywordHits, vectorHits] = await Promise.all([
    this.keywordSearch(params.query, hybridTopK),
    params.queryVector?.length
      ? this.knnSearch(params.queryVector, hybridTopK)
      : Promise.resolve([] as ChunkHit[]),
  ]);

  const fused = this.rrfFuse(keywordHits, vectorHits, rrfC);
  this.logger.log(
    `混合检索 RRF：keyword=${keywordHits.length}, vector=${vectorHits.length}, fused=${fused.length}`,
  );
  return fused;
}
```

### 3.5 `rrfFuse` 纯函数

```ts
/**
 * Reciprocal Rank Fusion：score(d) = Σ 1 / (C + rank)
 * 两路各自按原始得分降序排序后从 rank=1 开始累加；同一 chunkId 合并。
 */
private rrfFuse(
  keywordHits: ChunkHit[],
  vectorHits: ChunkHit[],
  rrfC: number,
): ChunkHit[] {
  const fused = new Map<string, ChunkHit>();

  const addChannel = (hits: ChunkHit[], channel: 'keyword' | 'vector') => {
    const sorted = [...hits].sort((a, b) => b.score - a.score);
    sorted.forEach((hit, rankIndex) => {
      const rrf = 1 / (rrfC + rankIndex + 1);
      const existing = fused.get(hit.chunkId);
      if (!existing) {
        fused.set(hit.chunkId, {
          ...hit,
          score: rrf,
          bm25Score: channel === 'keyword' ? hit.score : 0,
          vectorScore: channel === 'vector' ? hit.score : 0,
        });
        return;
      }
      existing.score += rrf;
      if (channel === 'keyword') existing.bm25Score = hit.score;
      if (channel === 'vector') existing.vectorScore = hit.score;
    });
  };

  addChannel(keywordHits, 'keyword');
  addChannel(vectorHits, 'vector');

  return [...fused.values()].sort((a, b) => b.score - a.score);
}
```

边界：

- 不要原地排序传入数组（`[...hits].sort`），否则调用方看到的顺序被改；
- 两路都命中同一 chunk 时以先到的 `keyword` 内容为准，只累加分数并补另一路
  原始分；
- 两路都为空 → 返回 `[]`；
- 分数相同用稳定顺序即可，不要为了「确定性」额外做复杂 tie-break。

辅助方法：

```ts
private clampTopK(topK: number): number {
  return Math.min(Math.max(topK, 1), 50);
}

private mapHits(
  hits: Array<{ _id?: string; _score?: number | null; _source?: unknown }>,
): ChunkHit[] {
  return hits.map((hit) => {
    const src = (hit._source ?? {}) as Record<string, unknown>;
    return {
      chunkId: String(src.chunk_id ?? hit._id),
      documentId: String(src.document_id ?? ''),
      documentTitle: String(src.document_title ?? ''),
      content: String(src.content ?? ''),
      heading: (src.heading as string | null) ?? null,
      score: hit._score ?? 0,
    };
  });
}
```

`chunk_id` 缺失时回退 `_id`；`heading` 在写入时是 `null`，不要写成空串。

### 3.6 T2 验收

```bash
pnpm build
# 单测在 T7 统一补；先保证类型和现有测试全绿
pnpm test
```

## 4. T3 kh_chunk mapping 加 IK + 探测与回退

### 4.1 为什么关注 kh_chunk 的分词

中文默认 standard 分词会把整句切成单字，"灰度发布" 会被切成「灰」「度」
「发」「布」四个单字，BM25 误命中多、专有名词召回差。v10 给 `kh_document`
装了 IK，v11 的关键词路搜的是 `kh_chunk.content` / `document_title`，
也必须使用 IK。

### 4.2 探测插件

参考 `search-index.service.ts` 的 `detectIk()`，在 `onModuleInit` 里紧跟
连接成功后调用：

```ts
this.ikEnabled = await this.detectIk();
```

```ts
private async detectIk(): Promise<boolean> {
  try {
    const info = await this.es!.nodes.info({ metric: 'plugins' });
    return Object.values(info.nodes ?? {}).some((node) => {
      const plugins = (node as { plugins?: Array<{ name?: string }> }).plugins;
      return plugins?.some((p) => p.name?.includes('analysis-ik')) ?? false;
    });
  } catch (error) {
    this.logger.warn(
      `IK 插件探测失败，回退 standard：${this.errorMessage(error)}`,
    );
    return false;
  }
}
```

### 4.3 创建 index 时的 mapping

把 `createIndexIfNotExists` 改为：

```ts
private async ensureIndex(): Promise<void> {
  if (!this.es) return;

  const exists = await this.es.indices.exists({ index: this.index });
  if (exists) {
    const mapping = await this.es.indices.getMapping({ index: this.index });
    const content = (mapping[this.index]?.mappings?.properties
      ?.content ?? null) as { analyzer?: string } | null;
    if (this.ikEnabled && content?.analyzer !== 'ik_max_word') {
      this.logger.warn(
        `索引 ${this.index} 未使用 IK，将删除重建（请重新发布文档）`,
      );
      await this.es.indices.delete({ index: this.index });
    } else {
      return;
    }
  }

  const textField: estypes.MappingProperty = this.ikEnabled
    ? {
        type: 'text',
        analyzer: 'ik_max_word',
        search_analyzer: 'ik_smart',
      }
    : { type: 'text' };

  await this.es.indices.create({
    index: this.index,
    settings: {
      number_of_shards: 1,
      number_of_replicas: 0,
      refresh_interval: '5s',
    },
    mappings: {
      properties: {
        chunk_id: { type: 'keyword' },
        document_id: { type: 'keyword' },
        document_title: {
          ...textField,
          fields: { keyword: { type: 'keyword' } },
        },
        content: textField,
        heading: { type: 'keyword' },
        chunk_index: { type: 'integer' },
        total_chunks: { type: 'integer' },
        category_id: { type: 'keyword' },
        author_id: { type: 'keyword' },
        team_id: { type: 'keyword' },
        is_public: { type: 'boolean' },
        doc_status: { type: 'integer' },
        publish_time: { type: 'date' },
        indexed_at: { type: 'date' },
        embedding: {
          type: 'dense_vector',
          dims: this.dimension,
          index: true,
          similarity: 'cosine',
        },
      },
    },
  });

  this.logger.log(`ES 索引已创建：${this.index}（IK=${this.ikEnabled}）`);
}
```

注意：

- 现有 `indexChunks()` 和 `onModuleInit()` 调用的
  `createIndexIfNotExists()` 统一改名为 `ensureIndex()`；
- `ensureVisibilityMapping()` 保留（v10 旧索引字段补齐）；
- 删除重建会清空 `kh_chunk`，日志必须提示「请重新发布文档」；
- `document_title` 用 `{ ...textField, fields: keyword }`，既保留关键词精确
  子字段，又拿到 IK 分词。

### 4.4 自测

```bash
# 看 kh_chunk mapping 是否使用 IK
curl -s http://localhost:9200/kh_chunk/_mapping | python -m json.tool \
  | grep -A3 '"content"'
# 期望 analyzer=ik_max_word, search_analyzer=ik_smart
```

若本地 ES 是 v10 建的自定义镜像（已装 analysis-ik），重启应用时会检测到
旧 mapping 并重建索引；之前发布的文档需要重新发布会回填 kh_chunk。

## 5. T4 `RerankerService`

### 5.1 职责

调用 DashScope 文本重排接口（`text-rerank`）对 RRF 候选块精排；
任何失败都返回 `null`，由上层降级为 RRF 顺序。

### 5.2 配置与请求

`src/ai/reranker.service.ts`：

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

interface DashScopeRerankResponse {
  output?: {
    results?: Array<{ index: number; relevance_score: number }>;
  };
  message?: string;
  code?: string;
}

@Injectable()
export class RerankerService {
  private readonly logger = new Logger(RerankerService.name);
  private readonly enabled: boolean;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;

  constructor(config: ConfigService) {
    this.enabled =
      config.get<string>('RAG_RERANK_ENABLED', 'true') !== 'false';
    this.apiKey =
      config.get<string>('RERANK_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      undefined;
    this.model = config.get<string>('RAG_RERANK_MODEL', 'qwen3-rerank');
    const host = config.get<string>(
      'RERANK_BASE_URL',
      'https://dashscope.aliyuncs.com',
    );
    this.endpoint = `${host.replace(/\/+$/, '')}/api/v1/services/rerank/text-rerank/text-rerank`;
  }

  isEnabled(): boolean {
    return this.enabled && Boolean(this.apiKey);
  }
```

> `RERANK_BASE_URL` 填**域名**（可带协议、不要带 `/api/v1`），路径由代码拼。
> 参考实现就是这样约定的，写 E2E stub 时要注意路由前缀。

### 5.3 `rerank(query, candidates, topN)`

```ts
  /**
   * 按 query 与候选块相关性重排，返回 topN。
   * 未启用 / 无 Key / 请求失败 / 空结果都返回 null。
   */
  async rerank(
    query: string,
    candidates: ChunkHit[],
    topN: number,
  ): Promise<ChunkHit[] | null> {
    if (!candidates.length) return [];
    if (!this.isEnabled()) {
      this.logger.warn('Reranker 未启用或未配置 Key，跳过重排');
      return null;
    }

    const documents = candidates.map((hit) => this.toDocument(hit));
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          input: { query, documents },
          parameters: {
            return_documents: false,
            top_n: Math.min(topN, candidates.length),
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });

      const body = (await response.json()) as DashScopeRerankResponse;
      if (!response.ok) {
        this.logger.warn(
          `Rerank 调用失败：status=${response.status}, code=${body.code ?? ''}, message=${body.message ?? ''}`,
        );
        return null;
      }

      const results = body.output?.results ?? [];
      if (!results.length) {
        this.logger.warn('Rerank 返回空结果，降级为 RRF');
        return null;
      }

      const reranked = results
        .filter((item) => item.index >= 0 && item.index < candidates.length)
        .map((item) => ({
          ...candidates[item.index],
          score: item.relevance_score,
        }))
        .sort((a, b) => b.score - a.score);

      this.logger.log(
        `Rerank 完成：model=${this.model}, in=${candidates.length}, out=${reranked.length}`,
      );
      return reranked;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Rerank 异常，降级为 RRF：${message}`);
      return null;
    }
  }

  private toDocument(hit: ChunkHit): string {
    const heading = hit.heading ? `${hit.heading}\n` : '';
    const text = `${hit.documentTitle}\n${heading}${hit.content}`.trim();
    return text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
  }
}
```

关键点：

1. `results[].index` 是**原 candidates 数组下标**，映射时必须回到
   `candidates[item.index]`，不能按 results 的位置取；
2. 过滤越界下标，防止上游返回脏数据把 `undefined` 塞进结果；
3. 用 rerank 的 `relevance_score` 覆盖 `score`，但对象展开保留了
   `bm25Score / vectorScore` 便于排查；
4. `response.json()` 在非 JSON 响应时也可能抛错，放在同一个 try/catch 里；
5. 排序一次更稳（DashScope 通常已按分排序，但不依赖它）。

## 6. T5 `HybridRetrievalService`

`src/ai/hybrid-retrieval.service.ts`：

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmbeddingService } from '../pipeline/embedding.service.js';
import { VectorIndexService } from '../pipeline/vector-index.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import { RerankerService } from './reranker.service.js';

/**
 * kh_chunk 混合检索：
 * 向量召回 + 关键词召回 → RRF 粗融合 → reranker 精排。
 */
@Injectable()
export class HybridRetrievalService {
  private readonly logger = new Logger(HybridRetrievalService.name);
  private readonly hybridTopK: number;
  private readonly rrfC: number;

  constructor(
    config: ConfigService,
    private readonly embedding: EmbeddingService,
    private readonly vectorIndex: VectorIndexService,
    private readonly reranker: RerankerService,
  ) {
    this.hybridTopK = Number(config.get('RAG_HYBRID_TOP_K', 20));
    this.rrfC = Number(config.get('RAG_RRF_C', 60));
  }

  async retrieve(query: string, topK = 5): Promise<ChunkHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const queryVector = await this.embedQuery(trimmed);
    const fused = await this.vectorIndex.searchHybrid({
      query: trimmed,
      queryVector,
      hybridTopK: this.hybridTopK,
      rrfC: this.rrfC,
    });

    if (!fused.length) {
      this.logger.log(`混合检索无结果：queryLength=${trimmed.length}`);
      return [];
    }

    const reranked = await this.reranker.rerank(trimmed, fused, topK);
    if (reranked?.length) {
      return reranked.slice(0, topK);
    }

    return fused.slice(0, topK);
  }

  private async embedQuery(query: string): Promise<number[] | null> {
    try {
      return await this.embedding.embed(query);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`查询向量化失败，仅走关键词：${message}`);
      return null;
    }
  }
}
```

四个易错点：

1. **空白串入口短路**：`'   '.trim()` 为空直接返回 `[]`。否则 mock
   embedding 会给零向量保底 `[1,0,...]`，kNN 可能召回一堆无关块；
2. 传给 embedding / rerank 的是 `trimmed`，避免前后空格影响 token 化；
3. embedding 失败只降级，不抛错；
4. `reranker.rerank` 返回 `null` 时用 `fused.slice(0, topK)`，返回 `[]`
   （理论上候选非空时不会出现，但判断 `reranked?.length` 一并兜住）。

## 7. T6 非流式问答 + 路由 + 模块

### 7.1 DTO

`src/ai/dto/rag-search.dto.ts`：

```ts
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

/** RAG 混合检索请求（不生成回答） */
export class RagSearchDto {
  @IsString()
  @IsNotEmpty()
  query: string;

  /** 精排后返回条数，默认 5 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  topK?: number = 5;
}
```

`src/ai/dto/chat.dto.ts`：

```ts
export class ChatDto {
  /** 用户问题 */
  @IsString()
  @IsNotEmpty()
  content: string;

  /** 召回块数，默认 5 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10)
  topK?: number = 5;
}
```

`main.ts` 开启了 `ValidationPipe({ whitelist, transform, forbidNonWhitelisted })`，
`@Type(() => Number)` 让字符串 `"5"` 也能通过；`topK=0` / 超上限会 400。

### 7.2 `AiChatService`

用原生 fetch 调 OpenAI 兼容 `/chat/completions`（不引入 LangChain）：

```ts
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

const EXCERPT_LEN = 200;
const CITATION_RE = /\[(\d+)\]/g;

/** 返给前端的溯源条目（摘录，不含整块正文） */
export interface ChatSource {
  /** 资料编号，与回答中的 [n] 对应 */
  index: number;
  documentId: string;
  documentTitle: string;
  heading: string | null;
  excerpt: string;
  score: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(
    config: ConfigService,
    private readonly retrieval: HybridRetrievalService,
  ) {
    this.apiKey =
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      config.get<string>('LLM_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      '';
    this.baseUrl =
      config.get<string>('OPENAI_BASE_URL')?.trim() ||
      config.get<string>('LLM_BASE_URL')?.trim() ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    this.model =
      config.get<string>('MODEL_NAME')?.trim() ||
      config.get<string>('LLM_MODEL')?.trim() ||
      'qwen-plus';
    this.timeoutMs = Number(config.get('AI_CHAT_TIMEOUT_MS', 60000));
  }
```

`chat()`：

```ts
  async chat(question: string, topK = 5) {
    const trimmed = question.trim();
    if (!trimmed) {
      return { answer: '请输入问题。', sources: [] as ChatSource[] };
    }

    const hits = await this.retrieval.retrieve(trimmed, topK);
    if (!hits.length) {
      return {
        answer: '知识库里没有相关内容。',
        sources: [] as ChatSource[],
      };
    }

    if (!this.apiKey) {
      throw new ServiceUnavailableException(
        '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
      );
    }

    const context = this.buildContext(hits);
    const answer = await this.invokeLlm(trimmed, context);
    const sources = this.toCitedSources(answer, hits);
    this.logger.log(
      `RAG 对话完成：hits=${hits.length}, cited=${sources.length}, answerLength=${answer.length}`,
    );
    return { answer, sources };
  }

  private async invokeLlm(question: string, context: string): Promise<string> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0.2,
            messages: [
              {
                role: 'system',
                content:
                  '你是企业知识库助手。只根据「检索到的资料」回答用户问题。' +
                  '若资料不足以回答，明确说不知道，不要编造。' +
                  '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
                  '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。' +
                  '回答简洁，必要时列出条目。',
              },
              {
                role: 'user',
                content: `检索到的资料：\n${context}\n\n用户问题：${question}`,
              },
            ],
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`LLM 调用异常：${message}`);
      throw new ServiceUnavailableException('LLM 服务暂不可用，请稍后重试');
    }

    if (!response.ok) {
      const body = (await response.text().catch(() => '')).slice(0, 200);
      this.logger.warn(`LLM 调用失败：status=${response.status} body=${body}`);
      throw new ServiceUnavailableException(
        `LLM 调用失败：status=${response.status}`,
      );
    }

    const data = (await response.json()) as ChatCompletionResponse;
    return this.extractMessageContent(data);
  }
```

`extractMessageContent` 复用 `ExtractionService` 的思路（string 或分段数组）：

```ts
  private extractMessageContent(data: ChatCompletionResponse): string {
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (
            typeof part === 'object' &&
            part !== null &&
            'text' in part &&
            typeof part.text === 'string'
          ) {
            return part.text;
          }
          return '';
        })
        .join('');
    }
    throw new ServiceUnavailableException('LLM 返回缺少 choices[0].message.content');
  }
```

引用解析与上下文：

```ts
  /** 从回答中抽出 [n]，只返回实际引用的资料；未标注时回退为全部召回（摘录）。 */
  private toCitedSources(answer: string, hits: ChunkHit[]): ChatSource[] {
    const cited = new Set<number>();
    for (const match of answer.matchAll(CITATION_RE)) {
      const n = Number(match[1]);
      if (n >= 1 && n <= hits.length) cited.add(n);
    }

    const indexes =
      cited.size > 0
        ? [...cited].sort((a, b) => a - b)
        : hits.map((_, i) => i + 1);

    return indexes.map((index) => this.toSource(index, hits[index - 1]));
  }

  private toSource(index: number, hit: ChunkHit): ChatSource {
    return {
      index,
      documentId: hit.documentId,
      documentTitle: hit.documentTitle,
      heading: hit.heading,
      excerpt: this.excerpt(hit.content),
      score: hit.score,
    };
  }

  private excerpt(content: string): string {
    const text = content.replace(/\s+/g, ' ').trim();
    if (text.length <= EXCERPT_LEN) return text;
    return `${text.slice(0, EXCERPT_LEN)}...`;
  }

  private buildContext(hits: ChunkHit[]): string {
    return hits
      .map((src, i) => {
        const heading = src.heading ? ` / ${src.heading}` : '';
        const snippet =
          src.content.length > 800
            ? `${src.content.slice(0, 800)}...`
            : src.content;
        return `[${i + 1}] ${src.documentTitle}${heading}\n${snippet}`;
      })
      .join('\n\n');
  }
}
```

注意：

- `CITATION_RE` 带 `g` 标志，**每次 matchAll 用的是模块级正则**；`String.prototype.matchAll`
  不会修改原正则的 `lastIndex` 的可见状态（会复制），但为了绝对安全也可以在方法内
  新建 `new RegExp(CITATION_RE.source, 'g')`；测试里连续调用不能互相影响。
- 编号越界（`[9]` 当只有 3 条资料）忽略，不制造假来源；
- 回答中重复引用 `[1]` 只返回一次，按编号升序；
- 未标注任何编号时返回全部召回（前端仍能看到资料列表）；
- `score` 是当前 stage 的分（rerank 分或 RRF 分）。

### 7.3 Controller

`src/ai/ai.controller.ts`：

```ts
import { Body, Controller, Post } from '@nestjs/common';
import { AiChatService } from './ai-chat.service.js';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatDto } from './dto/chat.dto.js';
import { RagSearchDto } from './dto/rag-search.dto.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { PermissionCode } from '../common/constants/permissions.js';

@Controller()
export class AiController {
  constructor(
    private readonly aiChat: AiChatService,
    private readonly retrieval: HybridRetrievalService,
  ) {}

  /**
   * RAG 混合检索：关键词 BM25 + 向量 kNN → RRF → rerank。
   * 不调用 LLM，只返回 kh_chunk 命中。
   */
  @Post('rag/search')
  @RequirePermission(PermissionCode.search)
  search(@Body() dto: RagSearchDto) {
    return this.retrieval.retrieve(dto.query.trim(), dto.topK ?? 5);
  }

  /** RAG 对话：混合检索后再作答 */
  @Post('ai/chat')
  @RequirePermission(PermissionCode.search)
  chat(@Body() dto: ChatDto) {
    return this.aiChat.chat(dto.content, dto.topK ?? 5);
  }
}
```

权限说明：

- 两个接口都要求登录 + `search` 权限码（三个内置角色 admin / reviewer /
  user 的种子都带 `search`；新注册用户默认 USER 也有）；
- 无 token → 401；无 `search` 权限 → 403；
- 数据级 ACL 本版**不接**，留给 v15「全链路 ACL」（见 0.4）。

### 7.4 Module 与 AppModule

`src/ai/ai.module.ts`：

```ts
import { Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { AiChatService } from './ai-chat.service.js';
import { AiController } from './ai.controller.js';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { RerankerService } from './reranker.service.js';

@Module({
  imports: [PipelineModule],
  controllers: [AiController],
  providers: [AiChatService, HybridRetrievalService, RerankerService],
})
export class AiModule {}
```

`src/app.module.ts` 增加 `import { AiModule } from './ai/ai.module.js';`
并在 imports 里挂载 `AiModule`。

### 7.5 T6 验收

```bash
pnpm build
pnpm lint
# 启动后确认路由存在（无 token 应为 401）
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:3100/rag/search \
  -H 'Content-Type: application/json' -d '{"query":"测试"}'
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://localhost:3100/ai/chat \
  -H 'Content-Type: application/json' -d '{"content":"测试"}'
```

## 8. T7 单元测试

新增 4 个测试文件（不接触真实 ES / 网络，全部 mock）：

### 8.1 `vector-index.service.spec.ts`

绕过 `onModuleInit` 直接注入 `es` mock 与 `ikEnabled`：

- `keywordSearch`：查询体 `multi_match` fields = `['document_title^2', 'content']`，
  无 IK 时不含 `analyzer`，有 IK 时含 `ik_smart`；`_source` 只含 5 个字段；
  映射 `_source` 为 `ChunkHit`（缺 `chunk_id` 回退 `_id`）；
- `keywordSearch` ES 抛错 → 返回 `[]` 不抛；query 空白 → `[]`；
- `knnSearch`：`knn.field='embedding'`、`num_candidates >= k*10`、
  topK clamp（999 → 50）；
- `searchHybrid`：两路并行，按 chunkId 合并；同一块两路命中时
  `score = 1/(C+r1) + 1/(C+r2)`，`bm25Score/vectorScore` 都保留；
  只一路命中时分数 = `1/(C+rank)`；`queryVector=null` 时只调关键词；
- `rrfFuse` 排序按分降序、不修改入参数组（可通过 searchHybrid 间接验证）。

### 8.2 `reranker.service.spec.ts`

用 `vi.stubGlobal('fetch', vi.fn())`：

- 默认构造（无 Key）`isEnabled() === false`，`rerank` 返回 `null`；
- `RAG_RERANK_ENABLED=false` 即使有 Key 也不启用；
- 有 Key 时：校验 URL = `${base}/api/v1/services/rerank/text-rerank/text-rerank`、
  Authorization header、body `input.query/documents`、`top_n`、
  文档 truncate 2000 字；
- 成功映射：按 `index` 回填原候选，`score` 替换为 `relevance_score`；
  越界 index 被过滤；
- 非 2xx → `null`；返回 `output.results: []` → `null`；fetch reject → `null`。

### 8.3 `hybrid-retrieval.service.spec.ts`

- 空白 query → `[]`，不调 embedding / vectorIndex；
- embedding 抛错 → 仍调 `searchHybrid({ queryVector: null })`，返回 RRF 结果；
- reranker 返回重排结果 → 截断 topK 返回；reranker 返回 `null` → 返回 fused 前 topK；
- `searchHybrid` 返回 `[]` → `retrieve` 返回 `[]`，不调 reranker；
- 默认配置 `hybridTopK=20`、`rrfC=60` 透传，环境变量可覆盖。

### 8.4 `ai-chat.service.spec.ts`

- 空白问题 → `{ answer: '请输入问题。', sources: [] }`，不调检索 / LLM；
- 检索无结果 → `{ answer: '知识库里没有相关内容。', sources: [] }`，
  **即使没配 Key 也不 503**；
- 有检索结果但没 Key → 抛 `ServiceUnavailableException`；
- 有 Key + fetch stub 成功：校验请求模型、messages 里含资料编号和问题、
  `answer` 返回原文；
- 来源过滤：回答含 `[2]` 只返回 index=2；含 `[2][1][2]` 返回 1、2 升序去重；
  越界 `[9]` 被忽略；无引用标记时返回全部 hits 的摘录（>200 字带 `...`）；
- LLM 非 2xx / fetch reject → `ServiceUnavailableException`；
- `content` 为分段数组 `[{ type:'text', text:'答案 [1]' }]` 能拼接。

### 8.5 运行

```bash
pnpm test
pnpm build
pnpm lint
```

目标：既有 232 条 + 新增 ≥ 25 条全绿；lint 只剩 v8 前已有的 5 条
`document.service.ts` 告警。

## 9. T8 端到端验收 + 清理 + 文档 / 画布

### 9.1 准备四篇测试文档

从参考实现取 `test-files/rag-canary.json` / `rag-onboarding.json` /
`rag-incident.json` / `rag-visibility.json`（四篇不同主题，正文覆盖
灰度、入职、故障值班、可见性说明）。用 `POST /documents` 直接发布
（`status: 1`、`isPublic: true`），或按现有开关走审核后发布。
等 MQ 消费完成、`kh_chunk` 有 4 篇文档的块：

```bash
sleep 15
curl -s 'http://localhost:9200/kh_chunk/_count' | jq .count
```

### 9.2 服务启动方式

为覆盖 rerank 成功与降级、以及对话生成，E2E 用**本地 stub HTTP 服务**：

- stub Rerank：监听 `127.0.0.1:4010`，路由
  `POST /api/v1/services/rerank/text-rerank/text-rerank`；按 query 行为：
  - query 含「降级」→ 返回 500；
  - 否则返回 `{output:{results:[...]}}`，按预设顺序/分数重排；
- stub LLM：监听 `127.0.0.1:4011`，路由 `POST /v1/chat/completions`，
  返回 `choices[0].message.content`（可配置带 `[1]` / 不带引用等回答）；
- 启动应用时用环境变量覆盖（不改 `.env`）：

```bash
PORT=3100 \
  ELASTICSEARCH_ENABLED=true \
  RAG_RERANK_ENABLED=true \
  RERANK_API_KEY=test-key \
  RERANK_BASE_URL=http://127.0.0.1:4010 \
  OPENAI_API_KEY=test-key \
  OPENAI_BASE_URL=http://127.0.0.1:4011/v1 \
  MODEL_NAME=mock-chat \
  node dist/main.js
```

> ConfigModule 中进程环境变量优先于 `.env`；`.env` 里不要写任何测试 Key。

### 9.3 用例矩阵（目标 ≥ 50 项断言）

```text
鉴权与参数校验（8）
  - 未登录 POST /rag/search、/ai/chat → 401
  - 临时清空角色 search 权限的用户（旧 token）→ 403，恢复后 200
  - query / content 为空 → 400
  - topK=0 / topK=99 → 400；topK 字符串 "8" 可以正常转换
混合检索 /rag/search（18）
  - 原话「灰度发布怎么做」命中标题含「生产灰度发布」的块
  - 换说法「金丝雀 / 小流量验证」仍命中灰度文档（关键词 + 向量协同）
  - 「新员工第一周要装什么、VPN 连不上找谁」命中入职指南
  - 「P0 故障谁指挥」命中故障手册，且不含日常发布负责人错误的块置顶
  - 跨文档 query「生产出故障是找李明还是找值班经理」topK ≥ 2 篇不同 title
  - 返回每条含 chunkId / documentId / documentTitle / content / heading / score
  - score 为 rerank 分（stub 返回）且顺序与 stub 一致
  - topK 截断：topK=2 返回 ≤ 2 条
  - 无命中 query → 200 []
  - 空白 query（"   "）→ 200 []
  - stub 返回 500 的「降级」query → 仍返回结果（RRF 顺序），不 500
  - 停掉 stub rerank（连接失败）→ 仍返回 RRF 结果
  - RAG_RERANK_ENABLED=false 重启 → 走 RRF 结果
  - ES 不可用（或临时停 ES）→ 200 []，不 500
问答 /ai/chat（16）
  - stub 回答带 [1] → answer 原文，sources 只含 index=1 且 excerpt ≤ 203
  - 回答含 [2][1][2] → sources 按 1、2 升序去重
  - 回答无引用 → sources 返回全部 hits
  - 回答含越界 [99] → 被忽略（无引用回退全部或只保留合法）
  - 无命中 → { answer: '知识库里没有相关内容。', sources: [] }
  - 空白 content → { answer: '请输入问题。', sources: [] }
  - 无 LLM Key（另起一个不配 Key 的进程或单测覆盖）→ 有命中 503
  - sources 字段齐全且不含完整正文（excerpt 截断）
  - 多文档问题的 sources 出现 ≥ 2 个 documentTitle
  - 请求体 topK 生效：topK=1 时 sources/sources 候选 ≤ 1
索引 / 分词 / 回归（8+）
  - kh_chunk mapping document_title / content 使用 ik_max_word + ik_smart
  - 中文关键词「值班经理」能命中（IK 分词）
  - v10 回归：/search 文档全文搜索、/graph/search、文档列表/详情 ACL 正常
  - 重复发布同一文档后检索无重复 chunk（chunkId 唯一）
  - 清理：软删 4 篇测试文档、等待 MQ 删除 kh_chunk / kh_document / Neo4j；
    ES 索引 count 归零；测试用户/权限恢复；stub / 应用进程释放
```

### 9.4 清理清单

1. 软删 4 篇 rag 测试文档，等待 2 秒确认 `kh_chunk` / `kh_document` 无残留；
2. 若改了角色权限绑定，按 `init.sql` 恢复（11 条角色绑定 / 17 权限）；
3. 杀掉 stub server 与 3100 应用；
4. 删除 E2E 临时脚本（不要留在仓库里）；
5. 更新 `PROGRESS.md`：路线图 v11 `[x]`、当前任务、T1–T8 勾选、E2E
   统计、历史回顾；更新画布：阶段 C 版本行、v11 区块（标题 / 流程 /
   规则 / 任务 / E2E / 页脚），新版本区块放在 v10 下方；
6. 等用户说「v11 完成了」再 commit + tag `learn-v11` + docs commit
   （不要提前 commit，不 push 远端）。

## 10. 推荐实现顺序

```text
T1 配置 + ChunkHit + PipelineModule exports EmbeddingService
   → pnpm build 通过
T2 VectorIndexService.keywordSearch / knnSearch / searchHybrid / rrfFuse
   → 先跑通纯函数 RRF，再验 ES 查询
T3 kh_chunk mapping IK + detectIk + 旧 mapping 重建
   → 看 mapping；重新发布文档验证中文检索
T4 RerankerService（含降级）
T5 HybridRetrievalService（嵌入失败降级 + rerank 覆盖）
T6 AiChatService + DTO / Controller / Module / AppModule
   → 无 token 401，启动日志显示 AiModule 路由
T7 四个 spec + build + lint + test 全绿
T8 E2E 全矩阵 + 清理 + PROGRESS + 画布
```

每完成一个 T 先 `pnpm build`；T7 前保持已有 232 条测试全绿。

## 11. 验收清单

- [x] `ChunkHit` 类型贯穿两路检索 / RRF / rerank / 问答；
- [x] `kh_chunk` 的 `document_title` 与 `content` 在 IK 可用时用
      `ik_max_word / ik_smart`，无 IK 时回退 `standard` 且不加 `analyzer` 参数；
- [x] `keywordSearch` / `knnSearch` 在 ES 不可用或查询失败时返回 `[]`；
- [x] 两路召回并行，RRF 按 `chunkId` 合并，分数公式 `1/(C+rank)`，rank 从 1 开始；
- [x] 融合结果保留 `bm25Score` / `vectorScore`，入参数组不被原地修改；
- [x] `RAG_HYBRID_TOP_K` / `RAG_RRF_C` 可配置，默认 20 / 60，topK clamp 1–50；
- [x] `RerankerService` 未配 Key / 非 2xx / 空结果 / 异常 → 返回 `null` 降级；
- [x] rerank 成功时按 `results[].index` 回填候选并用 `relevance_score` 覆盖 `score`；
- [x] `HybridRetrievalService` 空白 query 返回 `[]`；embedding 失败只走关键词；
- [x] `/rag/search` 与 `/ai/chat` 均要求登录 + `search` 权限码；
- [x] `/ai/chat` 空问题 / 无命中返回固定文案；有命中但无 Key → 503；
- [x] 回答引用 `[n]` 只返回被引用 sources（升序去重），越界忽略，无引用回退全部；
- [x] `sources` 只含摘录（≤200 字），不返回整块正文；
- [x] 新增单测 ≥ 25 条全绿；build / lint 通过（仅剩既有 5 条告警）；
- [x] E2E ≥ 50 项断言通过，包含 rerank 成功、降级、无 Key 503、IK 中文检索；
- [x] 测试数据 / 进程清理干净，v9 / v10 回归通过，PROGRESS 与画布已同步。

## 12. 已知限制与 v12 交接

1. **块级 ACL 未接（v15 做）**：`/rag/search` 与 `/ai/chat` 目前只校验
   `search` 权限码，拥有该权限的用户能检索全部已发布 chunk。v10 已经给
   `kh_chunk` 写入 `is_public / author_id / team_id` 并有 `updateVisibility`，
   v15 应把 `esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)` 接入
   `keywordSearch`（`must` + `filter`）和 `knnSearch`（`knn.filter`），
   `HybridRetrievalService.retrieve` 接收 `user?: AuthUser` 并传 scope。
2. **kh_chunk 旧索引迁移需要重新发布**：T3 检测到旧 mapping 会删索引重建，
   但不会自动从 PG/Mongo 重放所有文档；全量重建入口仍待后续版本补。
3. **没有 rerank 时 mock embedding 语义弱**：学习环境默认
   `EMBEDDING_PROVIDER=mock`，换说法的召回能力有限；要验证语义召回需配
   openai embedding Key。E2E 用四篇文档的关键词重叠 + stub rerank 验证链路。
4. **SSE 流式未实现**：本版 `/ai/chat` 是一次性 JSON 返回，流式与联网搜索
   留给 v14。
5. **会话 / 消息未落库**：本版无会话记忆，每次问答独立，留给 v13。
6. **查询改写 / 多轮 / 图谱融合**：留给 v12（图谱查询 / 建图改进）与
   v16 / v17，本版不要提前做。
7. **`doc_status` 未用于过滤**：`kh_chunk` 只在发布时写入，下架 / 软删会
   通过 MQ 删除对应块；极端并发下存在秒级窗口，与 v10 文档索引一致。
