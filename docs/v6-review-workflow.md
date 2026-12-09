# v6 · 审核 / 发布状态机（文档生命周期闭环）

> 目标：把 v1–v5 里「能发布、能删除」的文档，升级成一套**可审核、可回退、
> 索引始终跟状态一致**的生命周期：
>
> **Draft → PendingReview → Published → Archived**
>
> v6 只做文档自身状态机与审核流水；审核人身份仍由请求体传入，
> JWT / 角色守卫在 v7 接入，ACL 在 v9/v10/v15。

## 0. 先理解：为什么需要状态机与审核流水

v1–v5 的 `PUT /documents/:id/publish` 是「一键直接发布」：

- 草稿 / 已发布 → 已发布，立刻投递 RAG / Search / KG；
- 没有「等待审核」的中间态；
- 删除草稿也会投递一次 unpublish，虽然索引本来就是空的；
- 已发布文档改正文后，索引不会自动更新，也不会提示内容已变化。

v6 要解决四件事：

1. **发布前可审核**：作者提交，审核员通过 / 驳回；驳回后作者能继续改。
2. **状态可回退**：已发布可归档、可下架为草稿；归档可重新发布。
3. **索引跟随状态**：只有 `Published` 允许有索引；离开 `Published`
   必须清索引，进入 `Published` 必须重建索引。
4. **状态变更收口**：PATCH 不再允许随意改 `status`，统一走专用接口。

### 0.1 状态图

```text
                    publish / submit
        Draft ────────────────────────► PendingReview
          ▲                                   │
          │ reject                            │ approve
          └───────────────────────────────────┤
                                              ▼
        Archived ◄──── archive ────────── Published
                                              │
                                              │ save-draft / PATCH status=0
                                              ▼
                                            Draft
```

补充两条：

- `Published --改正文 + submit--> PendingReview`：先清旧索引，审核通过后写新索引；
- `Archived --publish--> Published`：归档重新上架（参考实现视为重新发布，
  不再走审核；若业务要求归档也必须审核，在 v7 再收紧）。

### 0.2 状态 vs 审核流水

| 概念 | 存放 | 回答的问题 |
|------|------|-----------|
| 当前状态 | `kh_document.status` | 这篇文档现在是什么状态？ |
| 审核流水 | `kh_document_review` | 谁在什么时候提交 / 通过 / 驳回了？ |

**状态是唯一事实，审核表只记录过程。** 不要把 `review_status` 冗余进
`kh_document`：两份状态一旦不一致，就无法判断以谁为准。需要「当前待审任务」
时，用 `review_result IS NULL` 查审核表即可。

### 0.3 为什么审核记录要单独建表

如果只在文档上加 `review_status` / `reviewer_id` / `review_comment`：

- 只能看到**最后一次**审核，历史被覆盖；
- 驳回后再提交，无法知道之前被驳回过几次、原因是什么；
- 待办列表要扫描整个文档表，且无法按提交时间排序。

独立表的模型：

```text
一次 submit = 一行
review_result: NULL=待审, 1=通过, 2=驳回
before_status: 提交前的文档状态（0 草稿 / 1 已发布）
```

同一文档可以有多行历史，但**同时最多一行待审**。这是 v6 最重要的不变式。

### 0.4 四条工程原则

1. **索引是状态的派生数据**：PG 状态先落库，再投递 MQ；MQ 失败只记日志，
   不回滚状态。之后重新发布 / 审核通过即可修复索引。
2. **只允许 Published 有索引**：进入 PendingReview / Draft / Archived 必须
   清 RAG / Search / KG；审核通过再重建。
3. **状态变更只能走专用动作**：`publish` / `archive` / `save-draft` /
   `reviews/*`；PATCH 只兼容 `Published → Draft` 一个历史行为。
4. **审核中锁内容**：`PendingReview` 禁止改 `title` / `content`，避免审核员
   看到的内容和最终发布内容不一致；其他元数据（标签、摘要等）仍可改。

### 0.5 索引一致性矩阵

| 动作 | 状态变化 | 索引行为 | 说明 |
|------|---------|---------|------|
| 创建草稿 | ∅ → 0 | 无 | 默认 |
| 创建即发布（仅免审） | ∅ → 1 | 建 | 需审模式直接 400 |
| publish（需审，草稿） | 0 → 3 | 无 | 提交审核 |
| publish（需审，已发布） | 1 → 3 | **先清旧索引** | 审核期间不可检索 |
| approve | 3 → 1 | **重建** | 写 `publishTime` |
| reject | 3 → 0 | 无 | 审核期间本就无索引 |
| archive | 1 → 2 | **清** | 保留正文 |
| save-draft | 1 → 0 | **清** | 下架编辑 |
| PATCH status=0 | 1 → 0 | **清** | 兼容旧客户端 |
| PATCH 正文（需审，已发布） | 1 → 1 | **不重建** | 旧索引暂留，提审时清 |
| PATCH 正文（免审，已发布） | 1 → 1 | **重建** | 内容立即生效 |
| PATCH 正文（草稿/归档） | 不变 | 无 | 尚未发布 |
| publish（需审，归档） | 2 → 1 | **重建** | 参考实现：重新上架 |
| publish（免审，任意可发布态） | → 1 | **重建** | 跳过审核 |
| 删除已发布 | 1 → deleted | **清** | 先投递再软删 |
| 删除草稿/待审/归档 | → deleted | 无 | 本来就没有索引 |

> 「需审模式下已发布文档改正文」存在一个**旧索引窗口**：改完到提审之间，
> 搜索仍返回旧内容。这是参考实现的有意取舍——避免每次编辑都重建一次索引。
> 提审会立刻清旧索引，审核通过后写新索引。

### 0.6 审核开关

环境变量：

```text
DOCUMENT_REQUIRE_APPROVAL=true    # 默认 true：发布必须审核
DOCUMENT_REQUIRE_APPROVAL=false   # 免审：publish 直接 Published
```

代码里只认字面量 `'false'`：

```ts
return this.config.get<string>('DOCUMENT_REQUIRE_APPROVAL', 'true') !== 'false';
```

不要用 `Boolean(value)`：`Boolean('false') === true`，这是环境变量解析的
经典坑。只有 `'false'` 关闭，其他任何值（包括未设置、`'FALSE'`、`'0'`）
都按开启审核处理。

## 1. 交付范围与目录

新增：

```text
src/document/entities/document-review.entity.ts   审核实体
src/document/dto/review.dto.ts                    审核列表 / 决策 DTO
src/document/document-review.service.ts           提交 / 通过 / 驳回 / 查询
docs/v6-review-workflow.md                        本任务卡
```

修改：

```text
init-scripts/postgresql/init.sql                  kh_document_review 表 + 索引
src/app.module.ts                                 注册 DocumentReviewEntity
src/document/document.module.ts                   注册 DocumentReviewService
src/document/document.controller.ts               审核 / 归档 / 下架路由
src/document/document.service.ts                  状态机与索引同步
src/document/entities/document.entity.ts          status 注释补 3
src/document/dto/create-document.dto.ts           status 注释补 3
.env.example                                      DOCUMENT_REQUIRE_APPROVAL
```

不改：

- `document-status.ts` 已在本仓库提前落好（枚举 + `canPublishFrom` /
  `canEditContent` / `canArchive` / `canSubmitReview`），v6 直接使用；
- Mongo 正文字段、雪花 ID、RAG / Search / KG 管道协议；
- 前端 / 鉴权。

## 2. T1 数据模型与配置

### 2.1 `init-scripts/postgresql/init.sql`

在 `kh_document` 之后追加：

```sql
-- 文档发布审核记录
-- 一次「提交审核」一行；approve / reject 后 review_result 非空，不再出现在待办列表。
CREATE TABLE IF NOT EXISTS kh_document_review (
    id BIGINT PRIMARY KEY,                          -- 审核记录 ID（雪花）
    document_id BIGINT NOT NULL,                    -- 被审文档 ID → kh_document.id
    reviewer_id BIGINT,                             -- 审核人 ID；待审时为 NULL
    reviewer_name VARCHAR,                          -- 审核人姓名
    review_result SMALLINT,                         -- NULL=待审 1=通过 2=驳回
    review_comment VARCHAR,                         -- 审核意见（驳回必填）
    before_status SMALLINT NOT NULL,                -- 提审前状态（0 草稿 / 1 已发布）
    reviewed_at TIMESTAMPTZ,                        -- 审核完成时间
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()   -- 提交审核时间
);

-- 按文档查审核历史
CREATE INDEX IF NOT EXISTS idx_kh_document_review_document_id
    ON kh_document_review(document_id);

-- 待办列表：只索引 review_result IS NULL 的行
CREATE INDEX IF NOT EXISTS idx_kh_document_review_pending
    ON kh_document_review(review_result)
    WHERE review_result IS NULL;
```

本仓库时间列统一 `TIMESTAMPTZ`（见 `kh_document`），不要照搬参考实现的
`TIMESTAMP`。

### 2.2 已有数据卷要手动建表

`docker-entrypoint-initdb.d` 只在**数据目录为空**时执行。当前
`knowledge_hub_postgres` 已有数据，改完 `init.sql` 后必须手动执行一次：

```bash
cd /d/AI-agent/knowledge-hub-learning

docker exec -i knowledge_hub_postgres \
  psql -U user -d knowledge_hub < init-scripts/postgresql/init.sql
```

`kh_document` 已存在会打印 `NOTICE: relation already exists`，可忽略。
验证：

```bash
docker exec -it knowledge_hub_postgres \
  psql -U user -d knowledge_hub -c '\d kh_document_review'
```

应看到两列时间均为 `timestamptz`，两个索引存在；`review_result` 可空。

### 2.3 `src/document/entities/document-review.entity.ts`

```ts
import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';
import { DocumentStatus } from '../document-status.js';

/** 审核结果：1 通过，2 驳回 */
export enum ReviewResult {
  Approved = 1,
  Rejected = 2,
}

/**
 * 文档审核记录（PostgreSQL kh_document_review）。
 *
 * 生命周期：submitForReview 创建（review_result=null）→ approve / reject 结案。
 * 同一 document_id 可有多条历史记录，但同时最多一条待审。
 */
@Entity('kh_document_review')
export class DocumentReviewEntity {
  /** 审核记录 ID（雪花） */
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  /** 被审文档 ID */
  @Column({
    name: 'document_id',
    type: 'bigint',
    transformer: bigintTransformer,
  })
  documentId: string;

  /** 审核人 ID；待审时为 null */
  @Column({
    name: 'reviewer_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  reviewerId: string | null;

  /** 审核人姓名 */
  @Column({ name: 'reviewer_name', type: 'varchar', nullable: true })
  reviewerName: string | null;

  /** NULL=待审，1=通过，2=驳回 */
  @Column({ name: 'review_result', type: 'smallint', nullable: true })
  reviewResult: ReviewResult | null;

  /** 审核意见（驳回必填） */
  @Column({ name: 'review_comment', type: 'varchar', nullable: true })
  reviewComment: string | null;

  /** 提交审核前的文档 status */
  @Column({ name: 'before_status', type: 'smallint' })
  beforeStatus: DocumentStatus;

  /** 审核完成时间 */
  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  /** 提交审核时间，由 TypeORM 插入时写入 */
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
```

要点：

- `BIGINT` 必须挂 `bigintTransformer`，读出是 string，避免雪花 ID 丢精度；
- `reviewResult` 可空是「待审」的核心表示，不要用 0 表示待审；
- `beforeStatus` 用 `DocumentStatus` 类型，读代码时比裸 `number` 清楚。

### 2.4 `src/app.module.ts`

```ts
import { DocumentReviewEntity } from './document/entities/document-review.entity.js';

// ...
entities: [DocumentEntity, DocumentReviewEntity],
```

`synchronize: false` 不变，表结构仍由 `init.sql` 管理。

### 2.5 `.env.example`

在 RabbitMQ / RAG 配置附近加：

```text
# 文档发布审核：true（默认）= 发布需审核；false = 免审直接发布
DOCUMENT_REQUIRE_APPROVAL=true
```

**不要改本机 `.env`**。E2E 测免审时用命令前的行内环境变量覆盖即可。

### 2.6 完成标准

- `init.sql` 手动执行成功，`\d kh_document_review` 正确；
- 实体被 `AppModule` 注册；
- `pnpm build` 通过（此时还没有任何服务引用实体，只验证编译）；
- `.env.example` 有开关说明。

## 3. T2 审核服务与 DTO

### 3.1 `src/document/dto/review.dto.ts`

```ts
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** 审核任务列表查询（审核员工作台） */
export class QueryReviewTasksDto {
  /** pending 待办（默认）| approved 已通过 | rejected 已驳回 */
  @IsOptional()
  @IsString()
  status?: 'pending' | 'approved' | 'rejected';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;
}

/**
 * 审核通过 / 驳回请求体。
 * reviewerId / reviewerName 暂由前端传入；v7 接入 JWT 后改从登录用户取。
 */
export class ReviewDecisionDto {
  /** 审核意见（驳回时必填） */
  @IsOptional()
  @IsString()
  reviewComment?: string;

  @IsOptional()
  @IsString()
  reviewerId?: string;

  @IsOptional()
  @IsString()
  reviewerName?: string;
}
```

注意 `status` 用字符串而不是数字：审核工作台的语义是
`pending / approved / rejected`，和文档状态 `0/1/2/3` 是两套东西。
`@Type(() => Number)` 让 query string 的 `page=2` 变成数字。

### 3.2 `DocumentReviewService` 依赖

```ts
@Injectable()
export class DocumentReviewService {
  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly pipelinePublisher: DocumentPipelinePublisher,
    private readonly config: ConfigService,
  ) {}
}
```

`DocumentPipelinePublisher` 由 `@Global()` 的 `MqModule` 导出，不需要在
`DocumentModule` 里再 import。`ConfigService` 来自全局 `ConfigModule`。

**不要注入 `DocumentService`。** `DocumentService` 会注入本服务（发布时
提交审核），反向注入会形成循环依赖。审核服务自己读文档、读正文、投递 MQ。

### 3.3 审核开关

```ts
isRequireApproval(): boolean {
  return this.config.get<string>('DOCUMENT_REQUIRE_APPROVAL', 'true') !== 'false';
}
```

### 3.4 `submitForReview(documentId)`

流程：

```text
找文档（deleted=false，否则 404）
  → canSubmitReview(status)？否 400「只有草稿或已发布状态的文档才能提交审核」
  → 已有 pending？是 400「该文档已有待审核任务」
  → 插入审核行：id=雪花，documentId，beforeStatus=原状态，reviewResult 默认 null
  → 文档 status = PendingReview，保存
  → 若 beforeStatus == Published：safeUnpublish（清旧索引）
```

关键代码：

```ts
const doc = await this.findDocumentOrThrow(documentId);
if (!canSubmitReview(doc.status)) {
  throw new BadRequestException('只有草稿或已发布状态的文档才能提交审核');
}

const pending = await this.em.findOne(DocumentReviewEntity, {
  where: { documentId, reviewResult: IsNull() },
});
if (pending) {
  throw new BadRequestException('该文档已有待审核任务');
}

const beforeStatus = doc.status;
const review = this.em.create(DocumentReviewEntity, {
  id: nextSnowflakeId(),
  documentId,
  beforeStatus,
});
await this.em.save(review);

doc.status = DocumentStatus.PendingReview;
const saved = await this.em.save(doc);

if (beforeStatus === DocumentStatus.Published) {
  await this.safeUnpublish(documentId);
}
```

注意顺序：**先插审核行，再改文档状态**。如果先改状态、插入失败，就会留下
一个没有审核记录的待审文档；反过来最坏只是多一条待审记录，文档状态没变。

### 3.5 `approveReview(reviewId, reviewerId?, reviewerName?, reviewComment?)`

流程：

```text
找 pending 审核行（不存在 404；已处理 400「该审核任务已处理」）
  → review_result=1、reviewer、comment、reviewed_at
  → 找文档（deleted=false）
  → 文档 status=Published、publishTime=now
  → 读 Mongo 正文
  → safePublish（重建 RAG / Search / KG）
```

审核人默认值：

```ts
review.reviewerId = reviewerId ?? null;
review.reviewerName = reviewerName ?? '审核员';
```

`publishTime` 每次通过都刷新，表示「这一次正式对外发布」的时间。

### 3.6 `rejectReview(reviewId, reviewComment, reviewerId?, reviewerName?)`

流程：

```text
reviewComment.trim() 为空 → 400「驳回意见不能为空」
  → 找 pending 审核行
  → review_result=2、comment、reviewer、reviewed_at
  → 文档 status=Draft（不投递任何索引消息）
```

驳回后作者可以继续编辑（Draft 允许改正文），再 `submit` 会插入新一行历史，
旧驳回记录保留。

### 3.7 查询方法

```ts
listTasks(query)        // pending / approved / rejected + 分页
getPendingCount()       // 待办数量
getCurrentReview(docId) // 该文档当前 pending 行，无则 null
getReviewHistory(docId) // 该文档全部记录，createdAt DESC
```

列表查询用 QueryBuilder：

```ts
const qb = this.em.createQueryBuilder(DocumentReviewEntity, 'r');

if (!query.status || query.status === 'pending') {
  qb.andWhere('r.reviewResult IS NULL');
} else if (query.status === 'approved') {
  qb.andWhere('r.reviewResult = :result', { result: ReviewResult.Approved });
} else if (query.status === 'rejected') {
  qb.andWhere('r.reviewResult = :result', { result: ReviewResult.Rejected });
}

qb.orderBy('r.createdAt', 'DESC')
  .skip((page - 1) * pageSize)
  .take(pageSize);
```

用实体属性名 `reviewResult` / `createdAt`，不要写数据库列名
`review_result` / `created_at`，避免 QueryBuilder 解析不到属性。

### 3.8 私有辅助方法

```text
findPendingReviewOrThrow(id)  404 / 400
findDocumentOrThrow(id)       404（deleted=false）
loadContent(contentId)        Mongo 正文，缺失回退 ''
safePublish(doc, content)     捕获 MQ 异常，只 warn
safeUnpublish(documentId)     捕获 MQ 异常，只 warn
```

错误文案在 T5 单测里会精确断言，先定下来：

| 场景 | 状态码 | 文案 |
|------|--------|------|
| 文档不存在 | 404 | `Document {id} not found` |
| 审核记录不存在 | 404 | `Review {id} not found` |
| 提交状态不允许 | 400 | `只有草稿或已发布状态的文档才能提交审核` |
| 已有待审 | 400 | `该文档已有待审核任务` |
| 审核已处理 | 400 | `该审核任务已处理` |
| 驳回意见为空 | 400 | `驳回意见不能为空` |

### 3.9 已知并发限制

「同时最多一条待审」目前靠**应用层先查再插**，两个并发 `submit` 理论上
可能都查不到 pending 然后各插一行。单机 E2E / 正常点击不会触发。

可选增强（本版不做）：把 pending 索引改成部分唯一索引：

```sql
CREATE UNIQUE INDEX ... ON kh_document_review(document_id)
WHERE review_result IS NULL;
```

这样数据库层直接拒绝第二条待审；代价是并发冲突会抛 500，需要在服务里
捕获唯一键错误再翻译成 400。v6 先保留参考实现的简单做法，在文档里明确
这个窗口。

## 4. T3 DocumentService 状态机重构

### 4.1 依赖与 import

```ts
import {
  canArchive,
  canEditContent,
  canPublishFrom,
  DocumentStatus,
} from './document-status.js';
import { DocumentReviewService } from './document-review.service.js';
```

构造函数增加：

```ts
private readonly reviewService: DocumentReviewService,
```

### 4.2 `create()`：只允许 0 / 1

```ts
const requestedStatus = dto.status ?? DocumentStatus.Draft;

if (
  requestedStatus !== DocumentStatus.Draft &&
  requestedStatus !== DocumentStatus.Published
) {
  throw new BadRequestException('创建文档仅允许草稿或已发布状态');
}

if (
  requestedStatus === DocumentStatus.Published &&
  this.reviewService.isRequireApproval()
) {
  throw new BadRequestException('开启审核时请先创建草稿，再提交发布/审核');
}
```

保存成功后：

```ts
if (status === DocumentStatus.Published) {
  // 需审模式已在上面拒绝；能到这里一定是免审
  await this.safePublish(saved, dto.content);
}
```

创建不是「发布动作」，所以免审创建即发布也要建索引；审核模式不允许
「创建即发布」，避免绕过审核流水。

### 4.3 `update()`：权限 + 状态收口 + 索引同步

入口记录旧状态：

```ts
const oldStatus = doc.status;
```

编辑权限：

```ts
if (doc.status === DocumentStatus.PendingReview) {
  if (dto.content !== undefined || dto.title !== undefined) {
    throw new BadRequestException('审核中的文档不可编辑');
  }
} else if (!canEditContent(doc.status)) {
  throw new BadRequestException('当前文档状态不允许编辑');
}
```

> `canEditContent` 当前对 Draft / Published / Archived 都返回 true；
> 但 PendingReview 先被上面的分支拦住。不要把两个判断合并，否则会丢失
> 「待审只锁正文/标题、其他元数据可改」的语义。

PATCH 状态：

```ts
if (dto.status !== undefined && dto.status !== doc.status) {
  if (
    dto.status === DocumentStatus.Draft &&
    doc.status === DocumentStatus.Published
  ) {
    doc.status = DocumentStatus.Draft;
  } else {
    throw new BadRequestException(
      '请使用 publish / archive / save-draft / 审核接口变更文档状态',
    );
  }
}
```

只保留 `Published → Draft` 这一条历史兼容；`Draft → Published` 也必须走
`publish`，否则会绕过审核。

正文变更标记：

```ts
let contentChanged = false;
let newContent: string | undefined;

if (dto.content !== undefined) {
  contentChanged = true;
  newContent = dto.content;
  // ... 更新 Mongo、wordCount
}
```

保存后：

```ts
const saved = await this.em.save(doc);
const finalContent = newContent ?? (await this.loadContent(doc.contentId));
await this.syncPipelineAfterUpdate(
  saved,
  oldStatus,
  saved.status,
  contentChanged,
  finalContent,
);
return { ...saved, content: finalContent };
```

注意：**先保存 PG 再投递 MQ**，和 v3–v5 一致。索引失败不回滚状态。

### 4.4 `syncPipelineAfterUpdate()`

```ts
private async syncPipelineAfterUpdate(
  doc: DocumentEntity,
  oldStatus: DocumentStatus,
  newStatus: DocumentStatus,
  contentChanged: boolean,
  content: string,
) {
  const wasPublished = oldStatus === DocumentStatus.Published;
  const isPublished = newStatus === DocumentStatus.Published;

  // 已发布 → 草稿/归档：立即清索引
  if (wasPublished && !isPublished) {
    await this.safeUnpublish(doc.id);
    return;
  }

  // 仍是已发布且正文变了：免审立即重建；需审等提审/通过
  if (isPublished && contentChanged && !this.reviewService.isRequireApproval()) {
    await this.safePublish(doc, content);
  }
}
```

这张分支表就是 0.5 矩阵中「PATCH」几行的实现。

### 4.5 `publish()`：需审 / 免审分流

```ts
async publish(id: string) {
  const doc = await this.findDocumentOrThrow(id);

  if (!canPublishFrom(doc.status)) {
    throw new BadRequestException('当前文档状态不允许发布');
  }

  if (doc.status === DocumentStatus.PendingReview) {
    throw new BadRequestException('文档审核中，请等待审核结果');
  }

  if (this.reviewService.isRequireApproval()) {
    if (
      doc.status === DocumentStatus.Draft ||
      doc.status === DocumentStatus.Published
    ) {
      const saved = await this.reviewService.submitForReview(id);
      const content = await this.loadContent(saved.contentId);
      return { ...saved, content };
    }
  }

  return this.directPublish(id);
}
```

分支解释：

| 模式 | 来源状态 | 结果 |
|------|---------|------|
| 需审 | Draft | 3，插入审核行，无索引 |
| 需审 | Published | 3，插入审核行，**清旧索引** |
| 需审 | PendingReview | 400，不可重复提审 |
| 需审 | Archived | 直接 1（重新上架，参考实现不再审） |
| 免审 | Draft / Published / Archived | 直接 1 + 建索引 |
| 免审 | PendingReview | 直接 1（历史遗留待审被手动发布） |

`canPublishFrom` 包含 PendingReview 是为了让 `publish` 能给出更准确的
「审核中」错误，而不是笼统的「不允许发布」。

### 4.6 `directPublish()`

```ts
async directPublish(id: string) {
  const doc = await this.findDocumentOrThrow(id);

  if (
    doc.status !== DocumentStatus.Draft &&
    doc.status !== DocumentStatus.Published &&
    doc.status !== DocumentStatus.Archived &&
    doc.status !== DocumentStatus.PendingReview
  ) {
    throw new BadRequestException('当前文档状态不允许发布');
  }

  doc.status = DocumentStatus.Published;
  doc.publishTime = new Date();
  const saved = await this.em.save(doc);
  const content = await this.loadContent(saved.contentId);
  await this.safePublish(saved, content);

  return { ...saved, content };
}
```

`directPublish` 是 `publish` 的免审分支；审核通过路径**不**调用它，
因为 `approveReview` 已经自己改状态并投递，避免二次投递。

### 4.7 `archive()` / `saveAsDraft()`

```ts
async archive(id: string) {
  const doc = await this.findDocumentOrThrow(id);
  if (!canArchive(doc.status)) {
    throw new BadRequestException('只有已发布文档可以归档');
  }
  doc.status = DocumentStatus.Archived;
  const saved = await this.em.save(doc);
  await this.safeUnpublish(id);
  return saved;
}

async saveAsDraft(id: string) {
  const doc = await this.findDocumentOrThrow(id);
  if (doc.status !== DocumentStatus.Published) {
    throw new BadRequestException('只有已发布文档可以保存为草稿');
  }
  doc.status = DocumentStatus.Draft;
  const saved = await this.em.save(doc);
  await this.safeUnpublish(id);
  return saved;
}
```

两者都只允许从 Published 出发；不要「顺手」支持 Archived → Draft，
否则状态图会出现一条没有产品定义的边。

### 4.8 `remove()`：只有已发布才清索引

```ts
if (doc.status === DocumentStatus.Published) {
  await this.safeUnpublish(id);
}

doc.deleted = true;
await this.em.save(doc);
await this.contentModel.updateOne(
  { _id: doc.contentId },
  { $set: { deleted: true } },
);
```

待审 / 草稿 / 归档本来就没有索引，删除时投递 unpublish 是空操作，还会让
队列多三条无意义消息。**先投递再软删**：投递用 documentId，不依赖文档行
是否还在。

### 4.9 私有辅助方法

```ts
private async loadContent(contentId: string): Promise<string> { ... }
private async safePublish(doc: DocumentEntity, content: string) { ... }
private async safeUnpublish(documentId: string) { ... }
```

三个方法与 `DocumentReviewService` 里的同名方法逻辑相同。可以抽公共类，
但 v6 先保留两份：它们各属于一个服务，未来错误处理策略可能分化
（例如审核通过后的索引失败要告警到审核台，普通发布只记日志）。

## 5. T4 Controller 与 Module

### 5.1 路由表

| 方法 | 路径 | 作用 |
|------|------|------|
| POST | `/documents` | 创建（0/1，1 仅免审） |
| POST | `/documents/upload/parse` | 上传解析为草稿 |
| GET | `/documents/reviews/tasks` | 审核列表（默认 pending） |
| GET | `/documents/reviews/tasks/pending-count` | 待办数量 |
| GET | `/documents` | 文档列表 |
| PUT | `/documents/:id/publish` | 发布 / 提交审核 |
| PUT | `/documents/:id/archive` | 归档 |
| PUT | `/documents/:id/save-draft` | 下架为草稿 |
| POST | `/documents/:id/reviews/submit` | 单独提交审核 |
| GET | `/documents/:id/reviews/current` | 当前待审记录 |
| GET | `/documents/:id/reviews/history` | 审核历史 |
| POST | `/documents/reviews/tasks/:taskId/approve` | 通过 |
| POST | `/documents/reviews/tasks/:taskId/reject` | 驳回 |
| GET | `/documents/:id` | 详情 |
| PATCH | `/documents/:id` | 更新 |
| DELETE | `/documents/:id` | 软删 |

**路由顺序**：`GET reviews/tasks` 必须写在 `GET :id` 之前。否则
`reviews` 会被当成 `:id`，请求落到详情接口并返回 404。
Nest/Express 按声明顺序匹配，静态段优先靠手写顺序保证。

`pending-count` 建议紧跟 `reviews/tasks` 之后；虽然 `reviews/tasks` 不会
匹配多一段路径，但放在一起便于阅读。

### 5.2 Controller 注入

```ts
constructor(
  private readonly documentService: DocumentService,
  private readonly reviewService: DocumentReviewService,
) {}
```

新增路由片段：

```ts
@Get('reviews/tasks')
listReviewTasks(@Query() query: QueryReviewTasksDto) {
  return this.reviewService.listTasks(query);
}

@Get('reviews/tasks/pending-count')
pendingReviewCount() {
  return this.reviewService.getPendingCount();
}

@Put(':id/archive')
archive(@Param('id') id: string) {
  return this.documentService.archive(id);
}

@Put(':id/save-draft')
saveAsDraft(@Param('id') id: string) {
  return this.documentService.saveAsDraft(id);
}

@Post(':id/reviews/submit')
submitReview(@Param('id') id: string) {
  return this.reviewService.submitForReview(id);
}

@Get(':id/reviews/current')
getCurrentReview(@Param('id') id: string) {
  return this.reviewService.getCurrentReview(id);
}

@Get(':id/reviews/history')
getReviewHistory(@Param('id') id: string) {
  return this.reviewService.getReviewHistory(id);
}

@Post('reviews/tasks/:taskId/approve')
approveReview(@Param('taskId') taskId: string, @Body() dto: ReviewDecisionDto) {
  return this.reviewService.approveReview(
    taskId,
    dto.reviewerId,
    dto.reviewerName,
    dto.reviewComment,
  );
}

@Post('reviews/tasks/:taskId/reject')
rejectReview(@Param('taskId') taskId: string, @Body() dto: ReviewDecisionDto) {
  return this.reviewService.rejectReview(
    taskId,
    dto.reviewComment ?? '',
    dto.reviewerId,
    dto.reviewerName,
  );
}
```

### 5.3 Module

```ts
import { DocumentReviewService } from './document-review.service.js';

providers: [DocumentService, DocumentReviewService, FileParserService],
exports: [DocumentService, DocumentReviewService, FileParserService],
```

`DocumentReviewService` 依赖的 `DocumentPipelinePublisher` 来自全局
`MqModule`；`DocumentContent` model 已在 `MongooseModule.forFeature` 注册。

### 5.4 响应形状

与现有接口保持一致，直接返回实体 / 分页对象，不额外包 `{ code, data }`：

- `submit/approve/reject/archive/save-draft` → 文档对象；
- `reviews/current` → 审核行或 `null`；
- `reviews/history` → 数组；
- `reviews/tasks` → `{ items, total, page, pageSize }`；
- `pending-count` → 数字（例如 `3`）。

## 6. T5 单元测试

新增两个 spec，不需要真实 PG / Mongo / MQ。用普通对象模拟
`EntityManager`、Mongoose model、publisher 和 ConfigService。

### 6.1 `document-review.service.spec.ts`

建议用例（至少 10 条）：

1. `isRequireApproval()` 未设置 → true；`'false'` → false；`'FALSE'` → true。
2. `submitForReview` 草稿：插入审核行（`reviewResult=null`、`beforeStatus=0`），
   文档 status=3，不调用 unpublish。
3. `submitForReview` 已发布：`beforeStatus=1`，调用一次 unpublish。
4. `submitForReview` 已有 pending → 400，文案精确。
5. `submitForReview` 已归档 → 400。
6. `approveReview`：审核行回填 1 / reviewer / reviewedAt，文档 1 +
   publishTime，调用 publish 一次。
7. `approveReview` 已处理记录 → 400。
8. `approveReview` 记录不存在 → 404。
9. `rejectReview` 空意见 → 400；正常驳回 → review=2、文档 0、不投递。
10. `listTasks` 三种 status 的 where 条件与 `createdAt DESC`；
    `getPendingCount`、`getCurrentReview`、`getReviewHistory` 返回形状。

### 6.2 `document.service.spec.ts`

建议用例（至少 12 条）：

1. `create` status=3 / 2 → 400。
2. `create` status=1 + 需审 → 400（文案「开启审核时…」），且不写 Mongo。
3. `create` status=1 + 免审 → 保存后 publish 一次。
4. `update` PendingReview 改 title/content → 400；只改 tags → 成功且状态仍 3。
5. `update` PATCH status 1→0 → 保存为 0 且 unpublish 一次。
6. `update` PATCH status 0→2 → 400（提示专用接口）。
7. `update` 已发布改正文 + 需审 → 不调用 publish。
8. `update` 已发布改正文 + 免审 → publish 一次。
9. `update` 已发布 PATCH 下架 → unpublish 一次。
10. `publish` 需审 + 草稿 → 调 `submitForReview`，不调 directPublish。
11. `publish` 需审 + 已发布 → 调 `submitForReview`。
12. `publish` 需审 + 待审 → 400。
13. `publish` 免审 + 草稿 → 直接 1 + publish。
14. `archive` 非发布 → 400；发布 → 2 + unpublish。
15. `saveAsDraft` 非发布 → 400；发布 → 0 + unpublish。
16. `remove` 草稿 → 不调 unpublish；发布 → 调一次。
17. `remove` 不存在 → 404。

> 单测重点不是覆盖率，而是**分支表**：0.5 矩阵中每一行至少有一个用例。

### 6.3 测试替身建议

```ts
const em = {
  findOne: vi.fn(),
  create: vi.fn((_entity, data) => ({ ...data })),
  save: vi.fn(async (v) => v),
  count: vi.fn(),
  createQueryBuilder: vi.fn(() => qb),
};

const contentModel = {
  findOne: vi.fn(() => ({ lean: async () => ({ content: '# 正文' }) })),
  updateOne: vi.fn(async () => ({ matchedCount: 1 })),
};

const publisher = {
  afterPublish: vi.fn(async () => undefined),
  afterUnpublish: vi.fn(async () => undefined),
};
```

`DocumentReviewService` 直接 `new` 即可；`DocumentService` 也可直接 `new`，
避免 Nest TestingModule 的 provider 顺序问题。每个用例前 `vi.clearAllMocks()`。

## 7. T6 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

预期：

- build 0 error；
- lint exit 0，仅允许已有 `no-misused-spread` 告警，不新增；
- test 文件数从 9 → 11，用例数 ≥ 50 + 新增。

## 8. T7 端到端验收

### 8.1 环境

- 应用 `PORT=3100`，`DOCUMENT_REQUIRE_APPROVAL` 未设置（默认 true）；
- PG / Mongo / RabbitMQ / ES / RustFS / Neo4j 全部正常；
- `KG_EXTRACTION_PROVIDER=mock`，避免 LLM Key 影响验收；
- 先手动执行 T1 的 `init.sql`，确认审核表存在。

所有文档 ID / 审核 ID / 正文 token 用完即删。

### 8.2 审核主流程

1. `POST /documents` 创建草稿（status 0，正文含唯一 token `review-alpha-9527`）。
2. `PUT /documents/:id/publish` → 200，`status=3`，`publishTime` 仍为空；
   `GET reviews/current` 返回一行：`reviewResult=null`、`beforeStatus=0`。
3. `GET reviews/tasks?status=pending` 包含该行；
   `GET reviews/tasks/pending-count` ≥ 1。
4. `POST reviews/tasks/:taskId/approve`（reviewerId=20001，
   reviewerName=审核员张三，comment=通过）→ 文档 `status=1`、
   `publishTime` 非空；审核行 `review_result=1`、`reviewed_at` 非空。
5. 等待管道消费：
   - ES `kh_document` 按 `_id=文档 ID` 有 1 条，`content` 含 `review-alpha-9527`；
   - ES `kh_chunk` 按 `document_id` 有 ≥1 条；
   - Neo4j `KnowledgeDocument {id}` 1 个节点。
6. 已发布改正文：PATCH `content` 含新 token `review-beta-1738` →
   仍 `status=1`；**此时 ES 仍是旧内容**（旧索引窗口，记录该现象）。
7. `POST :id/reviews/submit` → `status=3`；等待消费后：
   - ES `kh_document` / `kh_chunk` 按该文档归零；
   - Neo4j 文档节点、chunk、关系归零；
   - 审核行 `beforeStatus=1`、`reviewResult=null`。
8. approve 同上 → `status=1`；ES / Neo4j 出现新内容；
   旧 token 不再命中，新 token 命中。
9. `GET :id/reviews/history` 返回 2 行，按 `created_at` 倒序，结果分别为
   通过 / 待审（刚通过后两行均为 1）。

### 8.3 驳回与边界

新建文档 B：

1. 草稿 → publish → `status=3`。
2. `reject` 带意见 → `status=0`；审核行 `review_result=2`、意见保留。
3. 对同一 task 再 approve / reject → 400「该审核任务已处理」。
4. 审核中 PATCH `title` → 400「审核中的文档不可编辑」；
   PATCH `content` → 400；PATCH `tags` → 200 且 `status` 仍 3。
5. 重复 submit（已有 pending）→ 400「该文档已有待审核任务」。
6. 对不存在的 task approve → 404；reject 空意见 → 400。
7. 创建 `status=3` / `status=2` → 400；需审模式创建 `status=1` → 400。
8. `GET /documents?status=3` 能筛出待审文档。

### 8.4 已发布后的状态变更

用已发布文档 C：

1. `PUT :id/archive` → `status=2`；等待消费后 ES / Neo4j 归零；
   再 archive → 400「只有已发布文档可以归档」。
2. `PUT :id/save-draft`（先把 C 重新 publish 到 1）→ `status=0`；索引归零；
   对草稿再 save-draft → 400。
3. PATCH `{status:0}` 从已发布 → `status=0` 且索引归零；
   PATCH `{status:2}` 从草稿 → 400，文案包含
   「publish / archive / save-draft / 审核接口」。
4. 删除已发布文档 → 200，索引归零；
   删除草稿 / 待审文档 → 200，不应新增 unpublish 消息（索引本来就空）。
5. 删除待审文档后，审核行仍保留（参考实现不做级联删除）；
   记录为已知行为，清理时按 documentId 删除。

### 8.5 免审模式

1. 停掉 3100 应用。
2. 用行内覆盖启动第二个实例：

   ```bash
   DOCUMENT_REQUIRE_APPROVAL=false PORT=3101 pnpm start
   ```

3. 创建 `status=1` → 200，索引立即建立；
   创建 `status=3` / `2` 仍 400。
4. 草稿 `PUT publish` → 直接 `status=1`，无审核行；
   已发布改正文 → 立即重建索引（新 token 生效）；
   `GET reviews/tasks?status=pending` 为空；`pending-count=0`。
5. 归档 → 2，索引清；重新 publish → 1，索引重建。
6. 验收完停止 3101，恢复 3100（不设置开关）。

### 8.6 v1–v5 回归

- 创建 / 列表 / 详情 / PATCH / 软删后 404；
- md / txt / pdf 上传 201，RustFS URL 可用，正文解析正确；
- RAG 分块与 embedding 1024 维，kNN 自检索 top1 命中自身；
- `kh_document` 文档级全文索引 `_id` 正确；
- 正常发布（审核通过路径）后 KG 文档节点 / chunk / 实体数量正确；
- 删除已发布文档后 ES 两索引 + Neo4j 图谱清理干净；
- 空正文文档发布不阻断状态变更，RAG 跳过、Search 仍写文档快照；
- `RABBITMQ_ENABLED=false` 下发布 / 审核通过仍 200，索引不写，状态不回滚；
- `NEO4J_ENABLED=false` 下审核通过 / 删除仍 200，KG 跳过，RAG/Search 正常。

### 8.7 清理

- 软删所有验收文档；
- 按测试 documentId 清理 `kh_document_review` 行；
- ES `kh_document` / `kh_chunk` 测试记录归零；
- Neo4j 测试节点归零；
- 三个队列 `consumers=1`、`messages=0`、`unacked=0`；
- 删除临时 E2E 脚本；
- 确认本机 `.env` 未被修改。

## 9. 推荐实现顺序

1. **T1** 表 + 实体 + AppModule + `.env.example`，手动建表；
2. **T2** DTO + `DocumentReviewService`（先不接控制器）；
3. **T3** `DocumentService` 状态机与索引同步；
4. **T4** Controller 路由 + Module providers；
5. **T5** 两个 spec，先跑单测再跑全量；
6. **T6** build / lint / test；
7. **T7** E2E（审核主流程 → 驳回边界 → 状态变更 → 免审 → 回归）；
8. **T8** 清理、PROGRESS、画布，等用户确认「v6 完成了」再 commit / tag。

T2 → T3 的顺序不要反：`DocumentService` 需要注入 `DocumentReviewService`，
先把 review 服务写完，编译错误更少。

## 10. 验收清单

- [ ] T1 `kh_document_review` 表、两个索引、实体、AppModule、env 开关
- [ ] T2 submit / approve / reject / list / count / current / history + DTO
- [ ] T3 create / update / publish / directPublish / archive / save-draft / remove
- [ ] T4 路由顺序正确，`reviews/tasks` 不被 `:id` 吃掉
- [ ] T5 审核服务与文档服务单测覆盖 0.5 矩阵
- [ ] T6 build 0 error、lint 无新增、test 全绿
- [ ] T7 审核主流程 + 驳回 + 状态变更 + 免审 + 索引一致性 + 回归
- [ ] T8 清理、PROGRESS、画布同步，用户确认后 commit / tag

## 11. 已知限制与 v7 交接

1. **审核人身份来自请求体**：任何人都能伪造 `reviewerId`；
   v7 JWT + 角色守卫后从登录态取，并限制只有审核角色能调 approve/reject。
2. **待审唯一性只在应用层**：并发 submit 有重复 pending 的理论窗口；
   可选部分唯一索引，见 3.9。
3. **已发布改正文的旧索引窗口**：需审模式下改完到提审之间搜索是旧内容；
   提审会清索引，通过后重建。
4. **归档重新上架不审核**：参考实现把 Archived → Published 视为重新发布；
   若业务要求归档内容也必须审核，v7 改成 `submitForReview`。
5. **删除不级联审核历史**：软删文档保留 `kh_document_review` 行，
   作为审计流水；如需清理由运维按 documentId 删除。
6. **无审核通知**：提交 / 通过 / 驳回不发消息，通知能力在 v21。
