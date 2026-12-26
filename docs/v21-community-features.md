# v21 · 分类 / 评论 / 点赞 / 收藏 / 分享 / 版本 / 通知

> 目标：v20 已经把文档解析、检索、Agent 与评测链路打通，但学习版仍然只有
> 「创建 / 编辑 / 发布 / 审核 / 删除」这一条主流程，文档中心还缺少面向用户的
> 内容组织与互动能力：
>
> 1. 没有分类树：文档 `categoryId` 是裸字段，既不校验是否存在，也不返回分类名，
>    前端无法做分类筛选、树形管理；
> 2. 没有互动：没有点赞 / 收藏 / 评论，`likeCount / favouriteCount / commentCount`
>    永远停在 0；
> 3. 没有分享：已发布文档无法生成带密码 / 过期时间的公开分享链接；
> 4. 没有版本历史：编辑正文直接覆盖 Mongo，无法回看或回滚历史版本；
> 5. 没有站内通知：点赞 / 评论 / 管理员广播无法触达作者；
> 6. 列表缺少「我的文档」筛选；MinerU 等解析产出的 NUL 字节也可能导致
>    PostgreSQL 文本写入失败。
>
> 本版一次性补齐这 7 块能力：分类树 CRUD、评论（顶层 + 一层回复 + 软删）、
> 点赞 / 收藏 toggle 与计数、公开分享链接（token + bcrypt 密码 + 过期 / 关闭）、
> 正文版本历史与回滚、站内通知（like / comment / system + 广播）、
> `GET /documents?mine=true` + 列表 / 详情 `categoryName` + `stripNullBytes`。
>
> 参考提交是后端 `3dac138 v21`（父提交 `b4dc6b2 v20`），28 个文件、
> `+1629 / -23`，不新增依赖（`bcryptjs` 已在 `package.json`）。
> 学习版遵循自己的模块边界与 ESM `.js` 导入后缀，行为契约与参考实现对齐；
> 少量必要适配在 §0.3 / §2.3 明确写出来。

## 0. 先理解：v20 之后还缺什么

### 0.1 七个缺口

```text
1. 分类管理缺失：
   - kh_document.category_id 只是 BIGINT，没有 kh_category 表；
   - 创建 / 编辑可以随便传不存在的 categoryId；
   - 列表 / 详情只返回 categoryId，不返回 categoryName；
   - 没有按分类维护文档的树形管理接口。

2. 互动缺失：
   - kh_document 已有 like_count / comment_count / favourite_count，
     但没有点赞 / 收藏关系表、没有评论表、没有 toggle 接口；
   - 详情不返回当前用户「是否已赞 / 是否已收藏」；
   - 没有「我的收藏」列表。

3. 分享缺失：
   - 已发布文档无法生成站外可访问的链接；
   - 没有分享码、密码、有效期、关闭分享的概念；
   - 没有无需登录的公开预览 / 访问接口。

4. 版本历史缺失：
   - 编辑正文直接 updateOne + $inc version，旧正文被覆盖；
   - 无法列出历史版本、查看某一版、回滚到某一版；
   - 第一次编辑前没有「旧稿快照」，历史会丢 v1。

5. 通知缺失：
   - 点赞 / 评论作者收不到站内提醒；
   - 没有通知列表、未读数、已读、全部已读；
   - 管理员不能发系统广播。

6. 文档列表 / 详情缺口：
   - 没有 mine 参数，普通用户无法一键筛「我创建的（含草稿）」；
   - 返回项没有 categoryName。

7. 文本与权限缺口：
   - 解析结果里的 NUL（\u0000）没有统一清理，PostgreSQL UTF-8 拒绝 0x00；
   - PermissionCode 常量没有 document:category / document:category:query /
     document:version，权限种子也没有这三行。
```

### 0.2 本版方案总览

```text
数据库（init.sql 追加）
  kh_category            分类树（parent_id=0 为根；种子 3 个）
  kh_comment             评论 / 一层回复（parent_id 可空；软删）
  kh_document_like       点赞关系（document_id + user_id 唯一）
  kh_document_favorite   收藏关系（document_id + user_id 唯一）
  kh_document_share      分享链接（token 唯一、bcrypt、过期、revoked）
  kh_document_version    正文版本快照（document_id + version 唯一）
  kh_notification        站内通知（like / comment / system）
  权限种子：document:category / document:category:query / document:version

分类
  GET    /categories/tree                 document:list 或 document:category:query
  POST   /categories                      document:category
  PUT    /categories/:id                  document:category
  DELETE /categories/:id                  document:category

互动（DocumentSocialService）
  POST   /documents/:id/likes             document:list -> { liked, likeCount }
  POST   /documents/:id/favorites         document:list -> { favorited, favouriteCount }
  GET    /favorites?page&pageSize         document:list -> { items, total, page, pageSize }
  GET    /documents/:id/comments          document:list -> Comment[]
  POST   /documents/:id/comments          document:list -> { comment, commentCount }
  DELETE /documents/:id/comments/:cid     document:list -> { commentCount }
  GET    /documents/:id                   document:list -> 详情 + { liked, favorited }

分享（DocumentShareService）
  POST   /documents/:id/shares            document:list -> 创建分享（仅已发布）
  GET    /documents/:id/shares            document:list -> 作者 / 管理员查看有效分享
  DELETE /documents/:id/shares/:shareId   document:list -> 关闭分享
  GET    /shares/:code                    @Public 预览（不含正文 / 密码哈希）
  POST   /shares/:code/access             @Public 校验密码后返回正文

版本（DocumentVersionService）
  创建文档              -> 记录 v1
  PATCH 正文变更        -> previous（没有历史时补记）+ next 新版本
  GET    /documents/:id/versions              document:list 或 document:version
  POST   /documents/:id/versions/:vid/restore document:edit 或 document:version
         -> 读取版本快照后调用 DocumentService.update（再生成一个新版本）

通知（NotificationModule）
  GET    /notifications                  JWT
  GET    /notifications/unread-count     JWT
  POST   /notifications/:id/read         JWT（只能读自己的）
  POST   /notifications/read-all         JWT
  POST   /notifications/broadcast        JWT + ROLE_ADMIN

文档集成
  DocumentService.create  -> 校验 categoryId、记录 v1
  DocumentService.update  -> 正文 stripNullBytes、写版本、校验 categoryId
  DocumentService.findAll -> mine 优先于 authorId；items 附 categoryName
  DocumentService.findOne -> 附 categoryName；Controller 合并 liked / favorited
```

### 0.3 关键契约与边界

1. **表结构 / 种子 / 权限（`init-scripts/postgresql/init.sql`）**：
   - 追加 7 张表，字段、类型、默认值、唯一约束与索引对齐参考 SQL：
     - `kh_category(id, name VARCHAR100, parent_id BIGINT DEFAULT 0,
       sort INT DEFAULT 0, description VARCHAR500, created_at,
       updated_at, deleted)` + `idx_kh_category_parent`；
     - `kh_comment(id, document_id, user_id, user_name VARCHAR50,
       content VARCHAR2000, parent_id BIGINT NULL, created_at, deleted)`
       + `idx_kh_comment_document`；
     - `kh_document_like(id, document_id, user_id, created_at,
       UNIQUE(document_id,user_id))`；
     - `kh_document_favorite(id, document_id, user_id, created_at,
       UNIQUE(document_id,user_id))` + `idx_kh_document_favorite_user`；
     - `kh_document_share(id, document_id, token VARCHAR64 UNIQUE,
       created_by, expire_at TIMESTAMP NULL, revoked BOOLEAN DEFAULT false,
       created_at, require_password BOOLEAN DEFAULT false,
       password_hash VARCHAR255 NULL)` + `idx_kh_document_share_document`；
     - `kh_document_version(id, document_id, version INT, title VARCHAR,
       content TEXT, summary VARCHAR NULL, created_by BIGINT NULL,
       created_at, UNIQUE(document_id,version))`
       + `idx_kh_document_version_document(document_id, version DESC)`；
     - `kh_notification(id, user_id, type VARCHAR20, title VARCHAR100,
       content VARCHAR2000 NULL, document_id BIGINT NULL, sender_id BIGINT NULL,
       sender_name VARCHAR50 NULL, is_read BOOLEAN DEFAULT false, created_at)`
       + `idx_kh_notification_user(user_id, created_at DESC)`
       + 部分索引 `idx_kh_notification_unread(user_id) WHERE is_read=false`；
   - 种子分类 3 条（`7000000000000000001/2/3`：制度规范 sort1、技术文档 sort2、
     操作手册 sort3），`ON CONFLICT (id) DO NOTHING`；
   - 新增 3 个权限（父级均为文档中心 `4000000000000000002`，type=2）：
     - `4000000000000000016` 分类管理 `document:category` sort 6；
     - `4000000000000000019` 分类查询 `document:category:query` sort 7；
     - `4000000000000000017` 文档版本 `document:version` sort 8；
   - **学习版适配**：学习版 `kh_permission.permission_code` 是「未删除唯一」的
     部分索引（`WHERE deleted = false`），`ON CONFLICT (permission_code)` 无法推断
     该部分索引；新增权限行改为 `ON CONFLICT DO NOTHING`，同样保证幂等；
   - 已有 PG 数据卷不会自动重跑 `init.sql`，E2E 前需手工执行新增 DDL / 种子，
     并验证表、索引、约束、权限行数（17 → 20）与分类种子（3）。

2. **权限常量（`src/common/constants/permissions.ts`）**：
   - `PermissionCode` 增加：
     `documentCategory: 'document:category'`、
     `documentCategoryQuery: 'document:category:query'`、
     `documentVersion: 'document:version'`；
   - `ADMIN_OPERATION_PERMISSIONS` 已包含这三项，不改；
   - `PermissionsGuard` 是「OR」语义：`@RequirePermission(a, b)` 命中任一即可；
   - 通知接口只要求 JWT（不挂权限码），广播额外 `@Roles(RoleCode.ADMIN)`。

3. **NUL 清理（`src/document/parser/utils/markdown.util.ts`）**：
   - 新增并导出 `stripNullBytes(text: string): string`：
     - 空串 / 不含 `\u0000` 直接返回原串；
     - 否则 `replace(/\u0000/g, '')`；
   - `cleanMarkdown` 先 `stripNullBytes(text)` 再统一换行 / 压缩空行 / trim；
   - `DocumentService.update` 正文变更时先 `dto.content = stripNullBytes(dto.content)`；
   - `DocumentVersionService.insertIgnore` 对 `title / content / summary` 也都
     走 `stripNullBytes`（`summary` 为空则写 null）；
   - `create` 与参考一致：正文写 Mongo 前不额外 strip，版本快照会 strip。

4. **实体与 DTO**：
   - 7 个实体全部放 `src/document/entities/` 与 `src/notification/`：
     - `CategoryEntity`、`CommentEntity`、`DocumentLikeEntity`、
       `DocumentFavoriteEntity`、`DocumentShareEntity`、`DocumentVersionEntity`、
       `NotificationEntity`；
     - 所有 BIGINT 列挂 `bigintTransformer`（可空列也要挂）；
     - `DocumentVersionEntity` 属性名为 `createBy`，列名 `created_by`（与参考一致，
       不要写成 `createdBy`）；
     - `DocumentShareEntity` 列名：`token`、`require_password`、`password_hash`、
       `expire_at`、`created_by`、`revoked`、`created_at`；
     - `NotificationEntity` 列名：`user_id`、`document_id`、`sender_id`、
       `sender_name`、`is_read`、`created_at`；
   - DTO：
     - `src/document/dto/category.dto.ts`：`CreateCategoryDto`
       （`name` 1..100、`parentId?` string、`sort?` int 0..9999、
       `description?` <=500）；`UpdateCategoryDto` 同规则全可选；
     - `src/document/dto/social.dto.ts`：`CreateCommentDto`（`content` 1..2000、
       `parentId?`）、`CreateShareDto`（`password?` <=32、`expireDays?` int 1..365
       并 `@Type(() => Number)`）、`AccessShareDto`（`password?` <=32）；
     - `src/notification/notification.dto.ts`：`BroadcastNotificationDto`
       （`title` 1..100、`content` 1..2000、`userIds?` string[]）；
     - `src/document/dto/query-document.dto.ts` 增加 `mine?: boolean`：
       ```ts
       @IsOptional()
       @Transform(({ value }) => value === true || value === 'true' || value === '1')
       @IsBoolean()
       mine?: boolean;
       ```
       注意新增 `Transform` / `IsBoolean` 导入。

5. **分类（`CategoryService` / `CategoryController`）**：
   - `tree()`：查 `deleted=false`，按 `sort ASC, createdAt ASC`；`parentId` 为
     空或 `'0'` 当根；递归组装 `children`（无子节点也返回 `children: []`）；
   - `namesByIds(ids)`：过滤空值并去重；空数组直接返回空 Map；查询
     `deleted=false AND id IN (:...ids)`，返回 `Map<id, name>`；
   - `assertActive(id)`：找不到（含已软删）抛 `BadRequestException('分类不存在')`；
   - `create(dto)`：`normalizeParent(dto.parentId)`；`name.trim()`；
     `sort ?? 0`；`description?.trim() || null`；`deleted=false`；保存返回实体；
   - `update(id, dto)`：先 `assertActive`；只覆盖传入字段；`parentId` 经
     `normalizeParent(dto.parentId, id)`；返回保存后的实体；
   - `normalizeParent(parentId, selfId?)`：
     - `parentId?.trim() || '0'`；根返回 `'0'`；
     - 更新时 `next === selfId` 抛
       `BadRequestException('不能把分类设为自己的子级')`；
     - 新父级必须 `assertActive`；
     - 更新时沿父链向上走，遇到 `selfId` 或环抛
       `BadRequestException('不能把分类移动到自己的子分类下')`；
   - `remove(id)`：`assertActive`；有未删除子分类抛
     `BadRequestException('请先删除子分类')`；有 `categoryId=id && deleted=false`
     的文档抛 `BadRequestException('该分类下还有文档，不能删除')`；
     `em.update(CategoryEntity,{id},{deleted:true})`；返回 `{ id }`；
   - Controller：
     - `@Controller('categories')`；
     - `GET /categories/tree`：
       `@RequirePermission(PermissionCode.documentList, PermissionCode.documentCategoryQuery)`；
     - `POST /categories`、`PUT /categories/:id`、`DELETE /categories/:id`：
       `@RequirePermission(PermissionCode.documentCategory)`。

6. **站内通知（`NotificationService` / `NotificationController` / `NotificationModule`）**：
   - `notify(input)`：`userId` 为空返回 `null`；写入 `id=nextSnowflakeId()`、
     `title.slice(0,100)`、`content?.slice(0,2000) ?? null`、
     `senderName?.slice(0,50) ?? null`、`isRead:false`、其余可空字段默认 null；
   - `list(userId, page=1, pageSize=20)`：`findAndCount` `where:{userId}`、
     `order:{createdAt:'DESC'}`、`skip/take`；返回
     `{ items, total, page, pageSize }`；
   - `unreadCount(userId)`：`count where {userId,isRead:false}` → `{ count }`；
   - `markRead(userId,id)`：按 `{id,userId}` 查，查不到 404
     `NotFoundException('通知不存在')`；已读不重复保存；返回实体；
   - `markAllRead(userId)`：`update({userId,isRead:false},{isRead:true})` →
     `{ ok: true }`；
   - `broadcast(dto, sender)`：
     - `title/content` 先 trim，空则 400 `BadRequestException('标题和内容不能为空')`；
     - `dto.userIds?.length` 时查 `UserEntity` `id IN (:...userIds)`、
       `deleted=false AND status=1`；一个都没有则 400
       `BadRequestException('没有可接收的用户')`；
     - 否则查所有 `deleted=false AND status=1` 的用户；
     - 每个用户生成一条 `type:'system'` 通知，`senderId=sender.userId`、
       `senderName=sender.name.slice(0,50)`、`documentId:null`；
     - 非空时 `em.save(rows)`（数组批量保存）；返回 `{ count: rows.length }`；
   - Controller：
     - `@Controller('notifications')`；
     - `GET /`、`GET /unread-count`、`POST /read-all`、`POST /:id/read`
       仅 JWT（无 `@RequirePermission`）；
     - `POST /broadcast` 额外 `@Roles(RoleCode.ADMIN)`，sender 取
       `user.realName || user.username`；
     - 分页参数用 `Math.max(1, Number(page) || 1)` 与
       `Math.min(100, Math.max(1, Number(pageSize) || 20))`；
     - 静态路由声明在动态 `:id` 前，避免路由歧义；
   - `NotificationModule`：`controllers:[NotificationController]`、
     `providers:[NotificationService]`、`exports:[NotificationService]`；
     `AppModule` imports 加 `NotificationModule`；
   - `UserEntity` 已在 `src/user/entities/user.entity.ts`，`status=1` 为启用、
     `deleted=false` 为未删。

7. **互动（`DocumentSocialService` + 互动控制器）**：
   - 可读校验 `requireReadable(documentId,user)`：
     - 查 `DocumentEntity {id,documentId,deleted:false}`；无则 404
       `NotFoundException('文档不存在')`；
     - `canReadDocument(doc, accessFromUser(user))` 不通过则 403
       `ForbiddenException('无权查看该文档')`；
   - `flags(documentId,userId)`：并行查 like / favorite，返回
     `{ liked: Boolean(likeRow), favorited: Boolean(favoriteRow) }`；
   - `toggleLike(documentId,user)`：
     - `requireReadable`；
     - 已有 like 行 → 删除该行，`likeCount = Math.max(0, (doc.likeCount ?? 0) - 1)`；
     - 没有 → 新建（雪花 id、documentId、userId），`likeCount + 1`，并
       `notifyAuthor(doc,user,'like')`；
     - `em.update(DocumentEntity,{id:documentId},{likeCount: doc.likeCount})`；
     - 返回 `{ liked: !existing, likeCount: doc.likeCount }`；
   - `toggleFavorite(documentId,user)`：同上操作 `DocumentFavoriteEntity` 与
     `favouriteCount`，不发通知；返回
     `{ favorited: !existing, favouriteCount: doc.favouriteCount }`；
   - `listFavorites(user,page,pageSize)`：
     - 查当前用户所有收藏，按 `createdAt DESC`；无则返回空分页；
     - 查对应未删除文档；以 `accessFromUser` + `canReadDocument` 过滤掉
       不可读 / 已删文档；
     - 按收藏顺序分页返回 `{ items, total, page, pageSize }`；
   - `listComments(documentId,user)`：可读校验；查
     `{documentId,deleted:false}`，按 `createdAt ASC`，返回数组；
   - `addComment(documentId,dto,user)`：
     - 可读校验；`content = dto.content.trim()`，空则 400
       `BadRequestException('评论不能为空')`；
     - `parentId` 存在时：查 `{id:parentId,documentId,deleted:false}`，无则 400
       `BadRequestException('回复的评论不存在')`；`parent.parentId` 有值则 400
       `BadRequestException('只能回复顶层评论')`；否则 `parentId=parent.id`；
     - 保存评论：`userName:(user.realName || user.username).slice(0,50)`、
       `parentId` 默认 null、`deleted:false`；
     - 文档 `commentCount + 1` 并 `em.update`；
     - `notifyAuthor(doc,user,'comment',content)`；
     - 返回 `{ comment, commentCount }`；
   - `removeComment(documentId,commentId,user)`：
     - 可读校验；查 `{id:commentId,documentId,deleted:false}`，无则 404
       `NotFoundException('评论不存在')`；
     - 管理员（`user.roles?.includes(RoleCode.ADMIN)`）或本人，否则 403
       `ForbiddenException('只能删除自己的评论')`；
     - 查该评论下未删除的回复；`ids = [comment.id, ...replies.map(id)]`；
     - `em.update(CommentEntity,{id:In(ids)},{deleted:true})`；
     - 重新查文档；`commentCount = Math.max(0, (doc?.commentCount ?? 0) - ids.length)`；
       有文档则更新；返回 `{ commentCount }`；
   - `notifyAuthor(doc,actor,type,comment?)`：
     - 文档无作者或作者是操作人本人 → 直接返回；
     - `name = actor.realName || actor.username`，`title = doc.title || '文档'`；
     - 评论摘要 `comment.replace(/\s+/g,' ').slice(0,80)`；
     - 通知标题：`${name} 赞了你的文档` / `${name} 评论了你的文档`；
     - 内容：点赞 `《${title}》`；评论 `《${title}》${excerpt ? '：' + excerpt : ''}`；
     - `documentId:doc.id`、`senderId:actor.userId`、`senderName:name`；
     - try/catch：失败只 `logger.warn('写入通知失败：documentId=..., ...')`，
       不向主流程抛错；
   - 控制器（`document-engagement.controller.ts`）：
     - `FavoriteController('favorites')`：`GET /favorites` 权限
       `document:list`，分页参数 `pageOf` clamp；
     - `DocumentEngagementController('documents')`：
       - `POST :id/likes`、`POST :id/favorites`、
         `GET :id/comments`、`POST :id/comments`、
         `DELETE :id/comments/:commentId`、`GET :id/shares`、
         `POST :id/shares`、`DELETE :id/shares/:shareId`：
         权限 `document:list`；
       - `GET :id/versions`：`document:list` 或 `document:version`；
       - `POST :id/versions/:versionId/restore`：`document:edit` 或
         `document:version`，先 `versions.get(id,versionId,user)`，再
         `documents.update(id,{ title: version.title, content: version.content,
         summary: version.summary ?? '' }, user)`；
     - 注意路由顺序：`documents` 控制器里的静态 / 更具体路由不会与
       `DocumentController` 的 `GET :id` 冲突，因为 Nest 按控制器注册顺序匹配；
       版本 / 评论等带子路径不受影响；
   - 详情合并：`DocumentController` 注入 `DocumentSocialService`，`findOne`
     改为 `async`：先 `await documentService.findOne(id,user)`，再
     `const flags = await social.flags(id,user.userId)`，返回 `{ ...doc, ...flags }`；
     **学习版适配**：学习版 `DocumentService.findOne(id,user)` 没有参考实现的
     `withContent` 参数，直接调用即可。

8. **分享（`DocumentShareService` / `ShareController`）**：
   - `create(documentId,dto,user)`：
     - `requireShareable` = 先 `requireReadable`，再要求
       `doc.status === DocumentStatus.Published`，否则 400
       `BadRequestException('只有已发布的文档可以分享')`；
     - `password = dto.password?.trim()`；
     - `expireAt = dto.expireDays ? new Date(Date.now() + expireDays*86400000) : null`；
     - `token = await newCode()`：最多 5 次 `randomBytes(9).toString('base64url').slice(0,12)`，
       每次查 `DocumentShareEntity {token}` 是否已存在；5 次都撞则 400
       `BadRequestException('生成分享码失败，请重试')`；
     - 保存：`requirePassword: Boolean(password)`、
       `passwordHash: password ? await hash(password,10) : null`、
       `expireAt`、`createdBy:user.userId`、`revoked:false`；
     - 返回 `toView(row)`：
       `{ id, documentId, code: row.token, needPassword: Boolean(row.passwordHash),
       expireAt: row.expireAt ?? null, createdAt: row.createdAt }`；
       绝不返回 `passwordHash`；
   - `list(documentId,user)`：先 `requireReadable`；再 `canWriteDocument`，
     否则 403 `ForbiddenException('只有作者或管理员可以管理分享')`；查
     `{documentId,revoked:false}` 按 `createdAt DESC`；map `toView`；
   - `revoke(documentId,shareId,user)`：先 `requireReadable`；再
     `canWriteDocument`，否则 403
     `ForbiddenException('只有作者或管理员可以关闭分享')`；查
     `{id:shareId,documentId,revoked:false}`，无则 404
     `NotFoundException('分享不存在')`；`row.revoked=true; em.save(row)`；
     返回 `{ id: shareId }`；
   - `preview(code)`：`findActive(code)` 后返回
     `{ code: row.token, title: row.title, needPassword: Boolean(row.passwordHash),
     expireAt: row.expireAt ?? null }`；
   - `access(code,dto)`：
     - `findActive(code)`；
     - 若 `row.passwordHash`：`password = dto.password?.trim() ?? ''`；为空或
       `!(await compare(password,row.passwordHash))` → 403
       `ForbiddenException('分享密码不正确')`；
     - 读 Mongo：`contentModel.findOne({_id:row.contentId,deleted:false}).lean()`；
     - 返回 `{ title: row.title, summary: row.summary ?? null,
       content: contentDoc?.content ?? '', expireAt: row.expireAt ?? null }`；
   - `findActive(code)`：
     - 查 `{token:code,revoked:false}`，无则 404
       `NotFoundException('分享链接不存在或已关闭')`；
     - `row.expireAt && row.expireAt.getTime() < Date.now()` → 400
       `BadRequestException('分享链接已过期')`；
     - 查文档 `{id:row.documentId,deleted:false}`；不存在或
       `status !== Published` → 404
       `NotFoundException('文档未发布，分享暂不可用')`；
     - 返回 `{ ...row, title: doc.title, summary: doc.summary, contentId: doc.contentId }`；
   - `ShareController`：`@Controller('shares')`；`GET :code` 与
     `POST :code/access` 都加 `@Public()`（JWT / Roles / Permissions 全放行，
     但全局 ValidationPipe 仍校验 DTO）；
   - 注意：**任意可读已发布文档的用户都能创建分享**（`document:list`），
     但只有作者 / 管理员能查看列表与关闭分享；这是参考实现契约，不要擅自
     把 create 收紧成作者专属。

9. **版本历史（`DocumentVersionService`）**：
   - `recordInitial(snapshot)`：直接 `insertIgnore(snapshot)`；
   - `recordContentChange({previous,next})`：
     - 查 `count(DocumentVersionEntity,{where:{documentId: next.documentId}})`；
     - `count === 0` 时先 `insertIgnore(previous)`（避免第一次编辑覆盖旧稿）；
     - `next.version !== previous.version` 时 `insertIgnore(next)`；
   - `insertIgnore(snapshot)`：
     - 保存 `id=nextSnowflakeId()`、`documentId`、`version`、
       `title: stripNullBytes(snapshot.title)`、
       `content: stripNullBytes(snapshot.content)`、
       `summary: snapshot.summary ? stripNullBytes(snapshot.summary) : null`、
       `createBy: snapshot.userId ?? null`；
     - 捕获 `{ code?: string; driverError?: { code?: string } }`：
       若 `code === '23505'` 或 `driverError?.code === '23505'` 直接 return；
       其余错误继续抛；
   - `list(documentId,user)`：`requireWriter`；查 `{documentId}` 按
     `version DESC` 返回数组；
   - `get(documentId,versionId,user)`：`requireWriter`；查
     `{id:versionId,documentId}`，无则 404 `NotFoundException('版本不存在')`；
   - `requireWriter(documentId,user)`：查未删除文档，无则 404
     `NotFoundException('文档不存在')`；`canWriteDocument` 不通过则 403
     `ForbiddenException('只有作者或管理员可以查看版本')`；
   - 回滚不会覆盖历史：`restore` 调 `documents.update`，正文变更会再写一条新版本；
   - `DocumentService.create` 保存 PG 文档后调用 `versions.recordInitial`：
     `documentId:id, version:1, title:dto.title, content:dto.content,
     summary:dto.summary ?? null, wordCount, userId:actor.userId`；
   - `DocumentService.update` 正文变更：
     - `dto.content = stripNullBytes(dto.content)`；`newContent = dto.content`；
     - `contentSummary = dto.summary ?? buildContentSummary(dto.content)`；
     - 先 `contentModel.findOne({_id:doc.contentId,deleted:false}).lean()` 取
       `previous`；不存在抛 400
       `BadRequestException('Document content ' + doc.contentId + ' not found')`；
     - `oldVersion = previous.version && previous.version > 0 ? previous.version : 1`；
       `newVersion = oldVersion + 1`；
     - `contentModel.findOneAndUpdate({_id,deleted:false}, {$set:{content,
       contentLength:dto.content.length, contentSummary, version:newVersion}},
       {new:true}).lean()`；结果为空抛同样 400；
     - `nextTitle = dto.title ?? doc.title`；
       `nextSummary = dto.summary ?? doc.summary ?? null`；
       `nextWordCount = countWords(dto.content)`；
     - `versions.recordContentChange({ previous: { documentId:doc.id,
       version:oldVersion, title:doc.title, content:previous.content ?? '',
       summary:doc.summary ?? null, wordCount:doc.wordCount ?? 0,
       userId:actor.userId }, next: { documentId:doc.id, version:newVersion,
       title:nextTitle, content:dto.content, summary:nextSummary,
       wordCount:nextWordCount, userId:actor.userId } })`；
     - `doc.wordCount = nextWordCount`；
     - 只改 `summary`（没有 content）仍走原 `contentModel.updateOne`，
       不产生新版本。

10. **DocumentService 的分类 / mine 集成**：
    - `create`：在写 Mongo 前 `const categoryId = await normalizeCategoryId(dto.categoryId)`；
      `normalizeCategoryId`：`categoryId?.trim() || null`；空返回 null；
      非空 `await categories.assertActive(next)` 后返回 trim 值；
      写入 PG 用校验后的 `categoryId`；非法分类在写 Mongo 之前 400；
    - `update`：`dto.categoryId !== undefined` 时
      `doc.categoryId = await normalizeCategoryId(dto.categoryId)`；
    - `findAll(query,user)`：
      - 在作者筛选处改为：
        ```ts
        if (query.mine) {
          qb.andWhere('doc.authorId = :authorId', { authorId: user?.userId ?? '' });
        } else if (query.authorId) {
          qb.andWhere('doc.authorId = :authorId', { authorId: query.authorId });
        }
        ```
        **学习版适配**：参考实现 query builder 用 DB 列名
        `doc.author_id`，学习版既有代码统一使用实体属性名 `doc.authorId`，
        继续沿用学习版风格；
      - 分页拿到 `[items,total]` 后：
        ```ts
        const names = await this.categories.namesByIds(
          items.map((item) => item.categoryId).filter((id): id is string => Boolean(id)),
        );
        return {
          items: items.map((item) => ({
            ...item,
            categoryName: item.categoryId ? (names.get(item.categoryId) ?? null) : null,
          })),
          total,
          page,
          pageSize,
        };
        ```
    - `findOne(id,user)`：拿到 doc（通过 ACL）后
      `const categoryName = await this.categoryNameOf(doc.categoryId)`；
      返回 `{ ...doc, categoryName, content: contentDoc?.content ?? '' }`；
      `categoryNameOf`：无 categoryId 返回 null，否则 `namesByIds([id])`
      取不到返回 null；
    - 注意 `namesByIds` 对已删除分类不返回名称，因此 `categoryName` 可能为 null
      （即使 doc.categoryId 还在）；
    - 构造函数新增 `categories: CategoryService` 与
      `versions: DocumentVersionService`，单测 `createService` 需补 mock；
    - `DocumentModule`：imports `NotificationModule`；controllers 增加
      `CategoryController`、`ShareController`、`DocumentEngagementController`、
      `FavoriteController`；providers 增加 `CategoryService`、
      `DocumentSocialService`、`DocumentShareService`、`DocumentVersionService`；
    - `AppModule`：TypeORM `entities` 增加 7 个新实体；imports 增加
      `NotificationModule`。

11. **错误与副作用边界**：
    - 所有新业务错误统一 `BadRequestException`（400）/
      `ForbiddenException`（403）/ `NotFoundException`（404），文案对齐参考；
    - 分享公开接口不要求 token，但预览不返回正文 / 密码哈希；只有 access
      在密码校验通过后返回正文；
    - 通知写入失败不影响点赞 / 评论主流程（`notifyAuthor` 捕获并 warn）；
    - 点赞 / 收藏 toggle 为非严格并发安全（先查后写 + 计数 clamp 到 0），
      极端并发下可能靠唯一约束报错，本版不做重试 / 事务；E2E 单线程验证；
    - 软删除评论会把其一层回复一起 `deleted=true`，`commentCount` 按删除的
      顶层 + 回复条数一次性扣减；
    - 单测全部 mock `EntityManager` / Mongoose model / NotificationService；
      E2E 使用真实 PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS，
      不读取线上 `.env`，不调用外部 MinerU / LLM（如发布触发索引则用本地
      stub 或关闭无关开关，见 §9）。

## 1. 交付范围与目录

```text
init-scripts/postgresql/init.sql             修改：v21 七表 + 种子分类 + 3 权限
src/common/constants/permissions.ts          修改：PermissionCode +3
src/document/parser/utils/markdown.util.ts   修改：stripNullBytes + cleanMarkdown 调用
src/document/dto/query-document.dto.ts       修改：mine
src/document/dto/category.dto.ts             新增
src/document/dto/social.dto.ts               新增
src/document/entities/category.entity.ts     新增
src/document/entities/comment.entity.ts      新增
src/document/entities/document-like.entity.ts      新增
src/document/entities/document-favorite.entity.ts  新增
src/document/entities/document-share.entity.ts     新增
src/document/entities/document-version.entity.ts   新增
src/document/category.service.ts             新增
src/document/category.controller.ts          新增
src/document/document-social.service.ts      新增
src/document/document-engagement.controller.ts 新增
src/document/document-share.service.ts       新增
src/document/share.controller.ts             新增
src/document/document-version.service.ts     新增
src/document/document.service.ts              修改：分类 / mine / categoryName / 版本 / NUL
src/document/document.controller.ts          修改：findOne 合并 liked/favorited
src/document/document.module.ts              修改：注册 v21 控制器 / 服务 / NotificationModule
src/notification/notification.entity.ts      新增
src/notification/notification.dto.ts         新增
src/notification/notification.service.ts     新增
src/notification/notification.controller.ts  新增
src/notification/notification.module.ts      新增
src/app.module.ts                            修改：7 实体 + NotificationModule
src/document/*.spec.ts（新增/扩展）           单测
docs/v21-community-features.md               本任务卡
PROGRESS.md                                  勾选 + v21 小节
```

不改：`package.json` 依赖、RabbitMQ 消息格式、ES / Neo4j 索引结构、
v20 MinerU 解析链路、AI 对话 / 评测逻辑、其它已有 API 的成功响应字段
（详情只新增 `liked` / `favorited` / `categoryName`，列表项只新增 `categoryName`）。

---

## 2. T1 数据库 / 权限 / NUL 工具 / 实体与 DTO

### 2.1 动手顺序

1. 在 `init-scripts/postgresql/init.sql` 末尾追加 v21 建表、索引、分类种子、
   权限种子；注意权限种子用 `ON CONFLICT DO NOTHING`（学习版部分唯一索引）。
2. `src/common/constants/permissions.ts` 增加三个权限码。
3. `src/document/parser/utils/markdown.util.ts` 增加 `stripNullBytes`，并让
   `cleanMarkdown` 先调用它。
4. 新增 6 个 document 实体 + 1 个 notification 实体（全部 ESM `.js` 导入）。
5. 新增 `category.dto.ts` / `social.dto.ts` / `notification.dto.ts`，修改
   `query-document.dto.ts` 增加 `mine`（带 `Transform`）。
6. 暂时不接线，先跑 `pnpm build` 确认类型通过。

### 2.2 代码骨架

`init-scripts/postgresql/init.sql` 末尾（节选，完整字段按 §0.3 第 1 条）：

```sql
-- ---------------------------------------------------------------------------
-- v21 分类 / 互动 / 分享 / 版本 / 通知
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kh_category (
    id BIGINT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    parent_id BIGINT NOT NULL DEFAULT 0,
    sort INT NOT NULL DEFAULT 0,
    description VARCHAR(500),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    deleted BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_kh_category_parent ON kh_category(parent_id);

-- ... kh_comment / kh_document_like / kh_document_favorite /
--     kh_document_share / kh_document_version / kh_notification 同 §0.3

INSERT INTO kh_category (id, name, parent_id, sort, description) VALUES
    (7000000000000000001, '制度规范', 0, 1, '公司制度与流程'),
    (7000000000000000002, '技术文档', 0, 2, '设计、接口与实现说明'),
    (7000000000000000003, '操作手册', 0, 3, '操作步骤与排障')
ON CONFLICT (id) DO NOTHING;

-- 学习版 kh_permission.permission_code 是 WHERE deleted = false 的部分唯一索引，
-- 这里用无目标 ON CONFLICT DO NOTHING 保证幂等。
INSERT INTO kh_permission (id, parent_id, permission_name, permission_code, permission_type, sort) VALUES
    (4000000000000000016, 4000000000000000002, '分类管理', 'document:category', 2, 6),
    (4000000000000000019, 4000000000000000002, '分类查询', 'document:category:query', 2, 7),
    (4000000000000000017, 4000000000000000002, '文档版本', 'document:version', 2, 8)
ON CONFLICT DO NOTHING;
```

`src/common/constants/permissions.ts`：

```ts
export const PermissionCode = {
  documentList: 'document:list',
  documentCreate: 'document:create',
  documentEdit: 'document:edit',
  documentDelete: 'document:delete',
  documentReview: 'document:review',
  documentCategory: 'document:category',
  documentCategoryQuery: 'document:category:query',
  documentVersion: 'document:version',
  search: 'search',
} as const;
```

`src/document/parser/utils/markdown.util.ts`：

```ts
/**
 * 去掉 NUL。PostgreSQL UTF-8 文本拒绝 0x00，MinerU 解析出的列表符有时会变成这个字节。
 */
export function stripNullBytes(text: string): string {
  if (!text || !text.includes('\u0000')) return text;
  return text.replace(/\u0000/g, '');
}

export function cleanMarkdown(text: string): string {
  if (!text) return '';
  return stripNullBytes(text)
    .replace(/\r\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}
```

实体模板（以 `CategoryEntity` / `DocumentVersionEntity` 为例，其余同字段映射）：

```ts
import {
  Column, CreateDateColumn, Entity, PrimaryColumn, UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';

@Entity('kh_category')
export class CategoryEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ type: 'varchar', length: 100 })
  name: string;

  @Column({ name: 'parent_id', type: 'bigint', default: 0, transformer: bigintTransformer })
  parentId: string;

  @Column({ type: 'int', default: 0 })
  sort: number;

  @Column({ type: 'varchar', length: 500, nullable: true })
  description?: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;

  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

`DocumentVersionEntity` 关键字段（属性名 `createBy`）：

```ts
@Column({ name: 'created_by', type: 'bigint', nullable: true, transformer: bigintTransformer })
createBy?: string | null;
```

DTO 关键片段：

```ts
// query-document.dto.ts
@IsOptional()
@Transform(({ value }) => value === true || value === 'true' || value === '1')
@IsBoolean()
mine?: boolean;
```

```ts
// social.dto.ts
export class CreateShareDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  password?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  expireDays?: number;
}
```

### 2.3 容易踩的坑

- 学习版是 ESM，所有相对 import 必须带 `.js` 后缀；实体 / DTO / 服务之间
  不要照抄参考实现的无后缀 import，否则 `pnpm build` / 运行时报
  `ERR_MODULE_NOT_FOUND`；
- `kh_permission` 种子不要照抄参考的 `ON CONFLICT (permission_code)`：
  学习版唯一索引带 `WHERE deleted = false`，必须用 `ON CONFLICT DO NOTHING`
  才能被部分索引 / 主键共同兜底；
- BIGINT 属性在 TypeORM 里默认返回 string 依赖 `bigintTransformer`，可空列
  也要挂，否则大 ID 会被 pg 驱动转成 number 丢精度；
- `DocumentVersionEntity` 数据库列是 `created_by`，参考实现的属性名叫
  `createBy`；不要改成 `createdBy`，否则和构造参数 / 参考契约不一致；
- `@Column({ type: 'varchar' })` 不写 length 是允许的（Postgres 不限长），
  与参考实体保持一致；
- `mine` 的 `@Transform` 必须在 `@IsBoolean` 前生效；不加 `Transform`
  时 query string `'true'` 会被 `@IsBoolean` 拒绝；
- DTO 校验依赖 `main.ts` 全局 `ValidationPipe({ whitelist:true,
  transform:true, forbidNonWhitelisted:true })`，新增字段必须带装饰器，
  否则会被 whitelist 剔除或报错。

### 2.4 自测点

- `pnpm build` 通过；
- 对已有 PG 卷执行新增 SQL 后：7 张表存在，索引与唯一约束存在，分类种子 3 条，
  权限总数 17 → 20；重复执行 SQL 不报错（幂等）；
- 手动验证 `cleanMarkdown('a\u0000b') === 'ab'`、`stripNullBytes` 空串 /
  无 NUL 原样返回。

### 2.5 复盘问题

1. 为什么学习版权限种子不能用 `ON CONFLICT (permission_code)`？
2. `DocumentVersionEntity.createBy` 与 `createdBy` 的命名差异会带来什么风险？
3. `mine` 为什么需要 `@Transform`？不加会怎样？
4. `stripNullBytes` 放在 `cleanMarkdown` 开头与放在每个 parser 里各有什么利弊？

---

## 3. T2 `CategoryService` 与 `CategoryController`

### 3.1 动手顺序

1. 新增 `src/document/category.service.ts`（`tree` / `namesByIds` /
   `assertActive` / `create` / `update` / `remove` / `normalizeParent`）。
2. 新增 `src/document/category.controller.ts`（4 个路由 + 权限装饰器）。
3. 暂不接 `DocumentModule`，先写单测或等 T6 一起接线。

### 3.2 代码骨架

关键逻辑（完整实现按 §0.3 第 5 条）：

```ts
async tree(): Promise<CategoryNode[]> {
  const rows = await this.em.find(CategoryEntity, {
    where: { deleted: false },
    order: { sort: 'ASC', createdAt: 'ASC' },
  });
  const byParent = new Map<string, CategoryEntity[]>();
  for (const row of rows) {
    const key = row.parentId && row.parentId !== '0' ? row.parentId : '0';
    const list = byParent.get(key) ?? [];
    list.push(row);
    byParent.set(key, list);
  }
  const build = (parentId: string): CategoryNode[] =>
    (byParent.get(parentId) ?? []).map((row) => ({
      ...row,
      children: build(row.id),
    }));
  return build('0');
}
```

```ts
private async normalizeParent(parentId?: string | null, selfId?: string) {
  const next = parentId?.trim() || '0';
  if (next === '0') return '0';
  if (selfId && next === selfId) {
    throw new BadRequestException('不能把分类设为自己的子级');
  }
  await this.assertActive(next);
  if (selfId) {
    let cursor: string | null = next;
    const seen = new Set<string>();
    while (cursor && cursor !== '0') {
      if (cursor === selfId || seen.has(cursor)) {
        throw new BadRequestException('不能把分类移动到自己的子分类下');
      }
      seen.add(cursor);
      const parent: CategoryEntity | null = await this.em.findOne(
        CategoryEntity,
        { where: { id: cursor, deleted: false } },
      );
      cursor = parent?.parentId ?? null;
    }
  }
  return next;
}
```

```ts
@Controller('categories')
export class CategoryController {
  constructor(private readonly categories: CategoryService) {}

  @Get('tree')
  @RequirePermission(
    PermissionCode.documentList,
    PermissionCode.documentCategoryQuery,
  )
  tree() {
    return this.categories.tree();
  }

  @Post()
  @RequirePermission(PermissionCode.documentCategory)
  create(@Body() dto: CreateCategoryDto) {
    return this.categories.create(dto);
  }

  @Put(':id')
  @RequirePermission(PermissionCode.documentCategory)
  update(@Param('id') id: string, @Body() dto: UpdateCategoryDto) {
    return this.categories.update(id, dto);
  }

  @Delete(':id')
  @RequirePermission(PermissionCode.documentCategory)
  remove(@Param('id') id: string) {
    return this.categories.remove(id);
  }
}
```

### 3.3 容易踩的坑

- `tree` 必须是递归构树，不要只返回扁平数组；`children` 为空也要返回 `[]`；
- 判断根时 `parentId` 可能是 `null` / `''` / `'0'`，统一归一成 `'0'`；
- `update` 只覆盖传入字段；`description` 传空串 / 空值时要改成 `null`；
- 更新父级要同时防自引用和循环（A→B→C→A），沿父链查时用 `seen` 防止
  脏数据死循环；
- `remove` 的“还有文档”只统计 `deleted=false` 的文档，软删文档不阻止删除；
- `namesByIds` 空数组不要发 `IN ()`，SQL 会报语法错，先提前返回空 Map；
- 权限装饰器 `@RequirePermission(a,b)` 是 OR 语义，分类树两个权限任一个即可；
- 控制器 `GET tree` 必须写在 `GET :id` 之前（本控制器没有 `:id` GET，但保持
  静态路由优先的好习惯）。

### 3.4 自测点

- 单测：树排序 / 多层 children / 空 children；`namesByIds` 去重与空数组；
  `create` parent 校验；`update` 自引用、循环、根移动；`remove` 子分类 /
  文档占用 / 成功软删 / 分类不存在；
- E2E 放到 T8：分类树种子、增删改、普通用户 403、非法分类 ID 400。

### 3.5 复盘问题

1. 为什么 `namesByIds` 要用 `deleted=false` 而不是直接按 ID 查？
2. 分类循环检测为什么不能只检查直接父级？
3. 删除分类时为什么统计文档要排除软删文档？

---

## 4. T3 `NotificationModule`

### 4.1 动手顺序

1. `src/notification/notification.entity.ts`（T1 已建）。
2. `notification.dto.ts`。
3. `notification.service.ts`：`notify` / `list` / `unreadCount` / `markRead` /
   `markAllRead` / `broadcast`。
4. `notification.controller.ts`：注意路由顺序与 `@Roles(RoleCode.ADMIN)`。
5. `notification.module.ts`：导出 `NotificationService`。

### 4.2 代码骨架

```ts
async broadcast(dto: BroadcastNotificationDto, sender: { userId: string; name: string }) {
  const title = dto.title.trim();
  const content = dto.content.trim();
  if (!title || !content) throw new BadRequestException('标题和内容不能为空');

  let users: UserEntity[];
  if (dto.userIds?.length) {
    users = await this.em.find(UserEntity, {
      where: { id: In(dto.userIds), deleted: false, status: 1 },
    });
    if (!users.length) throw new BadRequestException('没有可接收的用户');
  } else {
    users = await this.em.find(UserEntity, {
      where: { deleted: false, status: 1 },
    });
  }

  const rows = users.map((user) =>
    this.em.create(NotificationEntity, {
      id: nextSnowflakeId(),
      userId: user.id,
      type: 'system',
      title: title.slice(0, 100),
      content: content.slice(0, 2000),
      documentId: null,
      senderId: sender.userId,
      senderName: sender.name.slice(0, 50),
      isRead: false,
    }),
  );
  if (rows.length) await this.em.save(rows);
  return { count: rows.length };
}
```

```ts
@Controller('notifications')
export class NotificationController {
  constructor(private readonly notifications: NotificationService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query('page') page?: string,
       @Query('pageSize') pageSize?: string) {
    return this.notifications.list(
      user.userId,
      Math.max(1, Number(page) || 1),
      Math.min(100, Math.max(1, Number(pageSize) || 20)),
    );
  }

  @Get('unread-count')
  unreadCount(@CurrentUser() user: AuthUser) {
    return this.notifications.unreadCount(user.userId);
  }

  @Post('read-all')
  markAllRead(@CurrentUser() user: AuthUser) {
    return this.notifications.markAllRead(user.userId);
  }

  @Post('broadcast')
  @Roles(RoleCode.ADMIN)
  broadcast(@Body() dto: BroadcastNotificationDto, @CurrentUser() user: AuthUser) {
    return this.notifications.broadcast(dto, {
      userId: user.userId,
      name: user.realName || user.username,
    });
  }

  @Post(':id/read')
  markRead(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.notifications.markRead(user.userId, id);
  }
}
```

### 4.3 容易踩的坑

- 通知接口不要加 `@RequirePermission`，否则普通用户默认没有新权限码，会全部 403；
  广播只靠 `@Roles(RoleCode.ADMIN)` 限制；
- `GET unread-count` 必须声明在可能匹配 `:id` 的动态路由之前；本控制器只有
  `POST :id/read`，方法与路径都不同，但仍建议静态路由优先；
- `markRead` 的查询条件必须同时包含 `id` 和 `userId`，否则可越权读 / 改他人通知；
  查不到统一按 `通知不存在` 404；
- `broadcast` 的 `userIds` 要过滤软删与禁用用户；全部无效时抛 400 而不是静默 0；
- 批量保存是 `em.save(rows)`（数组），单测 mock 要能接受数组；
- `notify` 的 `content` 可空、`title` 必填，切片长度与参考一致（100 / 2000 / 50）。

### 4.4 自测点

- 单测：`notify` 空 userId 返回 null 与字段切片；`list` 分页 / 倒序；未读数；
  `markRead` 越权 404 / 幂等；`markAllRead`；`broadcast` 空标题、空 content、
  指定用户存在 / 不存在、不指定发给全部启用用户、禁用与软删过滤、返回 count。

### 4.5 复盘问题

1. 为什么 `markRead` 用 `{id,userId}` 一起查比先查 id 再比较 userId 更好？
2. 广播为什么先 trim 再校验？类校验器的 `@MinLength(1)` 能拦住纯空格吗？
3. 通知接口只要求 JWT 而不挂权限码，有什么取舍？

---

## 5. T4 互动：`DocumentSocialService` + 互动控制器

### 5.1 动手顺序

1. 新增 `document-social.service.ts`：`flags`、`toggleLike`、`toggleFavorite`、
   `listFavorites`、`listComments`、`addComment`、`removeComment`、
   `notifyAuthor`、`requireReadable`。
2. 新增 `document-engagement.controller.ts`：`FavoriteController` 与
   `DocumentEngagementController`（版本路由 T6 需要的也在同一个控制器里；
   先全部写齐亦可）。
3. 注入 `NotificationService`（T3 已导出）。

### 5.2 代码骨架

```ts
async toggleLike(documentId: string, user: AuthUser) {
  const doc = await this.requireReadable(documentId, user);
  const existing = await this.em.findOne(DocumentLikeEntity, {
    where: { documentId, userId: user.userId },
  });
  if (existing) {
    await this.em.delete(DocumentLikeEntity, { id: existing.id });
    doc.likeCount = Math.max(0, (doc.likeCount ?? 0) - 1);
  } else {
    await this.em.save(
      this.em.create(DocumentLikeEntity, {
        id: nextSnowflakeId(),
        documentId,
        userId: user.userId,
      }),
    );
    doc.likeCount = (doc.likeCount ?? 0) + 1;
    await this.notifyAuthor(doc, user, 'like');
  }
  await this.em.update(DocumentEntity, { id: documentId }, { likeCount: doc.likeCount });
  return { liked: !existing, likeCount: doc.likeCount };
}
```

```ts
async addComment(documentId: string, dto: CreateCommentDto, user: AuthUser) {
  const doc = await this.requireReadable(documentId, user);
  const content = dto.content.trim();
  if (!content) throw new BadRequestException('评论不能为空');
  let parentId: string | null = null;
  if (dto.parentId) {
    const parent = await this.em.findOne(CommentEntity, {
      where: { id: dto.parentId, documentId, deleted: false },
    });
    if (!parent) throw new BadRequestException('回复的评论不存在');
    if (parent.parentId) throw new BadRequestException('只能回复顶层评论');
    parentId = parent.id;
  }
  const comment = await this.em.save(
    this.em.create(CommentEntity, {
      id: nextSnowflakeId(),
      documentId,
      userId: user.userId,
      userName: (user.realName || user.username).slice(0, 50),
      content,
      parentId,
      deleted: false,
    }),
  );
  doc.commentCount = (doc.commentCount ?? 0) + 1;
  await this.em.update(DocumentEntity, { id: documentId }, { commentCount: doc.commentCount });
  await this.notifyAuthor(doc, user, 'comment', content);
  return { comment, commentCount: doc.commentCount };
}
```

```ts
@Controller('favorites')
export class FavoriteController {
  constructor(private readonly social: DocumentSocialService) {}

  @Get()
  @RequirePermission(PermissionCode.documentList)
  list(@CurrentUser() user: AuthUser, @Query('page') page?: string,
       @Query('pageSize') pageSize?: string) {
    const query = pageOf(page, pageSize);
    return this.social.listFavorites(user, query.page, query.pageSize);
  }
}
```

### 5.3 容易踩的坑

- 点赞 / 收藏 toggle 返回字段名不同：点赞是 `liked` + `likeCount`，
  收藏是 `favorited` + `favouriteCount`（英式拼写 `favourite`，属性本来就叫
  `favouriteCount`），不要混用；
- 取消点赞 / 收藏后计数要 `Math.max(0, ...)` 防止脏数据变负数；
- 只有点赞发通知，收藏不发通知；
- `notifyAuthor` 必须跳过“作者给自己点赞 / 评论”；
- 评论只能一层回复：回复的 target 本身有 `parentId` 时要拒绝；删除顶层评论
  时要连同它未删除的回复一起软删，并一次性扣减计数；
- `listComments` 返回的是数组（不是分页对象）；`listFavorites` 返回分页对象；
- `listFavorites` 先按收藏时间倒序，再映射文档、按 ACL 过滤，最后分页；
  不能先分页再过滤，否则 total 与页内数量会错；
- `removeComment` 的权限判断是管理员或评论作者，不是文档作者；
- 通知异常只能 warn 不能影响点赞 / 评论返回；日志与参考一致带 documentId；
- 控制器中的 `pageOf`：`Math.max(1, Number(page) || 1)`、
  `Math.min(100, Math.max(1, Number(pageSize) || 20))`，非法字符串回退默认值。

### 5.4 自测点

- 单测：`flags` 组合；点赞 / 取消点赞、计数 clamp、通知跳过自己与异常吞掉；
  收藏 / 取消、不发通知；收藏列表 ACL 过滤与分页；评论空内容、父评论不存在、
  回复非顶层、正常评论 + 通知、删除他人 403、管理员删、级联回复与计数；
  `requireReadable` 404 / 403。

### 5.5 复盘问题

1. 为什么 `listFavorites` 不能直接对收藏表分页后再查文档？
2. 删除顶层评论时计数为什么要按实际删掉的 `ids.length` 扣？
3. 如果通知服务写库失败，点赞接口应该返回 500 还是照常成功？为什么？

---

## 6. T5 分享：`DocumentShareService` 与 `ShareController`

### 6.1 动手顺序

1. 新增 `document-share.service.ts`：`create` / `list` / `revoke` / `preview` /
   `access` / `findActive` / `toView` / `newCode` / `requireShareable` /
   `requireReadable`。
2. 新增 `share.controller.ts`：
   - `@Controller('shares')`；
   - `@Public() @Get(':code')`；
   - `@Public() @Post(':code/access')`。
3. 注意 bcryptjs 导入方式（ESM 命名导入 `hash, compare`）与 Mongo
   `DocumentContent` 模型注入。

### 6.2 代码骨架

```ts
async create(documentId: string, dto: CreateShareDto, user: AuthUser) {
  const doc = await this.requireShareable(documentId, user);
  const password = dto.password?.trim();
  const expireAt = dto.expireDays
    ? new Date(Date.now() + dto.expireDays * 24 * 60 * 60 * 1000)
    : null;
  const row = await this.em.save(
    this.em.create(DocumentShareEntity, {
      id: nextSnowflakeId(),
      documentId: doc.id,
      token: await this.newCode(),
      requirePassword: Boolean(password),
      passwordHash: password ? await hash(password, 10) : null,
      expireAt,
      createdBy: user.userId,
      revoked: false,
    }),
  );
  return this.toView(row);
}
```

```ts
async access(code: string, dto: AccessShareDto) {
  const row = await this.findActive(code);
  if (row.passwordHash) {
    const password = dto.password?.trim() ?? '';
    if (!password || !(await compare(password, row.passwordHash))) {
      throw new ForbiddenException('分享密码不正确');
    }
  }
  const contentDoc = await this.contentModel
    .findOne({ _id: row.contentId, deleted: false })
    .lean();
  return {
    title: row.title,
    summary: row.summary ?? null,
    content: contentDoc?.content ?? '',
    expireAt: row.expireAt ?? null,
  };
}
```

```ts
@Controller('shares')
export class ShareController {
  constructor(private readonly shares: DocumentShareService) {}

  @Public()
  @Get(':code')
  preview(@Param('code') code: string) {
    return this.shares.preview(code);
  }

  @Public()
  @Post(':code/access')
  access(@Param('code') code: string, @Body() dto: AccessShareDto) {
    return this.shares.access(code, dto);
  }
}
```

### 6.3 容易踩的坑

- 创建分享要求文档已发布（400），但只有“查看列表 / 关闭分享”要求作者或管理员；
  任意可读用户都可以创建，别自行收紧；
- 分享 token 生成 5 次查重，不要忘了每次都要查库；`randomBytes(9).base64url`
  截 12 位；
- `toView` / `preview` 绝不能返回 `passwordHash`；`preview` 也不返回正文；
- `findActive` 的检查顺序：先存在且未关闭，再过期，再确认文档未删且已发布；
- 过期判断是 `expireAt.getTime() < Date.now()`；`expireAt` 可能 null；
- `access` 没设密码时忽略传入 password；有密码时空白字符串也算错误密码；
- 公开接口依赖 `@Public()`，不要放在 `DocumentEngagementController`
  （`documents` 前缀）里；
- `DocumentShareEntity` 的 `createdBy` 是 string（雪花 ID），不是 AuthUser 对象；
- Mongo 正文可能缺失，按参考回退空串 `''`，不要 404；
- `findActive` 查完文档后拼 `title / summary / contentId` 到返回对象，但注意
  不要覆盖 `token` 等原字段。

### 6.4 自测点

- 单测：创建（无密码 / 有密码 / 过期时间 / token 撞 5 次）、未发布 400、
  不可读 403；列表 / 关闭权限 403 与成功；`preview` 字段与过期 / 关闭 / 未发布；
  `access` 无密码、错误密码 403、正确密码、正文缺失回退空串；`toView` 不含
  `passwordHash`。

### 6.5 复盘问题

1. 为什么分享密码用 bcrypt 而不是存明文 / 可逆加密？
2. `preview` 与 `access` 的信息边界是什么？分别允不允许未登录访问？
3. 为什么 `findActive` 要校验文档仍为 Published？

---

## 7. T6 版本历史 + `DocumentService` / 控制器 / 模块接线

### 7.1 动手顺序

1. 新增 `document-version.service.ts`（T1 实体已建）。
2. `document.service.ts`：
   - 注入 `CategoryService`、`DocumentVersionService`；
   - `create`：normalize categoryId、保存后 `recordInitial`；
   - `findAll`：`mine` 优先于 `authorId`、items 附 `categoryName`；
   - `findOne`：附 `categoryName`；
   - `update`：正文 stripNullBytes + findOne / findOneAndUpdate + version 记录；
   - `update` metadata categoryId 走 `normalizeCategoryId`；
   - 新增私有 `normalizeCategoryId` / `categoryNameOf`。
3. `document.controller.ts`：注入 `DocumentSocialService`，`findOne` 改 async
   合并 flags。
4. `document-engagement.controller.ts`：补齐版本列表 / 回滚路由。
5. `document.module.ts` 与 `app.module.ts` 接线（实体、模块、控制器、providers）。
6. `pnpm build` 确认没有循环依赖 / 注入缺失。

### 7.2 代码骨架

`DocumentService.update` 正文分支（核心）：

```ts
if (dto.content !== undefined) {
  contentChanged = true;
  dto.content = stripNullBytes(dto.content);
  newContent = dto.content;
  const contentSummary = dto.summary ?? this.buildContentSummary(dto.content);
  const previous = await this.contentModel
    .findOne({ _id: doc.contentId, deleted: false })
    .lean();
  if (!previous) {
    throw new BadRequestException(`Document content ${doc.contentId} not found`);
  }
  const oldVersion = previous.version && previous.version > 0 ? previous.version : 1;
  const newVersion = oldVersion + 1;
  const updated = await this.contentModel
    .findOneAndUpdate(
      { _id: doc.contentId, deleted: false },
      {
        $set: {
          content: dto.content,
          contentLength: dto.content.length,
          contentSummary,
          version: newVersion,
        },
      },
      { new: true },
    )
    .lean();
  if (!updated) {
    throw new BadRequestException(`Document content ${doc.contentId} not found`);
  }
  const nextTitle = dto.title ?? doc.title;
  const nextSummary = dto.summary ?? doc.summary ?? null;
  const nextWordCount = this.countWords(dto.content);
  await this.versions.recordContentChange({
    previous: {
      documentId: doc.id,
      version: oldVersion,
      title: doc.title,
      content: previous.content ?? '',
      summary: doc.summary ?? null,
      wordCount: doc.wordCount ?? 0,
      userId: actor.userId,
    },
    next: {
      documentId: doc.id,
      version: newVersion,
      title: nextTitle,
      content: dto.content,
      summary: nextSummary,
      wordCount: nextWordCount,
      userId: actor.userId,
    },
  });
  doc.wordCount = nextWordCount;
} else if (dto.summary !== undefined) {
  await this.contentModel.updateOne(
    { _id: doc.contentId, deleted: false },
    { $set: { contentSummary: dto.summary } },
  );
}
```

`findAll` 分类名与 mine：

```ts
if (query.mine) {
  qb.andWhere('doc.authorId = :authorId', { authorId: user?.userId ?? '' });
} else if (query.authorId) {
  qb.andWhere('doc.authorId = :authorId', { authorId: query.authorId });
}
// ...
const [items, total] = await qb.getManyAndCount();
const names = await this.categories.namesByIds(
  items.map((item) => item.categoryId).filter((id): id is string => Boolean(id)),
);
return {
  items: items.map((item) => ({
    ...item,
    categoryName: item.categoryId ? (names.get(item.categoryId) ?? null) : null,
  })),
  total,
  page,
  pageSize,
};
```

`DocumentController.findOne`：

```ts
@Get(':id')
@RequirePermission(PermissionCode.documentList)
async findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  const doc = await this.documentService.findOne(id, user);
  const flags = await this.social.flags(id, user.userId);
  return { ...doc, ...flags };
}
```

版本路由（在 `DocumentEngagementController` 中）：

```ts
@Get(':id/versions')
@RequirePermission(PermissionCode.documentList, PermissionCode.documentVersion)
versionsOf(@Param('id') id: string, @CurrentUser() user: AuthUser) {
  return this.versions.list(id, user);
}

@Post(':id/versions/:versionId/restore')
@RequirePermission(PermissionCode.documentEdit, PermissionCode.documentVersion)
async restore(
  @Param('id') id: string,
  @Param('versionId') versionId: string,
  @CurrentUser() user: AuthUser,
) {
  const version = await this.versions.get(id, versionId, user);
  return this.documents.update(
    id,
    {
      title: version.title,
      content: version.content,
      summary: version.summary ?? '',
    },
    user,
  );
}
```

`DocumentModule` / `AppModule` 接线：

```ts
// document.module.ts
imports: [
  MongooseModule.forFeature([
    { name: DocumentContent.name, schema: DocumentContentSchema },
  ]),
  PipelineModule,
  NotificationModule,
],
controllers: [
  DocumentController,
  CategoryController,
  ShareController,
  DocumentEngagementController,
  FavoriteController,
],
providers: [
  DocumentService,
  DocumentReviewService,
  FileParserService,
  MineruParser,
  CategoryService,
  DocumentSocialService,
  DocumentShareService,
  DocumentVersionService,
],
```

```ts
// app.module.ts TypeORM entities
DocumentEntity,
DocumentReviewEntity,
// ...已有实体
CategoryEntity,
CommentEntity,
DocumentLikeEntity,
DocumentFavoriteEntity,
DocumentShareEntity,
DocumentVersionEntity,
NotificationEntity,
```

### 7.3 容易踩的坑

- 学习版 `DocumentService.findOne(id,user)` 的第二参数是 `user`，不是参考实现的
  `withContent: boolean`；`DocumentController` 调用时不要多传 `true`；
- 学习版 query builder 用 `doc.authorId` / `doc.categoryId` 等属性名，不要
  照抄参考实现的 `doc.author_id`，否则 SQL 找不到列；
- `DocumentService.update` 的正文分支要改用 `findOne` + `findOneAndUpdate`，
  不能继续只用 `updateOne` + `$inc`，否则拿不到旧正文 / 旧版本写历史；
- 旧单测 mock 只提供了 `contentModel.updateOne`，新增后必须补
  `findOne(...).lean()` 与 `findOneAndUpdate(...).lean()`；否则现有“改正文”
  单测会因 undefined 崩溃；
- 版本记录里的 `previous.title` 是修改前标题、`next.title` 是 `dto.title ?? 旧标题`；
  `summary` 缺省按 `doc.summary ?? null`；`wordCount` 用 `countWords` 新值；
- `recordContentChange` 的 `count === 0` 补记 previous 是“第一次编辑不丢 v1”
  的关键；不要漏掉；
- `insertIgnore` 要同时识别 `error.code` 与 `error.driverError?.code` 的 `23505`
  （TypeORM QueryFailedError 把 pg 错误码放在 driverError 里）；
- `normalizeCategoryId` 空字符串要转 null；`categoryNameOf` 无分类 / 分类已删
  返回 null，不要抛错；
- `create` 里 `normalizeCategoryId` 要放在写 Mongo 之前，非法分类应该 400 且
  不产生 Mongo 正文 / PG 文档；
- `DocumentModule` 需要 import `NotificationModule`（`DocumentSocialService`
  依赖 `NotificationService`）；`NotificationModule` 必须 export 该 service；
- `AppModule` 的 `entities` 数组必须包含所有新实体，否则 TypeORM 仓库 /
  查询找不到 metadata（运行时启动报错）；
- `@RequirePermission` 的版本路由是 OR 语义：普通用户有 `document:list` /
  `document:edit`，真正“只有作者或管理员”的限制在 `DocumentVersionService`
  内部（403 文案 `只有作者或管理员可以查看版本`）；
- `findAll` 的 `items` 是 TypeORM 实体，展开后附加 `categoryName`；`total`
  仍来自 `getManyAndCount`，不要因 map 改变 total。

### 7.4 自测点

- 修改 `document.service.spec.ts` 的 `createService`：
  - mock `categories.namesByIds` 返回 Map、`categories.assertActive` 默认成功；
  - mock `versions.recordInitial` / `recordContentChange`；
  - `contentModel` 增加 `findOne`（默认返回 `{ lean: async () => ({ content: '# 正文', version: 1 }) }`）
    与 `findOneAndUpdate`（默认返回 `{ lean: async () => ({ content: '新正文', version: 2 }) }`）；
- 新增 / 扩展断言：
  - `create` 传 categoryId 会校验并写入 trim 值；recordInitial 调用参数；
  - `create` 非法 categoryId 不写 Mongo；
  - `findAll` `mine=true` 条件使用当前用户 ID 且优先于 `authorId`；不传 mine 走 authorId；
  - `findAll` items 带 categoryName（有分类 / 无分类 / 分类缺失 null）；
  - `findOne` 带 categoryName；
  - `update` 改正文：stripNullBytes、旧版本 previous / next 快照、wordCount 更新、
    仅改 summary 不记录版本；
  - `update` 改 categoryId 校验；空串变 null；
  - 详情 Controller 合并 `{ liked, favorited }`（可以加 controller 单测或 E2E 覆盖）。

### 7.5 复盘问题

1. 为什么正文更新要先 `findOne` 拿旧正文，而不是直接 `findOneAndUpdate` 后
   把返回值当旧版本？
2. 第一次编辑时 `recordContentChange` 为什么要补记 previous？
3. 回滚为什么调用 `DocumentService.update` 而不是直接覆盖 Mongo / PG？

---

## 8. T7 单元测试 + build / lint / test

- 新增 / 扩展单测：
  - `markdown.util.spec.ts`：`stripNullBytes`（无 NUL / 多个 NUL / 空串）+
    `cleanMarkdown` 去 NUL；
  - `category.service.spec.ts`：树、namesByIds、assertActive、create / update /
    remove、父级校验与循环；
  - `notification.service.spec.ts`：notify / list / unreadCount / markRead /
    markAllRead / broadcast；
  - `document-social.service.spec.ts`：flags、点赞 / 取消、收藏 / 取消、
    favorites 分页 ACL、评论增删 / 回复限制 / 通知；
  - `document-share.service.spec.ts`：create / list / revoke / preview / access /
    过期 / 未发布 / token 重试；
  - `document-version.service.spec.ts`：recordInitial、recordContentChange
    （count 0 补 previous、同版本不重复、23505 忽略、其它错误抛）、list / get /
    requireWriter；
  - `document.service.spec.ts`：按 §7.4 更新 mock 与新增断言；
  - 如需，`document-engagement.controller.spec.ts` 验证页码 clamp / restore 调用
    `documents.update`；
  - `document.controller.spec.ts` 验证 findOne 合并 flags（可选）。
- 可以用 `vi.mock('bcryptjs', ...)` 避免 share 单测真实 hash 太慢，或直接用真实
  bcryptjs（v3 默认 cost 10 稍慢但可接受；优先 mock hash/compare 让单测快且稳定）。
- 跑：
  - `pnpm test`（v20 基线 41 文件 / 524 条）；
  - `pnpm build`；
  - `pnpm lint`（仅剩既有 4 条 `document.service.ts` `no-misused-spread`）；
- 记录文件数 / 用例数 / 结果到任务卡 §12 与 PROGRESS。
- 实测结果（2026-12-26）：46 个测试文件 / 585 条用例全绿（v20 基线 41 / 524，
  +5 文件 / +61 条）；`pnpm build` 通过；`pnpm lint` 仅剩既有 4 条
  `document.service.ts` `no-misused-spread` 告警，无新增告警。

---

## 9. T8 端到端验收 + 清理

### 9.1 环境

- 真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；
- 应用实例从 `dist/main.js` 启动，临时目录 `D:/AI-agent/kh-v21-e2e-tmp` 为 CWD，
  显式注入非密钥环境变量（**不读取线上 `.env`**）；
- 建议配置：
  - `app3100`：完整配置 + `DOCUMENT_REQUIRE_APPROVAL=false`（允许创建即发布，
    用于分享 / 版本 / 列表测试）+ 本地 stub LLM 4011（如发布后 MQ 消费触发 KG
    抽取需要）；
  - 不想让发布触发 ES / Neo4j / RabbitMQ 后端起索引时，可显式设置
    `RABBITMQ_ENABLED=false`（仍启动真实 PG/Mongo/Redis，其他真实服务保留做
    基线检查）；如启用全链路，则需要等消费完成并在清理时确认 ES / Neo4j 归零；
  - 公开分享接口使用同一实例、不带 Authorization 直接访问；
- stub：4011 LLM（沿用 v20 runner 的最小 classify / 抽取 stub；如关闭 RabbitMQ
  或确认 KG 不调用 LLM，可按需简化）；
- 运行方式：临时目录下 `node runner.js`，真实 stdout 生成 3 页终端截图，
  push 到进度画布 v21 区块下方。

### 9.2 断言矩阵（至少覆盖）

1. 基线快照与启动：
   - PG / Mongo / ES / Neo4j / Redis 基线读取（记录 v20 后状态）；
   - 确认 v21 表已应用（7 张表 + 种子分类 3 + 权限总数 20）；
   - app3100 启动成功、健康检查 200；
2. 登录与权限：
   - admin / user 登录成功；
   - `GET /categories/tree`：admin、user 均 200（user 有 document:list），
     种子分类 3 个且按 sort 排序；
   - 普通用户 `POST /categories` → 403；admin 可创建；
3. 分类管理：
   - admin 新建根分类 + 子分类 → 返回 id / name / parentId / sort / description；
   - 更新名称 / 排序 / 移动父级成功；自引用 400、移动到子孙下 400；
   - 删除有子分类 → 400 `请先删除子分类`；
   - 删除仍有文档的分类 → 400 `该分类下还有文档，不能删除`；
   - 删除空分类 → 200 `{id}`，树中不再出现；
   - 不存在的分类更新 / 删除 → 400 `分类不存在`；
4. 文档分类集成与 mine：
   - admin 用合法分类创建文档 → 详情 `categoryName` 正确；列表项 `categoryName` 正确；
   - 用不存在分类创建文档 → 400 `分类不存在`，PG 无新文档、Mongo 无新正文；
   - PATCH 改 categoryId 为合法值成功、空串 → null、非法值 400；
   - admin / user 各创建文档（含草稿），`GET /documents?mine=true` 只返回当前
     用户自己的文档（含草稿）；`mine=1` 同样生效；`mine=true&authorId=别人`
     仍以 mine 为准；
5. 互动：
   - user 点赞 admin 已发布公开文档：`{liked:true,likeCount:1}`；详情合并
     `liked:true/favorited:false`；admin 视角 `liked:false`；
   - 再点赞 → `{liked:false,likeCount:0}`；计数不为负；
   - user 收藏 → `{favorited:true,favouriteCount:1}`；`GET /favorites` 包含该文档；
     取消 → `{favorited:false,favouriteCount:0}`；收藏不发通知；
   - user 对 admin 私有草稿点赞 / 收藏 / 评论 / 查看评论 / 创建分享 → 403
     `无权查看该文档`；
   - 点赞触发 admin 通知：type=like、title 含 `赞了你的文档`、senderName 正确；
     自己给自己点赞不产生通知；
   - 评论：
     - 空字符串 → 400（DTO `MinLength(1)` 拦截）；纯空格 → 400 `评论不能为空`；
     - user 发顶层评论 → `{comment,commentCount:1}`；
     - 再回复顶层评论 → 成功，commentCount=2；
     - 回复“回复” → 400 `只能回复顶层评论`；
     - parentId 不存在 / 属于别的文档 → 400 `回复的评论不存在`；
     - `GET /documents/:id/comments` 按 createdAt 升序返回未删评论；
     - 非作者且非管理员（reviewer）删除 user 评论 → 403 `只能删除自己的评论`；
     - admin 删除他人评论 → 200 `{commentCount}`（参考实现 `isAdmin` 放行）；
     - 删顶层评论 → 级联软删回复，commentCount 扣 2；
     - 删不存在 / 已删评论 → 404 `评论不存在`；
     - 评论触发 admin 通知：type=comment、content 含 `《标题》：摘要`（80 字内）；
   - 通知：
     - `GET /notifications` 分页 / 倒序；`GET /notifications/unread-count`；
     - `POST /notifications/:id/read` 后 unread 减少；重复 read 幂等；
     - user 尝试 read admin 的通知 → 404 `通知不存在`；
     - `POST /notifications/read-all` → `{ok:true}`，未读 0；
     - admin `POST /notifications/broadcast` 指定 userIds → `{count}`，user 收到
       system 通知；不传或空数组 → 发给全部启用用户（至少 3 个）；
     - 普通用户调用 broadcast → 403；
     - 空标题 / 纯空格 content → 400 `标题和内容不能为空`；
     - userIds 全部无效 → 400 `没有可接收的用户`；
6. 分享：
   - admin 草稿创建分享 → 400 `只有已发布的文档可以分享`；
   - admin 已发布公开文档创建无密码分享 → 返回 `id/documentId/code/needPassword:false/
     expireAt:null/createdAt`，响应不含 `passwordHash`；
   - 无 Authorization 调 `GET /shares/:code` → 200 预览字段，不含 content /
     passwordHash；
   - 无密码 `POST /shares/:code/access` → 200，content 与文档正文一致；
   - 创建带密码 + `expireDays=1` 的分享：preview `needPassword:true`、
     expireAt 非空；access 不传 / 错密码 → 403 `分享密码不正确`；正确密码 → 200；
   - `GET /documents/:id/shares`：admin 列表含有效分享（无 passwordHash）；
     user 查看非自己文档 → 403 `只有作者或管理员可以管理分享`；
   - user 创建分享可成功（任意可读用户可创建）；user 关闭 → 403
     `只有作者或管理员可以关闭分享`；admin 关闭 → `{id}`；
   - 关闭后 preview / access → 404 `分享链接不存在或已关闭`；
   - 用 SQL 把某分享 `expire_at` 改到过去 → preview 400 `分享链接已过期`；
   - 分享创建后把文档下架（save-draft / 改回草稿）→ preview 404
     `文档未发布，分享暂不可用`；
   - 不存在的 code → 404 `分享链接不存在或已关闭`；
   - `expireDays=0/366` → 400 校验失败；
7. 版本历史：
   - 创建文档（正文 A）→ `GET /documents/:id/versions` 返回 1 条 v1（title/content/
     summary/createBy/createdAt；该表不存 wordCount）；
   - PATCH 改正文为 B → 版本列表 [v2(B), v1(A)]（倒序）；
   - 仅改 title / summary（不带 content）→ 版本数不变；
   - PATCH 仅改 title 同时改 content → next 版本 title 为新标题；
   - 非作者普通用户 `GET versions` → 403 `只有作者或管理员可以查看版本`；
   - `POST versions/:v1/restore` → 返回文档 content = A；版本列表新增 v3(A)，
     历史 v1/v2 仍在；
   - restore 不存在的 versionId → 404 `版本不存在`；
   - 非作者 restore → 403；不存在的文档 → 404 `文档不存在`；
   - NUL：PATCH 正文带 `\u0000` → 返回正文无 NUL；最新版本 content 无 NUL；
     `stripNullBytes` 不误删正常字符；
   - `GET /documents/:id` 返回 liked/favorited/categoryName 与新正文一致；
8. 清理：
   - 删除测试文档（PG 物理清理或软删后清理，按既有基线口径恢复 allDocs 数量）、
     Mongo 正文、评论 / 点赞 / 收藏 / 分享 / 版本 / 通知 / 测试分类；
   - PG 恢复基线：activeUsers 3 / activeTeams 2 / teamMembers 3 / activeDocs 0 /
     allDocs 159 / sessions 0 / messages 0 / userRoles 4 / permissions 20 /
     rolePermissions 11 / roles 3 / reviews 0 / activeCategories 3 /
     allCategories 3 / comments 0 / likes 0 / favorites 0 / shares 0 /
     versions 0 / notifications 0；
   - Mongo 总数 163 / 活跃 1（或与 E2E 前实测基线一致）；Redis DBSIZE 0；
     ES kh_chunk / kh_document 0；Neo4j 0；RustFS 11 keys；
   - 3100 / 4011 等端口释放、临时目录删除；
   - 真实 E2E stdout 渲染 3 张终端 PNG，push 到画布 v21 E2E 区块并重拉验证。

### 9.3 注意事项

- `init.sql` 不会在已有 PG 卷自动重跑，runner 开始前需用 `psql` / `docker exec`
  执行 v21 DDL 与种子（注意学习版权限种子用 `ON CONFLICT DO NOTHING`）；
- E2E 创建 / 删除测试数据不要动 3 个种子分类和 3 个种子用户；
- 公开分享接口请求不带 Authorization，不要被全局 JWT guard 拦截（`@Public()`）；
- 通知权限相关断言：普通用户对 category 的写接口是 403；通知接口普通用户应
  200；broadcast 普通用户 403；
- 分享“创建后文档下架”测试可以复用 / 重新发布文档，注意版本与通知数据随之
  变化，最后统一清理；
- 如果发布文档触发 MQ 全链路，清理前需等待 KG 构建日志并确认 ES / Neo4j 清空，
  或显式 `RABBITMQ_ENABLED=false` 并将该决策写入 §12 实测结果；
- 真实 stdout 必须来自 runner 实际执行输出，不伪造结果。

---

## 10. T9 文档 / PROGRESS / 画布 / 收尾

- `PROGRESS.md`：
  - 阶段 E 路线图 v21 勾选：`- [x] v21 分类/评论/点赞/收藏/分享/版本/通知（commit ... · tag learn-v21；任务卡：[docs/v21-community-features.md](docs/v21-community-features.md)）`；
  - 新增 `**v21 已完成**` 小节（放在 v20 小节之前），写清目标、T1–T9、
    实测断言数、单测 / build / lint、画布元素与截图、基线（permissions 20 /
    categories 3 等）、已知限制；
- 更新画布「从0开发知识库」：
  - 在 v20 区块下方（v20 E2E footer 结束后约 120 间距）新增 v21 业务区块与
    E2E 截图区块；阶段 E 版本行补
    `v21 · 分类/评论/点赞/收藏/分享/版本/通知 ✅`；
  - 按画布规范：先 pull → 编辑（保留已有 ID，新元素
    `<descriptive>_<6位随机大写hex>`，不手写 `index`）→ `--measure` 0 溢出 →
    预览检查 → push → 重拉验证；保存元素列表到
    `D:/AI-agent/knowledge-hub-backend/.canvasagents/v21-elements.json`；
  - E2E 截图区块（真实日志 3 张终端截图）同样在文字后
    `canvas-agents render`，重拉验证并保存 `.canvasagents/v21-e2e-elements.json`；
  - 全程画布文本用真实换行，不用 `|`；
- 等用户说「v21 完成了」后再：
  - feature commit `feat(v21): 分类/评论/点赞/收藏/分享/版本/通知`（含
    `Co-Authored-By: Claude Code <anthropic@anthropic.com>`）；
  - annotated tag `learn-v21`；
  - docs commit `docs: mark v21 complete (<hash>, tag learn-v21)`，
    把 PROGRESS / 任务卡 / 画布里的 `commit 待提交` 占位替换成实际 hash / tag，
    再 push / 重拉画布；
  - 不 push 远端。

---

## 11. 验收清单

- [x] `init.sql` 追加 7 张表 / 索引 / 种子分类 3 / 3 个权限；已有库应用成功且幂等；
- [x] `PermissionCode` 新增 3 个权限码；通知仅 JWT，广播仅管理员；
- [x] `stripNullBytes` + `cleanMarkdown` + 正文更新 / 版本快照清理 NUL；
- [x] 7 个实体、3 个 DTO + `mine` 参数完成，ESM `.js` 导入与 `bigintTransformer` 正确；
- [x] 分类树 CRUD、父级 / 循环校验、删除保护、`categoryName` 列表 / 详情注入；
- [x] 点赞 / 收藏 toggle、计数 clamp、详情 flags、我的收藏分页与 ACL 过滤；
- [x] 评论顶层 / 一层回复 / 软删级联 / 计数 / 通知；
- [x] 分享创建 / 列表 / 关闭 / 公开预览 / 密码校验 / 过期 / 文档未发布保护；
- [x] 版本记录 v1、正文变更 previous+next、回滚生成新版本、唯一冲突 23505 忽略；
- [x] 通知列表 / 未读 / 已读 / 全部已读 / 管理员广播；
- [x] `mine` 优先于 `authorId`；`DocumentService` 构造注入与单测 mock 更新；
- [x] 单测全绿（46 文件 / 585 条），`pnpm build` 通过，`pnpm lint` 仅剩既有 4 条
      `document.service.ts` 告警；
- [x] E2E 断言全过（194 / 194）并清理恢复基线，真实 stdout 截图 push 到画布，
      临时目录删除、端口释放；
- [x] PROGRESS / 任务卡 §8 §11 §12 / 画布 v21 区块与 E2E 截图同步完成；
- [x] 未引入新依赖、未改既有 API 成功字段契约、未读取线上 `.env`、未 push 远端。

---

## 12. E2E 实测结果

- 时间：2026-12-26
- 方式：临时目录 `D:/AI-agent/kh-v21-e2e-tmp` 下执行 `node runner.js`；从
  `dist/main.js` 启动 app3100，CWD 为临时目录，显式注入非密钥环境变量（未读取
  线上 `.env`）；使用真实 PG / Mongo / Redis / ES / Neo4j / RustFS；
  `RABBITMQ_ENABLED=false`（发布 / 下架仍走真实接口与 PG / Mongo，但跳过 MQ
  索引投递，ES / Neo4j 保持基线 0；未启动 4011 LLM stub）+
  `DOCUMENT_REQUIRE_APPROVAL=false` + mock embedding / KG provider。
- 结果：`RESULT: 194 passed, 0 failed`；真实 stdout 共 209 行，按 3 页渲染
  （第 1 页 63 / 第 2 页 98 / 第 3 页 33 条断言）。
- 关键覆盖：
  - 第 1 页（基线 / 启动 / 权限 / 分类 / 文档分类与 mine）：PG 7 张新表 /
    3 种子分类 / 权限总数 20 + Mongo 163 / 1、Redis 0、ES 0、Neo4j 0、RustFS 11
    keys 基线；`GET /` 健康检查；admin / user / reviewer 登录；分类树 CRUD、
    自引用 / 移动到子孙 400、子分类 / 文档删除保护、不存在 400；文档创建 / 列表 /
    详情 `categoryName`、空串 → null、非法分类 400 且无 PG / Mongo 脏数据；
    `mine=true` / `mine=1` / `mine=true&authorId=别人` 均为当前用户；私密草稿 ACL 403。
  - 第 2 页（互动 / 通知 / 分享）：点赞 / 收藏 toggle、计数与详情 flags、私密草稿
    ACL、点赞通知与自赞不通知；评论顶层 / 一层回复 / 嵌套回复 400 / 跨文档 parent
    400 / 倒序 / 级联软删 / 计数 / 通知（含 `《标题》：摘要`）；非作者 reviewer 删除
    他人评论 403，admin 删除他人评论 200 `{commentCount}`；通知分页 / 未读数 / read /
    重复 read 幂等 / 越权 read 404 / read-all / 广播指定 userIds 与全体、普通用户
    403、空标题 / 纯空格 content 400、无效 userIds 400；分享草稿 400、无密码公开
    preview / access（不带 Authorization）、密码 / 过期 / 关闭 / 下架 / SQL 改过期、
    列表无 `passwordHash`、user 管理 403、不存在 code 404、`expireDays` 0 / 366 400。
  - 第 3 页（版本历史 / NUL / 清理）：创建即 v1（title / content / summary /
    createBy / createdAt；该表不存 wordCount）、改正文生成 v2、仅改元数据版本数不变、
    同时改标题与正文 next 版本用新标题、非作者 403、restore v1 生成 v3、不存在 /
    跨文档 404、正文 NUL 清理并同步版本快照；最后清理并恢复全量基线。
- 实测细节：空字符串评论由 DTO `MinLength(1)` 先返回 400，纯空格由 service 返回
  `评论不能为空`；参考实现 `isAdmin` 放行 admin 删除他人评论（200），非作者 reviewer
  为 403；`9999999999999999999` 超出 Postgres BIGINT 上限会 500，测试改用
  `8888888888888888888`。
- 真实 stdout 截图 / 画布：3 张真实 stdout 终端 PNG（page1 1320×1249 / page2
  1320×1776 / page3 1320×756）已 push 到实时画布「22 · v21 E2E 实测截图」区块：
  文字元素 `v21e2e_title_BFC710` / `v21e2e_subtitle_AE26B1` /
  `v21e2e_cap1_B37A83` / `v21e2e_cap2_B4F318` / `v21e2e_cap3_AA5778` /
  `v21e2e_footer_1085AD`，图片元素 `wgt_y1ar6eze` / `wgt_jtwjxo3w` /
  `wgt_vq7j3m2n`；重拉验证画布版本 252 /
  元素 573，`--measure` 0 文本溢出；元素清单保存
  `knowledge-hub-backend/.canvasagents/v21-elements.json`（28 个业务元素）与
  `v21-e2e-elements.json`（9 个 E2E 元素）。
- 清理：runner `finally` 删除测试文档 / 分类 / 通知与 Mongo 正文并停止 app；基线恢复
  为 PG activeUsers 3 / activeTeams 2 / teamMembers 3 / activeDocs 0 / allDocs 159 /
  sessions 0 / messages 0 / userRoles 4 / permissions 20 / rolePermissions 11 /
  roles 3 / reviews 0 / activeCategories 3 / allCategories 3 / comments 0 / likes 0 /
  favorites 0 / shares 0 / versions 0 / notifications 0；Mongo 163 / 活跃 1；Redis 0；
  ES `kh_chunk` / `kh_document` 0；Neo4j 0；RustFS 11 keys；3100 端口释放；
  临时目录 `D:/AI-agent/kh-v21-e2e-tmp` 已删除。

---

## 13. 已知限制与 v22 交接

- 点赞 / 收藏 toggle 采用先查后写 + 计数 clamp，不是严格数据库事务：
  极端并发下同一用户同时点两次可能撞 `UNIQUE(document_id,user_id)` 返回 500，
  计数也非原子更新；后续可改为 `INSERT ... ON CONFLICT DO NOTHING` / 事务或
  Redis 计数器；
- 评论只支持一层回复；删除顶层评论会软删其回复，但不更新回复的 `parent_id`；
  不支持编辑评论、@提醒、分页评论列表；
- 分类只有单棵树、无多级排序拖拽接口、无分类权限隔离；删除分类用软删，
  但名称唯一性不约束（同层可重名）；
- 分享 token 仅 12 位 base64url，5 次查重；无访问次数统计 / 备注 / 批量关闭；
  分享密码只做 bcrypt 校验，无防爆破限流；
- 版本历史每次正文保存写一条全量快照（title + content），长文档多次编辑会占
  较多 PG 空间；没有版本清理 / 差异对比 / 自动保留策略；
- 回滚复用 `DocumentService.update`，因此会触发正常编辑的 ACL、状态限制、
  索引同步和版本记录；审核中 / 已归档文档回滚会按 update 的状态规则被拒绝；
- 通知只做站内落库，不推送 WebSocket / 邮件；广播一次插入所有有效用户，
  用户量大时应改为批量分片 / 异步任务；
- `listFavorites` 当前先把用户全部收藏加载到内存再过滤 / 分页，收藏量很大时
  需要改成 SQL join + 分页；
- 交接 v22：待 v22 参考提交出来后按同样流程补充。
