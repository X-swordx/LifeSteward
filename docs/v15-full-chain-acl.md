# v15 · 全链路 ACL（ES / Neo4j / 正文）

> 目标：v10 已经给「文档列表 / 详情 / 写归属 / 全文搜索 / 图谱读取」接上了
> 同一套 ACL；v12 给图谱全景接口补齐了 ACL；v14 把 RAG 检索和 SSE 流式
> 问答打通了。但 RAG 真正读的 `kh_chunk`（向量块）还没有任何权限过滤，
> `/rag/search`、`/ai/chat`、`/ai/chat/stream` 只过了 `search` 功能权限门，
> 普通用户能检索到别的团队甚至别人的私有文档块。
>
> 本版补齐「全链路 ACL」的最后一段：
>
> **`HybridRetrievalService.retrieve` 接入用户 scope → `VectorIndexService`
> 的关键词 / 向量检索按 `kh_chunk` 可见性字段过滤 → `/rag/search`、
> `/ai/chat`、`/ai/chat/stream` 三个入口传 `@CurrentUser()` →
> 团队接口收敛（新增 `/teams/mine`，`/teams/tree` 改为管理员专用）→
> ES 可见性 mapping 兜底**
>
> 参考提交是后端 `a0688db v15`。学习版 v10 已经按 v15 的
> `document-access.ts` 提前落地了文档 / 搜索 / 图谱 ACL 与写归属，并把
> 三套 `updateVisibility` 做完了；所以本版不是照抄整份 v15，而是把
> v10 / v12 / v14 交接里剩下的缺口补齐，并和参考实现保持行为一致。

## 0. 先理解：v14 之后还缺什么

### 0.1 五个缺口

```text
1. kh_chunk 没有 ACL：VectorIndexService.keywordSearch / knnSearch /
   searchHybrid 都不接收 scope，ES 查询里没有可见性 filter。
   只要向量块被写进 kh_chunk，任何有 search 权限的人都能召回。
2. HybridRetrievalService.retrieve 没有用户上下文：签名只有
   (query, topK)，无法构造 DocumentAccessScope；/rag/search、
   /ai/chat、/ai/chat/stream 三个入口都没有把当前用户往下传。
3. 索引 mapping 兜底不全：kh_chunk 的 ensureVisibilityMapping 只补了
   is_public，旧索引缺 author_id / team_id；kh_document 没有任何
   ensureVisibilityMapping 兜底（只靠 ensureIndex 新建时带字段）。
4. 团队接口边界不对：GET /teams/tree 标了 @Public()，匿名就能拿到整棵
   组织树；普通登录用户又没有「我所在的团队」接口，前端拿不到自己的
   teamIds。
5. 测试缺口：v14 的任务卡 §12 明确交接「给 retrieve 增加 user?: AuthUser
   并构造 scope 传入 searchHybrid；三个入口都要传 @CurrentUser()」，
   目前没有任何单测或 E2E 覆盖块级 ACL、团队自身接口与可见性变更后
   的实时检索结果。
```

### 0.2 本版方案总览

```text
浏览器 / curl
  │  登录后带 JWT 调 /rag/search、/ai/chat、/ai/chat/stream
  ▼
JwtAuthGuard → RolesGuard → PermissionsGuard（search 功能权限）
  ▼
AiController
  ├─ POST /rag/search       → retrieval.retrieve(query, topK, user)
  ├─ POST /ai/chat          → aiChat.chat(content, topK, user, sessionId)
  │                              └─ retrieval.retrieve(question, topK, user)
  └─ POST /ai/chat/stream   → aiStream.streamChat(dto, user, res)
                                 └─ retrieval.retrieve(question, topK, user)
  ▼
HybridRetrievalService.retrieve(query, topK, user?)
  │  scope = user
  │    ? accessFromUser(user)          // 管理员/审核员 unrestricted
  │    : { unrestricted: false, userId: '', teamIds: [] }  // fail closed
  ▼
VectorIndexService.searchHybrid({ query, queryVector, hybridTopK, rrfC, scope })
  ├─ keywordSearch(query, hybridTopK, scope)
  │    query = wrapEsQuery(multi_match, esVisibilityFilter(scope, CHUNK_FIELDS))
  │    → bool.must = [multi_match]，bool.filter = [可见性 bool.should]
  └─ knnSearch(queryVector, hybridTopK, scope)
       knn = { field, query_vector, k, num_candidates, filter?: 可见性 }
  ▼
RRF → rerank → RAG_MIN_SCORE → topK
```

团队接口：

```text
GET /teams/mine   登录即可    → 当前用户成员 ∪ 负责人的团队（去重、过滤软删）
GET /teams/tree   仅 admin    → @Roles(ADMIN) + @RequirePermission('system:team')
其他 /teams/*     仅 admin    → 方法级 @Roles(ADMIN) + @RequirePermission('system:team')
```

### 0.3 关键契约与边界

1. **可见性规则单一来源**：继续复用 `src/document/document-access.ts`，
   不在检索层另写一份判定。`accessFromUser` / `esVisibilityFilter` /
   `wrapEsQuery` 已存在，直接复用。
2. **字段命名两套**：`kh_document` 用 camelCase（`isPublic` / `authorId` /
   `teamId`），`kh_chunk` 用 snake_case（`is_public` / `author_id` /
   `team_id`）；常量 `ES_DOC_VISIBILITY_FIELDS` /
   `ES_CHUNK_VISIBILITY_FIELDS` 已定义，不要写错。
3. **相关性放 must，权限放 filter**：ES 的 ACL 条件放在 `bool.filter`
   （或 kNN 的 `knn.filter`），不参与打分；关键词查询的 `multi_match`
   仍放 `must`。`unrestricted` 返回 `null` 时不包 `bool`，查询形状与
   v11 保持一致。
4. **fail closed**：`retrieve` 没拿到 `user` 时不能退化成「不过滤」，
   而是构造空 scope（只能看 `isPublic = true`）。所有 HTTP 入口都必须
   传 `@CurrentUser()`；无 scope 的 `keywordSearch` / `knnSearch` 只有
   服务层内部显式调用或单测会用到。
5. **可见性同步已有，不要重写**：已发布文档改 `isPublic` / `teamId` 时
   `DocumentService.syncPipelineAfterUpdate` 会调
   `PipelineOrchestrator.updateVisibility`，三处索引（kh_document /
   kh_chunk / Neo4j）都已实现；本版只需保证 kh_chunk 的字段能被过滤到，
   并在启动时补齐旧索引 mapping。
6. **团队接口是行为变更**：v9 的「匿名 GET /teams/tree 200」在本版改为
   管理员专用（匿名 401、非管理员 403）；普通用户改用登录后的
   `GET /teams/mine`。E2E 要按新契约验证，并在文档里写明。
7. **不改数据库、不新增权限码、不改 `.env.example`**：`init.sql`、
   DTO、权限种子都不动；`search` 权限码仍只做功能门。

---

## 1. 交付范围与目录

```text
src/
├── pipeline/
│   ├── vector-index.service.ts     # 修改：keyword/knn/searchHybrid 接 scope；
│   │                               #       mapping 补 author_id / team_id
│   └── search-index.service.ts     # 修改：新增 ensureVisibilityMapping 兜底
├── ai/
│   ├── hybrid-retrieval.service.ts # 修改：retrieve 增加 user?: AuthUser
│   ├── ai.controller.ts            # 修改：/rag/search 传 CurrentUser
│   ├── ai-chat.service.ts          # 修改：retrieve 传 user
│   └── ai-stream.service.ts        # 修改：retrieve 传 user
└── team/
    ├── team.service.ts             # 修改：新增 listMine
    └── team.controller.ts          # 修改：/teams/mine；tree 改管理员；方法级 Roles

单测（扩展）：
├── src/pipeline/vector-index.service.spec.ts
├── src/pipeline/search-index.service.spec.ts
├── src/ai/hybrid-retrieval.service.spec.ts
├── src/ai/ai-chat.service.spec.ts
├── src/ai/ai-stream.service.spec.ts
└── src/team/team.service.spec.ts

文档（新增）：
└── docs/v15-full-chain-acl.md
```

不改 `init-scripts/postgresql/init.sql`，不改 `.env.example`，不改 v13 / v14
已有接口的请求 / 响应形状（只改变数据可见范围与团队接口边界）。

---

## 2. T1 `VectorIndexService`：kh_chunk 块级 ACL

文件：`src/pipeline/vector-index.service.ts`

### 2.1 import

在现有 import 后补：

```ts
import {
  ES_CHUNK_VISIBILITY_FIELDS,
  esVisibilityFilter,
  wrapEsQuery,
  type DocumentAccessScope,
} from '../document/document-access.js';
```

### 2.2 `keywordSearch`

签名改为：

```ts
async keywordSearch(
  query: string,
  topK = 20,
  scope?: DocumentAccessScope,
): Promise<ChunkHit[]>
```

在 `const k = this.clampTopK(topK);` 后计算：

```ts
const vis = scope
  ? esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)
  : null;
```

把 `query` 字段改为 `wrapEsQuery(..., vis)`：

```ts
const response = await this.es.search({
  index: this.index,
  size: k,
  query: wrapEsQuery(
    {
      multi_match: {
        query: trimmed,
        fields: ['document_title^2', 'content'],
        ...(this.ikEnabled ? { analyzer: 'ik_smart' } : {}),
      },
    },
    vis,
  ) as estypes.QueryDslQueryContainer,
  _source: [
    'chunk_id',
    'document_id',
    'document_title',
    'content',
    'heading',
  ],
});
```

检查点：

- `wrapEsQuery` 在 `vis === null` 时原样返回 `query`，不破坏已有测试
  对查询形状的断言；
- 有 `vis` 时最终形状是
  `{ bool: { must: [multi_match], filter: [可见性 bool] } }`；
- 只筛不打分，不改 `_source` 的 5 个字段。

### 2.3 `knnSearch`

签名改为：

```ts
async knnSearch(
  queryVector: number[],
  topK = 20,
  scope?: DocumentAccessScope,
): Promise<ChunkHit[]>
```

构造 `knn` 并在有 scope 时加 `filter`：

```ts
const vis = scope
  ? esVisibilityFilter(scope, ES_CHUNK_VISIBILITY_FIELDS)
  : null;
try {
  const knn: estypes.KnnSearch = {
    field: 'embedding',
    query_vector: queryVector,
    k,
    num_candidates: Math.max(k * 10, 50),
  };
  if (vis) knn.filter = vis as estypes.QueryDslQueryContainer;

  const response = await this.es.search({
    index: this.index,
    size: k,
    knn,
    _source: [
      'chunk_id',
      'document_id',
      'document_title',
      'content',
      'heading',
    ],
  });
  return this.mapHits(response.hits.hits);
```

检查点：

- `knn.filter` 使用与关键词相同的可见性 bool；
- `unrestricted` 时 `vis === null`，不传 `filter`；
- `num_candidates` / `k` 的 clamp 逻辑不变。

### 2.4 `searchHybrid`

参数增加 `scope?: DocumentAccessScope`，并传给两路：

```ts
async searchHybrid(params: {
  query: string;
  queryVector?: number[] | null;
  hybridTopK?: number;
  rrfC?: number;
  scope?: DocumentAccessScope;
}): Promise<ChunkHit[]> {
  const hybridTopK = this.clampTopK(params.hybridTopK ?? 20);
  const rrfC = params.rrfC && params.rrfC > 0 ? params.rrfC : 60;

  const [keywordHits, vectorHits] = await Promise.all([
    this.keywordSearch(params.query, hybridTopK, params.scope),
    params.queryVector?.length
      ? this.knnSearch(params.queryVector, hybridTopK, params.scope)
      : Promise.resolve([] as ChunkHit[]),
  ]);
  // 其余 RRF 逻辑不变
}
```

### 2.5 `ensureVisibilityMapping`

把 properties 从只有 `is_public` 扩成三个字段（旧索引可能缺）：

```ts
const properties: Record<string, estypes.MappingProperty> = {
  is_public: { type: 'boolean' },
  author_id: { type: 'keyword' },
  team_id: { type: 'keyword' },
};
```

### 2.6 自测点

- 不传 scope：`keywordSearch` 的 `query` 仍是 `multi_match`（没有 `bool`），
  `knnSearch` 的 `knn` 没有 `filter`；
- 传普通用户 scope（teamIds 非空）：关键词 `bool.filter[0]` 是
  `{ bool: { should: [is_public true, author_id userId, team_id terms], minimum_should_match: 1 } }`；
  kNN 的 `knn.filter` 同形状；
- 传无团队 scope：`should` 只有 2 项（没有 `terms`）；
- 传 `unrestricted: true`：不加任何 filter；
- `searchHybrid` 把同一个 scope 对象传给 `keywordSearch` 与 `knnSearch`；
- `updateVisibility` / `ensureVisibilityMapping` 字段与过滤字段一致。

---

## 3. T2 `HybridRetrievalService`：用户 scope

文件：`src/ai/hybrid-retrieval.service.ts`

### 3.1 import

```ts
import { accessFromUser, type DocumentAccessScope } from '../document/document-access.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
```

### 3.2 `retrieve` 签名与 scope

```ts
async retrieve(
  query: string,
  topK = 5,
  user?: AuthUser,
): Promise<ChunkHit[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const queryVector = await this.embedQuery(trimmed);
  const scope: DocumentAccessScope = user
    ? accessFromUser(user)
    : { unrestricted: false, userId: '', teamIds: [] };

  const fused = await this.vectorIndex.searchHybrid({
    query: trimmed,
    queryVector,
    hybridTopK: this.hybridTopK,
    rrfC: this.rrfC,
    scope,
  });
  // 后续 rerank / RAG_MIN_SCORE / topK 逻辑不变
}
```

要点：

- 规则完全来自 `accessFromUser`：`ROLE_ADMIN` / `ROLE_REVIEWER` →
  `unrestricted: true`；否则 `userId` + `teamIds`（`user.teamIds ?? []`）；
- `user` 为空时走 fail-closed 的空 scope，而不是不传 `scope`；
- `reranker` 只看到 ES 已过滤后的候选块，不会把无权块排进结果；
- 空白 query 仍先返回 `[]`，不调 embedding / ES。

### 3.3 自测点

- 不传 user：`searchHybrid` 收到 `scope = { unrestricted: false, userId: '',
  teamIds: [] }`，且 query/queryVector/hybridTopK/rrfC 仍正确；
- 传普通用户（userId + teamIds）：`scope` 等于 `accessFromUser(user)` 结果；
- 传 admin / reviewer：`scope.unrestricted === true`；
- 已有 RAG_MIN_SCORE / rerank 降级 / topK 测试同步更新对
  `searchHybrid` 参数中 `scope` 的断言。

---

## 4. T3 AI 三个入口：传当前用户

### 4.1 `AiController`（`src/ai/ai.controller.ts`）

`POST /rag/search`：

```ts
@Post('rag/search')
@RequirePermission(PermissionCode.search)
search(@Body() dto: RagSearchDto, @CurrentUser() user: AuthUser) {
  return this.retrieval.retrieve(dto.query.trim(), dto.topK ?? 5, user);
}
```

`/ai/chat` 与 `/ai/chat/stream` 已经注入 `@CurrentUser() user`，无需改签名。

### 4.2 `AiChatService`（`src/ai/ai-chat.service.ts`）

```ts
const hits = await this.retrieval.retrieve(trimmed, topK, user);
```

保持其余逻辑不变：无命中话术、LLM 调用、引用过滤、`appendTurn` 归属都
不受影响；`sources` 现在只来自当前用户可见的块。

### 4.3 `AiStreamService`（`src/ai/ai-stream.service.ts`）

```ts
hits = await this.retrieval.retrieve(question, dto.topK ?? 5, user);
```

- 检索失败仍降级为 `[]`，不中断 SSE；
- `data-retrieve` / `data-sources` / `source-document` 以及落库的
  `citedSources` 都基于过滤后的 hits；
- 空白问题、无 LLM Key 503、会话归属 404 的前置顺序不变。

### 4.4 自测点

- `AiChatService.chat('问题', 5, user())` → `retrieval.retrieve` 被调用时
  第三个参数就是传入的 user；
- `AiStreamService.streamChat(dto, user(), res)` → `retrieval.retrieve` 被
  调用时第三个参数是传入的 user（更新已有两处 `toHaveBeenCalledWith`
  断言）；
- `/rag/search` 的 DTO 校验、`@RequirePermission(search)` 不变。

---

## 5. T4 团队接口收敛：`/teams/mine` 与管理员专用树

### 5.1 `TeamService.listMine`（`src/team/team.service.ts`）

在 `listAccessibleTeamIds` 之后新增：

```ts
async listMine(userId: string): Promise<TeamEntity[]> {
  const ids = await this.listAccessibleTeamIds(userId);
  if (!ids.length) return [];
  return this.teamRepo.find({
    where: { id: In(ids), deleted: false },
    order: { sort: 'ASC', createdAt: 'ASC' },
  });
}
```

要点：

- 复用 `listAccessibleTeamIds`：成员表 ∪ 负责人、字符串归一化、去重、
  过滤软删团队；
- 无团队直接返回 `[]`，不再查库；
- 排序 `sort ASC, createdAt ASC`；返回值就是团队实体列表。

### 5.2 `TeamController`（`src/team/team.controller.ts`）

改动：

1. 删除类级 `@Roles(RoleCode.ADMIN)`；
2. 删除 `@Public()` 以及 `Public` import；
3. 每个管理员接口（`POST /`、`PUT /:id`、`DELETE /:id`、`GET /page`、
   `GET /tree`、`GET /:id`、`POST /:id/members`、`DELETE /:id/members`、
   `GET /:id/members`）在方法上补 `@Roles(RoleCode.ADMIN)`；
4. `GET /tree` 同时要求 `@RequirePermission('system:team')`（不再公开）；
5. 新增登录即可访问的 `GET /teams/mine`，必须放在 `GET /:id` 之前：

```ts
/** 当前用户所在团队（含担任负责人的），登录即可 */
@Get('mine')
listMine(@CurrentUser() user: AuthUser) {
  return this.teamService.listMine(user.userId);
}
```

路由顺序保持：`page` → `mine` → `tree` → `:id`。

### 5.3 行为变化与检查点

- 匿名 `GET /teams/tree`：以前 200，现在由 `JwtAuthGuard` 抛 401；
- 普通用户 / 审核员 `GET /teams/tree`：`RolesGuard` 403；
- 管理员 `GET /teams/tree`：200，`rootOnly=true` 仍只返回根；
- 匿名 `GET /teams/mine`：401；登录用户 200（成员 ∪ 负责人团队）；
- 其余团队管理接口仍要求 admin + `system:team`，行为不变；
- `AuthUser.teamIds` 的计算（v10）不变，`/teams/mine` 只用于前端展示 /
  自助查询。

### 5.4 自测点

- `listMine`：无团队返回 `[]` 且只调一次 `listAccessibleTeamIds` 查询；
- `listMine`：有团队时按 `sort ASC, createdAt ASC` 查询并返回；
- 现有 `listAccessibleTeamIds` 测试保持全绿。

---

## 6. T5 ES 可见性 mapping 兜底

### 6.1 `SearchIndexService.ensureVisibilityMapping`

文件：`src/pipeline/search-index.service.ts`

在 `onModuleInit` 中 `await this.ensureIndex();` 后追加：

```ts
await this.ensureVisibilityMapping();
```

新增私有方法：

```ts
/** 已有索引补可见性字段（旧 mapping 没有 isPublic / teamId / authorId） */
private async ensureVisibilityMapping(): Promise<void> {
  if (!this.es) return;
  try {
    await this.es.indices.putMapping({
      index: ES_DOCUMENT_INDEX,
      properties: {
        isPublic: { type: 'boolean' },
        teamId: { type: 'keyword' },
        authorId: { type: 'keyword' },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(
      `kh_document 可见性 mapping 更新失败：${message}`,
    );
  }
}
```

说明：

- 新建索引的 mapping 已在 `ensureIndex` 里带三个字段，这里只兜底旧索引；
- `putMapping` 失败只 warn，不影响启动（与 `VectorIndexService` 一致）；
- 索引不存在时 ES 会报错 → 被 catch 成 warn（此时 `ensureIndex` 刚建过，
  正常不会发生）。

### 6.2 复核已有链路（不改代码，只确认）

逐项核对 v10 / v12 已落地的 ACL，确保本版过滤字段和同步链路对得上：

| 位置 | 字段 / 规则 | 本版核对点 |
| --- | --- | --- |
| `DocumentService.findAll` / `findOne` | SQL：作者 ∪ 已发布公开 ∪ 已发布团队 | 不变 |
| `SearchIndexService.searchDocuments` | `esVisibilityFilter(scope, ES_DOC_VISIBILITY_FIELDS)` 放 `filter` | 已存在，不回归 |
| `GraphBuildService` | Cypher `neo4jDocumentAccessWhere` + `neo4jAccessParams` | 已存在，不回归 |
| `PipelineOrchestrator.updateVisibility` | 同时更新 search / vector / graph | 已存在；本版靠它让块级 ACL 实时生效 |
| `ChunkingService` / `VectorIndexService.indexChunks` | chunk 带 `isPublic` / `authorId` / `teamId` | 已存在，确认 `_source` 写入正常 |

### 6.3 自测点

- `ensureVisibilityMapping` 调 `es.indices.putMapping`，properties 含
  `isPublic` / `teamId` / `authorId`；
- `putMapping` 抛错只 warn 不抛出；
- 已存在的 `searchDocuments` 可见性 filter 测试保持全绿。

---

## 7. T6 单元测试

沿用 vitest，不引入新依赖。扩展以下 spec：

1. `src/pipeline/vector-index.service.spec.ts`
   - `keywordSearch` 普通用户 scope：`filter[0]` 可见性 bool + teamIds；
   - `keywordSearch` 无团队 / unrestricted：少 `terms` / 无 filter；
   - `knnSearch` 普通用户：`knn.filter` 存在且形状正确；unrestricted 无 filter；
   - `searchHybrid` 把 scope 透传给两路检索；
   - `ensureVisibilityMapping` / `updateVisibility`（可 mock `indices.putMapping`
     与 `updateByQuery`；至少覆盖 mapping 三字段）。
2. `src/pipeline/search-index.service.spec.ts`
   - `ensureVisibilityMapping` 调 `putMapping` 三字段、失败只 warn。
3. `src/ai/hybrid-retrieval.service.spec.ts`
   - 更新已有 `searchHybrid` 断言加入 `scope`；
   - 普通用户 / admin / reviewer / 不传 user 四种 scope 断言。
4. `src/ai/ai-chat.service.spec.ts`
   - 断言 `chat(..., user)` 把 user 传给 `retrieve`。
5. `src/ai/ai-stream.service.spec.ts`
   - 更新两处 `retrieval.retrieve` 断言为带 user 的第三参数；
   - 可补一条「检索失败降级」等已有用例保持通过。
6. `src/team/team.service.spec.ts`
   - `listMine` 空团队 / 有团队 / 排序参数。

注意：现有 spec 里大量 `service.chat('问题')` 不传 user，`retrieve` 仍应被
调用（第三个参数为 `undefined`），不要把这些用例改坏。

---

## 8. T7 build / lint / test

命令：

```bash
pnpm build
pnpm lint
pnpm test
```

验收：

- `pnpm build` 通过；
- `pnpm test` 全绿（v14 基线 31 个测试文件 / 331 条，本版新增后应 ≥ 331
  且旧用例零回归）；
- `pnpm lint` 仅剩 `document.service.ts` 既有的 5 条 type-aware 告警，
  新增代码 0 告警。

---

## 9. T8 端到端验收 + 清理 + 文档 / 画布

### 9.1 环境

沿用 v14 的做法：临时目录里放 E2E 脚本与 stub，**不读取仓库 `.env`**，
通过显式环境变量启动 `dist/main.js`（端口 3100），基础设施复用 Docker：

- PostgreSQL / MongoDB / Elasticsearch（IK）/ Neo4j / RabbitMQ；
- `EMBEDDING_PROVIDER=mock`；
- `RAG_RERANK_ENABLED=false`（走 RRF，不依赖真实 rerank Key）；
- `LLM` 用本地 stub（4011）：`OPENAI_API_KEY=stub-key`、
  `OPENAI_BASE_URL=http://127.0.0.1:4011/v1`、`MODEL_NAME=stub-model`；
  stub 同时支持非流式和 `stream: true`，非流式返回引用 `[1]`；
- `DOCUMENT_REQUIRE_APPROVAL=false`（发布直接生效，聚焦 ACL）；
- `JWT_SECRET` 用测试专用值；`BOCHA_API_KEY` 留空；
- 启动前记录基线：用户 / 团队 / 成员 / 活跃文档 / kh_chunk / kh_document /
  Neo4j 节点。

测试数据：

- 用 admin 创建临时普通用户 `v15guest`（ROLE_USER，密码 `123456`）作为
  「无团队用户」；测试结束删除该用户；
- 复用种子团队：
  - `8000000000000000001` 技术中心（admin 负责，admin 成员）
  - `8000000000000000002` 后端开发组（admin 负责，admin + user 成员）
- 文档统一带唯一检索词 `v15aclneedle`，发布后等待 MQ 建索引完成：
  - A：`isPublic=true`、无团队、admin 创建 → 所有登录用户可见；
  - B：`isPublic=false`、teamId=技术中心、admin 创建 → admin / reviewer 可见；
  - C：`isPublic=false`、teamId=后端开发组、admin 创建 → admin / reviewer /
    user（team 成员）可见；
  - D：`isPublic=false`、无团队、admin 创建 → 仅 admin（作者/unrestricted）
    与 reviewer 可见；
  - E：`isPublic=false`、teamId=技术中心、user 创建 → user 作为作者可见
    （验证 author_id 字段），guest 不可见；
  - 另建一篇草稿（未发布）→ 不应出现在任何人的 `/rag/search` 结果里。

### 9.2 断言矩阵（至少覆盖）

1. **基线 / 启动**：服务健康、登录 3 个种子账号 + 临时 guest；
   `/auth/me` 返回 teamIds（admin 2 个团队、user 1 个、reviewer/guest 0）。
2. **团队接口收敛**：
   - 匿名 `/teams/tree` 401、`/teams/mine` 401；
   - user / reviewer `/teams/tree` 403；
   - admin `/teams/tree` 200（2 团队层级）、`?rootOnly=true` 返回 1 个根；
   - admin `/teams/mine` 返回 2 个团队（负责人身份）；
   - user `/teams/mine` 只返回后端开发组；
   - reviewer / guest `/teams/mine` 返回 `[]`；
   - admin 团队管理接口（page / detail / members）回归通过。
3. **`/rag/search` 块级 ACL**：
   - admin / reviewer 命中 A–E 全部已发布文档（ID 集合包含 5 篇）；
   - user 命中 A、C、E；不命中 B、D；
   - guest 只命中 A；
   - 草稿文档不出现；
   - 无 `search` 权限 / 未登录的请求仍按原语义 401 / 403（回归）。
4. **`/ai/chat` 块级 ACL**：
   - user 提问检索词问题 → `sources` 只含 A / C / E（documentId 过滤）；
   - guest → `sources` 只含 A；若无命中场景用不存在词验证固定话术不变。
5. **`/ai/chat/stream` 块级 ACL**：
   - user 请求 SSE → `data-retrieve.items`、`data-sources`、
     `source-document` 只包含 A / C / E；事件顺序与 `[DONE]` 正常；
   - guest 同理只包含 A；
   - SSE 响应头仍为 `text/event-stream; charset=utf-8`。
6. **可见性变更实时生效**（admin PATCH 已发布文档 B，轮询直到生效）：
   - B `teamId` 改为后端开发组 → user 的 `/rag/search` 出现 B；
   - B `isPublic=true` → guest 的 `/rag/search` 出现 B；
   - B 改回 `isPublic=false, teamId=null` → user / guest 不再命中 B，
     admin（作者）仍命中；
   - 同步验证 `/search`（kh_document）与 `/graph/search`（Neo4j）在变更后
     的可见性一致（至少各验一次）。
7. **回归**：v10 文档列表 / 详情 ACL、v11 无命中、v13 会话权限、v14 空白
   问题 SSE 与无 LLM Key 503 等关键路径抽测；DTO 校验与权限矩阵不回归。
8. **清理与基线**：
   - 通过 API 删除临时文档（软删）、删除临时 guest 用户；
   - 轮询 ES `kh_chunk` / `kh_document` 与 Neo4j 节点归零；
   - 校验 PG 活跃文档 0、用户回到 3 活跃、团队 2、成员 3、角色绑定 11、
     权限 17、会话 0、消息 0；
   - 结束进程，确认 3100 / 4011 端口释放；临时目录删除。
   - 失败时进入兜底清理：直接恢复临时数据并删除。

### 9.3 文档 / 画布 / 收尾

- 把实际断言分布与结果写入本任务卡 §11 之后（或新增「E2E 结果」段）；
- 更新 `PROGRESS.md`：路线图 v15 勾选、新增 v15 完成小节（T1–T8、
  已知限制、commit 待提交占位）；
- 更新画布「从0开发知识库」：新增 v15 区块（放在 v14 下方）、阶段 D
  版本行标记 v15 完成，按画布规范测宽 0 溢出后推送、重拉验证；
- 与 v14 一致：**等用户说「v15 完成了」后再 commit + tag `learn-v15` +
  docs commit**；不 push 远端。

---

## 10. 推荐实现顺序

```text
T1 VectorIndexService 块级过滤 + mapping
   → T2 HybridRetrievalService user scope
   → T3 /rag/search、/ai/chat、/ai/chat/stream 三入口传 user
   → T6 先补 VectorIndex / Hybrid / AI 单测
T4 TeamService.listMine + TeamController 收敛
   → T6 补 team 单测
T5 SearchIndexService.ensureVisibilityMapping + 链路复核
T7 build / lint / test
T8 E2E 全矩阵 + 清理 + 文档 / 画布
```

每完成一个 T 先跑 `pnpm build`；签名变更（T1/T2/T3）会波及既有单测，
在 T6 一次性更新，但 build 必须当下通过。

---

## 11. 验收清单

- [x] `VectorIndexService.keywordSearch` / `knnSearch` 接收 `scope?`，可见性放
      `bool.filter` / `knn.filter`，`unrestricted` 不加过滤；
- [x] `searchHybrid` 把 `scope` 同时传给关键词与向量两路；
- [x] `kh_chunk` 的 `ensureVisibilityMapping` 补 `is_public` / `author_id` /
      `team_id`；`kh_document` 有 `ensureVisibilityMapping` 兜底；
- [x] `HybridRetrievalService.retrieve(query, topK, user?)` 构造
      `DocumentAccessScope`；不传 user 时 fail closed（空 scope）；
- [x] `/rag/search` 传 `@CurrentUser()`；`/ai/chat`、`/ai/chat/stream` 把 user
      传到 `retrieve`；
- [x] `GET /teams/mine` 登录可用，返回成员 ∪ 负责人团队，空团队返回 `[]`；
- [x] `GET /teams/tree` 不再公开：匿名 401、非管理员 403、管理员 200；
- [x] 团队其他管理接口仍要求 admin + `system:team`；
- [x] 已发布文档改 `isPublic` / `teamId` 后，`/rag/search`、`/ai/chat`、
      `/ai/chat/stream` 的可见结果实时跟随；
- [x] 不改 `init.sql`、`.env.example`、既有响应形状；
- [x] 单测全绿（≥331，新增粒度覆盖 T1–T5），`pnpm build` 通过，lint 仅剩
      既有 5 条 `document.service.ts` 告警；
- [x] E2E 断言全部通过，v10–v14 关键路径回归通过；
- [x] 清理后 PG / MongoDB / ES / Neo4j 回到基线，端口释放，临时文件删除；
- [x] `PROGRESS.md`、本任务卡、画布已同步（commit / tag 待用户确认「v15 完成了」）。

### 11.1 E2E 结果（2026-12-20）

- 环境：临时目录脚本 + 本地 LLM stub（4011），不读取仓库 `.env`；
  `dist/main.js` 以端口 3100（完整能力）与 3101（无 LLM Key）启动，
  `EMBEDDING_PROVIDER=mock`、`RAG_RERANK_ENABLED=false`、
  `DOCUMENT_REQUIRE_APPROVAL=false`，复用 Docker PG / ES / Neo4j / RabbitMQ。
- 结果：**119 条断言全部通过，0 失败**。各段覆盖：
  1. 基线 / 启动：健康检查、4 账号登录、`/auth/me` teamIds
     （admin 2 / user 1 / reviewer 0 / guest 0）。
  2. 团队接口收敛：匿名 401；user / reviewer / guest `/teams/tree` 403；
     admin tree 层级与 `rootOnly`、`/teams/mine`（admin 2、user 1、
     reviewer / guest `[]`）；admin page / detail / members 回归；
     非管理员访问管理接口 403。
  3. 测试文档：A–E 发布后 ES `kh_chunk`、`kh_document`、Neo4j
     `KnowledgeDocument` 全部就绪；草稿不入索引。
  4. `/rag/search`：admin / reviewer = A–E；user = A/C/E；guest = A；
     草稿不出现；匿名 401；SQL 临时撤销 ROLE_USER `search` 绑定后 guest
     403，恢复后 2xx 且绑定数回到 11。
  5. `/ai/chat`：user sources = A/C/E；guest = A；无关词时 guest 仍只
     引用 A（mock embedding 向量分支必命中可见块，固定话术场景由单测覆盖）。
  6. `/ai/chat/stream`：`text/event-stream`；user 的 `data-retrieve` /
     `data-sources` / `source-document` = A/C/E，guest = A；事件顺序
     start → … → `[DONE]` 与文本转发正常。
  7. 可见性变更：PATCH B `teamId` → 后端开发组后 user `/rag/search` 与
     `/search` 出现 B；PATCH `isPublic=true` 后 guest 两者出现 B；重置为
     `isPublic=false, teamId=null` 后 user / guest 不再命中、admin 仍命中；
     `/graph/search` 可见性与三者一致。
  8. 回归：文档列表 / 详情 ACL、DTO 校验（缺字段 / topK=0 / 未知字段 400）、
     v13 跨用户读会话被拒 / 本人可读、v14 空白问题 SSE 与无 Key 503。
  9. 清理：API 软删测试文档与用户（临时用户额外清理 `kh_user_role` 行以
     恢复精确基线），轮询 ES / Neo4j 归零；终态 PG 活跃用户 3、团队 2、
     成员 3、活跃文档 0、会话 0、消息 0、`kh_user_role` 4、权限 17、
     `kh_role_permission` 11；ES `kh_chunk` 0、`kh_document` 0、Neo4j 节点 0；
     3100 / 3101 / 4011 端口关闭，临时目录删除。

---

## 12. 已知限制与 v16 交接

1. **团队可见性不继承父子关系**：`listAccessibleTeamIds` 只取成员表 ∪
   负责人，文档挂父团队不会自动对子团队成员可见。若要继承，应在
   `listAccessibleTeamIds` 里展开祖先/子孙，而不是改检索过滤。
2. **块级 ACL 依赖索引字段新鲜度**：`kh_chunk` 的可见性来自写入 / 同步时
   的 `is_public` / `author_id` / `team_id`；可见性变更通过
   `updateByQuery(refresh: true)` 同步，但中途崩溃或 ES 不可用时存在
   短暂不一致。`updateVisibility` 失败只 warn，后续需补重试 / 对账任务。
3. **ES 查询不判断 `doc_status`**：依赖「只有已发布文档才进 kh_chunk /
   kh_document」这一约定；草稿、待审、归档文档不应出现在索引里。
4. **历史对话来源不回查 ACL**：v13 会话消息表里保存的是回答当时的
   `sources` 快照（含标题、摘录）；之后文档被下架或权限收紧，历史消息
   仍保留快照。若产品要求「历史引用也实时脱敏」，需要在读取历史消息时
   按当前 ACL 过滤。
5. **联网结果不受知识库 ACL 约束**：v14 的 `web_search` 返回公开互联网
   结果，只通过 SSE 工具事件返回，不写入 `sources`；它不经过本版 ACL。
6. **没有缓存层**：每次检索都实时查 ES；后续若加缓存 / 查询改写（v16），
   缓存 key 必须包含 `userId` 或 scope（或缓存前完成过滤），避免跨用户
   命中越权结果。
7. **v16 交接**：查询改写 / 短期记忆需要多轮上下文；若改写后再检索，
   仍要调用 `retrieve(rewrittenQuery, topK, user)` 把同一用户上下文传下去；
   不要让改写层绕过 ACL。
