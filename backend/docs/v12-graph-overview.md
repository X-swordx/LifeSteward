# v12 · 图谱全景接口 / 建图改进

> 目标：v10 的图谱接口只有 `nodes / edges / search` 三个零散读接口，
> 前端还画不出一张「知识全景图」；同时 v5 建图时文档节点没有写入 `tags`，
> 标签既不能展示也不能作为筛选/搜索条件。本版补齐：
>
> **`GET /graph/overview` 全景接口（文档 + 实体 + 标签 + 统计 + 筛选）→
> 建图时文档节点补写 `tags` → 开启 CORS 供前端跨域调用**
>
> 参考提交是后端 `a2f0535 v12`（`src/graph/*` + `graph-build.service.ts` +
> `main.ts`）。学习版沿用 v10 的图谱 ACL 约定：全景查询同样按
> 「管理员/审核员 ∪ 作者 ∪ 公开已发布 ∪ 团队已发布」过滤，不能因为新接口
> 绕过 v10 的数据权限。

## 0. 先理解：v11 之后还缺什么

### 0.1 四个缺口

```text
1. 没有全景接口：/graph/nodes 只返回实体、/graph/edges 只返回实体关系，
   前端想画「文档 — 提及 — 实体 — 关联 — 实体」的力导向图，需要拼多次请求
   且拿不到统计、标签、最近更新节点
2. 文档节点没有 tags：v5 建图只写 title/summary/status 等，v11 之前虽然
   PipelineDocument 已经有 tags，GraphBuildService 却没写进 Neo4j，
   全景图里看不到「文档—标签」关系，也不能按标签关键词筛文档
3. 浏览器跨域被拦：学习版 main.ts 没有 enableCors，前端本地 dev server
   调后端会被 CORS 拦截（参考实现 v12 加了这个）
4. 新接口缺 ACL 设计：参考实现 getOverview 直接全库统计 / 查询，
   学习版 v10 已经给所有图谱读接口加了数据权限，v12 不能开倒车
```

### 0.2 本版方案总览

```text
浏览器 / 前端（任意 Origin，带 credentials）
  │  GET /graph/overview?keyword=&entityType=&from=&to=&docLimit=
  ▼
main.ts: enableCors({ origin: true, credentials: true })
  ▼
JwtAuthGuard → PermissionsGuard（类级 @RequirePermission(search)）
  ▼
GraphController.overview(query, @CurrentUser() user)
  │  accessFromUser(user) → DocumentAccessScope
  ▼
GraphBuildService.getOverview(params, scope)
  ├─ driver 为空 → 空全景结构（不抛错）
  ├─ 全库统计（按 scope 过滤）：documentCount / entityCount /
  │   relatedCount / mentionCount
  ├─ entityTypes 分组计数（按 scope + 可见实体）
  ├─ topEntities（可见文档提及次数 Top5）
  ├─ recentNodes（可见文档最近更新 8 条）
  ├─ 主文档查询：keyword（title/summary/tags）+ from/to + docLimit，
  │   按 updatedAt 倒序 LIMIT，再挂 MENTIONS 实体（可 entityType 过滤）
  ├─ keyword 命中实体名/描述时补文档（去重后追加）
  ├─ 装配 nodes / edges：
  │     doc:<id>  —标注→  tag:<tag>        （tags 按中英文逗号切分）
  │     doc:<id>  —提及→  entity:<name>
  │     entity:<name> —relation→ entity:<name>（RELATED_TO，只取画布上实体）
  └─ catch 记录 warn → 返回空全景结构；finally 关闭 session

建图侧：
GraphBuildService.buildForDocument()
  └─ MERGE (d:KnowledgeDocument) SET ... d.tags = $tags
       （PipelineOrchestrator 已把 PG 的 tags 放进 PipelineDocument）
```

### 0.3 五个关键设计

**1. 全景图是「文档视角」，不放 chunk**

chunk 数量多且碎，放进力导向图没有可读性。全景只包含三种节点：

- `document`：`id = doc:<documentId>`，带 `documentId` / `updatedAt` /
  `description(summary)`；
- `entity`：`id = entity:<实体名>`，带 `type` / `description`；
- `tag`：`id = tag:<标签名>`，从文档 `tags` 逗号串切分。

三类边：`mentions`（文档提及实体，relation=`提及`）、
`related`（实体间 RELATED_TO，relation 取边属性，缺省 `关联`）、
`tagged`（文档标注标签，relation=`标注`）。

**2. 过滤参数作用于「文档集合」，不作用于统计**

- `keyword`：主查按 `title / summary / tags` 子串匹配（大小写不敏感）；
  另外补查「实体名/描述命中关键词」的文档（`MATCH entity <- MENTIONS <- ...`），
  合并时按 `docId` 去重；
- `from` / `to`：与文档节点 `updatedAt` 字符串比较（Neo4j 里就是 ISO 字符串）；
- `entityType`：只保留该类型的实体（`OPTIONAL MATCH ... WHERE`），
  文档即使没有匹配实体也会保留节点（与参考实现一致）；
- `docLimit`：主文档查询的 `LIMIT`，服务层 clamp 1–80，DTO 层 `@Min(1) @Max(80)`。

统计 / topEntities / recentNodes 是「全库视角」（按 ACL 过滤），
不受 `keyword`、时间、`entityType`、`docLimit` 影响；`recentNodes` 固定最近 8 篇。

**3. ACL：新接口沿用 v10 的 Cypher 过滤助手**

v10 已经在 `document-access.ts` 里提供：

- `neo4jAccessParams(scope)` → `{ unrestricted, accessUserId, accessTeamIds }`
- `neo4jDocumentAccessWhere('d')` → `($unrestricted OR d.authorId = $accessUserId OR d.isPublic = true OR d.teamId IN $accessTeamIds)`

本版所有涉及文档的查询都拼上这两个助手：

| 查询 | 过滤点 |
|------|--------|
| 统计 documentCount | `MATCH (d:KnowledgeDocument) WHERE 可见(d)` |
| 统计 entityCount | 实体存在某篇可见文档提及它（`EXISTS`） |
| 统计 relatedCount | 关系两端实体都可见（两侧 `EXISTS`） |
| 统计 mentionCount | `MATCH 可见(d)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e0)` |
| entityTypes / topEntities | 可见实体 / 可见文档的提及 |
| recentNodes | 只取可见文档 |
| 主文档查询 / 关键词补查 | `WHERE 可见(d) AND ...` |
| RELATED_TO 边 | 两端实体名都在当前画布 `entityNames` 中——而 `entityNames` 只来自可见文档，天然可见 |

控制器把 `accessFromUser(user)` 作为 `scope` 传给 `getOverview`；Service 内
`neo4jAccessParams(scope)` 展开进每次 `session.run` 的 params。

**4. 降级返回「空全景结构」，不是 `[]`**

`/graph/nodes` 等旧接口失败返回 `[]`；全景接口契约是一个对象，失败 / Neo4j
不可用时必须返回结构完整的空对象：`nodes: []`、`edges: []`、各项统计 0、
`entityTypes: []`、`topEntities: []`、`recentNodes: []`。前端不用判空分支。

**5. tags 是逗号分隔字符串，切分兼容中英文逗号**

PG 里 `tags` 存的是逗号分隔字符串（如 `入职,onboarding,VPN` 或
`入职，流程`）。Service 内 `splitTags` 用 `/[,，]/` 切分、`trim`、过滤空串，
同一标签多个文档共享 `tag:<标签名>` 节点。

### 0.4 与参考实现的关系

| 项目 | 参考实现 `a2f0535` | 学习版 v12 |
|------|---------------------|------------|
| 全景接口 | 直接查全库，**无 ACL** | 沿用 v10：所有文档相关查询拼 `neo4jDocumentAccessWhere` + `neo4jAccessParams`，Controller 传 `accessFromUser(user)` |
| 建图 tags | `SET d.tags = $tags`，缺省 `''` | 一致：`buildForDocument` 的 MERGE 参数加 `tags: doc.tags ?? ''` |
| `main.ts` | `app.enableCors({ origin: true, credentials: true })` | 一致（放在 `NestFactory.create` 之后、`useGlobalPipes` 之前） |
| GraphController 权限 | v12 才加类级 `@RequirePermission(search)` | 学习版 v10 已有，不重复改 |
| 空结构 / 降级 | driver 为空或 catch 返回空对象并 warn | 一致，日志文案沿用学习版风格 |
| `stats.entityTypes` | `Array<{ type, count }>` | 一致；顶层另有 `entityTypes: string[]` 供前端筛选项直接用 |
| 文档节点字段 | 参考 v12 写 tags | 学习版文档节点还有 `teamId` / `isPublic`（v10 ACL 需要），全部保留 |
| `from` / `to` | `@IsString()`，ISO 字符串直接比较 | 一致；不额外做 Date 校验，非法字符串只是查不到结果 |

### 0.5 四条工程原则

1. **读接口永远可降级**：Neo4j 未连接 / 查询抛错 → warn + 空全景对象，
   不返回 500；Controller 本身不 try/catch。
2. **查询与 ACL 不分离**：每条 Cypher 里的文档过滤都来自同一个助手函数，
   不要在 JS 里查完再过滤（既浪费又容易漏）。
3. **节点 / 边去重靠 Map**：同一实体被多篇文档提及只生成一个实体节点；
   重复提及边用 `kind|source|target|relation` 作为 key 去重。
4. **先建图再查图**：E2E 要验证 tags，必须用新代码发布文档（触发 KG 重建），
   旧文档节点不会自动补 tags，需重新发布。

## 1. 交付范围与目录

```text
src/
├── main.ts                                # 修改：enableCors
├── graph/
│   ├── dto/graph-query.dto.ts             # 修改：+ GraphOverviewDto
│   └── graph.controller.ts                # 修改：+ GET /graph/overview（传 scope）
└── pipeline/
    ├── graph-build.service.ts             # 修改：文档节点写 tags + getOverview
    └── graph-build.service.spec.ts        # 修改：新增 getOverview / tags 单测
```

不新增模块、不改 `graph.module.ts`、不改数据库表结构。

---

## 2. T1 CORS 与 `GraphOverviewDto`

### 2.1 `src/main.ts` 开启 CORS

在 `NestFactory.create(...)` 之后、`app.useGlobalPipes(...)` 之前加：

```ts
async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
  });

  // 前端独立端口（如 localhost:5173）跨域访问；origin: true 反射请求 Origin
  app.enableCors({
    origin: true,
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );

  await app.listen(process.env.PORT ?? 3000);
}
```

说明：

- `origin: true` 表示把请求的 `Origin` 原样回写到
  `Access-Control-Allow-Origin`，不写死域名；`credentials: true` 允许携带
  cookie / 认证信息；
- 生产环境应改成白名单（例如 `origin: ['https://kb.example.com']`），学习版
  先与参考实现保持一致；
- 不要去掉 `ObserveInstrument` 和全局 `ValidationPipe`。

### 2.2 `GraphOverviewDto`

`src/graph/dto/graph-query.dto.ts` 末尾追加（`Type` 已从
`class-transformer` 导入）：

```ts
/** 全景图查询 */
export class GraphOverviewDto {
  @IsOptional()
  @IsString()
  keyword?: string;

  @IsOptional()
  @IsString()
  entityType?: string;

  /** 文档 updatedAt 下界，ISO 字符串 */
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(80)
  docLimit?: number;
}
```

注意：

- `@Type(() => Number)` 必须写，否则 query 里的 `"24"` 不会转成 number，
  `@IsInt()` 会 400；
- `forbidNonWhitelisted: true` 全局开启，多余字段（如 `limit`）会 400；
- `docLimit` 在服务层还会再 clamp 一次 `Math.min(Math.max(x ?? 24, 1), 80)`，
  防止直接调用 Service 时越界。

### 2.3 T1 验收

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm build
```

---

## 3. T2 建图：文档节点写入 `tags`

### 3.1 现状

`GraphBuildService.buildForDocument(doc)` 的 MERGE 目前只写：

```sql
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

`PipelineDocument.tags` 已存在，`PipelineOrchestrator.toPipelineDoc` 也已经把
`document.tags` 带进来——只是 GraphBuildService 没用它。

### 3.2 修改

在 SET 列表加 `d.tags = $tags`，参数对象加 `tags: doc.tags ?? ''`：

```ts
await session.run(
  `
  MERGE (d:KnowledgeDocument {id: $id})
  SET d.title = $title,
      d.summary = $summary,
      d.categoryId = $categoryId,
      d.teamId = $teamId,
      d.authorId = $authorId,
      d.status = $status,
      d.isPublic = $isPublic,
      d.tags = $tags,
      d.updatedAt = $now,
      d.createdAt = coalesce(d.createdAt, $createdAt)
  `,
  {
    id: doc.id,
    title: doc.title,
    summary: doc.summary ?? '',
    categoryId: doc.categoryId ?? null,
    teamId: doc.teamId ?? null,
    authorId: doc.authorId ?? null,
    status: doc.status,
    isPublic: doc.isPublic ?? false,
    tags: doc.tags ?? '',
    now,
    createdAt,
  },
);
```

注意：

- 用 `doc.tags ?? ''` 而不是 `null`：全景查询的 keyword 匹配里有
  `toLower(coalesce(d.tags, ''))`，两者都能工作，但写空串与参考实现一致；
- `deleteForDocument` 重建时会删掉文档节点并重新 MERGE，所以重新发布后 tags
  自动刷新；
- 旧文档节点没有 tags，需要重新发布才能补上（与 v11 kh_chunk IK 重建类似）。

### 3.3 自测（需要 Neo4j 已启动）

```cypher
MATCH (d:KnowledgeDocument)
RETURN d.id, d.title, d.tags
ORDER BY d.updatedAt DESC
LIMIT 5
```

---

## 4. T3 `getOverview`：入口、空结构、全局统计

在 `GraphBuildService` 中新增 `getOverview`，放在 `searchGraph` 之后、
`writeChunk` 之前。先写入口与统计部分。

### 4.1 签名与空结构

```ts
/**
 * 全景图：文档 + 被提及实体 + 标签，不含 chunk（块太碎，不适合画布）。
 * 文档→实体 为「提及」，实体→实体 为 RELATED_TO 上的 relation，文档→标签 为「标注」。
 *
 * 统计 / 最近节点 / 文档查询全部按 scope 做 ACL 过滤；Neo4j 不可用返回空结构。
 */
async getOverview(
  params: {
    keyword?: string;
    entityType?: string;
    from?: string;
    to?: string;
    docLimit?: number;
  },
  scope?: DocumentAccessScope,
) {
  const empty = {
    nodes: [] as Array<{
      id: string;
      name: string;
      kind: 'document' | 'entity' | 'tag';
      type?: string | null;
      documentId?: string | null;
      updatedAt?: string | null;
      description?: string | null;
    }>,
    edges: [] as Array<{
      source: string;
      target: string;
      relation: string;
      kind: 'mentions' | 'related' | 'tagged';
    }>,
    stats: {
      nodeCount: 0,
      edgeCount: 0,
      documentCount: 0,
      entityCount: 0,
      tagCount: 0,
      mentionCount: 0,
      relatedCount: 0,
      entityTypes: [] as Array<{ type: string; count: number }>,
    },
    topEntities: [] as Array<{ name: string; type: string | null; degree: number }>,
    recentNodes: [] as Array<{
      id: string;
      name: string;
      kind: string;
      updatedAt: string | null;
    }>,
    entityTypes: [] as string[],
  };

  if (!this.driver) {
    this.logger.warn('跳过图谱全景（Neo4j 不可用）');
    return empty;
  }

  const kw = params.keyword?.trim() ?? '';
  const entityType = params.entityType?.trim() || null;
  const from = params.from?.trim() || null;
  const to = params.to?.trim() || null;
  const docLimit = Math.min(Math.max(params.docLimit ?? 24, 1), 80);
  const session = this.driver.session();

  try {
    // 后续查询都在 try 里；整个 try 包 catch 返回 empty、finally close
  } catch (error) {
    this.logger.warn(`图谱全景查询失败：${this.errorMessage(error)}`);
    return empty;
  } finally {
    await session.close();
  }
}
```

注意空结构里的 `entityTypes` 出现两次：`stats.entityTypes` 是
`{ type, count }[]`，顶层 `entityTypes` 是 `string[]`（便于前端直接渲染下拉候选）。

### 4.2 统计查询（ACL 过滤版）

放进 `try` 的第一段。参考实现用「单条分段 WITH 查询」避免多 OPTIONAL MATCH
产生笛卡尔积；学习版在每个 MATCH 上补 ACL 条件（用不同的文档别名避免冲突）：

```ts
const access = neo4jAccessParams(scope);

// 全库统计（按 scope 过滤）：可见文档数 / 可见实体数 / 可见关系数 / 可见提及次数
const statsResult = await session.run(
  `
  OPTIONAL MATCH (d:KnowledgeDocument)
  WHERE ${neo4jDocumentAccessWhere('d')}
  WITH count(d) AS documentCount
  OPTIONAL MATCH (e:KnowledgeEntity)
  WHERE $unrestricted OR EXISTS {
    MATCH (d2:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
    WHERE ${neo4jDocumentAccessWhere('d2')}
  }
  WITH documentCount, count(e) AS entityCount
  OPTIONAL MATCH (a:KnowledgeEntity)-[rel:RELATED_TO]->(b:KnowledgeEntity)
  WHERE $unrestricted OR (
    EXISTS {
      MATCH (d3:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(a)
      WHERE ${neo4jDocumentAccessWhere('d3')}
    }
    AND EXISTS {
      MATCH (d4:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(b)
      WHERE ${neo4jDocumentAccessWhere('d4')}
    }
  )
  WITH documentCount, entityCount, count(rel) AS relatedCount
  OPTIONAL MATCH (d5:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e0:KnowledgeEntity)
  WHERE ${neo4jDocumentAccessWhere('d5')}
  RETURN documentCount, entityCount, relatedCount, count(e0) AS mentionCount
  `,
  access,
);
const statsRow = statsResult.records[0];
const documentCount = this.toNumber(statsRow?.get('documentCount'), 0);
const entityCount = this.toNumber(statsRow?.get('entityCount'), 0);
const relatedCount = this.toNumber(statsRow?.get('relatedCount'), 0);
const mentionCount = this.toNumber(statsRow?.get('mentionCount'), 0);
```

> 为什么文档别名要用 d / d2 / d3 / d4 / d5：Cypher 的 `neo4jDocumentAccessWhere`
> 展开的是字面别名（如 `d.authorId`），同一个变量名在不同子查询里没问题，但把
> 外层 `d` 混进 `EXISTS` 里可能被当成已绑定变量，必须换名避免语义错乱。

### 4.3 实体类型分组 + Top 实体 + 最近文档

继续在 `try` 里：

```ts
// 实体 type 分组计数（只统计当前用户可见实体）
const typeRows = await session.run(
  `
  MATCH (e:KnowledgeEntity)
  WHERE e.type IS NOT NULL AND e.type <> ''
    AND ($unrestricted OR EXISTS {
      MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
      WHERE ${neo4jDocumentAccessWhere('d')}
    })
  RETURN e.type AS type, count(*) AS count
  ORDER BY count DESC
  `,
  access,
);
const entityTypes = typeRows.records.map((record) => ({
  type: record.get('type') as string,
  count: this.toNumber(record.get('count'), 0),
}));

// 被可见文档块 MENTIONS 最多的 5 个实体（degree = 提及次数）
const topRows = await session.run(
  `
  MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e:KnowledgeEntity)
  WHERE ${neo4jDocumentAccessWhere('d')}
  RETURN e.name AS name, e.type AS type, count(*) AS degree
  ORDER BY degree DESC
  LIMIT 5
  `,
  access,
);
const topEntities = topRows.records.map((record) => ({
  name: record.get('name') as string,
  type: (record.get('type') as string | null) ?? null,
  degree: this.toNumber(record.get('degree'), 0),
}));

// 最近更新的 8 篇可见文档（不受 keyword / 时间 / 类型过滤影响）
const recentRows = await session.run(
  `
  MATCH (d:KnowledgeDocument)
  WHERE ${neo4jDocumentAccessWhere('d')}
  RETURN d.id AS id, d.title AS name, d.updatedAt AS updatedAt
  ORDER BY d.updatedAt DESC
  LIMIT 8
  `,
  access,
);
const recentNodes = recentRows.records.map((record) => ({
  id: `doc:${record.get('id') as string}`,
  name: (record.get('name') as string | null) ?? '',
  kind: 'document',
  updatedAt: (record.get('updatedAt') as string | null) ?? null,
}));
```

注意 `id` 前缀 `doc:` 与节点 id 规则一致；`d.updatedAt` 在建图时存的是 ISO
字符串，所以按字符串倒序即可。

---

## 5. T4 `getOverview`：文档主查询、关键词补查与节点边装配

### 5.1 文档主查询

```ts
// 主查询：按标题/摘要/标签 + 时间 + ACL 筛文档，LIMIT 后挂 MENTIONS 实体
const docRows = await session.run(
  `
  MATCH (d:KnowledgeDocument)
  WHERE ${neo4jDocumentAccessWhere('d')}
    AND ($kw = '' OR toLower(coalesce(d.title, '')) CONTAINS toLower($kw)
         OR toLower(coalesce(d.summary, '')) CONTAINS toLower($kw)
         OR toLower(coalesce(d.tags, '')) CONTAINS toLower($kw))
    AND ($from IS NULL OR d.updatedAt >= $from)
    AND ($to IS NULL OR d.updatedAt <= $to)
  WITH d ORDER BY d.updatedAt DESC LIMIT $docLimit
  OPTIONAL MATCH (d)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e:KnowledgeEntity)
  WHERE $entityType IS NULL OR e.type = $entityType
  RETURN d.id AS docId, d.title AS docTitle, d.summary AS summary,
         d.tags AS tags, d.updatedAt AS updatedAt,
         collect(DISTINCT CASE WHEN e IS NULL THEN NULL ELSE {
           name: e.name, type: e.type, description: e.description
         } END) AS entities
  `,
  {
    kw,
    entityType,
    from,
    to,
    docLimit: neo4j.int(docLimit),
    ...access,
  },
);

const docRecords = [...docRows.records];
```

### 5.2 关键词命中实体时补文档

关键词可能只出现在实体名 / 描述里（文档标题摘要标签都不含）。补一条查询把
「提及命中实体的文档」找出来，按 `docId` 去重追加：

```ts
if (kw) {
  const extra = await session.run(
    `
    MATCH (e:KnowledgeEntity)<-[:MENTIONS]-(:DocumentChunk)<-[:HAS_CHUNK]-(d:KnowledgeDocument)
    WHERE (toLower(coalesce(e.name, '')) CONTAINS toLower($kw)
       OR toLower(coalesce(e.description, '')) CONTAINS toLower($kw))
    WITH DISTINCT d
    WHERE ${neo4jDocumentAccessWhere('d')}
      AND ($from IS NULL OR d.updatedAt >= $from)
      AND ($to IS NULL OR d.updatedAt <= $to)
    OPTIONAL MATCH (d)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e2:KnowledgeEntity)
    WHERE $entityType IS NULL OR e2.type = $entityType
    RETURN d.id AS docId, d.title AS docTitle, d.summary AS summary,
           d.tags AS tags, d.updatedAt AS updatedAt,
           collect(DISTINCT CASE WHEN e2 IS NULL THEN NULL ELSE {
             name: e2.name, type: e2.type, description: e2.description
           } END) AS entities
    LIMIT $docLimit
    `,
    { kw, entityType, from, to, docLimit: neo4j.int(docLimit), ...access },
  );
  const seen = new Set(
    docRecords.map((record) => record.get('docId') as string),
  );
  for (const record of extra.records) {
    const id = record.get('docId') as string;
    if (!seen.has(id)) {
      docRecords.push(record);
      seen.add(id);
    }
  }
}
```

注意 `seen.add(id)` 放在追加之后，避免同一批 extra 里重复（虽然 `DISTINCT d`
已保证）。

### 5.3 节点 / 边装配

```ts
const nodeMap = new Map<
  string,
  {
    id: string;
    name: string;
    kind: 'document' | 'entity' | 'tag';
    type?: string | null;
    documentId?: string | null;
    updatedAt?: string | null;
    description?: string | null;
  }
>();
const edgeMap = new Map<
  string,
  {
    source: string;
    target: string;
    relation: string;
    kind: 'mentions' | 'related' | 'tagged';
  }
>();
const entityNames = new Set<string>();

const addEdge = (
  source: string,
  target: string,
  relation: string,
  kind: 'mentions' | 'related' | 'tagged',
) => {
  const key = `${kind}|${source}|${target}|${relation}`;
  if (!edgeMap.has(key)) {
    edgeMap.set(key, { source, target, relation, kind });
  }
};

const splitTags = (raw: unknown) => {
  const text =
    typeof raw === 'string'
      ? raw
      : typeof raw === 'number' || typeof raw === 'boolean'
        ? String(raw)
        : '';
  return text
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
};

for (const record of docRecords) {
  const docId = record.get('docId') as string;
  const docNodeId = `doc:${docId}`;
  nodeMap.set(docNodeId, {
    id: docNodeId,
    name: (record.get('docTitle') as string | null) ?? '',
    kind: 'document',
    type: 'DOCUMENT',
    documentId: docId,
    updatedAt: (record.get('updatedAt') as string | null) ?? null,
    description: (record.get('summary') as string | null) ?? null,
  });

  for (const tag of splitTags(record.get('tags'))) {
    const tagId = `tag:${tag}`;
    nodeMap.set(tagId, {
      id: tagId,
      name: tag,
      kind: 'tag',
      type: 'TAG',
    });
    addEdge(docNodeId, tagId, '标注', 'tagged');
  }

  const entities = record.get('entities') as Array<{
    name?: string;
    type?: string;
    description?: string;
  } | null>;
  for (const entity of entities ?? []) {
    if (!entity?.name) continue;
    const entityId = `entity:${entity.name}`;
    entityNames.add(entity.name);
    nodeMap.set(entityId, {
      id: entityId,
      name: entity.name,
      kind: 'entity',
      type: entity.type ?? 'CONCEPT',
      description: entity.description ?? null,
    });
    addEdge(docNodeId, entityId, '提及', 'mentions');
  }
}
```

细节提醒：

- `collect(DISTINCT ...)` 会把 `NULL` 也收进数组（OPTIONAL MATCH 没有实体的
  文档），所以必须 `if (!entity?.name) continue;`；
- 同一个文档的 tag 边、实体边只生成一次（`nodeMap` / `edgeMap` 去重）；
- `splitTags` 不直接 `String(raw ?? '')`，避免 oxlint
  `typescript(no-base-to-string)` 告警（参考 v11 `sourceText` 的写法）。

### 5.4 实体间 RELATED_TO 边

只查当前画布上出现过的实体之间的关系，避免把全库关系都拉回来：

```ts
if (entityNames.size > 0) {
  // entityNames 只来自可见文档，所以两端都在 names 里即满足 ACL
  const relatedRows = await session.run(
    `
    MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
    WHERE a.name IN $names AND b.name IN $names
    RETURN a.name AS source, b.name AS target,
           r.relation AS relation, r.weight AS weight
    LIMIT 400
    `,
    { names: [...entityNames] },
  );
  for (const record of relatedRows.records) {
    const source = `entity:${record.get('source') as string}`;
    const target = `entity:${record.get('target') as string}`;
    const relation = (record.get('relation') as string | null) || '关联';
    addEdge(source, target, relation, 'related');
  }
}
```

### 5.5 返回结果

```ts
const nodes = [...nodeMap.values()];
const edges = [...edgeMap.values()];
const tagCount = nodes.filter((node) => node.kind === 'tag').length;

return {
  nodes,
  edges,
  stats: {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    documentCount,
    entityCount,
    tagCount,
    mentionCount,
    relatedCount,
    entityTypes,
  },
  topEntities,
  recentNodes,
  entityTypes: entityTypes.map((item) => item.type),
};
```

### 5.6 自测

Neo4j 起来后直接 curl（需先登录拿 token）：

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  "http://localhost:3100/graph/overview?docLimit=10"
```

期望看到 `nodes`（含 `doc:` / `entity:` / `tag:` 前缀）、`edges`（三种 kind）、
`stats` 各计数、`topEntities`、`recentNodes`、`entityTypes`。

---

## 6. T5 Controller：`GET /graph/overview`

`src/graph/graph.controller.ts`：

```ts
import {
  GraphOverviewDto,
  GraphQueryDto,
  GraphSearchDto,
} from './dto/graph-query.dto.js';
```

在 `search` 之前加路由（静态路径之间无冲突，放第一个便于阅读）：

```ts
/** 全景：文档 / 实体 / 标签 + 统计，供前端力导向图 */
@Get('overview')
overview(@Query() query: GraphOverviewDto, @CurrentUser() user: AuthUser) {
  return this.graph.getOverview(
    {
      keyword: query.keyword,
      entityType: query.entityType,
      from: query.from,
      to: query.to,
      docLimit: query.docLimit,
    },
    accessFromUser(user),
  );
}
```

注意：

- 类上已有 `@RequirePermission(PermissionCode.search)`（v10），不要重复加；
- 必须传 `accessFromUser(user)`，不要写只传 params 的版本；
- 路由顺序：`overview` / `search` / `nodes` / `edges` 互不冲突（都是静态段）。

### T5 验收

```bash
pnpm build
# 启动后（无 token 应为 401）
curl -i http://localhost:3100/graph/overview
```

---

## 7. T6 单元测试（`graph-build.service.spec.ts`）

当前 spec 只有 4 条「Neo4j 不可用」用例，本版追加两类：

### 7.1 测试辅助：注入假 driver

```ts
import neo4j from 'neo4j-driver';

type FakeSession = {
  run: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
};

function injectDriver(service: GraphBuildService, run: ReturnType<typeof vi.fn>) {
  const session: FakeSession = {
    run,
    close: vi.fn().mockResolvedValue(undefined),
  };
  const fakeDriver = { session: () => session };
  (service as unknown as { driver: unknown }).driver = fakeDriver;
  return { session };
}

function record(values: Record<string, unknown>) {
  return { get: (key: string) => values[key] };
}
```

Service 的 `driver` 是 private，测试里用类型断言注入假对象（不新增生产代码
后门）。

### 7.2 用例清单

```text
GraphBuildService.getOverview（Neo4j 不可用）
  - 返回空全景结构：nodes/edges 为空，stats 各计数 0，
    stats.entityTypes / topEntities / recentNodes / entityTypes 均为 []

GraphBuildService.buildForDocument（tags 写入）
  - MERGE 文档节点的参数包含 tags='入职, 流程'；
  - tags 为 null / undefined 时参数 tags=''；
  - chunking 返回空数组时只 MERGE 文档节点并返回 0（现有行为回归）

GraphBuildService.getOverview（假 driver，ACL + 装配）
  - 统计查询参数带 unrestricted/accessUserId/accessTeamIds（scope 透传）；
  - 主查询 include keyword / entityType / from / to / docLimit；
  - docLimit 越界 clamp：传 999 → neo4j.int(80)，传 0 → neo4j.int(1)；
  - 节点装配：doc 节点 id=doc:<id>、tag 节点按中英文逗号切分、
    entity 节点忽略 null 实体、type 缺省 CONCEPT、description 缺省 null；
  - 边装配：mentions（提及）/ tagged（标注）/ related（relation 缺省「关联」）；
  - 同一实体被多文档提及只生成 1 个实体节点、重复边去重；
  - keyword 命中实体时补查一次，重复 docId 不重复加入；
  - 无实体时不发 RELATED_TO 查询（run 调用次数少一次）；
  - 任一查询抛错 → 返回空全景结构，不抛异常（catch 分支）；
  - session.close 总会被调用。
```

> 假 driver 的 `run` mock 可以按查询文本分发：`query.includes('AS documentCount')`
> 返回统计行，`query.includes('AS docId')` 返回文档行，`query.includes('RELATED_TO')`
> 返回关系行，其余返回 `{ records: [] }`。注意主查询和补查都含 `AS docId`，
> 可以用调用次数或更精确的子串区分。

### 7.3 运行

```bash
pnpm test
```

目标：原 265 条全绿 + 新增 ≥ 10 条；不要改动既有断言。

---

## 8. T7 build / lint / test

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm build
pnpm lint
pnpm test
```

- build 通过（ESM `.js` 后缀不要漏）；
- lint 仅允许既有 5 条 `document.service.ts` 告警，新文件 0 告警
  （重点检查 `no-base-to-string` 与未使用变量）；
- test：前 265 条 + 新增 ≥ 10 条全绿。

---

## 9. T8 端到端验收 + 清理 + 文档 / 画布

### 9.1 准备数据

1. 用 `test-files/rag-onboarding.json` / `rag-incident.json` /
   `rag-canary.json` / `rag-visibility.json` 创建 4 篇文档（已带 `tags`、
   `status: 1`、`isPublic: true`），用 `POST /documents`；
2. 另建 1 篇私有草稿（`status` 不传 / `0`、`isPublic: false`、`tags: "私有,草稿"`），
   作者用 user 账号，供 ACL 验证；
3. 再建 1 篇带中文逗号 tags 的公开文档（如 `tags: "故障，值班"`），验证切分；
4. 等待 MQ 消费完成（`kh_chunk` 有块、Neo4j 有 `KnowledgeDocument` 节点）。

> 用 Node `fetch` 脚本发中文 JSON（Git Bash curl 可能把 UTF-8 按 GBK 发送）；
> 启动方式同 v11：`PORT=3100 node dist/main.js`，进程环境变量覆盖测试配置，
> **不要读写 `.env`**。

### 9.2 用例矩阵（目标 ≥ 45 项断言）

```text
CORS（4）
  - 带 Origin: http://example.com 的 GET 响应有
    access-control-allow-origin: http://example.com
  - access-control-allow-credentials: true
  - OPTIONS 预检（Origin + Access-Control-Request-Method: GET）200 / 204
  - 接口仍要求认证：无 token / 无 search 权限 → 401 / 403

参数校验（5）
  - docLimit=0 → 400；docLimit=81 → 400；docLimit=abc → 400
  - 多余字段（foo=1）→ 400
  - docLimit 字符串 "2" 正常转换并截断到 2 篇文档节点

全景基础（10）
  - nodes 含 document / entity / tag 三类，id 前缀 doc: / entity: / tag:
  - edges 含 mentions / related / tagged 三类，relation 分别为「提及」/ 自定义 / 「标注」
  - 文档节点带 documentId / updatedAt / description(summary)
  - tags 中文逗号也能切分（tag:故障、tag:值班）
  - stats.documentCount 与当前库内可见文档数一致；nodeCount === nodes.length；
    edgeCount === edges.length；tagCount === tag 节点数
  - stats.entityTypes 为 {type,count} 数组；顶层 entityTypes 为其 type 列表
  - topEntities ≤ 5 且 degree 降序
  - recentNodes ≤ 8 且按 updatedAt 降序、id 前缀 doc:
  - 同一文档重复发布后无重复节点 / 重复边

筛选（10）
  - keyword 命中标题：只返回匹配文档（docLimit 内）
  - keyword 命中 tags：能检出该文档
  - keyword 命中实体名（标题不含该词）：补查把提及该实体的文档带回来
  - keyword 无命中：nodes/edges 为空、stats.nodeCount=0，但全局统计仍非 0
  - from / to：取一条文档的 updatedAt 做上下界，范围内 / 外结果正确
  - entityType=PERSON：只保留 PERSON 实体与相关边，doc 节点仍在
  - docLimit=1：文档节点数量 ≤ 1（实体/标签节点随之减少）
  - 组合 keyword + entityType 正常返回
  - keyword 空白串等价于不传
  - 中文 keyword 正常匹配

ACL（8）
  - admin 调 overview 能看到全部文档节点
  - user（无团队）只能看到公开文档 + 自己的草稿，看不到别人私有草稿
  - user 的 stats.documentCount / recentNodes / topEntities / entityTypes
    都不包含私有草稿的实体 / 标签 / 计数
  - user keyword 搜私有草稿标题 → 0 节点
  - user keyword 搜私有草稿里的实体名 → 不返回该草稿
  - 临时把某公开文档 isPublic=false 且 teamId 不属于 user（PATCH 触发
    updateVisibility），user overview 看不到；改回后恢复可见
  - reviewer 调 overview 不受限（与 admin 一致）
  - user 调 overview 的实体关联边不会泄露隐藏实体的 RELATED_TO

回归与降级（8+）
  - v10 回归：/graph/nodes、/graph/edges、/graph/search 仍 200 且 ACL 正常
  - v11 回归：/rag/search、/ai/chat（stub 或 mock）仍正常
  - /documents 列表 / 详情 ACL 不受影响
  - 重复发布同一文档：文档节点更新、tags 刷新、无重复
  - NEO4J_ENABLED=false 另起进程：/graph/overview 200 且返回完整空结构
    （不是 500，也不是 []）
  - 清理：软删所有测试文档，等待 MQ 删除 kh_chunk / kh_document / Neo4j 节点；
    ES 两索引 count=0、Neo4j 节点 0；测试数据基线恢复；应用进程释放
```

### 9.3 清理清单

1. 软删所有 v12 测试文档，等待 2 秒确认 ES `kh_chunk` / `kh_document`
   `_count=0`、Neo4j 节点数 0、PG 无活跃测试文档；
2. 如临时改过权限 / 用户，按基线恢复（11 条角色绑定 / 17 权限 / 3 活跃用户）；
3. 杀掉 3100 / 变体进程与 stub（如有）；
4. 删除 E2E 临时脚本（不留在仓库）；
5. 更新 `PROGRESS.md`：v12 `[x]`、当前任务、T1–T8 勾选、E2E 统计、历史回顾；
6. 更新画布：阶段 C 版本行 v12 标记、v12 区块放在 v11 下方（标题 / 流程 /
   规则 / 任务 / E2E / 页脚），推送后重拉验证；
7. 等用户说「v12 完成了」再 commit + tag `learn-v12` + docs commit
   （不要提前 commit，不 push 远端）。

---

## 10. 推荐实现顺序

```text
T1 main.ts CORS + GraphOverviewDto → pnpm build
T2 buildForDocument 写 tags → 重新发布一篇看 Neo4j d.tags
T3 getOverview 入口 + 统计 / entityTypes / topEntities / recentNodes
T4 主文档查询 + keyword 补查 + 节点边装配 + RELATED_TO + 降级返回
T5 Controller /graph/overview + accessFromUser scope
T6 扩展 graph-build.service.spec.ts（假 driver + 空结构 + tags + ACL 参数）
T7 build / lint / test 全绿
T8 E2E 全矩阵 + 清理 + PROGRESS + 画布
```

每完成一个 T 先 `pnpm build`；T6 前保持 265 条既有测试全绿。

---

## 11. 验收清单

- [x] `main.ts` 开启 CORS（`origin: true, credentials: true`），带 Origin 的响应有对应头；
- [x] `GraphOverviewDto` 校验 `docLimit` 1–80、`keyword/entityType/from/to` 为字符串；
- [x] `buildForDocument` 的 MERGE 写入 `d.tags = $tags`（缺省 `''`）；
- [x] `GET /graph/overview` 要求登录 + `search` 权限，并传当前用户 `DocumentAccessScope`；
- [x] 全景返回 `nodes / edges / stats / topEntities / recentNodes / entityTypes`；
- [x] 节点 id 前缀 `doc:` / `entity:` / `tag:`；边 kind 为 `mentions / related / tagged`；
- [x] tags 支持中英文逗号切分；同一实体多文档提及只出现一个节点、边去重；
- [x] keyword 可匹配文档标题/摘要/标签并补查命中实体的文档；from/to/entityType/docLimit 生效；
- [x] 所有统计与最近节点按 ACL 过滤；user 看不到私有草稿及其实体/标签/计数；
- [x] Neo4j 不可用或查询异常时返回结构完整的空全景对象，不抛 500；
- [x] 单测新增 ≥ 10 条全绿（总 ≥ 275）；build 通过；lint 仅剩既有 5 条告警；
- [x] E2E ≥ 45 项断言通过（含 CORS、筛选、ACL、降级、v10/v11 回归）；
- [x] 测试数据 / 进程清理干净，PROGRESS 与画布已同步。

E2E 结果：130 项断言全通过（0 失败），测试数据与进程已清理，数据库恢复到基线。

## 12. 已知限制与 v13 交接

1. **tags 只在重新发布时刷新**：v12 只在 `buildForDocument` 写 tags；
   已发布文档 PATCH tags 若不走重新发布，Neo4j 节点上的 `d.tags` 仍是旧值
   （与 v10 的可见性不同，tags 没有单独的 `updateTags` 同步）。
2. **all-count 统计按可见范围计算**：`stats.documentCount` 等是当前用户
   可见范围的全库统计，不随 keyword / from / to / docLimit 变化；
   前端如需「筛选后数量」请用 `nodes` / `edges` 自行统计。
3. **keyword 是 CONTAINS 子串匹配**：大小写不敏感但没有分词 / 相关度排序，
   仅用于全景图快速筛选；全文检索仍走 `/search` 与 `/rag/search`。
4. **from / to 未做日期格式校验**：非法字符串不会报错，只是比较结果为空。
5. **related 边最多 400 条**：实体很多时全景图会截断关联边，后续 v18
   图谱调优再考虑分页 / 按度裁剪。
6. **会话 / 消息、SSE、全链路 ACL**：分别留给 v13 / v14 / v15。
7. **前端展示**：CORS 已开，前端力导向图可直接消费 `/graph/overview`；
   参考实现前端各版本不在学习仓库范围。
8. **并发建图可能产生重复实体**：Neo4j 的 `KnowledgeEntity(name)` 没有唯一
   约束，多篇文档并行 `buildForDocument` 时 `MERGE` 存在竞态，可能重复创建
   同名实体与边；E2E 中通过串行创建文档规避，后续可在 v18 图谱调优补唯一
   约束或建图队列。
