# v1 任务卡：NestJS 骨架 + 文档 CRUD

> 目标：不依赖后面任何模块，能把「文档元数据 + 正文」存进去、查出来、改掉、软删。
> 这一版是后面所有 RAG 管线的基础：**Postgres 存元数据，Mongo 存正文**。

## 0. 先建立这几个概念（NestJS 前端类比）

| NestJS | 前端里近似的东西 | 在本项目中的作用 |
| --- | --- | --- |
| Module | 一个功能目录/路由模块 | 把 controller、service、依赖打包在一起 |
| Controller | 路由 + handler | 只做参数接收和调用 service |
| Service | 业务逻辑层 | 双写、查询、校验、事务补偿 |
| DTO + ValidationPipe | 表单校验 schema | 请求体/查询参数校验与类型转换 |
| Provider / DI | 依赖注入 | 构造函数声明依赖，框架负责实例化 |
| Entity | 数据表映射 | TypeORM 操作 PostgreSQL |
| Schema/Model | 文档结构 | Mongoose 操作 MongoDB |
| Pipe / Guard / Interceptor | 中间件 | 校验、鉴权、日志（后面版本才加 Guard） |

## 1. 本版交付范围

**做：**

- NestJS 项目骨架，`pnpm build` / `pnpm start:dev` 可用。
- PostgreSQL + MongoDB 两个容器和初始化脚本。
- 雪花 ID 生成器；BIGINT 与 string 的 TypeORM transformer。
- `kh_document` 表 + `document_content` 集合。
- 文档 CRUD 五个接口。
- 正文写 Mongo、元数据写 Postgres；Postgres 失败时回滚 Mongo。
- 软删除；列表默认过滤已删。

**不做：**

- 登录/JWT/权限（v7–v9）。
- 文件上传/解析（v2）。
- MQ/ES/Neo4j（v3–v5）。
- 审核状态机（v6）。
- CORS（本版用 curl 验证；前端联调版会加）。

## 2. 目录建议

```
src/
  main.ts
  app.module.ts
  common/
    snowflake-id.ts
    transformers/bigint.transformer.ts
  document/
    document.module.ts
    document.controller.ts
    document.service.ts
    dto/
      create-document.dto.ts
      update-document.dto.ts
      query-document.dto.ts
    entities/document.entity.ts
    schemas/document-content.schema.ts
init-scripts/
  postgresql/init.sql
  mongodb/init.js
docker-compose.yml
.env.example
```

## 3. 任务分解

### T1 脚手架

- 在 `D:\AI-agent\knowledge-hub-learning` 根目录生成 NestJS 项目（可以在临时目录
  `pnpm dlx @nestjs/cli new ... --package-manager pnpm --skip-git` 生成后合并进来，
  也可以手写最小 `package.json` / `tsconfig.json` / `nest-cli.json`）。
- 依赖至少：`@nestjs/common` `@nestjs/core` `@nestjs/platform-express`
  `@nestjs/config` `@nestjs/typeorm` `@nestjs/mongoose` `@nestjs/mapped-types`
  `typeorm` `pg` `mongoose` `class-validator` `class-transformer`
  `reflect-metadata` `rxjs` `snowflake-id`；开发依赖加 `@types/pg`。
- `snowflake-id` 没有自带类型声明，需要在 `src/types/snowflake-id.d.ts` 里补一个
  最小 `declare module 'snowflake-id'`，否则 strict 模式编译不过。
- `main.ts` 全局 `ValidationPipe`：`whitelist: true`、`transform: true`、
  `forbidNonWhitelisted: true`；端口读 `PORT`，默认 3000。
- 验收：`pnpm build` 通过；没有数据库也能看到 Nest 启动日志（连接失败另说）。

### T2 基础设施

- `docker-compose.yml` 只放两个服务：
  - `postgres`：镜像 `pgvector/pgvector:pg16`，端口 5432，挂载
    `./init-scripts/postgresql:/docker-entrypoint-initdb.d`。
  - `mongodb`：镜像 `mongo:7-jammy`，端口 27017，开启账号密码，挂载
    `./init-scripts/mongodb:/docker-entrypoint-initdb.d`。
- `.env.example`：`PORT`、`POSTGRES_HOST/PORT/USER/PASSWORD/DB`、
  `MONGO_URI`、`SNOWFLAKE_WORKER_ID`、`SNOWFLAKE_OFFSET`。
- `.gitignore`：`node_modules` `dist` `.env` `volumes`。
- 验收：`docker compose up -d` 后两个服务 healthy；`psql` 能看到
  `kh_document`；Mongo 里 `document_content` 集合和索引存在。

### T3 初始化 SQL

`init-scripts/postgresql/init.sql` 建 `kh_document`，字段与实体一致：

| 列 | 类型 | 说明 |
| --- | --- | --- |
| id | BIGINT PK | 雪花 ID |
| title | VARCHAR NOT NULL | 标题 |
| content_id | VARCHAR NOT NULL UNIQUE | Mongo `_id` |
| summary | VARCHAR | 摘要 |
| category_id / team_id / author_id | BIGINT | 分类/团队/作者 |
| cover_image | VARCHAR | 封面 |
| tags | VARCHAR | 逗号分隔标签 |
| status | SMALLINT NOT NULL DEFAULT 0 | 0 草稿 / 1 发布 / 2 归档 |
| remark | VARCHAR | 备注 |
| view_count / like_count / comment_count / favourite_count / word_count | INT NOT NULL DEFAULT 0 | 计数 |
| publish_time | TIMESTAMPTZ | 发布时间 |
| is_public | BOOLEAN NOT NULL DEFAULT false | 是否公开 |
| created_at / updated_at | TIMESTAMPTZ NOT NULL DEFAULT NOW() | 时间 |
| create_by / update_by | BIGINT | 创建/更新人 |
| deleted | BOOLEAN NOT NULL DEFAULT false | 软删 |

注意：项目用 `synchronize: false`，**表不会由 TypeORM 自动建**；
`init.sql` 也只在 Postgres 数据卷为空时执行。改了表结构，要么删卷重来，
要么手动执行 SQL。

`init-scripts/mongodb/init.js`：创建 `document_content`，给 `documentId` 建唯一索引，
给 `deleted` 建普通索引。

### T4 公共工具

- `nextSnowflakeId(): string`：`snowflake-id` 的薄封装；worker id / offset 从
  `process.env` 读并给默认值。
- `bigintTransformer`：写入原样，读出 `String(v)`；`null/undefined` 保持原样。

**为什么必须转字符串？** 雪花 ID 超过 `Number.MAX_SAFE_INTEGER`，
前端 `Number(id)` 会丢精度。整个后端和 API 里 ID 一律按 string 处理。

验收：写个临时脚本生成 1000 个 ID，确认唯一、长度稳定；transformer 往返不丢精度。

### T5 实体与 Schema

- `DocumentEntity`：映射 `kh_document`；`id/categoryId/teamId/authorId/createBy/updateBy`
  用 `bigint` + `bigintTransformer`；其余列名用 snake_case 映射。
- `DocumentContent`（Mongoose）：集合 `document_content`，字段：
  `documentId`（string, 必填, 索引）、`content`（Markdown）、`contentLength`、
  `contentSummary`、`version`（默认 1）、`deleted`（默认 false）；
  `timestamps: true`、`versionKey: false`。
- 验收：启动后 TypeORM 能映射表；Mongoose 能连上；不出现 schema 同步。

### T6 DTO

- `CreateDocumentDto`：`title`、`content` 必填 string；`summary/categoryId/teamId/
  authorId/coverImage/tags/remark/createBy` 可选 string；`status` 可选枚举；
  `isPublic` 可选 boolean。
- `UpdateDocumentDto`：`PartialType(OmitType(CreateDocumentDto, ['createBy']))`，
  再加可选 `updateBy`。
- `QueryDocumentDto`：`title/categoryId/teamId/authorId` 可选 string；
  `status` 可选 int；`page` 默认 1、`pageSize` 默认 20，都要 `@Type(() => Number)`
  + `@IsInt` + 范围限制。

验收：

- 缺 `title` 或 `content` → 400。
- 多传一个未声明字段 → 400（`forbidNonWhitelisted`）。
- `?page=2&pageSize=10` 能被转成 number，而不是字符串。
- `pageSize=1000` → 400。

### T7 Service（本版核心）

T7 不要一上来就写五个方法。按下面的顺序做，每一步写完先 `pnpm build`，再进入下一步：

```text
T7-0 接 DocumentModule
T7-1 注入 EntityManager + Mongoose Model
T7-2 写两个纯函数：countWords / buildContentSummary
T7-3 create（双写 + 回滚）
T7-4 findAll（筛选 + 分页）
T7-5 findOne（元数据 + 正文）
T7-6 update（正文 / 摘要 / 元数据 / 状态）
T7-7 remove（软删除）
T7-8 不通过 Controller 先自测
```

#### T7-0 先把 DocumentModule 接起来

Service 里的 `@InjectModel(...)` 需要同模块注册过 Mongoose Model，否则 Nest 启动时会报依赖找不到。

新建 `src/document/document.module.ts`：

```ts
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentService } from './document.service.js';
import {
  DocumentContent,
  DocumentContentSchema,
} from './schemas/document-content.schema.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
  ],
  providers: [DocumentService],
  exports: [DocumentService],
})
export class DocumentModule {}
```

然后在 `src/app.module.ts` 的 `imports` 里加入 `DocumentModule`（别忘了 `.js` 后缀）：

```ts
import { DocumentModule } from './document/document.module.js';

// @Module({ imports: [..., DocumentModule] })
```

T8 再往这个模块里加 `controllers: [DocumentController]`；现在先不写 Controller。

**为什么这里没写 `TypeOrmModule.forFeature`？**

本指南的 Service 直接注入 `EntityManager`（见 T7-1），不需要 Repository。  
如果你更习惯 Repository 写法，也可以在 `DocumentModule.imports` 加：

```ts
TypeOrmModule.forFeature([DocumentEntity])
```

然后在 Service 里用 `@InjectRepository(DocumentEntity)`。两种都可以，但不要一半 EntityManager、一半 Repository，先选一种并保持一致。

#### T7-1 注入两个依赖

新建 `src/document/document.service.ts`，先只写构造函数和类骨架：

```ts
import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { InjectEntityManager } from '@nestjs/typeorm';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import {
  DocumentContent,
  DocumentContentDocument,
} from './schemas/document-content.schema.js';

@Injectable()
export class DocumentService {
  constructor(
    @InjectEntityManager()
    private readonly em: EntityManager,

    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
  ) {}
}
```

理解这两个依赖：

- `em` 是 TypeORM 的实体管理器，负责 PostgreSQL：`em.create`、`em.save`、`em.findOne`、`em.createQueryBuilder`。
- `contentModel` 是 Mongoose Model，负责 MongoDB 的 `document_content` 集合。
- `@InjectEntityManager()` 用的是全局默认 TypeORM 连接，不需要在 Service 里 `new DataSource()`。
- `DocumentContent.name` 必须和 `DocumentModule` 里 `forFeature` 的 `name` 完全一致。

后面写方法时会用到 `DocumentEntity`、三个 DTO、`DocumentStatus`、`nextSnowflakeId`，到那一步再从对应路径补 import，别忘 `.js` 后缀。

写完先 `pnpm build`，再启动一次，确认 Nest 不报依赖注入错误。此时没有 Controller，但 `DocumentModule` 会被 AppModule 加载。

#### T7-2 写两个纯函数

这两个函数不访问数据库，先写它们，后面 create/update 都会用到。

**`countWords(content: string): number`**

本版的口径：中文按字计，英文按空白分词计。比如：

```text
"你好 world"  -> 3
"hello world" -> 2
""            -> 0
```

实现思路：

1. 先 `trim()`，空串直接返回 0。
2. 用正则统计 CJK 汉字数量：`/[\u4e00-\u9fff]/g`。
3. 把汉字替换成空格，再按 `/\s+/` 切分剩余英文，过滤空串后计数。
4. 返回 `汉字数 + 英文词数`。

不要直接用 `content.length` 当 `wordCount`：中文“字数”和 JS 的 UTF-16 长度不是一回事，而且 Markdown 符号也会被算进去。v1 先接受这个近似口径，后面做检索时再考虑更精确的 tokenizer。

**`buildContentSummary(content: string, maxLen = 200): string`**

作用：用户没传 `summary` 时，给 Mongo 的 `contentSummary` 一个自动预览。

建议规则：

1. `trim()`。
2. 把连续空白压成一个空格：`replace(/\s+/g, ' ')`。
3. 不超过 `maxLen` 就原样返回；超过就 `slice(0, maxLen) + '...'`。

`contentSummary` 和 Postgres 的 `summary` 不是一回事：

- `summary`：用户显式填写的摘要，存 Postgres。
- `contentSummary`：正文预览，存 Mongo，供列表/搜索/后续 RAG 使用。

#### T7-3 create：先写 Mongo，再写 Postgres

这是 T7 最重要的方法。严格按下面的顺序：

1. 生成雪花 ID：`const id = nextSnowflakeId();`
2. 计算 `wordCount`、`status`、`contentSummary`。
3. 先写 Mongo 正文，拿到 `contentDoc._id`。
4. 用 `contentDoc._id.toString()` 作为 `contentId`。
5. 在 `try` 里写 Postgres 元数据。
6. 如果 Postgres 抛错，`deleteOne` 删除刚写的 Mongo 正文，再 `throw` 原错误。
7. 返回 Postgres 元数据 + `content`。

方法骨架：

```ts
async create(dto: CreateDocumentDto) {
  const id = nextSnowflakeId();
  const wordCount = this.countWords(dto.content);
  const status = dto.status ?? DocumentStatus.Draft;
  const contentSummary =
    dto.summary ?? this.buildContentSummary(dto.content);

  // 1. 先写 Mongo
  const contentDoc = await this.contentModel.create({
    documentId: id,
    content: dto.content,
    contentLength: dto.content.length,
    contentSummary,
    version: 1,
    deleted: false,
  });

  const contentId = contentDoc._id.toString();

  try {
    // 2. 再写 Postgres
    const doc = this.em.create(DocumentEntity, {
      id,
      title: dto.title,
      contentId,
      // ...其余字段自己补
    });

    const saved = await this.em.save(doc);
    return { ...saved, content: dto.content };
  } catch (error) {
    // 3. Postgres 失败：物理删除刚写的 Mongo 正文
    await this.contentModel.deleteOne({ _id: contentDoc._id });
    throw error;
  }
}
```

Postgres 字段的取值规则：

| 字段 | 取值 |
| --- | --- |
| `id` | `nextSnowflakeId()` |
| `title` | `dto.title` |
| `contentId` | `contentDoc._id.toString()` |
| `summary` | `dto.summary`（可能为 `undefined`，数据库存 NULL） |
| `categoryId/teamId/authorId` | 对应 DTO 字段 |
| `coverImage/tags/remark` | 对应 DTO 字段 |
| `status` | `dto.status ?? DocumentStatus.Draft` |
| `viewCount/likeCount/commentCount/favouriteCount` | 不传，数据库默认 0 |
| `wordCount` | `this.countWords(dto.content)` |
| `publishTime` | `status === DocumentStatus.Published ? new Date() : null` |
| `isPublic` | `dto.isPublic ?? false` |
| `createBy` | `dto.createBy` |
| `updateBy` | 创建时也建议填 `dto.createBy` |
| `deleted` | `false` |

几个容易错的地方：

- **不要先写 Postgres。** `content_id` 是 `NOT NULL UNIQUE`，而 Mongo 的 `_id` 要等 Mongo 写入后才生成；先写 Postgres 只能自己提前造 ObjectId，而且 Mongo 失败后会留下没有正文的元数据。
- **回滚是物理删除，不是软删除。** 这时 Postgres 还没有记录，软删除只会留下垃圾正文；直接 `deleteOne({ _id: contentDoc._id })`。
- **回滚失败不要吞掉原始错误。** 如果 `deleteOne` 也失败，至少把两个错误都记录下来。可以先做简单版：回滚放在 `try/catch` 里，原始错误继续抛出。
- **ID 不要 `Number(id)`。** 雪花 ID 超过安全整数范围，整个链路都用 string。
- **`contentLength` 用 `dto.content.length`。** 注意 emoji 等代理对会被算成 2；v1 先接受。

写完 create 后，先不要急着写 Controller，按 T7-8 的方式直接调用 Service 验证。

#### T7-4 findAll：列表只查 Postgres

列表不返回正文，所以只查 `kh_document`，不要查 Mongo。

方法骨架：

```ts
async findAll(query: QueryDocumentDto) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;

  const qb = this.em
    .createQueryBuilder(DocumentEntity, 'doc')
    .where('doc.deleted = :deleted', { deleted: false });

  if (query.title) {
    qb.andWhere('doc.title ILIKE :title', {
      title: `%${query.title}%`,
    });
  }
  if (query.categoryId) {
    qb.andWhere('doc.categoryId = :categoryId', {
      categoryId: query.categoryId,
    });
  }
  // teamId / authorId 同理

  // 注意：status 可能是 0，不能用 if (query.status)
  if (query.status !== undefined) {
    qb.andWhere('doc.status = :status', { status: query.status });
  }

  qb.orderBy('doc.createdAt', 'DESC')
    .skip((page - 1) * pageSize)
    .take(pageSize);

  const [items, total] = await qb.getManyAndCount();
  return { items, total, page, pageSize };
}
```

要点：

- 所有列表查询都必须带 `deleted = false`。
- `title` 用 `ILIKE`，大小写不敏感；`%` 和 `_` 在 v1 不转义，知道有通配符语义即可。
- QueryBuilder 里推荐写实体属性名 `doc.categoryId`、`doc.createdAt`，TypeORM 会映射到数据库列 `category_id`、`created_at`。直接用列名也能跑，但不要两种混着写。
- `status` 是数字 0 时也是合法筛选条件，必须用 `!== undefined`，不能用 truthy 判断。
- `skip/take` 是 TypeORM 的分页写法；`getManyAndCount()` 会同时返回当前页数据和总数。
- `items` 是 `DocumentEntity[]`，天然不带 `content`。

#### T7-5 findOne：元数据 + 正文

步骤：

1. 用 `id + deleted = false` 查 Postgres。
2. 查不到抛 `NotFoundException`（HTTP 404）。
3. 用 `doc.contentId` 查 Mongo 正文，同时带 `deleted: false`。
4. 返回 `{ ...doc, content: contentDoc?.content ?? '' }`。

骨架：

```ts
async findOne(id: string) {
  const doc = await this.em.findOne(DocumentEntity, {
    where: { id, deleted: false },
  });
  if (!doc) {
    throw new NotFoundException(`Document ${id} not found`);
  }

  const contentDoc = await this.contentModel
    .findOne({ _id: doc.contentId, deleted: false })
    .lean();

  return {
    ...doc,
    content: contentDoc?.content ?? '',
  };
}
```

要点：

- `id` 保持 string，查询条件交给 TypeORM 的 `bigintTransformer`。
- Mongo 查询用 `_id: doc.contentId`，Mongoose 会把字符串转成 ObjectId。
- 正文不存在时本版返回空字符串，而不是 404。元数据存在但正文丢了属于数据不一致，v1 先容忍；后面做索引/修复任务时要处理。
- `.lean()` 返回普通对象，避免把 Mongoose Document 的额外行为带进返回值。

#### T7-6 update：分支最多，按顺序写

先查元数据，不存在直接 404。然后按下面几块处理，最后统一 `em.save`。

**6a. 正文变更**

条件用 `dto.content !== undefined`，不要用 `if (dto.content)`，否则空字符串更新会被跳过。

```ts
if (dto.content !== undefined) {
  const contentSummary =
    dto.summary ?? this.buildContentSummary(dto.content);

  const result = await this.contentModel.updateOne(
    { _id: doc.contentId, deleted: false },
    {
      $set: {
        content: dto.content,
        contentLength: dto.content.length,
        contentSummary,
      },
      $inc: { version: 1 },
    },
  );

  if (result.matchedCount === 0) {
    throw new BadRequestException(
      `Document content ${doc.contentId} not found`,
    );
  }

  doc.wordCount = this.countWords(dto.content);
} else if (dto.summary !== undefined) {
  // 6b. 只改摘要：同步 Mongo 的预览字段
  const result = await this.contentModel.updateOne(
    { _id: doc.contentId, deleted: false },
    { $set: { contentSummary: dto.summary } },
  );

  if (result.matchedCount === 0) {
    throw new BadRequestException(
      `Document content ${doc.contentId} not found`,
    );
  }
}
```

要点：

- `matchedCount === 0` 才说明 Mongo 没匹配到；`modifiedCount` 在内容没变化时也可能是 0，不要用它判断“不存在”。
- `$inc: { version: 1 }` 是 Mongo 侧的原子自增。
- 只改 `summary` 时不要动 `version`，也不重算 `wordCount`；但同样要检查 `matchedCount`，否则正文丢了还会继续改 Postgres。
- 正文和 summary 同时传时，以 `dto.summary` 作为新的 `contentSummary`。

**6c. 元数据字段：有传才覆盖**

不要写 `doc.title = dto.title ?? doc.title` 这种“默认回退”，也不要用 truthy 判断。统一用 `!== undefined`：

```ts
if (dto.title !== undefined) doc.title = dto.title;
if (dto.summary !== undefined) doc.summary = dto.summary;
if (dto.categoryId !== undefined) doc.categoryId = dto.categoryId;
if (dto.teamId !== undefined) doc.teamId = dto.teamId;
if (dto.authorId !== undefined) doc.authorId = dto.authorId;
if (dto.coverImage !== undefined) doc.coverImage = dto.coverImage;
if (dto.tags !== undefined) doc.tags = dto.tags;
if (dto.remark !== undefined) doc.remark = dto.remark;
if (dto.isPublic !== undefined) doc.isPublic = dto.isPublic;
if (dto.updateBy !== undefined) doc.updateBy = dto.updateBy;
```

`isPublic` 的 `false`、`status` 的 `0` 都是合法值；用 truthy 会漏更新。

**6d. 状态与发布时间**

```ts
if (dto.status !== undefined) {
  if (
    dto.status === DocumentStatus.Published &&
    doc.status !== DocumentStatus.Published
  ) {
    doc.publishTime = new Date();
  }
  doc.status = dto.status;
}
```

只有“从非发布变成发布”时才写 `publishTime`；已经是发布状态再更新正文，不要重复刷新发布时间。

**6e. 保存并返回**

```ts
const saved = await this.em.save(doc);

if (dto.content !== undefined) {
  return { ...saved, content: dto.content };
}

const contentDoc = await this.contentModel
  .findOne({ _id: doc.contentId, deleted: false })
  .lean();

return {
  ...saved,
  content: contentDoc?.content ?? '',
};
```

这里有一个 v1 的已知缺口：**Mongo 更新成功、Postgres `save` 失败时，没有补偿。** 正文已经变成新版本，但元数据还是旧的。v1 先接受，先想清楚它会造成什么不一致；后面要用 outbox / 补偿任务 / 乐观锁来系统解决，不要在这里假装有跨库事务。

#### T7-7 remove：软删除两边

```ts
async remove(id: string) {
  const doc = await this.em.findOne(DocumentEntity, {
    where: { id, deleted: false },
  });
  if (!doc) {
    throw new NotFoundException(`Document ${id} not found`);
  }

  doc.deleted = true;
  await this.em.save(doc);

  await this.contentModel.updateOne(
    { _id: doc.contentId },
    { $set: { deleted: true } },
  );

  return { id, deleted: true };
}
```

要点：

- Postgres 和 Mongo 都只改 `deleted`，**不物理删除**。
- 所有读取（`findAll`、`findOne`、`update`）都必须带 `deleted = false`，否则软删就形同虚设。
- 如果 Postgres 成功、Mongo 失败，API 已经看不到这篇文档了，但正文还留在 Mongo。v1 不做补偿；知道这个不一致存在即可。
- 软删除后 `content_id` 仍然占用唯一约束。新建文档会生成新的 Mongo `_id` 和新的 `content_id`，所以不会冲突；但不要试图复用旧的 `content_id`。

#### T7-8 不通过 Controller 先自测

T8 才写路由，所以 T7 写完后先直接用 Service 测。可以建一个临时 `.mjs` 文件（验证完删掉，不要提交）：

```ts
// t7-check.mjs
import assert from 'node:assert/strict';
import { getModelToken } from '@nestjs/mongoose';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './dist/app.module.js';
import { DocumentContent } from './dist/document/schemas/document-content.schema.js';
import { DocumentService } from './dist/document/document.service.js';

const app = await NestFactory.createApplicationContext(AppModule);
const service = app.get(DocumentService);

try {
  // 1. create
  const created = await service.create({
    title: 'T7 自测',
    content: '你好 world',
    status: 0,
  });
  assert.equal(typeof created.id, 'string');
  assert.ok(created.contentId);
  assert.equal(created.wordCount, 3);

  // 2. findAll（items 不应有 content）
  const list = await service.findAll({ page: 1, pageSize: 10 });
  assert.equal(list.total >= 1, true);
  assert.equal('content' in list.items[0], false);

  // 3. findOne
  const detail = await service.findOne(created.id);
  assert.equal(detail.content, '你好 world');

  // 4. update：正文 + summary
  const updated = await service.update(created.id, {
    content: '# v2\n\n补充 VPN',
    summary: 'v2',
  });
  assert.equal(updated.content, '# v2\n\n补充 VPN');
  assert.ok(updated.wordCount > 0);

  // 5. remove
  await service.remove(created.id);
  await assert.rejects(() => service.findOne(created.id), /not found/);

  // 6. 回滚：故意传一个非法的 BIGINT，让 Postgres 写入失败
  await assert.rejects(
    () =>
      service.create({
        title: 'rollback-test',
        content: 'ROLLBACK-TEST',
        categoryId: 'not-a-bigint',
      }),
    /bigint|invalid input/i,
  );

  const mongo = app.get(getModelToken(DocumentContent.name));
  const orphans = await mongo.countDocuments({
    content: 'ROLLBACK-TEST',
  });
  assert.equal(orphans, 0);

  console.log('T7 self-check passed');
} finally {
  await app.close();
}
```

运行：

```bash
pnpm build
node t7-check.mjs
```

最后一条回滚测试很关键：Postgres 失败后，Mongo 里不应该留下 `ROLLBACK-TEST` 的孤儿正文。如果留下了，说明 create 的回滚没有生效。

另外可以在 Mongo 里核对 `version`：

```bash
docker exec -it <mongo容器> mongosh -u mongo_user -p mongo_pass123 \
  --authenticationDatabase admin knowledge_hub \
  --eval 'db.document_content.find({ documentId: "<ID>" }).pretty()'
```

更新一次正文后，`version` 应该从 1 变成 2。

#### T7-9 写完后的自查问题

先自己回答，再对照提示：

1. **为什么先写 Mongo 再写 Postgres？反过来会怎样？**
   提示：`content_id` 必须来自 Mongo 的 `_id`，且是 `NOT NULL UNIQUE`；反过来会产生“有元数据、没正文”的孤儿记录。

2. **Postgres 写成功、Mongo 写失败怎么办？本版只处理了其中一半，够不够？**
   提示：create 处理的是“Mongo 成功、Postgres 失败”；update 没有处理“Mongo 成功、Postgres 失败”。v1 靠人工/后续补偿，生产环境需要 outbox、状态机或对账任务。

3. **并发更新同一篇文档，`version` 会不会丢？后面哪一版需要解决？**
   提示：Mongo 的 `$inc` 不会丢自增次数，但正文是“后写覆盖”；Postgres 的 `em.save(doc)` 又是整行覆盖，元数据会丢更新。后面需要乐观锁（`@VersionColumn`）或条件更新。

4. **软删除后，`content_id` 的唯一约束会不会阻止重新创建？这是不是问题？**
   提示：新建文档会生成新的 `_id`，所以不冲突；问题只在于你想复用旧正文的 `content_id` 时。软删除保留旧行是刻意设计，后面恢复/审计会用。

### T8 Controller

五个路由，全部挂在 `/documents`：

| 方法 | 路径 | 入参 | 出参 |
| --- | --- | --- | --- |
| POST | `/documents` | `CreateDocumentDto` | 元数据 + `content` |
| GET | `/documents` | `QueryDocumentDto` | `{ items, total, page, pageSize }` |
| GET | `/documents/:id` | path id | 元数据 + `content` |
| PATCH | `/documents/:id` | `UpdateDocumentDto` | 元数据 + `content` |
| DELETE | `/documents/:id` | path id | `{ id, deleted: true }` |

Controller 只做参数接收和调用 service，不写业务逻辑。

## 4. 验收清单（必须逐条跑）

```bash
docker compose up -d
pnpm install
pnpm build
pnpm start:dev
```

另开终端：

```bash
BASE=http://localhost:3000

# 1. 创建
curl -s -X POST "$BASE/documents" -H 'Content-Type: application/json' -d '{
  "title": "新员工入职指南",
  "content": "# 入职指南\n\n第一周完成环境搭建。",
  "tags": "入职,研发",
  "status": 0
}' | jq
# 期望：id 是字符串；content 回显；wordCount > 0；publishTime 为 null

# 2. 列表
curl -s "$BASE/documents?page=1&pageSize=10&title=入职" | jq
# 期望：items 不含 content；total 正确

# 3. 详情
curl -s "$BASE/documents/<ID>" | jq
# 期望：content 来自 Mongo

# 4. 更新正文
curl -s -X PATCH "$BASE/documents/<ID>" -H 'Content-Type: application/json' -d '{
  "content": "# 入职指南 v2\n\n补充 VPN 申请流程。",
  "summary": "v2 补充 VPN"
}' | jq
# 期望：content 更新；Mongo version 变成 2；wordCount 重算

# 5. 软删
curl -s -X DELETE "$BASE/documents/<ID>" | jq
# 期望：{ id, deleted: true }

# 6. 删除后
curl -s "$BASE/documents/<ID>" | jq
# 期望：404
curl -s "$BASE/documents" | jq '.total'
# 期望：不包含已删文档
```

### 4.1 PowerShell 版（Windows 自带 PowerShell 5.1）

上面的命令是 Bash 写法，PowerShell 里直接跑会失败，主要三个原因：

- `BASE=http://localhost:3000` 是 Bash 变量语法，PowerShell 要用 `$BASE = "..."`。
- PowerShell 的 `curl` 默认是 `Invoke-WebRequest` 的别名，不支持 `-X` / `-d` 这种 curl 参数。要么写 `curl.exe`，要么改用 `Invoke-RestMethod`（推荐，返回值已经解析成对象，也不需要 `jq`）。
- `jq` 在 Windows 上一般没装。

等价的 PowerShell 命令：

```powershell
$BASE = "http://localhost:3000"

# 1. 创建
$body = @{
  title   = "新员工入职指南"
  content = "# 入职指南`n`n第一周完成环境搭建。"
  tags    = "入职,研发"
  status  = 0
} | ConvertTo-Json -Depth 10

$doc = Invoke-RestMethod -Method Post -Uri "$BASE/documents" `
  -ContentType "application/json; charset=utf-8" -Body $body
$doc | ConvertTo-Json -Depth 10
$id = $doc.id

# 2. 列表
$list = Invoke-RestMethod -Method Get `
  -Uri "$BASE/documents?page=1&pageSize=10&title=$([uri]::EscapeDataString('入职'))"
$list | ConvertTo-Json -Depth 10

# 3. 详情
Invoke-RestMethod -Method Get -Uri "$BASE/documents/$id" |
  ConvertTo-Json -Depth 10

# 4. 更新正文
$body = @{
  content = "# 入职指南 v2`n`n补充 VPN 申请流程。"
  summary = "v2 补充 VPN"
} | ConvertTo-Json -Depth 10
Invoke-RestMethod -Method Patch -Uri "$BASE/documents/$id" `
  -ContentType "application/json; charset=utf-8" -Body $body |
  ConvertTo-Json -Depth 10

# 5. 软删
Invoke-RestMethod -Method Delete -Uri "$BASE/documents/$id" |
  ConvertTo-Json

# 6. 删除后：详情 404，列表不含
try {
  Invoke-RestMethod -Method Get -Uri "$BASE/documents/$id" | Out-Null
  Write-Host "FAIL: 期望 404"
} catch {
  Write-Host ("详情状态码: {0}" -f [int]$_.Exception.Response.StatusCode)
}
$after = Invoke-RestMethod -Method Get `
  -Uri "$BASE/documents?title=$([uri]::EscapeDataString('入职'))"
Write-Host ("列表 total: {0}" -f $after.total)
```

注意：

- 字符串里的 `` `n `` 是 PowerShell 的换行转义，不是 Bash 的 `\n`。
- 行尾的反引号 `` ` `` 是 PowerShell 续行符，复制时不要丢。
- 如果保存成 `.ps1` 文件再运行，Windows PowerShell 5.1 要存成 **UTF-8 with BOM**，否则中文会按系统 ANSI 解码，出现乱码或语法错误；直接粘贴到 PowerShell 窗口执行没有这个问题。
- `ConvertTo-Json` 默认会把中文保留为 Unicode，配合 `ContentType` 里的 `charset=utf-8` 提交即可。

数据库侧抽查：

```bash
# 容器名以 docker ps --format "{{.Names}}" 的输出为准；本项目 compose 里是：
#   knowledge_hub_postgres / knowledge_hub_mongodb

# Postgres：id 是 BIGINT，content_id 与 Mongo _id 一致
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub -c "select id, title, content_id, status, deleted from kh_document;"

# Mongo：正文和 version
docker exec -it knowledge_hub_mongodb mongosh -u mongo_user -p mongo_pass123 --authenticationDatabase admin knowledge_hub --eval "db.document_content.find().pretty()"
```

这两个 `docker exec` 命令在 PowerShell 里也能直接粘贴执行（上面已经写成单行，避免 Bash 的 `\` 续行符在 PowerShell 里失效）。

## 5. 常见坑（前端视角）

1. **`synchronize: false`**：改实体不会自动改表。表结构以 `init.sql` 为准。
2. **query 参数是字符串**：没加 `@Type(() => Number)`，`@IsInt()` 会一直 400。
3. **`forbidNonWhitelisted`**：前端多传字段会直接 400。v1 的 `authorId` 是测试用，
   v7 之后必须从 JWT 取，不能信请求体。
4. **BIGINT 精度**：TypeORM 读出来可能是字符串，也可能被驱动转 number；
   transformer 必须统一成 string。API 里也不要 `Number(id)`。
5. **Mongo `_id` ≠ `documentId`**：`_id` 是 ObjectId，存进 `content_id`；
   `documentId` 是雪花 ID，业务查询用。两者别混。
6. **软删除**：所有查询都要带 `deleted = false`，包括详情和更新。
7. **`.env` 加载时机**：`snowflake-id.ts` 在模块 import 时读 `process.env`，
   可能早于 `ConfigModule` 读 `.env`。单机默认值没问题，但要知道这个顺序坑。
8. **不要提前做鉴权**：v1 的 `createBy/authorId` 从 body 来是故意的；
   不要在这版花时间设计权限，v7–v9 会系统解决。
9. **CORS**：v1 不开，用 curl。前端直连时再在 `main.ts` 开。
10. **双写没有事务**：Postgres 和 Mongo 不在一个事务里，只能补偿。
    这是这个架构的固有代价，后面所有版本都要面对。

## 6. 对照参考实现的时机

以下情况可以看：

- 卡住超过 20 分钟，且已经查过 NestJS/TypeORM/Mongoose 文档。
- 自测全部通过，想对比实现差异。

常用命令（在学习工作树里执行）：

```bash
# 看 v1 某个文件
git show origin/v1:src/document/document.service.ts

# 对比你的实现和参考实现（先 commit 才有意义）
git diff origin/v1 -- src/document
```

**不要**直接把参考文件复制过来。review 时我会问为什么这么写。

## 7. 完成标准

- [ ] `pnpm build` 通过
- [ ] 两个容器启动，表/集合/索引正确
- [ ] 五个接口按契约工作
- [ ] 双写失败能回滚 Mongo
- [ ] 软删除在列表/详情/更新都生效
- [ ] ID 全链路是 string
- [ ] 没有提交 `.env` / `node_modules` / `dist` / `volumes`
- [ ] `docs/v1-notes.md` 记录 3 个你踩过的坑

完成后 commit，并打 tag `learn-v1`。然后我们进 v2：文件上传与解析。
