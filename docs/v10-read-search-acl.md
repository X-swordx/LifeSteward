# v10 · 读取 / 搜索 / 图谱接口 + ACL

> 目标：v9 把「谁能做什么」建成了权限表，但**数据本身还没有读权限**——
> 任何登录用户都能 `GET /documents` 看到全库文档。本版做三件事：
>
> **读取接口 ACL（列表 / 详情 / 写归属）→ 全文搜索接口（ES 查询 + 权限过滤）→
> 图谱读取接口（Neo4j 查询 + 权限过滤）→ 可见性变更同步（三套索引）**
>
> 参考提交是后端 `7744dad v10`（搜索 / 图谱接口）；读侧 ACL 来自后端后续
> `a0688db v15` 的 `document-access.ts`。本版把两者合并成学习仓库的 v10。

## 0. 先理解：v9 之后还缺什么

### 0.1 五个缺口

```text
1. GET /documents 与 GET /documents/:id 只校验 JWT，不校验数据归属，
   user 能看到 admin 的私有草稿、别的团队的内部文档
2. DTO 仍接受 authorId / createBy / updateBy，调用方可以伪造作者，
   「作者是谁」本身就不可信，后续 ACL 无从谈起
3. ES kh_document 只有写入，没有查询接口；前端搜索菜单是空的
4. Neo4j 只有建图 / 删图，没有节点 / 边 / 关键词查询接口
5. 已发布文档改 isPublic / teamId 后，ES / Neo4j 里仍是旧可见性，
   搜索和图谱会继续按旧值放行或拦截
```

v9 的 `@RequirePermission()` 只能回答「你有没有搜索这个功能」，
回答不了「这一次搜索能返回哪些文档」。权限码是**功能门**，
ACL 是**数据门**，两者缺一不可。

### 0.2 本版方案总览

```text
                        ┌─────────────────────────────────────┐
请求 ──► JwtAuthGuard ──►│ AuthUser = { userId, roles,          │
                        │              permissions, teamIds }  │
                        └───────────────┬─────────────────────┘
                                        │
              ┌─────────────────────────┼──────────────────────────┐
              ▼                         ▼                          ▼
      DocumentController        SearchController           GraphController
      @RequirePermission        @RequirePermission         @RequirePermission
              │                         │                          │
              ▼                         ▼                          ▼
      DocumentService           SearchIndexService          GraphBuildService
      accessFromUser()          esVisibilityFilter()        neo4jDocumentAccessWhere()
      canRead/canWrite          must=相关性 / filter=权限    Cypher: 文档可见 → 节点可见
              │                         │                          │
              ▼                         ▼                          ▼
        PostgreSQL                 Elasticsearch                  Neo4j
        SQL WHERE 过滤             bool.filter 过滤              EXISTS 子查询过滤
```

可见性变更（PATCH 已发布文档的 isPublic / teamId）：

```text
DocumentService.update()
  └─ visibilityChanged ? PipelineOrchestrator.updateVisibility(doc)
       ├─ SearchIndexService.updateVisibility  → ES update
       ├─ VectorIndexService.updateVisibility  → ES updateByQuery
       └─ GraphBuildService.updateVisibility   → Neo4j SET 文档节点
```

### 0.3 为什么 ACL 放在 Service 层，而不是 Guard

Guard 只能拿到 URL 参数（`:id`），要判断「这个 id 的文档作者是谁、属于哪个团队」
必须查库。放到 Guard 里等于把业务查询塞进横切层；放到 Service 里则天然拥有
`doc` 实体，一行 `canReadDocument` 就能判断。Guard 继续只做功能权限，
职责边界清晰。

三个存储的过滤方式不同，但**判定规则必须一致**：

```text
可读 = 管理员/审核员
     ∪ 作者本人
     ∪ (已发布 ∧ 公开)
     ∪ (已发布 ∧ teamId ∈ 我的团队)
```

只要规则在一处（`document-access.ts`）定义，SQL / ES / Neo4j 各自翻译，
就不会出现「列表能看到、详情 403」或「搜索能看到、图谱看不到」的错位。

### 0.4 四个工程原则

1. **先校验、后执行**：写接口先 `assertWritable(doc, actor)`，再做状态机校验；
   否则无权用户能通过错误信息探测文档状态。
2. **不可读 = 403，不存在 = 404**：已登录但对数据无权限返回
   `ForbiddenException('无权查看该文档')`，不伪装成 404；文档不存在仍是 404。
3. **权限过滤只筛不打分**：ES 的 `multi_match` 放 `must`，可见性放 `filter`，
   避免权限条件参与相关性打分；Neo4j 的过滤放在 `EXISTS` 子查询里。
4. **可见性变更只补字段，不重跑管道**：已发布文档改公开/团队时，
   只 update 三套索引的 3 个字段，不重新 embedding、不重新抽实体。

### 0.5 与参考实现的关系

| 项目 | 参考实现 | 学习版 v10 |
|------|----------|-------------|
| v10 本身 | 搜索 / 图谱接口，**没有 ACL** | 按路线图要求，同时实现读侧 ACL |
| 读 ACL 来源 | `a0688db v15 document-access.ts` | 直接移植判定函数 + ES / Neo4j 过滤助手 |
| 写归属 | v15 才加 `assertWritable` | 本版提前加（否则 v10 给 USER 发 delete 权限后能删别人的文档） |
| 搜索消息 | v10 起只带 `documentId`，消费侧回查全文 | 一致（删除 1000 字截断） |
| IK 分词 | v10 构建自定义 ES 镜像装 IK | 一致，但代码在插件缺失时回退 standard analyzer（见 5.4） |
| `/graph/overview` | v12 才加 | 本版不做，留到 v12「图谱查询/建图改进」 |
| 审核员 | 读侧不限制（需要看全量待审） | 一致：REVIEWER 的 `unrestricted=true`，写仍只能改自己的 |

## 1. 交付范围与目录

```text
src/
├── common/constants/
│   └── permissions.ts                 # 修改：+ PermissionCode、admin + search
├── auth/
│   └── auth-user.interface.ts         # 修改：+ teamIds
├── team/
│   └── team.service.ts                # 修改：+ listAccessibleTeamIds
├── user/
│   ├── user.service.ts                # 修改：AuthUser 带 teamIds
│   └── user.module.ts                 # 修改：import TeamModule
├── document/
│   ├── document-access.ts             # 新增：ACL 判定 + ES / Neo4j 过滤助手
│   ├── document.controller.ts         # 修改：权限码 + 传 CurrentUser
│   ├── document.service.ts            # 修改：读 ACL / 写归属 / 可见性同步
│   ├── document-review.service.ts     # 修改：submitForReview 带 actor
│   ├── document.module.ts             # 修改：import PipelineModule
│   └── dto/
│       ├── create-document.dto.ts     # 修改：删除 authorId / createBy
│       ├── update-document.dto.ts     # 修改：删除 updateBy
│       └── upload-parse.dto.ts        # 修改：删除 authorId / createBy
├── search/                            # 新增模块
│   ├── dto/search.dto.ts
│   ├── search.controller.ts
│   └── search.module.ts
├── graph/                             # 新增模块
│   ├── dto/graph-query.dto.ts
│   ├── graph.controller.ts
│   └── graph.module.ts
├── pipeline/
│   ├── search-index.service.ts        # 修改：搜索 / 可见性 / IK 检测
│   ├── graph-build.service.ts         # 修改：节点 / 边 / 搜索 + 可见性 / ACL
│   ├── vector-index.service.ts        # 修改：is_public 字段 + updateVisibility
│   └── pipeline.orchestrator.ts       # 修改：全文加载 + updateVisibility
├── mq/
│   ├── document-pipeline.publisher.ts # 修改：Search 消息只带 documentId
│   ├── document-pipeline.consumer.ts  # 修改：不再透传 document
│   └── messages/pipeline.messages.ts  # 修改：SearchIndexMessage 无 document
└── app.module.ts                      # 修改：SearchModule + GraphModule

elasticsearch/
└── Dockerfile                         # 新增：官方镜像 + analysis-ik 8.17.0
docker-compose.yml                     # 修改：ES 改为 build
init-scripts/postgresql/init.sql       # 修改：+3 条角色权限绑定
```

## 2. T1 权限码、种子与控制器权限

### 2.1 `PermissionCode` 常量

`src/common/constants/permissions.ts` 顶部新增运行时权限码，
同时把 `search` 加进管理员自动权限：

```ts
/** 运行时校验用的权限编码 */
export const PermissionCode = {
  documentList: 'document:list',
  documentCreate: 'document:create',
  documentEdit: 'document:edit',
  documentDelete: 'document:delete',
  documentReview: 'document:review',
  search: 'search',
} as const;

export const ADMIN_OPERATION_PERMISSIONS = [
  // ...
  'document:version',
  'search',              // ← v10 新增
  'system:user',
  // ...
] as const;
```

> `PermissionCode` 与种子数据里的 `permission_code` 必须逐字一致，
> 但前者是**编译期常量**，后者是**数据库记录**；不要从表里拼字符串。

### 2.2 权限种子：补 3 条角色绑定

`init-scripts/postgresql/init.sql` 的 `kh_role_permission` 末尾追加：

```sql
(4100000000000000009, 2000000000000000003, 4000000000000000013), -- USER → document:edit
(4100000000000000010, 2000000000000000003, 4000000000000000014), -- USER → document:delete
(4100000000000000011, 2000000000000000002, 4000000000000000003)  -- REVIEWER → search
```

对应权限 ID：

```text
4000000000000000013 = document:edit
4000000000000000014 = document:delete
4000000000000000003 = search（菜单，已有的那条）
```

**为什么给 USER 发 edit/delete？** 参考实现的授权模型是
「普通用户管理自己的文档」，归属由 `canWriteDocument` 限制；
权限码只决定「有没有这个动作入口」。没有 ACL 的 v10 参考实现确实存在
越权删除窗口，本版用 T3 的写归属校验补上。

应用种子（已有数据卷需要重放；全部语句幂等）：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  < init-scripts/postgresql/init.sql
```

### 2.3 文档控制器加权限码

`src/document/document.controller.ts` 对照表（**方法级装饰器，OR 语义**）：

| 接口 | 权限码 |
|------|--------|
| `POST /documents` | `documentCreate` |
| `POST /documents/upload/parse` | `documentCreate` |
| `GET /documents` | `documentList` |
| `GET /documents/:id` | `documentList` |
| `PUT /documents/:id/publish` | `documentEdit` |
| `PUT /documents/:id/archive` | `documentEdit` |
| `PUT /documents/:id/save-draft` | `documentEdit` |
| `POST /documents/:id/reviews/submit` | `documentEdit` |
| `PATCH /documents/:id` | `documentEdit` |
| `DELETE /documents/:id` | `documentDelete` |
| `GET /documents/reviews/tasks` | `documentReview`（保留 `@Roles`） |
| `GET /documents/reviews/tasks/pending-count` | `documentReview`（保留 `@Roles`） |
| `POST /documents/reviews/tasks/:id/approve` | `documentReview`（保留 `@Roles`） |
| `POST /documents/reviews/tasks/:id/reject` | `documentReview`（保留 `@Roles`） |
| `GET /documents/:id/reviews/current` | `documentList` **或** `documentReview` |
| `GET /documents/:id/reviews/history` | `documentList` **或** `documentReview` |

写法：

```ts
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { PermissionCode } from '../common/constants/permissions.js';

@Post()
@RequirePermission(PermissionCode.documentCreate)
create(/* ... */) {}
```

注意导入路径带 `.js`（ESM 项目）。

`GET :id/reviews/current` 与 `history` 用两个权限码，满足
「普通用户看自己文档的审核进度」和「审核员看任意文档流水」两种场景：

```ts
@RequirePermission(
  PermissionCode.documentList,
  PermissionCode.documentReview,
)
```

### 2.4 删除 DTO 里的「可伪造身份字段」

这是 ACL 的地基——作者只能来自 JWT：

```ts
// create-document.dto.ts：删除
authorId?: string;
createBy?: string;

// update-document.dto.ts：删除
updateBy?: string;

// upload-parse.dto.ts：删除
authorId?: string;
createBy?: string;
```

`DocumentService.create` 的 actor 改为必填，并固定：

```ts
authorId: actor.userId,
createBy: actor.userId,
updateBy: actor.userId,
```

`uploadAndCreateDocument` 的 `meta` 不再拼 `authorId/createBy`，
`create()` 的 `actor` 同样必填。

> `whitelist + forbidNonWhitelisted` 已开启，前端再传这些字段会直接 400，
> 不会静默忽略。

### 2.5 T1 验收

```bash
pnpm build
# 旧 token 仍有效（权限每请求重算，不读 JWT 内的 permissions）
curl -s "$BASE/documents" -H "Authorization: Bearer $USER_TOKEN" | jq '.total'
curl -s -X DELETE "$BASE/documents/<别人文档>" \
  -H "Authorization: Bearer $USER_TOKEN"   # 此时还没写 ACL → 先记录现象，T3 修
```

## 3. T2 `AuthUser.teamIds` + 可访问团队 + ACL 工具

### 3.1 接口扩展

`src/auth/auth-user.interface.ts`：

```ts
export interface AuthUser {
  userId: string;
  username: string;
  // ...
  roles: string[];
  permissions: string[];
  /** 当前用户可访问的团队 ID（成员 ∪ 负责人，已去重、过滤软删） */
  teamIds: string[];
}
```

### 3.2 `TeamService.listAccessibleTeamIds`

`src/team/team.service.ts` 新增（`In` 已在文件顶部导入）：

```ts
/**
 * 当前用户可访问的团队 ID（供 AuthUser.teamIds / 文档可见性使用）。
 * 来源：成员表身份 ∪ 担任负责人；已软删团队不计入。
 */
async listAccessibleTeamIds(userId: string): Promise<string[]> {
  const [memberRows, led] = await Promise.all([
    this.memberRepo
      .createQueryBuilder('m')
      .select('m.team_id', 'teamId')
      .where('m.user_id = :userId', { userId })
      .getRawMany<{ teamId: string | number }>(),
    this.teamRepo.find({
      where: { leaderId: userId, deleted: false },
      select: ['id'],
    }),
  ]);

  const ids = [
    ...new Set([
      ...memberRows.map((row) => String(row.teamId)),
      ...led.map((row) => String(row.id)),
    ]),
  ];
  if (!ids.length) return [];

  const teams = await this.teamRepo.find({
    where: { id: In(ids), deleted: false },
    select: ['id'],
  });
  return teams.map((row) => String(row.id));
}
```

三个易错点：

1. 负责人不一定在成员表，必须单独查 `kh_team.leader_id`；
2. `bigint` 读出来可能是 number | string，统一 `String()` 再 `Set` 去重；
3. 成员记录可能指向已软删团队，最后一定按 `deleted: false` 再过滤一次。

### 3.3 `UserService` 组装登录态

`toAuthUser` 增加 `teamIds` 形参（保持同步函数，避免把纯组装变成异步）：

```ts
toAuthUser(
  user: UserEntity,
  roles: string[],
  permissions: string[],
  teamIds: string[] = [],
): AuthUser {
  return {
    // ...
    roles,
    permissions,
    teamIds,
  };
}
```

`buildAuthUser` 与 `validateCredentials` 都并行查三样东西：

```ts
const [roles, permissions, teamIds] = await Promise.all([
  this.getRoleCodes(userId),
  this.permissionService.getUserPermissionCodes(userId),
  this.teamService.listAccessibleTeamIds(userId),
]);
return this.toAuthUser(user, roles, permissions, teamIds);
```

`UserModule` 增加 `imports: [TeamModule]`。TeamModule 不反向依赖 UserModule，
不会形成循环；即使以后出现，也应像 v9 的 MqModule 一样用
`forwardRef` / `@Global` 解决，而不是把查询复制一份。

> `validateCredentials`（登录）也必须带 `teamIds`：登录响应里的 `userInfo`
> 和后续 `JwtStrategy` 每请求构建的 `AuthUser` 必须一致，
> 否则前端拿到的团队范围和接口判定会不同。

### 3.4 新增 `src/document/document-access.ts`

这是全版唯一的 ACL 规则来源：

```ts
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentStatus } from './document-status.js';
import type { DocumentEntity } from './entities/document.entity.js';

/** 当前用户可读哪些文档：公开 ∪ 所在团队 ∪ 自己写的；管理员/审核员不限制 */
export type DocumentAccessScope = {
  unrestricted: boolean;
  userId: string;
  teamIds: string[];
};

export function accessFromUser(user: AuthUser): DocumentAccessScope {
  const roles = user.roles ?? [];
  return {
    unrestricted:
      roles.includes(RoleCode.ADMIN) || roles.includes(RoleCode.REVIEWER),
    userId: user.userId,
    teamIds: user.teamIds ?? [],
  };
}

export function canReadDocument(
  doc: Pick<DocumentEntity, 'authorId' | 'teamId' | 'isPublic' | 'status'>,
  scope: DocumentAccessScope,
): boolean {
  if (scope.unrestricted) return true;
  if (doc.authorId && doc.authorId === scope.userId) return true;
  if (doc.status !== DocumentStatus.Published) return false;
  if (doc.isPublic) return true;
  return Boolean(doc.teamId && scope.teamIds.includes(doc.teamId));
}

export function canWriteDocument(
  doc: Pick<DocumentEntity, 'authorId'>,
  user: AuthUser,
): boolean {
  if (user.roles?.includes(RoleCode.ADMIN)) return true;
  return Boolean(doc.authorId && doc.authorId === user.userId);
}

export const ES_DOC_VISIBILITY_FIELDS = {
  isPublic: 'isPublic',
  authorId: 'authorId',
  teamId: 'teamId',
};

export const ES_CHUNK_VISIBILITY_FIELDS = {
  isPublic: 'is_public',
  authorId: 'author_id',
  teamId: 'team_id',
};

/** Elasticsearch 可见性 filter（只筛不打分）；unrestricted 返回 null */
export function esVisibilityFilter(
  scope: DocumentAccessScope,
  fields: { isPublic: string; authorId: string; teamId: string },
): Record<string, unknown> | null {
  if (scope.unrestricted) return null;
  const should: Record<string, unknown>[] = [
    { term: { [fields.isPublic]: true } },
    { term: { [fields.authorId]: scope.userId } },
  ];
  if (scope.teamIds.length) {
    should.push({ terms: { [fields.teamId]: scope.teamIds } });
  }
  return { bool: { should, minimum_should_match: 1 } };
}

/** 相关性查询放 must，可见性放 filter，避免权限条件影响打分 */
export function wrapEsQuery(
  query: Record<string, unknown>,
  filter: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!filter) return query;
  return { bool: { must: [query], filter: [filter] } };
}

export function neo4jAccessParams(scope?: DocumentAccessScope) {
  return {
    unrestricted: !scope || scope.unrestricted,
    accessUserId: scope?.userId ?? '',
    accessTeamIds: scope?.teamIds ?? [],
  };
}

/** Cypher：文档节点是否对当前用户可见 */
export function neo4jDocumentAccessWhere(alias = 'd'): string {
  return (
    `($unrestricted OR ${alias}.authorId = $accessUserId ` +
    `OR ${alias}.isPublic = true OR ${alias}.teamId IN $accessTeamIds)`
  );
}
```

说明：

- `esVisibilityFilter` 不判断 `status`：ES `kh_document` 只收已发布文档，
  「未发布不进索引」由写链路保证；判断 status 反而会漏掉作者本人。
- `teamId IN $accessTeamIds` 在 Neo4j 里对 `null` 团队文档返回 false，
  符合「无团队 OR 条件不命中」的预期。
- `wrapEsQuery` 本版搜索接口直接用 `bool.must/filter` 组装，不强行使用；
  保留它是为了 v11 混合检索复用同一套过滤语义。

## 4. T3 文档读 ACL + 写归属

### 4.1 列表：SQL 层过滤

`findAll(query, user?: AuthUser)`：

```ts
async findAll(query: QueryDocumentDto, user?: AuthUser) {
  // ...分页与既有筛选不变
  if (user) {
    const scope = accessFromUser(user);
    if (!scope.unrestricted) {
      const readable = [
        'doc.authorId = :accessUserId',
        'doc.status = :accessPublished AND doc.isPublic = true',
      ];
      if (scope.teamIds.length) {
        readable.push(
          'doc.status = :accessPublished AND doc.teamId IN (:...accessTeamIds)',
        );
      }
      qb.andWhere(`(${readable.join(' OR ')})`, {
        accessUserId: scope.userId,
        accessPublished: DocumentStatus.Published,
        accessTeamIds: scope.teamIds,
      });
    }
  }
  // ...orderBy / skip / take / getManyAndCount
}
```

关键点：

1. 不要用 `if (query.teamId)` 过滤代替 ACL——用户传 `teamId` 只是筛选条件，
   仍必须先被 ACL 限定在可读集合内；
2. `IN (:...ids)` 传空数组在部分数据库方言会生成非法 SQL，
   所以只在 `scope.teamIds.length > 0` 时追加团队条件；
3. 返回结果不额外裁剪字段，过滤在 SQL 里完成，分页总数也才是正确的。

控制器：

```ts
@Get()
@RequirePermission(PermissionCode.documentList)
findAll(@Query() query: QueryDocumentDto, @CurrentUser() user: AuthUser) {
  return this.documentService.findAll(query, user);
}
```

### 4.2 详情：403 而不是 404

```ts
async findOne(id: string, user?: AuthUser) {
  const doc = await this.em.findOne(DocumentEntity, {
    where: { id, deleted: false },
  });
  if (!doc) {
    throw new NotFoundException(`Document with ID ${id} not found`);
  }
  if (user && !canReadDocument(doc, accessFromUser(user))) {
    throw new ForbiddenException('无权查看该文档');
  }
  // ...Mongo 正文
}
```

控制器：

```ts
@Get(':id')
@RequirePermission(PermissionCode.documentList)
findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  return this.documentService.findOne(id, user);
}
```

### 4.3 写归属：作者或管理员

`DocumentService` 增加私有方法：

```ts
private assertWritable(doc: DocumentEntity, actor: AuthUser): void {
  if (!canWriteDocument(doc, actor)) {
    throw new ForbiddenException('无权修改该文档');
  }
}
```

插入位置（查库之后、状态机之前）：

| 方法 | 插入位置 |
|------|----------|
| `update` | `oldStatus` 之前 |
| `publish` | `canPublishFrom` 之前 |
| `archive` | 状态校验之前 |
| `saveAsDraft` | 状态校验之前 |
| `remove` | 状态校验之前 |
| `directPublish` | **不加**：仅供 `publish` 与审核通过内部调用 |

`publish` / `archive` / `saveAsDraft` / `remove` 的签名改为 `actor: AuthUser` 必填，
并把 `doc.updateBy = actor.userId` 写进保存前。

`DocumentReviewService.submitForReview(documentId, actor?: AuthUser)`
也加同样的校验（actor 可选是为了审核通过内部复用）：

```ts
const doc = await this.findDocumentOrThrow(documentId);
if (actor && !canWriteDocument(doc, actor)) {
  throw new ForbiddenException('无权提交该文档审核');
}
// ...原状态校验
if (actor?.userId) doc.updateBy = actor.userId;
```

`publish` 的需审分支与控制器都传 actor：

```ts
const saved = await this.reviewService.submitForReview(id, actor);
```

> 审核员通过 `approveReview` 把别人的文档发布，这是**审核动作**不是编辑动作，
> 不经过 `assertWritable`；否则审核员永远无法通过他人的稿子。

### 4.4 控制器签名同步

```ts
@Put(':id/publish')
publish(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  return this.documentService.publish(id, user);
}

@Delete(':id')
remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  return this.documentService.remove(id, user);
}

@Post(':id/reviews/submit')
submitReview(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  return this.reviewService.submitForReview(id, user);
}
```

`archive` / `saveAsDraft` 同理。

### 4.5 T3 验收

```bash
# admin 建一篇私有文档，user 详情应 403、列表不可见
curl -s "$BASE/documents/<private>" -H "Authorization: Bearer $USER_TOKEN" -o /dev/null -w '%{http_code}\n'   # 403
curl -s "$BASE/documents" -H "Authorization: Bearer $USER_TOKEN" | jq '.items[].id'                          # 不含 private
# user 改别人的文档
curl -s -X PATCH "$BASE/documents/<admin-doc>" -H "Authorization: Bearer $USER_TOKEN" \
  -H 'Content-Type: application/json' -d '{"title":"hijack"}' -o /dev/null -w '%{http_code}\n'                # 403
# 作者改自己的草稿
curl -s -X PATCH "$BASE/documents/<own-draft>" -H "Authorization: Bearer $USER_TOKEN" \
  -H 'Content-Type: application/json' -d '{"title":"合法改名"}' -o /dev/null -w '%{http_code}\n'              # 200
```

## 5. T4 Search 模块 + ES 索引改造

### 5.1 消息只带 `documentId`

`src/mq/messages/pipeline.messages.ts`：

```ts
/** ES 搜索索引消息（只带 documentId，消费者从 Mongo 拉全文） */
export interface SearchIndexMessage {
  taskId: string;
  type: SearchIndexType;
  documentId: string;
}
```

`DocumentPipelinePublisher`：

```ts
async afterPublish(document: DocumentEntity): Promise<void> {
  await Promise.all([
    this.triggerRagReindex(document.id),
    this.triggerSearchIndex(document.id),
    this.triggerKgBuild(document.id),
  ]);
}

private async triggerSearchIndex(documentId: string): Promise<void> {
  const message: SearchIndexMessage = {
    taskId: randomUUID(),
    type: 'INDEX',
    documentId,
  };
  // publish...
}
```

删除 `buildSearchIndexData` 与 `toIsoDate`（Publisher 不再需要日期转换；
Orchestrator 需要，见 5.2）。

消费侧：

```ts
await this.orchestrator.handleSearchIndex(body.type, body.documentId);
```

### 5.2 消费侧回查全文

`PipelineOrchestrator.handleSearchIndex(type, documentId)`：

```ts
if (type === 'INDEX') {
  const docs = await this.loadDocumentsByIds([documentId]);
  const doc = docs[0];
  if (!doc) {
    this.logger.warn(`Search INDEX 文档不存在：documentId=${documentId}`);
    return;
  }
  await this.searchIndex.indexDocument(this.toSearchIndexDoc(doc));
  return;
}
```

`toSearchIndexDoc`（**必须带 teamId**，参考 v10 漏了它，导致 ACL 无法过滤）：

```ts
private toSearchIndexDoc(doc: PipelineDocument): Record<string, unknown> {
  return {
    id: doc.id,
    title: doc.title,
    summary: doc.summary ?? null,
    content: doc.content ?? '',
    categoryId: doc.categoryId ?? null,
    tags: doc.tags ?? null,
    status: doc.status,
    isPublic: doc.isPublic ?? false,
    viewCount: doc.viewCount,
    likeCount: doc.likeCount,
    commentCount: doc.commentCount,
    authorId: doc.authorId ?? null,
    teamId: doc.teamId ?? null,
    publishTime: this.toIsoDate(doc.publishTime),
    createdAt: this.toIsoDate(doc.createdAt),
    updatedAt: this.toIsoDate(doc.updatedAt),
  };
}

private toIsoDate(
  value: Date | string | null | undefined,
): string | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
```

> 为什么不再在消息里带正文：
> 1. 1000 字截断导致后半篇搜不到；
> 2. 消息体积随正文膨胀；
> 3. 快照与 PG/Mongo 可能在并发更新时不一致。
> 代价是消费侧多一次 PG + Mongo 查询，发布链路本来就可接受。

### 5.3 `SearchIndexService.searchDocuments`

方法签名：

```ts
async searchDocuments(params: {
  keyword: string;
  page?: number;
  pageSize?: number;
  categoryId?: string;
  authorId?: string;
  scope?: DocumentAccessScope;
}): Promise<{
  items: unknown[];
  total: number;
  page: number;
  pageSize: number;
}>
```

实现要点（可直接对照参考 v10 的 `searchDocuments`）：

```ts
const filters: Record<string, unknown>[] = [];
const vis = params.scope
  ? esVisibilityFilter(params.scope, ES_DOC_VISIBILITY_FIELDS)
  : null;
if (vis) filters.push(vis);
if (params.categoryId) filters.push({ term: { categoryId: params.categoryId } });
if (params.authorId) filters.push({ term: { authorId: params.authorId } });

const multiMatch = {
  multi_match: {
    query: params.keyword.trim(),
    fields: ['title^3', 'summary^2', 'content'],
    ...(this.ikEnabled ? { analyzer: 'ik_smart' } : {}),
  },
};

const query = {
  bool: {
    must: [multiMatch],
    ...(filters.length ? { filter: filters } : {}),
  },
};

const response = await this.es.search({
  index: ES_DOCUMENT_INDEX,
  from,
  size: pageSize,
  query,
  _source: { excludes: ['content'] },
  highlight: {
    fields: {
      title: { number_of_fragments: 0 },
      content: { fragment_size: 160, number_of_fragments: 3 },
      summary: { fragment_size: 120, number_of_fragments: 1 },
    },
  },
});
```

返回项：

```ts
{
  id, title, summary, categoryId, tags, authorId, status,
  publishTime, score: hit._score ?? 0,
  highlight: {
    title: highlight.title ?? [],
    summary: highlight.summary ?? [],
    content: highlight.content ?? [],
  },
}
```

ES 不可用 / 查询异常时返回空分页 `{ items: [], total: 0, page, pageSize }`，
不抛 500——搜索是读接口，基础设施故障时「搜不到」比「整个页面报错」更友好，
但日志必须是 `warn` 级别，便于定位。

### 5.4 IK 分词：镜像 + 代码回退

参考 v10 的 ES 镜像：

```dockerfile
# elasticsearch/Dockerfile
FROM elasticsearch:8.17.0
RUN elasticsearch-plugin install --batch \
    https://release.infinilabs.com/analysis-ik/stable/elasticsearch-analysis-ik-8.17.0.zip
```

`docker-compose.yml` 的 ES 服务：

```yaml
elasticsearch:
  build:
    context: ./elasticsearch
  # 删除 image: elasticsearch:8.17.0
```

重建容器（数据卷保留）：

```bash
docker compose up -d --build elasticsearch
docker exec knowledge_hub_elasticsearch \
  bin/elasticsearch-plugin list   # 应看到 analysis-ik
```

代码侧仍做插件检测，插件缺失时回退 standard analyzer：
不是所有学习环境都能在 Docker build 时访问外网，回退保证「搜索能用」，
只是中文分词退化为单字匹配。

```ts
private ikEnabled = false;

private async detectIk(): Promise<boolean> {
  try {
    const info = await this.es!.nodes.info({ metric: 'plugins' });
    return Object.values(info.nodes ?? {}).some((node) => {
      const plugins = (node as { plugins?: Array<{ name?: string }> })
        .plugins;
      return plugins?.some((p) => p.name?.includes('analysis-ik')) ?? false;
    });
  } catch {
    return false;
  }
}
```

`ensureIndex` 的分支：

```ts
private async ensureIndex(): Promise<void> {
  if (!this.es) return;

  this.ikEnabled = await this.detectIk();
  const exists = await this.es.indices.exists({ index: ES_DOCUMENT_INDEX });

  if (exists) {
    const mapping = await this.es.indices.getMapping({
      index: ES_DOCUMENT_INDEX,
    });
    const title = mapping[ES_DOCUMENT_INDEX]?.mappings?.properties?.title as
      | { analyzer?: string }
      | undefined;
    // 插件已装但索引还是旧 mapping → 删库重建（需重新发布文档）
    if (this.ikEnabled && title?.analyzer !== 'ik_max_word') {
      this.logger.warn(
        `索引 ${ES_DOCUMENT_INDEX} 未使用 IK，将删除重建（请重新发布文档）`,
      );
      await this.es.indices.delete({ index: ES_DOCUMENT_INDEX });
    } else {
      return;
    }
  }

  const textField = this.ikEnabled
    ? {
        type: 'text',
        analyzer: 'ik_max_word',
        search_analyzer: 'ik_smart',
      }
    : { type: 'text' };

  await this.es.indices.create({
    index: ES_DOCUMENT_INDEX,
    settings: {
      number_of_shards: 1,
      number_of_replicas: 0,
      refresh_interval: '5s',
    },
    mappings: {
      properties: {
        id: { type: 'keyword' },
        title: textField,
        summary: textField,
        content: textField,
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
}
```

> 注意 `ensureIndex` 只在启动时跑一次；如果删了索引，后续发布文档会自动
> 重新写入，但**没重新发布的文档会从搜索里消失**。E2E 阶段需要重新发布
> 测试文档，生产迁移必须安排全量重建（v11 的混合检索会再做一次整库重建）。

### 5.5 Search 模块

`src/search/dto/search.dto.ts`（与参考 v10 一致）：

```ts
export class SearchDocumentsDto {
  @IsString() @IsNotEmpty() keyword: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50)
  pageSize?: number = 10;
  @IsOptional() @IsString() categoryId?: string;
  @IsOptional() @IsString() authorId?: string;
}
```

`src/search/search.controller.ts`：

```ts
@Controller('search')
export class SearchController {
  constructor(private readonly searchIndex: SearchIndexService) {}

  @Post()
  @RequirePermission(PermissionCode.search)
  search(@Body() dto: SearchDocumentsDto, @CurrentUser() user: AuthUser) {
    return this.searchIndex.searchDocuments({
      keyword: dto.keyword,
      page: dto.page,
      pageSize: dto.pageSize,
      categoryId: dto.categoryId,
      authorId: dto.authorId,
      scope: accessFromUser(user),
    });
  }
}
```

`search.module.ts`：

```ts
@Module({
  imports: [PipelineModule],
  controllers: [SearchController],
})
export class SearchModule {}
```

`app.module.ts` 的 imports 加 `SearchModule`。

### 5.6 T4 验收

```bash
# 发布一篇标题含「灰度发布」的公开文档，等消费者处理
curl -s -X POST "$BASE/search" -H "Authorization: Bearer $USER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"keyword":"灰度发布","page":1,"pageSize":10}' | jq '.total, .items[0].highlight'
# 私有文档的关键词：user 不应命中；admin 应命中
```

## 6. T5 Graph 读接口 + 可见性传播

### 6.1 `GraphBuildService` 读方法（带 ACL）

先导入：

```ts
import {
  neo4jAccessParams,
  neo4jDocumentAccessWhere,
  type DocumentAccessScope,
} from '../document/document-access.js';
```

`listNodes(type?, limit = 200, scope?)`：

```cypher
MATCH (e:KnowledgeEntity)
WHERE ($type IS NULL OR $type = '' OR e.type = $type)
  AND (
    $unrestricted OR EXISTS {
      MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
      WHERE (d.authorId = $accessUserId
          OR d.isPublic = true
          OR d.teamId IN $accessTeamIds)
    }
  )
RETURN DISTINCT e.name AS id, e.name AS name, e.type AS type,
       e.description AS description
LIMIT $limit
```

用 helper 拼接：

```ts
`WHERE ${neo4jDocumentAccessWhere('d')}`
```

语义：实体只要被**任意一篇当前用户可见的文档**提到，就可见。

`listEdges(limit = 500, scope?)`：

```cypher
MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
WHERE $unrestricted OR (
  EXISTS {
    MATCH (d1:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(a)
    WHERE <d1 可见>
  }
  AND EXISTS {
    MATCH (d2:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(b)
    WHERE <d2 可见>
  }
)
RETURN a.name AS source, b.name AS target,
       r.relation AS relation, r.weight AS weight
LIMIT $limit
```

语义：边的**两端**都必须可见；只对一端可见的实体关系不返回，
避免从边推断出隐藏实体的名字。

`searchGraph(keyword, limit = 50, scope?)`：关键词匹配所有节点属性
（name / title / heading / description / summary / content），
再加节点级 ACL：

```cypher
AND (
  $unrestricted
  OR (n:KnowledgeDocument AND <n 可见>)
  OR (n:DocumentChunk AND EXISTS {
    MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(n) WHERE <d 可见>
  })
  OR (n:KnowledgeEntity AND EXISTS {
    MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(n)
    WHERE <d 可见>
  })
)
```

其它细节：

```ts
const cap = Math.min(Math.max(limit, 1), 200);   // searchGraph
// listNodes 上限 500；listEdges 上限 1000
neo4j.int(cap)                                   // LIMIT 必须是 Neo4j Integer
this.toNumber(record.get('weight'), 0.5)         // weight 可能是 Neo4j Integer
```

`toNumber`：

```ts
private toNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (neo4j.isInt(value)) return value.toNumber();
  return fallback;
}
```

### 6.2 Graph 模块

`src/graph/dto/graph-query.dto.ts` 与参考 v10 一致
（`GraphQueryDto` / `GraphSearchDto`，`limit` 1–1000 / 1–200）。

`src/graph/graph.controller.ts`：

```ts
@Controller('graph')
@RequirePermission(PermissionCode.search)   // 类级：三个只读接口都要搜索权限
export class GraphController {
  constructor(private readonly graph: GraphBuildService) {}

  @Get('search')
  search(@Query() query: GraphSearchDto, @CurrentUser() user: AuthUser) {
    return this.graph.searchGraph(
      query.keyword,
      query.limit ?? 50,
      accessFromUser(user),
    );
  }

  @Get('nodes')
  listNodes(@Query() query: GraphQueryDto, @CurrentUser() user: AuthUser) {
    return this.graph.listNodes(
      query.type,
      query.limit ?? 200,
      accessFromUser(user),
    );
  }

  @Get('edges')
  listEdges(@Query() query: GraphQueryDto, @CurrentUser() user: AuthUser) {
    return this.graph.listEdges(query.limit ?? 500, accessFromUser(user));
  }
}
```

`graph.module.ts` imports `PipelineModule`；`app.module.ts` 注册 `GraphModule`。

> `/graph/overview` 不在本版。参考实现是 v12 才加，且带了大量统计聚合；
> v10 的验收点是「读接口 + ACL」，不要提前把 v12 的复杂度搬进来。

### 6.3 三套索引的 `updateVisibility`

**SearchIndexService**：

```ts
async updateVisibility(
  documentId: string,
  vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
): Promise<void> {
  if (!this.es) return;
  try {
    await this.es.update({
      index: ES_DOCUMENT_INDEX,
      id: documentId,
      doc: {
        isPublic: vis.isPublic,
        teamId: vis.teamId,
        authorId: vis.authorId,
      },
      refresh: true,
    });
  } catch (error) {
    // 文档可能尚未进入索引（草稿/未发布）→ 打 warn，不抛
    this.logger.warn(
      `搜索索引可见性更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
    );
  }
}
```

404（文档不在索引里）不是错误：`PATCH` 可能发生在发布前，下一次发布会重建。

**VectorIndexService**：

1. `onModuleInit` 在 `createIndexIfNotExists()` 后加
   `await this.ensureVisibilityMapping();`
2. `indexChunks` 的文档体加：

```ts
is_public: chunk.isPublic ?? false,
```

3. `createIndexIfNotExists` 的 mapping 加：

```ts
is_public: { type: 'boolean' },
```

4. 已有索引补 mapping：

```ts
private async ensureVisibilityMapping(): Promise<void> {
  if (!this.es) return;
  try {
    await this.es.indices.putMapping({
      index: this.index,
      properties: { is_public: { type: 'boolean' } },
    });
  } catch (error) {
    this.logger.warn(
      `kh_chunk 可见性 mapping 更新失败：${this.errorMessage(error)}`,
    );
  }
}
```

5. `updateVisibility`：

```ts
async updateVisibility(
  documentId: string,
  vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
): Promise<void> {
  if (!this.es) return;
  try {
    const result = await this.es.updateByQuery({
      index: this.index,
      refresh: true,
      query: { term: { document_id: documentId } },
      script: {
        source:
          'ctx._source.is_public = params.is_public; ' +
          'ctx._source.team_id = params.team_id; ' +
          'ctx._source.author_id = params.author_id;',
        params: {
          is_public: vis.isPublic,
          team_id: vis.teamId,
          author_id: vis.authorId,
        },
      },
    });
    this.logger.log(
      `向量块可见性已更新：documentId=${documentId}, updated=${result.updated ?? 0}`,
    );
  } catch (error) {
    this.logger.warn(
      `向量块可见性更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
    );
  }
}
```

> `author_id/team_id` 已经是 keyword mapping；`is_public` 是新增字段，
> 旧索引必须 `putMapping`，否则动态 mapping 会把布尔值猜成 boolean 也可能
> 猜错；显式声明避免解释。

**GraphBuildService.updateVisibility**：

```ts
async updateVisibility(
  documentId: string,
  vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
): Promise<void> {
  if (!this.driver) {
    this.logger.warn(`跳过图谱可见性更新（Neo4j 不可用）：documentId=${documentId}`);
    return;
  }
  const session = this.driver.session();
  try {
    await session.run(
      `
      MATCH (d:KnowledgeDocument {id: $id})
      SET d.isPublic = $isPublic, d.teamId = $teamId, d.authorId = $authorId,
          d.updatedAt = $now
      `,
      {
        id: documentId,
        isPublic: vis.isPublic,
        teamId: vis.teamId,
        authorId: vis.authorId,
        now: new Date().toISOString(),
      },
    );
  } catch (error) {
    this.logger.warn(`图谱可见性更新失败：documentId=${documentId}, ${message}`);
  } finally {
    await session.close();
  }
}
```

### 6.4 `PipelineOrchestrator.updateVisibility`

```ts
/**
 * 已发布文档改公开/所属团队：只同步三套索引上的可见性字段，
 * 不重跑 embedding / 抽实体。
 */
async updateVisibility(doc: DocumentEntity): Promise<void> {
  const vis = {
    isPublic: doc.isPublic ?? false,
    teamId: doc.teamId ?? null,
    authorId: doc.authorId ?? null,
  };
  this.logger.log(
    `同步可见性：documentId=${doc.id}, isPublic=${vis.isPublic}, teamId=${vis.teamId ?? '-'}`,
  );
  await Promise.all([
    this.searchIndex.updateVisibility(doc.id, vis),
    this.vectorIndex.updateVisibility(doc.id, vis),
    this.graphBuild.updateVisibility(doc.id, vis),
  ]);
}
```

`Promise.all` 里三个方法都在内部 catch，不会因为一个索引故障中断另外两个。

### 6.5 `DocumentService.update` 接入

1. 查库后、修改前记录旧值：

```ts
const oldIsPublic = doc.isPublic;
const oldTeamId = doc.teamId ?? null;
```

2. 保存后算变化：

```ts
const visibilityChanged =
  saved.isPublic !== oldIsPublic || (saved.teamId ?? null) !== oldTeamId;
```

3. `syncPipelineAfterUpdate` 增加 `visibilityChanged` 形参，
   在「仍为 Published」分支里同步：

```ts
private async syncPipelineAfterUpdate(
  doc: DocumentEntity,
  oldStatus: DocumentStatus,
  newStatus: DocumentStatus,
  contentChanged: boolean,
  visibilityChanged: boolean,
): Promise<void> {
  const wasPublished = oldStatus === DocumentStatus.Published;
  const isPublished = newStatus === DocumentStatus.Published;

  if (wasPublished && !isPublished) {
    await this.safeUnpublish(doc.id);
    return;
  }

  if (isPublished && contentChanged && !this.reviewService.isRequireApproval()) {
    await this.safePublish(doc);
    return;
  }

  if (isPublished && visibilityChanged) {
    try {
      await this.pipeline.updateVisibility(doc);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `可见性同步失败（不影响文档保存）：documentId=${doc.id}, ${message}`,
      );
    }
  }
}
```

4. `DocumentService` 构造器注入 `PipelineOrchestrator`：

```ts
private readonly pipeline: PipelineOrchestrator,
```

`DocumentModule` 的 `imports` 加 `PipelineModule`（MqModule 已 import 过，
Nest 会复用同一个模块实例；PipelineModule 不依赖 DocumentModule，无循环）。

> 为什么放在 `syncPipelineAfterUpdate` 而不是 publish：
> 本版约定「发布时全量重建索引」，可见性字段随 `toPipelineDoc` 一起写入；
> 只有**已发布文档在 PATCH 时改可见性**才需要走增量更新。
> 需审核模式下已发布文档改稿不重建索引，但可见性必须立刻同步，
> 否则搜索会继续按旧 `isPublic` 放行——这是 ACL 的实时性要求。

### 6.6 T5 验收

```bash
# 图节点：user 看到的实体集合 ⊆ admin 的集合
curl -s "$BASE/graph/nodes?limit=500" -H "Authorization: Bearer $USER_TOKEN" | jq 'length'
curl -s "$BASE/graph/nodes?limit=500" -H "Authorization: Bearer $ADMIN_TOKEN" | jq 'length'
# 私有文档中的实体名：user 搜不到，admin 搜得到
curl -s "$BASE/graph/search?keyword=<私有实体>" -H "Authorization: Bearer $USER_TOKEN" | jq 'length'
# 改公开/团队后，不必重新发布即可生效
curl -s -X PATCH "$BASE/documents/<private-doc>" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' -d '{"isPublic":true}'
curl -s "$BASE/graph/search?keyword=<私有实体>" -H "Authorization: Bearer $USER_TOKEN" | jq 'length'
```

## 7. T6 单元测试

新增 / 修改：

| 文件 | 覆盖点 |
|------|--------|
| `src/document/document-access.spec.ts`（新增） | canRead 矩阵：admin/reviewer 无限制、作者、公开已发布、团队已发布、他人私有、他人草稿、`teamId=null`；canWrite：admin / 作者 / 他人；ES filter：unrestricted→null、团队为空只有两条 should、命中团队三条；Neo4j where 字符串与参数 |
| `src/document/document.service.spec.ts` | `findAll` 中 4 种 qb.andWhere 组合（无限制不加、无团队、有团队）；`findOne` 403；`update/publish/archive/saveAsDraft/remove` 非作者 403；构造器新增 pipeline mock；可见性变化调用 `pipeline.updateVisibility`、正文变化调用 `safePublish` |
| `src/document/document-review.service.spec.ts` | `submitForReview` 传 actor 时非作者 403；不传 actor 保持原行为 |
| `src/user/user.service.spec.ts` | `toAuthUser` 带 teamIds；`buildAuthUser` 并行查团队；TeamService mock |
| `src/team/team.service.spec.ts` | `listAccessibleTeamIds`：成员 ∪ 负责人、去重、软删过滤、空结果 |
| `src/pipeline/search-index.service.spec.ts`（新增） | `searchDocuments` 的 bool 组装（must/filter/高亮/分页）；scope 过滤；ES 不可用空结果；`updateVisibility` 404 只 warn |
| `src/pipeline/pipeline.orchestrator.search.spec.ts` | INDEX 回查文档并写全文；文档不存在不写；DELETE；`toSearchIndexDoc` 带 teamId |
| `src/mq/document-pipeline.publisher.spec.ts` | Search 消息不再带 document；afterPublish 只传 document |
| `src/pipeline/graph-build.service.spec.ts`（新增，可选） | Neo4j 不可用返回 []；limit 截断；scope 参数透传（driver mock 较繁琐时可只测纯函数 helper） |

单测原则：ACL 判定优先测 `document-access.ts` 纯函数，不把所有矩阵都塞进
Service 测试；Service 测「有没有调用判定 / 有没有把参数交给下游」。

## 8. T7 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

预期：

- build 通过（新增相对导入全部带 `.js`）；
- lint 不新增告警（v8 基线剩下的 5 条 `document.service` 既有告警可以保留，
  但本版动过该文件，能顺手消掉更好）；
- 单测全绿：v9 基线 183 条 + v10 新增。

## 9. T8 端到端验收

### 9.1 环境

```bash
docker compose up -d postgres mongo rabbitmq elasticsearch neo4j
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  < init-scripts/postgresql/init.sql
PORT=3100 pnpm start
```

如果 T4 重建了 ES 镜像，确认插件：

```bash
docker exec knowledge_hub_elasticsearch bin/elasticsearch-plugin list
```

准备账号：

```text
admin    / 123456  → ADMIN 角色，unrestricted
reviewer / 123456  → REVIEWER 角色，unrestricted（v9 种子只有 list+review，
                      v10 追加 search）
user     / 123456  → USER 角色，teamIds=[8000000000000000002]
outsider / 123456  → 通过 POST /users 由 admin 创建并分配 USER 角色，
                      teamIds=[]
```

登录：

```bash
BASE=http://localhost:3100
ADMIN_TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"123456"}' | jq -r .accessToken)
# reviewer / user / outsider 同理
```

### 9.2 登录态与权限矩阵

| 账号 | permissions 数量 | teamIds |
|------|------------------|---------|
| admin | 19（v9 的 18 + search） | 两个团队（负责人） |
| reviewer | 3（list / review / search） | [] |
| user | 8（v9 的 6 + edit + delete） | `[8000000000000000002]` |
| outsider | 8 | [] |

断言：

1. 四个账号 `/auth/me` 的 `teamIds` 与上表一致；
2. `GET /auth/me` 的 permissions 与登录响应一致；
3. reviewer 没有 `team` 成员记录，但作为负责人？—— reviewer 不是负责人，
   teamIds 应为空；admin 是两个团队的 leader，teamIds 应含两个团队。

### 9.3 文档 ACL 矩阵

准备文档（admin / user 各建几篇，直接 `POST /documents`，`status:1` 免审发布）：

| 文档 | 作者 | status | isPublic | teamId | 用途 |
|------|------|--------|----------|--------|------|
| A-public | admin | 1 | true | null | 所有人可见 |
| B-team | admin | 1 | false | 8000000000000000002 | user 可见，outsider 不可见 |
| C-private | admin | 1 | false | null | 只有 admin/reviewer |
| D-own-draft | user | 0 | false | null | 只有 user 本人 |
| E-other-team | admin | 1 | false | 8000000000000000001 | user 不在技术中心，不可见 |

断言（`GET /documents` 与 `GET /documents/:id` 各跑一遍）：

| 账号 | 列表可见 | 详情 200 | 详情 403 |
|------|----------|----------|----------|
| admin | A B C E（D 是别人的草稿，admin 也可读） | 全部 | — |
| reviewer | 全部（审核需要） | 全部 | — |
| user | A B D | A B D | C E |
| outsider | A | A | B C D E |

写入矩阵：

1. user `PATCH /documents/A-public` → 403（不是作者）；
2. user `PATCH /documents/D-own-draft` → 200；
3. user `DELETE /documents/C-private` → 403；
4. user `POST /documents/B-team/reviews/submit` → 403（不是作者）；
5. admin `PATCH /documents/D-own-draft` → 200（管理员可改任意）；
6. reviewer `PATCH /documents/A-public` → 403（审核员不是作者，不能编辑）；
7. reviewer `POST /documents/reviews/tasks/:id/approve` → 200（审核动作不受写归属限制）。

### 9.4 搜索 ACL

等 MQ 消费完成（日志出现 `搜索索引已写入 ES`），或轮询 ES：

```bash
curl -s "http://localhost:9200/kh_document/_count" | jq .count
```

1. `POST /search {"keyword":"<A 独有关键词>"}`：
   - admin、reviewer、user、outsider 都命中 A；
2. 搜 B 的独有关键词：
   - admin / reviewer / user 命中；outsider `total=0`；
3. 搜 C 的独有关键词：
   - admin / reviewer 命中；user / outsider `total=0`；
4. 搜 E 的独有关键词：
   - admin / reviewer 命中；user / outsider `total=0`；
5. `authorId` 过滤与 ACL 叠加：outsider 传 `authorId=<admin>` 搜 B →
   `total=0`（方向过滤不能突破 ACL）；
6. 响应 `items` 不含 `content` 字段，但 `highlight.title/content` 有命中片段；
7. `pageSize=100` → 校验拦截（400，Max=50）；
8. 未登录 `POST /search` → 401；outsider 的 token 已含 `search` 权限 → 200。

### 9.5 图谱 ACL

用 mock 抽取（默认 `KG_EXTRACTION_PROVIDER=mock`）给文档正文埋标记：

```text
A-public  → [[E:公开实体|技术]] [[E:共用实体|技术]]
B-team    → [[E:团队实体|技术]] [[E:共用实体|技术]]
C-private → [[E:私有实体|技术]]
E-other   → [[E:技术中心实体|技术]]
```

重新发布后等 KG 消费完成，然后：

1. `GET /graph/nodes?limit=500`：
   - admin / reviewer 看到 5 个实体；
   - user 看到 公开实体 / 团队实体 / 共用实体（B 可见）；
   - outsider 只看到 公开实体 / 共用实体；
2. `GET /graph/search?keyword=私有实体`：
   - admin / reviewer 命中；user / outsider 0 条；
3. `GET /graph/edges`：
   - user 只看到两端都可见的边；不出现「私有实体 → 共用实体」；
4. 未登录 → 401；`limit=0` → 400。

### 9.6 可见性变更实时生效

以 C-private（含 `[[E:私有实体]]`，已发布、私有、无团队）为例：

1. admin `PATCH /documents/C-private {"isPublic":true}`；
2. **不重新发布**，等待 1–2 秒（ES refresh=true；Neo4j SET 同步执行）；
3. user `GET /documents/C-private` → 200；
4. user `POST /search` 搜 C 关键词 → total ≥ 1；
5. user `GET /graph/search?keyword=私有实体` → ≥1；
6. admin 再把 `isPublic` 改回 false：
   - user 详情 → 403；搜索 → 0；图谱 → 0；
7. 改团队：`{"isPublic":false,"teamId":"8000000000000000002"}` →
   user 可见；outsider 不可见；
8. 需审核模式回归（`REQUIRE_APPROVAL=true` 重启）：
   已发布文档改 `isPublic` 仍应立即生效（走 `visibilityChanged` 分支，
   不走重新发布分支）。

### 9.7 权限与回归

1. 无 `document:delete` 权限的角色（reviewer）`DELETE /documents/:id` → 403；
2. 清空 USER 角色的 `document:edit` 绑定后，用**旧 user token**
   `PATCH` 自己文档 → 403（权限每请求重算，不需重新登录）；
   恢复种子绑定后再请求 → 200；
3. v7–v9 回归：登录、注册、审核流、团队、权限 CRUD 全量再跑一遍；
4. 清理测试文档 / 用户 / 团队关系 / 索引，DB 回到种子基线：
   3 用户、3 角色、8 条角色绑定（v9 的 8 + v10 的 3 = 11 条？见下方说明）、
   17 权限、2 团队、3 成员。

> 种子绑定数量：v9 结束时是 8 条；v10 追加 3 条 → 11 条。
> 如果 E2E 里改过绑定，务必按 `init.sql` 恢复，不要留下半套数据。

### 9.8 E2E 断言统计

把上述用例整理成脚本（推荐 Node ESM，避免 Windows 上 jq 不可用），
至少覆盖：

```text
登录 / 权限矩阵               4
文档列表 + 详情 ACL          4 × 5 = 20
写归属（PATCH/DELETE/submit） 7
搜索 ACL                     8
图谱 ACL                     6
可见性实时生效               8
权限实时生效 / 无权限        3
v7–v9 回归                   10+
```

目标 ≥ 60 项断言全通过；记录实际数量到 PROGRESS。

## 10. 推荐实现顺序

```text
T1 权限码 + 种子 + 控制器注解 + DTO 去身份字段
   → build 通过，旧接口行为不变（除 403 矩阵尚未生效）
T2 teamIds + listAccessibleTeamIds + document-access.ts
   → 登录 /auth/me 能拿到 teamIds；纯函数可先写单测
T3 findAll / findOne ACL + assertWritable + actor 贯通
   → 文档读 / 写矩阵通过
T4 Search（消息 → 全文回查 → searchDocuments → controller → IK/回退）
   → 搜索接口 + ACL 通过
T5 Graph 读接口 + 三套 updateVisibility + DocumentService 接入
   → 图谱 ACL + 可见性实时生效
T6 单测补齐（先纯函数，后 Service）
T7 build / lint / test 全绿
T8 E2E 全矩阵 + 清理 + PROGRESS + 画布
```

每个任务结束后先 `pnpm build` 再继续；T3 的签名变更会波及单测，
留到 T6 一次性修，但 build 必须当下通过（vitest 不在 build 范围）。

## 11. 验收清单

- [ ] `PermissionCode` 六个常量与种子 `permission_code` 完全一致；
- [ ] admin 自动权限含 `search`，`/auth/me` 数量 19；
- [ ] USER 多出 `document:edit` / `document:delete`，REVIEWER 多出 `search`；
- [ ] 所有文档接口都有 `@RequirePermission`，审核接口仍保留 `@Roles`；
- [ ] DTO 不再接受 `authorId` / `createBy` / `updateBy`；
- [ ] `AuthUser.teamIds` 来自成员 ∪ 负责人，去重且过滤软删团队；
- [ ] `findAll` 的 ACL 在 SQL 层完成，分页 total 正确；
- [ ] `findOne` 不可读返回 403、不存在返回 404；
- [ ] 写接口非作者（非 admin）403；审核通过不受写归属限制；
- [ ] Search 消息只有 `documentId`，索引正文不再截断；
- [ ] `searchDocuments` 的权限过滤在 `filter`，高亮 / `_source` 正确；
- [ ] ES 有 IK 时 `ik_max_word/ik_smart`，无插件时自动回退；
- [ ] 图谱节点 / 边 / 搜索都按同一套可见性规则过滤；
- [ ] 已发布文档改 `isPublic/teamId` 后，列表、详情、搜索、图谱立即一致；
- [ ] 单测 / build / lint 全绿；
- [ ] E2E ≥ 60 项断言通过，回归 v7–v9 无破坏；
- [ ] 测试数据清理，DB 回到种子基线。

## 12. 已知限制与 v11 交接

1. **ES 索引迁移不自动重建全量文档**：IK 切换会删索引，旧文档只有重新发布
   才会回来。v11 做混合检索时应提供「全量重建」入口（参考后端
   `reindexAll` / `BUILD_ALL` 思路）。
2. **写归属只覆盖文档**：评论 / 附件 / 版本等资源还没有 owner 校验，
   随 v21 功能一起补；v15「全链路 ACL」会统一检索 / 对话 / Agent 工具调用
   的权限上下文。
3. **列表 ACL 与详情 ACL 共用规则，但分页筛选仍可被用于探测总量**：
   例如按 `teamId` 筛选得到 0 条，能推断该团队没有可读文档——这是
   功能筛选的正常反馈，不属于越权；不要额外返回「无权查看该团队」。
4. **搜索和图谱的 ACL 依赖索引字段新鲜度**：可见性同步是异步的（ES refresh、
   Neo4j 同步）；极端并发下存在毫秒级窗口。v11 若引入缓存 / 向量检索，
   需沿用 `updateVisibility` 的同一套字段。
5. **reviewer 读全量是产品选择**：审核员必须能看所有待审 / 历史文档；
   如果未来引入「受限审核员」，应把 `unrestricted` 从角色判断改成
   权限码 / 团队范围判断，而不是在查询里临时加条件。
6. **`/graph/overview` 未实现**：前端力导向图的全景接口留给 v12；
   本版只保证 `nodes / edges / search` 三个基础读接口的 ACL 正确。
