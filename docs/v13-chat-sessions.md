# v13 · 会话与消息落库

> 目标：v11 的 `POST /ai/chat` 是一次性问答——每次请求都从混合检索重新开始，
> 既不保存问题和回答，也没有会话列表 / 历史消息 / 重命名 / 删除接口。
> 本版补齐：
>
> **PostgreSQL 会话与消息表（`kh_ai_session` / `kh_ai_message`）→
> 会话 CRUD + 所属校验 → `/ai/chat` 自动建会话 / 追加一问一答 → 会话 REST 接口**
>
> 参考提交是后端 `3bbd6c2 v13`。参考实现用 LangChain 组织对话；学习版 v11
> 明确选用原生 `fetch` 调 OpenAI 兼容 `/chat/completions`，因此**不引入
> LangChain**，只在现有 `AiChatService` 的检索 / 作答链路上增加可选的
> 用户与会话持久化，保持 v11 的返回字段 `answer` / `sources` 不变，只新增
> `sessionId`。

## 0. 先理解：v12 之后还缺什么

### 0.1 五个缺口

```text
1. 对话无状态：/ai/chat 只接收 content + topK，没有 sessionId；
   每次问答结束即丢，刷新页面无法继续上一轮对话
2. 没有落库表：PG 只有文档 / 用户 / 权限 / 团队相关表，
   没有会话（kh_ai_session）和消息（kh_ai_message）
3. 没有会话管理接口：前端侧边栏需要「我的会话列表 / 新建 / 重命名 /
   历史消息 / 删除」，当前全部缺失
4. 没有归属校验：会话是私有数据，必须按当前登录用户过滤；
   访问别人的 / 不存在的会话都应返回 404，不能靠前端藏按钮
5. 无结果问答没有留痕：v11 检索为空时直接返回固定话术，
   即使已经登录也不会形成会话；本版要把它和正常回答一起落库
```

### 0.2 本版方案总览

```text
浏览器（JWT）
  │
  ├─ GET    /ai/sessions                 → 我的会话分页（updatedAt DESC）
  ├─ POST   /ai/sessions                 → 新建会话（可选 title）
  ├─ GET    /ai/sessions/:id/messages    → 我的某个会话的历史消息
  ├─ PATCH  /ai/sessions/:id             → 重命名
  ├─ DELETE /ai/sessions/:id             → 删除会话 + 消息
  │
  └─ POST   /ai/chat { content, topK?, sessionId? }
       │
       ▼
   JwtAuthGuard → PermissionsGuard（全部要求 search 权限）
       │
       ▼
   AiController：把 @CurrentUser() 和 dto.sessionId 传给 AiChatService
       │
       ▼
   AiChatService.chat(content, topK, user?, sessionId?)
       ├─ content.trim() 为空 → 直接返回「请输入问题。」，不落库
       ├─ HybridRetrievalService.retrieve()
       │    ├─ hits 为空 → 「知识库里没有相关内容。」
       │    │    └─ 有 user 时 appendTurn(用户问题, 固定回答, [])
       │    └─ hits 非空
       │         ├─ 没配 LLM Key → 503（落库之前抛错）
       │         ├─ invokeLlm() 失败 → 503（落库之前抛错）
       │         └─ 成功 → 有 user 时 appendTurn(问题, 回答, 引用 sources)
       │
       ▼
   ChatSessionService.appendTurn(userId, sessionId, question, answer, sources)
       ├─ 有 sessionId → getOwned（不存在 / 别人的 → 404）
       ├─ 无 sessionId → create(自动标题)
       ├─ 标题仍为「新对话」→ 用问题生成标题
       ├─ 更新会话 updatedAt
       ├─ 写 1 条 user 消息 + 1 条 assistant 消息（含 sources JSONB）
       └─ 返回 session
       │
       ▼
   { sessionId, answer, sources }
```

### 0.3 关键设计

**1. 两张表，所有 BIGINT 都挂 `bigintTransformer`**

`kh_ai_session(id, user_id, title, created_at, updated_at)` 与
`kh_ai_message(id, session_id, role, content, sources, created_at)`。
id / user_id / session_id 都是雪花 ID（BIGINT），实体读出必须是 string；
`kh_ai_message.session_id` 外键指向 `kh_ai_session(id) ON DELETE CASCADE`。

**2. 会话归属：所有读写都带 `userId`**

`getOwned(userId, id)` 用 `where: { id, userId }` 查，查不到统一抛
`NotFoundException('会话不存在')`（404）。**管理员没有跨用户查看 / 修改会话的
特权**——会话是私人对话，不是文档审核数据。

**3. 聊天落库的四个边界**

| 场景 | 是否落库 | 说明 |
|------|----------|------|
| 空白问题 | 否 | 不调检索、不调 LLM、不碰会话表；返回传入的 sessionId 或 null |
| 检索无结果 + 已登录 | 是（用户 + 固定回答） | 即使没配 LLM Key 也能落库，sources 写成 `null` |
| 检索有结果 + 没配 Key | 否 | 先抛 503，不能写入半截对话 |
| 检索有结果 + LLM 失败 | 否 | `invokeLlm` 抛错发生在 `appendTurn` 之前 |
| 已登录 + 正常回答 | 是（用户 + 回答 + 引用来源） | sources 保存与响应相同的 `ChatSource[]` |

没有 `user` 参数（直接调用 Service 的单测 / 内部调用）时，整条链路**不访问
数据库**，`sessionId` 原样返回传入值或 `null`。

**4. `sessionId` 的返回值规则**

```text
appendTurn 被调用  → 返回 appendTurn 返回的 session.id
                      （新会话是新建 id；旧会话就是传入 id）
未调用 appendTurn  → 返回传入的 sessionId ?? null
                      （空白问题 / 未登录 / 无 user）
```

前端第一次发 `POST /ai/chat` 不传 `sessionId`，从响应里拿到新 `sessionId`，
后续请求带上它即可续聊。

**5. 自动标题规则**

- 新建会话默认标题 `新对话`（`DEFAULT_TITLE`）；
- `POST /ai/sessions` 的 title：`dto.title?.trim() || DEFAULT_TITLE`，
  再截断到 80 字符；
- `appendTurn` 时如果会话标题仍等于 `DEFAULT_TITLE`，用第一个问题生成标题：
  空白折叠为单空格、去首尾空白；为空则仍是 `新对话`；超过 30 字符取前 30 字
  加中文省略号 `…`（总长 31）；
- 用户手动改过标题（不等于 `新对话`）后，后续聊天不再覆盖标题。

**6. 消息顺序与分页**

- 消息列表 `order: { createdAt: 'ASC', id: 'ASC' }`——`createdAt` 是 timestamp，
  同一次 `save([userMsg, assistantMsg])` 可能拿到相同时间，用 id 兜底保证
  user 在 assistant 前；
- 会话列表 `order: { updatedAt: 'DESC' }`，每次 `appendTurn` 都刷新
  `updatedAt`，所以刚聊过的会话排最前；
- 会话列表分页 `page` 默认 1、`pageSize` 默认 20（最大 100），返回
  `{ items, total, page, pageSize }`。

**7. 权限：全部复用 `search` 权限码**

v11 的 `/rag/search`、`/ai/chat` 已经要求 `PermissionCode.search`。本版新增的
5 个会话接口同样挂 `@RequirePermission(PermissionCode.search)`，不新增权限种
子、不改 `init.sql` 的权限数据。无 token → 401；有 token 但被回收 `search`
权限 → 403。

### 0.4 与参考实现的关系

| 项目 | 参考实现 `3bbd6c2` | 学习版 v13 |
|------|---------------------|------------|
| LLM 调用 | LangChain | **保持 v11 原生 fetch**，不引入 LangChain；只改 `chat` 的参数、分支与落库 |
| ChatSource | 抽到 `chat.types.ts` 并重导出 | 一致；保证已有 `import type { ChatSource } from './ai-chat.service.js'` 不破 |
| 表结构 / 实体 | `kh_ai_session` / `kh_ai_message`，雪花 ID + transformer | 一致 |
| `ChatSessionService` | `@InjectEntityManager`，方法语义见 T3 | 一致（方法名、错误文案、返回值都对齐） |
| REST 路由 | `/ai/sessions*`，全部 `search` 权限 | 一致 |
| `chat` 签名 | `chat(question, topK, user?, sessionId?)` | 一致；`user` 由 Controller 的 `@CurrentUser()` 传入 |
| 返回结构 | `{ sessionId, answer, sources }` | 一致；`sessionId` 是新增字段，`answer/sources` 字段名不变 |
| 无 Key 行为 | hits 非空时 503，且不落库 | 与 v11 一致（文案沿用学习版） |
| 无 user 调用 | 不落库 | 一致 |
| 已有 `sources` 形状 | `{ index, documentId, documentTitle, heading, excerpt, score }` | 保持一致，直接 JSONB 落库 |

### 0.5 五条工程原则

1. **先归属后操作**：除 `chat` 的既有调用顺序外，读消息 / 改名 / 删除都先
   `getOwned`；查询条件写 `{ id, userId }`，不要先查出来再在 JS 里比 userId。
2. **失败不落半截**：空白、无 Key、LLM 异常都不写会话 / 消息；一次成功的
   `appendTurn` 才同时写 user + assistant 两条消息。
3. **DTO 只管格式，Service 做归一化**：query 字符串转数字靠 `@Type(() => Number)`；
   title 的 trim / 截断、问题标题的折叠 / 省略号都在 Service 做。
4. **表结构只认 `init.sql`**：TypeORM `synchronize: false`，实体只是映射；
   已存在的 PG 数据卷要手动重放新增 DDL。
5. **向后兼容**：`/ai/chat` 原来字段 `answer` / `sources` 不改名、不改形状，
   只新增 `sessionId`；原有 v11 单元测试只补 `sessionId` 断言。

## 1. 交付范围与目录

```text
init-scripts/postgresql/init.sql        # 修改：追加 v13 两张表 + 两个索引
src/
├── app.module.ts                       # 修改：entities 注册两个 AI 实体
└── ai/
    ├── chat.types.ts                   # 新增：ChatSource 接口
    ├── entities/
    │   ├── ai-session.entity.ts        # 新增：kh_ai_session 实体
    │   └── ai-message.entity.ts        # 新增：kh_ai_message 实体
    ├── dto/
    │   ├── chat.dto.ts                 # 修改：+ 可选 sessionId
    │   └── session.dto.ts              # 新增：Query/Create/UpdateSessionDto
    ├── chat-session.service.ts         # 新增：会话 CRUD + appendTurn
    ├── chat-session.service.spec.ts    # 新增：会话服务单测
    ├── ai-chat.service.ts              # 修改：ChatSource 迁移 + user/sessionId 落库
    ├── ai-chat.service.spec.ts         # 修改：补 sessions mock 与新断言
    ├── ai.controller.ts                # 修改：chat 传 user/sessionId + 5 个会话路由
    └── ai.module.ts                    # 修改：providers 加 ChatSessionService
```

不新增 Nest 模块，不新增权限种子，不改前端可感知的既有字段。

---

## 2. T1 数据库表与实体

### 2.1 `init.sql` 追加 DDL

在 `init-scripts/postgresql/init.sql` 末尾（v9 团队种子之后）追加：

```sql
-- ---------------------------------------------------------------------------
-- v13 AI 会话与消息
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS kh_ai_session (
    id BIGINT PRIMARY KEY,                          -- 会话 ID（雪花）
    user_id BIGINT NOT NULL,                        -- 所属用户 → kh_user.id
    title VARCHAR(80) NOT NULL,                     -- 会话标题
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kh_ai_session_user_updated
    ON kh_ai_session(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS kh_ai_message (
    id BIGINT PRIMARY KEY,                          -- 消息 ID（雪花）
    session_id BIGINT NOT NULL REFERENCES kh_ai_session(id) ON DELETE CASCADE,
    role VARCHAR(16) NOT NULL,                      -- user / assistant
    content TEXT NOT NULL,                          -- 问题或回答正文
    sources JSONB,                                  -- 回答引用来源快照；无引用为 NULL
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kh_ai_message_session_id
    ON kh_ai_message(session_id, created_at);
```

注意：

- 所有语句都是幂等的（`IF NOT EXISTS`），已有数据卷重放整个 `init.sql` 不会
  破坏既有种子数据；
- `user_id` 不设外键到 `kh_user`（参考实现如此）；用户删除也不会级联删会话，
  但查询始终按当前登录 userId 过滤；
- `sources` 用 `JSONB` 而不是 `TEXT`，便于以后 SQL 查询 / 统计引用；
- `session_id` 有 `ON DELETE CASCADE`，但 `ChatSessionService.remove` 仍会
  显式先删消息（见 T3），双保险。

### 2.2 `AiSessionEntity`

新建 `src/ai/entities/ai-session.entity.ts`：

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';

@Entity('kh_ai_session')
export class AiSessionEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ name: 'user_id', type: 'bigint', transformer: bigintTransformer })
  userId: string;

  @Column({ type: 'varchar', length: 80 })
  title: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;
}
```

### 2.3 `AiMessageEntity`

新建 `src/ai/entities/ai-message.entity.ts`：

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';
import type { ChatSource } from '../chat.types.js';

@Entity('kh_ai_message')
export class AiMessageEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ name: 'session_id', type: 'bigint', transformer: bigintTransformer })
  sessionId: string;

  @Column({ type: 'varchar', length: 16 })
  role: 'user' | 'assistant';

  @Column({ type: 'text' })
  content: string;

  /** 回答引用来源；用户消息或没有引用时为 null */
  @Column({ type: 'jsonb', nullable: true })
  sources: ChatSource[] | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;
}
```

注意：

- 实体字段用驼峰 `userId` / `sessionId` / `createdAt`，映射到数据库蛇形列名；
  TypeORM 查询条件里也用驼峰属性名；
- `@PrimaryColumn` 不用 `@PrimaryGeneratedColumn`：id 由业务层用
  `nextSnowflakeId()` 生成；
- 所有 BIGINT 列都必须挂 `bigintTransformer`，否则读出来是 number 会丢精度；
- `ChatSource` 用 `import type`，不要在实体里重新定义一份；
- 本版 T1 先建实体文件，`ai-chat.service.ts` 里原有的 `ChatSource` 接口可以先
  不动，等 T2 再抽到 `chat.types.ts`。如果先写实体，也可以同步完成 T2 的
  `chat.types.ts`，避免 build 找不到类型。

### 2.4 自测（需要 PG 已启动）

已有数据卷需要手动应用 DDL：

```bash
cd /d/AI-agent/knowledge-hub-learning
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub < init-scripts/postgresql/init.sql
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub -c "\d kh_ai_session"
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub -c "\d kh_ai_message"
```

确认两张表、两个索引、外键 `ON DELETE CASCADE` 都存在。此步先不启动应用，
因为实体还没注册进 AppModule。

---

## 3. T2 `ChatSource` 类型与 DTO

### 3.1 抽出 `src/ai/chat.types.ts`

新建 `src/ai/chat.types.ts`，把 `ai-chat.service.ts` 里的 `ChatSource` 接口原样
搬过来：

```ts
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
```

然后在 `ai-chat.service.ts`：

- 删除原来的 `export interface ChatSource { ... }`；
- 增加 `import type { ChatSource } from './chat.types.js';`
- 增加 `export type { ChatSource } from './chat.types.js';`

最后一条是为了兼容已有外部导入（包括测试里可能
`import type { ChatSource } from './ai-chat.service.js'`），类型形状完全不变。

### 3.2 `ChatDto` 增加可选 `sessionId`

修改 `src/ai/dto/chat.dto.ts`：

```ts
/** RAG 对话请求 */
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

  /** 续聊会话 ID；不传则由后端自动新建会话 */
  @IsOptional()
  @IsString()
  sessionId?: string;
}
```

注意：

- `sessionId` 校验为字符串即可，不要求 `@IsNotEmpty()`（与参考实现一致）；
- 空字符串 `sessionId: ""` 会通过 DTO，在 Service 里按 falsy 当作「没传」，
  从而新建会话；不存在的非空字符串则走 404；
- 全局开启了 `forbidNonWhitelisted: true`，前端多传字段会 400。

### 3.3 `src/ai/dto/session.dto.ts`

新建：

```ts
import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** 我的会话分页查询 */
export class QuerySessionDto {
  /** 页码，默认 1 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  /** 每页条数，默认 20，最大 100 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;
}

/** 新建会话 */
export class CreateSessionDto {
  /** 可选标题；不传 / 空白时使用默认标题「新对话」 */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  title?: string;
}

/** 重命名会话 */
export class UpdateSessionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  title: string;
}
```

注意：

- query 参数来自 URL，全是字符串，必须 `@Type(() => Number)` 才能过 `@IsInt()`；
- 默认值 `= 1` / `= 20` 在全局 `ValidationPipe({ transform: true })` 下生效；
  Service 里仍要写 `query.page ?? 1` 兜底直接调用；
- `CreateSessionDto.title` 可省略；`UpdateSessionDto.title` 必填且长度 1–80；
- `UpdateSessionDto` 只校验长度，`"   "` 这种纯空白会通过 DTO，Service 里会
  trim 成空串（与参考实现一致，见 §12 已知限制）。

### 3.4 T2 验收

```bash
pnpm build
```

---

## 4. T3 `ChatSessionService`（核心业务逻辑，按步骤完成）

> 这是本版最主要的业务逻辑，请按下面的方法顺序逐步实现，每一步先想清楚
> 「查询条件 / 返回值 / 异常分支」再写代码。下面的代码块是骨架和关键片段，
> 不是完整实现，需要你补全。

新建 `src/ai/chat-session.service.ts`。需要的依赖：

```ts
import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import type { EntityManager } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import { AiMessageEntity } from './entities/ai-message.entity.js';
import { AiSessionEntity } from './entities/ai-session.entity.js';
import type { ChatSource } from './chat.types.js';
import type {
  CreateSessionDto,
  QuerySessionDto,
  UpdateSessionDto,
} from './dto/session.dto.js';

const DEFAULT_TITLE = '新对话';
const QUESTION_TITLE_LEN = 30;
const SESSION_TITLE_LEN = 80;
```

类骨架：

```ts
@Injectable()
export class ChatSessionService {
  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
  ) {}
  // 方法按下面 4.1 ~ 4.5 的顺序实现
}
```

不需要 `TypeOrmModule.forFeature`：`@InjectEntityManager()` 注入的是
`TypeOrmModule.forRootAsync` 创建的默认 `EntityManager`，能操作所有已注册实体。

### 4.1 标题归一化：`titleFromQuestion(question: string): string`

步骤：

1. `question.replace(/\s+/g, ' ').trim()`，把换行、连续空格折叠成一个空格；
2. 结果为空 → 返回 `DEFAULT_TITLE`；
3. 长度 `> 30` → 返回 `text.slice(0, 30) + '…'`（中文省略号，一个字符）；
4. 否则原样返回。

骨架：

```ts
private titleFromQuestion(question: string): string {
  const text = question.replace(/\s+/g, ' ').trim();
  if (!text) return DEFAULT_TITLE;
  // TODO: 超过 QUESTION_TITLE_LEN 时截断并加 '…'
}
```

自问：为什么先折叠空白再截断？避免标题里带换行导致前端列表错位，也避免
前 30 字全是空格。

### 4.2 归属查询：`private async getOwned(userId: string, id: string)`

步骤：

1. `this.em.findOne(AiSessionEntity, { where: { id, userId } })`；
2. 返回 `null` → 抛 `new NotFoundException('会话不存在')`；
3. 否则返回 session 实体。

骨架：

```ts
private async getOwned(userId: string, id: string): Promise<AiSessionEntity> {
  const session = await this.em.findOne(AiSessionEntity, {
    where: { id, userId },
  });
  if (!session) {
    throw new NotFoundException('会话不存在');
  }
  return session;
}
```

关键点：`where` 同时带 `id` 和 `userId`，别人的会话与不存在的会话走同一个
404，不泄露「这个 ID 存在但不属于你」。**不要**给管理员开后门。

### 4.3 会话列表：`pageMine(userId: string, query: QuerySessionDto)`

步骤：

1. `const page = query.page ?? 1;`、`const pageSize = query.pageSize ?? 20;`
2. 调 `this.em.findAndCount(AiSessionEntity, { ... })`：
   - `where: { userId }`
   - `order: { updatedAt: 'DESC' }`
   - `skip: (page - 1) * pageSize`
   - `take: pageSize`
3. 解构 `const [items, total] = ...`，返回 `{ items, total, page, pageSize }`。

骨架：

```ts
async pageMine(userId: string, query: QuerySessionDto) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const [items, total] = await this.em.findAndCount(AiSessionEntity, {
    where: { userId },
    order: { updatedAt: 'DESC' },
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { items, total, page, pageSize };
}
```

自问：`total` 是过滤后的总数还是当前页条数？`findAndCount` 返回的是满足
`where` 的总数；`skip/take` 不影响 `total`。分页返回值的 `page` / `pageSize`
是数字，不要从 DTO 里拿字符串。

### 4.4 新建会话：`create(userId: string, dto: CreateSessionDto)`

步骤：

1. `const title = dto.title?.trim() || DEFAULT_TITLE;`
2. 用 `this.em.create(AiSessionEntity, { ... })` 构造实体：
   - `id: nextSnowflakeId()`
   - `userId`
   - `title: title.slice(0, SESSION_TITLE_LEN)`
3. `return this.em.save(session);`

骨架：

```ts
async create(userId: string, dto: CreateSessionDto) {
  const title = dto.title?.trim() || DEFAULT_TITLE;
  // TODO: em.create(AiSessionEntity, { id, userId, title 截断到 80 })
  // TODO: return em.save(session)
}
```

注意：

- 不要用 `new AiSessionEntity()` 手写 `createdAt/updatedAt`，交给
  `@CreateDateColumn` / `@UpdateDateColumn` 和数据库默认值；
- 标题 trim 后为空（如 `"   "`）回落到 `新对话`；
- 即使 DTO 已限制 80，Service 仍截断一次，防止直接调用 Service 绕过校验；
- `id` 必须提前生成，因为 `appendTurn` 新建会话后要立刻拿 `session.id` 写消息。

### 4.5 重命名：`rename(userId: string, id: string, dto: UpdateSessionDto)`

步骤：

1. `const session = await this.getOwned(userId, id);`
2. `session.title = dto.title.trim().slice(0, SESSION_TITLE_LEN);`
3. `return this.em.save(session);`

骨架：

```ts
async rename(userId: string, id: string, dto: UpdateSessionDto) {
  const session = await this.getOwned(userId, id);
  // TODO: trim + 截断，保存并返回
}
```

注意：必须走 `getOwned`，不能直接 `update(AiSessionEntity, { id }, ...)`，否则
会改到别人的会话。`@UpdateDateColumn` 会在 save 时更新 `updatedAt`。

### 4.6 删除会话：`remove(userId: string, id: string)`

步骤：

1. `await this.getOwned(userId, id);`（不存在 / 别人的 → 404，后面不执行）；
2. 先删消息：`await this.em.delete(AiMessageEntity, { sessionId: id });`
3. 再删会话：`await this.em.delete(AiSessionEntity, { id });`
4. 返回 `{ message: '已删除' }`。

骨架：

```ts
async remove(userId: string, id: string) {
  await this.getOwned(userId, id);
  // TODO: 先 delete AiMessageEntity（条件 sessionId: id）
  // TODO: 再 delete AiSessionEntity（条件 id）
  return { message: '已删除' };
}
```

注意：

- 顺序不能反：虽然数据库有 `ON DELETE CASCADE`，但显式删消息与参考实现一致，
  也避免以后去掉外键时残留孤儿消息；
- `delete` 的条件对象用实体属性名 `sessionId`，不是数据库列名 `session_id`；
- 本方法不做事务；参考实现也未包事务，删除失败的概率很低，记录在 §12。

### 4.7 历史消息：`listMessages(userId: string, sessionId: string)`

步骤：

1. `await this.getOwned(userId, sessionId);`（先验证会话属于当前用户）；
2. `return this.em.find(AiMessageEntity, { where: { sessionId }, order: { createdAt: 'ASC', id: 'ASC' } });`

骨架：

```ts
async listMessages(userId: string, sessionId: string) {
  await this.getOwned(userId, sessionId);
  return this.em.find(AiMessageEntity, {
    where: { sessionId },
    order: { createdAt: 'ASC', id: 'ASC' },
  });
}
```

注意：

- 不要忘记先 `getOwned`：否则拿到别人的 sessionId 就能读消息；
- `createdAt` 相同的情况下用 `id` 升序兜底（雪花 ID 递增），保证同一轮
  `user` 消息排在 `assistant` 前；
- 返回数组，不分页（会话内消息量小；如以后需要再扩展）。

### 4.8 追加一轮对话：`appendTurn(...)`

签名：

```ts
async appendTurn(
  userId: string,
  sessionId: string | undefined,
  question: string,
  answer: string,
  sources: ChatSource[],
): Promise<AiSessionEntity>
```

步骤（按这个顺序写）：

1. **取会话**：
   - 有 `sessionId`（非空字符串）→ `const session = await this.getOwned(userId, sessionId);`
   - 没有 `sessionId` → `const session = await this.create(userId, { title: this.titleFromQuestion(question) });`
2. **补标题**：如果 `session.title === DEFAULT_TITLE`，把标题改成
   `this.titleFromQuestion(question)`（已有自定义标题不改）。
3. **刷新排序时间**：`session.updatedAt = new Date(); await this.em.save(session);`
4. **构造两条消息**（都通过 `this.em.create(AiMessageEntity, {...})`）：
   - 用户消息：`id: nextSnowflakeId()`、`sessionId: session.id`、`role: 'user'`、
     `content: question`（不要写 `sources`，保持 undefined → 数据库 NULL）；
   - 助手消息：`id: nextSnowflakeId()`、`sessionId: session.id`、
     `role: 'assistant'`、`content: answer`、
     `sources: sources.length ? sources : null`。
5. **一次批量保存**：`await this.em.save([userMessage, assistantMessage]);`
6. `return session;`

骨架：

```ts
async appendTurn(
  userId: string,
  sessionId: string | undefined,
  question: string,
  answer: string,
  sources: ChatSource[],
): Promise<AiSessionEntity> {
  // 1) 取会话 / 新建会话
  // 2) 若 session.title === DEFAULT_TITLE → 用问题重设标题
  // 3) 更新 updatedAt 并 save
  // 4) create 两条消息
  // 5) em.save([userMessage, assistantMessage])
  // 6) return session
}
```

注意：

- `question` 已经是 `AiChatService` trim 过的文本；`appendTurn` 自己不再改
  `content`，保持用户原始问题（仅去掉首尾空白）；
- `sources` 为空数组时落库必须是 `null`，不是 `[]`（参考实现如此，且和用户
  消息的 NULL 一致）；
- 两条消息的 `id` 要分别调用两次 `nextSnowflakeId()`，不能共用；
- 新建会话时 `create` 已把标题设成 `titleFromQuestion(question)`；若问题为空
  标题仍是 `新对话`，第 2 步再赋一次也一样；
- 不要在 `appendTurn` 里校验问题是否空白——那是 `AiChatService` 的职责；
  单独调用 `appendTurn` 时空问题只会得到默认标题，不抛错；
- `em.save([a, b])` 只发一次保存数组请求；如果分别 save，失败时可能只存了
  用户消息而没有回答。

### 4.9 T3 自测与思考题

单元测试在 T7 写，这里先用思考题自查：

1. `getOwned` 为什么用 `{ id, userId }` 而不是先 `findOne({ id })` 再比较
   `session.userId === userId`？（提示：信息泄露 + 多一次判断分支）
2. 管理员调用 `DELETE /ai/sessions/:id` 删除普通用户的会话，会发生什么？
   为什么这是预期行为？
3. 已有会话标题叫「新对话」，用户又发了一轮对话，标题会怎么变？
   如果标题已经被 PATCH 成「入职咨询」，再聊天标题会变吗？
4. 没有 `sessionId` 时 `appendTurn` 先 `create` 再追加消息；如果后续写消息
   失败，数据库里可能留下什么？这对应 §12 哪条限制？
5. `sources` 传 `[]` 和传非空数组时，数据库里分别是什么值？为什么不能写
   `sources` 为 `[]`？

---

## 5. T4 `AiChatService` 接入落库

### 5.1 依赖与签名

修改 `src/ai/ai-chat.service.ts`：

1. 增加导入：

```ts
import type { AuthUser } from '../auth/auth-user.interface.js';
import { ChatSessionService } from './chat-session.service.js';
```

2. 删除本地 `ChatSource` 接口，改成 T2 的导入 + 重导出（见 §3.1）。
3. 构造函数增加第三个依赖（放在最后，减少既有测试改动）：

```ts
constructor(
  config: ConfigService,
  private readonly retrieval: HybridRetrievalService,
  private readonly sessions: ChatSessionService,
) {
  // 现有 apiKey / baseUrl / model / timeoutMs 初始化保持不变
}
```

Nest 按 token 注入，参数顺序不影响 DI；单测里需要给第三个参数传 mock。

4. 修改 `chat` 签名与返回类型：

```ts
async chat(
  question: string,
  topK = 5,
  user?: AuthUser,
  sessionId?: string,
): Promise<{ sessionId: string | null; answer: string; sources: ChatSource[] }>
```

### 5.2 分支改造（按顺序）

**分支 A：空白问题**

在 `const trimmed = question.trim();` 后：

```ts
if (!trimmed) {
  return {
    sessionId: sessionId ?? null,
    answer: '请输入问题。',
    sources: [] as ChatSource[],
  };
}
```

不调检索、不调 LLM、不调 `sessions.appendTurn`。如果请求里带了
`sessionId`，原样返回；没带返回 `null`。

**分支 B：检索无结果**

现有逻辑是返回固定话术 `知识库里没有相关内容。`。改造后：

```ts
if (!hits.length) {
  const answer = '知识库里没有相关内容。';
  const sources: ChatSource[] = [];
  // TODO: 如果 user 存在，调用 sessions.appendTurn(
  //   user.userId, sessionId, trimmed, answer, sources
  // )
  // TODO: 计算 sessionId 返回值并 return { sessionId, answer, sources }
}
```

注意：

- 这个分支在「检查 apiKey」之前，所以**没配 Key 也能把无结果问答落库**；
- 因为 `sources` 为空数组，`appendTurn` 落库时 assistant 消息 sources 为
  `null`；
- 未登录（`user` 为 undefined）时不要碰数据库，返回
  `sessionId: sessionId ?? null`。

**分支 C：有结果但没配 Key**

保持现有 `if (!this.apiKey) throw new ServiceUnavailableException(...)` 位置
不变——它必须发生在任何 `appendTurn` 调用之前。这样 503 时不会产生空会话或
半截消息。

**分支 D：调用 LLM 与成功落库**

现有逻辑：

```ts
const context = this.buildContext(hits);
const answer = await this.invokeLlm(trimmed, context);
const sources = this.toCitedSources(answer, hits);
```

接着：

```ts
// TODO: user 存在时调用
//   const session = await this.sessions.appendTurn(
//     user.userId, sessionId, trimmed, answer, sources,
//   )
// TODO: 返回 { sessionId: ..., answer, sources }
```

注意：

- `invokeLlm` 抛异常（超时 / 非 2xx / 返回格式错误）会直接冒泡成 503，
  不会执行到 `appendTurn`，所以不会写半截对话；
- 传给 `appendTurn` 的问题必须是 `trimmed`，不是原始 `question`；
- 传给 `appendTurn` 的来源是 `sources`（经过引用过滤 / 摘录截断后的
  `ChatSource[]`），不是全部 `hits`；
- 日志可以保留原样，也可以在日志中补充 `sessionId`（非必须）。

### 5.3 返回值统一公式

两个落库分支都按下面的公式算 `sessionId`：

```ts
const returnedSessionId = session?.id ?? sessionId ?? null;
```

其中 `session` 是 `appendTurn` 的返回值（或者 `null`，表示没调 `appendTurn`）。
不要写成 `return { sessionId: sessionId ?? null }`——第一次提问时前端没有传
`sessionId`，真正的新 id 在 `session.id` 里。

### 5.4 需要同步更新的既有单测（先保证可编译 / 可运行）

`src/ai/ai-chat.service.spec.ts` 的 `createService` 需要增加第三个 mock：

```ts
const sessions = { appendTurn: vi.fn() };
const service = new AiChatService(
  createConfig(configValues),
  retrieval as unknown as HybridRetrievalService,
  sessions as unknown as ChatSessionService,
);
```

并返回 `sessions` 方便断言。原有 9 条测试中每个返回对象断言都要加上
`sessionId: null`（现有调用都不带 `user`，所以不会调用 `appendTurn`）。
T7 再补新测试。

### 5.5 T4 自查

- 空白问题且传了 `sessionId: 's1'`，响应里的 `sessionId` 是 `'s1'` 还是
  `null`？有没有调用 `appendTurn`？
- 检索无结果、`user` 存在、`sessionId` 不存在 → 哪个分支报 404？
  `appendTurn` 内部先 `getOwned` 再抛错，没有写消息，对吗？
- 检索有结果、`user` 存在、没有 `sessionId`，`appendTurn` 返回
  `{ id: 'new-1' }`，响应 `sessionId` 应该是什么？
- 检索有结果、没有 `user`，原 v11 行为变化了吗？

---

## 6. T5 Controller 路由

修改 `src/ai/ai.controller.ts`。

### 6.1 依赖与导入

- 从 `@nestjs/common` 增加 `Delete, Get, Param, Patch, Query`；
- 增加 `CurrentUser`、`AuthUser`、`ChatSessionService`、`QuerySessionDto`、
  `CreateSessionDto`、`UpdateSessionDto` 的导入；
- 构造函数增加 `private readonly sessions: ChatSessionService`。

### 6.2 修改 `POST /ai/chat`

```ts
@Post('ai/chat')
@RequirePermission(PermissionCode.search)
chat(@Body() dto: ChatDto, @CurrentUser() user: AuthUser) {
  return this.aiChat.chat(dto.content, dto.topK ?? 5, user, dto.sessionId);
}
```

注意：`CurrentUser` 来自 `../auth/decorators/current-user.decorator.js`，
全局 `JwtAuthGuard` 已保证 `request.user` 存在；不要再手写从 header 解析 token。

### 6.3 新增 5 个会话接口

```ts
@Get('ai/sessions')
@RequirePermission(PermissionCode.search)
listSessions(@CurrentUser() user: AuthUser, @Query() query: QuerySessionDto) {
  return this.sessions.pageMine(user.userId, query);
}

@Post('ai/sessions')
@RequirePermission(PermissionCode.search)
createSession(@CurrentUser() user: AuthUser, @Body() dto: CreateSessionDto) {
  return this.sessions.create(user.userId, dto);
}

@Get('ai/sessions/:id/messages')
@RequirePermission(PermissionCode.search)
listSessionMessages(
  @CurrentUser() user: AuthUser,
  @Param('id') id: string,
) {
  return this.sessions.listMessages(user.userId, id);
}

@Patch('ai/sessions/:id')
@RequirePermission(PermissionCode.search)
renameSession(
  @CurrentUser() user: AuthUser,
  @Param('id') id: string,
  @Body() dto: UpdateSessionDto,
) {
  return this.sessions.rename(user.userId, id, dto);
}

@Delete('ai/sessions/:id')
@RequirePermission(PermissionCode.search)
deleteSession(
  @CurrentUser() user: AuthUser,
  @Param('id') id: string,
) {
  return this.sessions.remove(user.userId, id);
}
```

检查点：

- 控制器是 `@Controller()`（没有前缀），所以路径必须写完整的 `ai/...`；
- 5 个会话路由和 `/ai/chat` 一样都挂 `PermissionCode.search`；
- `GET /ai/sessions` 与 `GET /ai/sessions/:id/messages` 路径段数不同，不会冲突；
  但建议按「集合路由在前、带参路由在后」的顺序排放，可读性更好；
- `@Param('id')` 永远是字符串，直接传给 Service；不要转 number（雪花 ID 会丢
  精度）；
- 不需要 `@Roles(...)`，有 `search` 权限的普通用户、审核员、管理员都能用，
  数据范围由 `userId` 隔离。

---

## 7. T6 模块与实体注册

### 7.1 `src/ai/ai.module.ts`

providers 增加 `ChatSessionService`：

```ts
@Module({
  imports: [PipelineModule],
  controllers: [AiController],
  providers: [
    AiChatService,
    HybridRetrievalService,
    RerankerService,
    ChatSessionService,
  ],
})
export class AiModule {}
```

不需要 `exports`（只在本模块内使用），也不需要 import 其他模块。

### 7.2 `src/app.module.ts`

导入两个实体并加入 TypeORM `entities` 数组：

```ts
import { AiSessionEntity } from './ai/entities/ai-session.entity.js';
import { AiMessageEntity } from './ai/entities/ai-message.entity.js';

// TypeOrmModule.forRootAsync → useFactory 内：
entities: [
  DocumentEntity,
  DocumentReviewEntity,
  UserEntity,
  RoleEntity,
  UserRoleEntity,
  PermissionEntity,
  RolePermissionEntity,
  UserPermissionEntity,
  TeamEntity,
  TeamMemberEntity,
  AiSessionEntity,
  AiMessageEntity,
],
```

注意：

- 漏注册实体会在运行时报 `EntityMetadataNotFoundError` / 启动时元数据缺失，
  `pnpm build` 不一定能提前发现，E2E 启动时注意看日志；
- `synchronize: false` 保持不变，建表只走 `init.sql`；
- 导入路径用 `.js` 后缀（ESM 项目约定）。

### 7.3 T6 验收

```bash
pnpm build
```

---

## 8. T7 单元测试 + build / lint / test

### 8.1 `ai-chat.service.spec.ts` 更新与扩展

在 §5.4 的基础上：

- `createService` 返回 `{ service, retrieval, sessions }`；
- 默认让 `sessions.appendTurn` 返回一个会话对象，例如
  `vi.fn().mockResolvedValue({ id: 'session-new' })`；
- 原有 9 条测试的期望对象都加 `sessionId: null`，无 `user` 时断言
  `sessions.appendTurn` 未被调用。

新增至少覆盖：

1. 空白问题带 `user` + 传入 `sessionId`：返回该 `sessionId`、提示话术，
   不调检索 / LLM / `appendTurn`；
2. 检索无结果 + `user`：调用 `appendTurn(user.userId, sessionId, trimmed,
   '知识库里没有相关内容。', [])`，返回 `appendTurn` 给出的新 `sessionId`；
3. 检索无结果 + 无 `user`：不调用 `appendTurn`，`sessionId` 为 `null`；
4. 有结果但没 Key + `user`：抛 `ServiceUnavailableException`，
   `appendTurn` 未调用；
5. LLM 失败 + `user`：抛 `ServiceUnavailableException`，`appendTurn` 未调用；
6. 成功回答 + `user`：`appendTurn` 收到 userId / sessionId / trimmed 问题 /
   answer / 被引用 `sources`，响应返回 `session.id`；
7. 成功回答 + 无 `user`：不调用 `appendTurn`，`sessionId` 为 `null`；
8. 成功回答 + `user` + 已有 `sessionId`：`appendTurn` 返回同一 id，响应沿用。

### 8.2 新建 `chat-session.service.spec.ts`

用假 `EntityManager` 替代数据库：

```ts
function createEm() {
  return {
    findAndCount: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn((_entity: unknown, data: unknown) => data),
    save: vi.fn(async (value: unknown) => value),
    delete: vi.fn().mockResolvedValue({ affected: 1 }),
  };
}

function createService() {
  const em = createEm();
  const service = new ChatSessionService(em as unknown as EntityManager);
  return { service, em };
}
```

至少覆盖：

1. `create`：不传 title → `新对话`；带首尾空格 → trim；超过 80 → 截断到 80；
   `em.create` 传入 `id`（非空字符串）、`userId`；
2. `pageMine`：默认 page=1 / pageSize=20、`where.userId`、`order.updatedAt =
   'DESC'`、`skip=0,take=20`；page=2&pageSize=10 → `skip=10,take=10`；返回
   `{ items, total, page, pageSize }`；
3. `rename`：先 `findOne({ where: { id, userId } })`，trim + 截断后 save；
   查不到 → `NotFoundException`；别人的会话查不到同样 404；
4. `remove`：先 query 归属，再按顺序 `delete(AiMessageEntity, { sessionId })`
   → `delete(AiSessionEntity, { id })`，返回 `{ message: '已删除' }`；
   `findOne` 为 null 时不调用任何 delete 并抛 404；
5. `listMessages`：先归属校验，再 `find` 带
   `order: { createdAt: 'ASC', id: 'ASC' }`；非本人 / 不存在 → 404；
6. `appendTurn`（无 sessionId）：走新建流程，标题来自问题（超 30 截断加 `…`、
   空白折叠）；保存会话 + 批量保存两条消息；返回会话；
7. `appendTurn`（已有 sessionId）：不新建会话；默认标题被问题覆盖；自定义
   标题保留；`updatedAt` 被刷新；写入的两条消息 role/content/sessionId 正确；
8. `appendTurn` sources：非空数组原样落库；空数组落 `null`；用户消息不写
   sources（undefined / null）；
9. `titleFromQuestion` 通过 `create` / `appendTurn` 间接验证：多空白 /
   换行折叠、空串回落默认标题、30 字边界（30 不截断，31 截断成 30 + `…`）；
10. 归属校验贯穿：`rename` / `remove` / `listMessages` / `appendTurn`
    使用别人的 sessionId 全部 404，且没有 save / delete 副作用。

> 目标：全量测试从基线 **275 条 / 28 个文件** 增加到 **≥ 293 条 / 29 个文件**
> （新增不少于 18 条用例）；既有测试只改 `sessionId` 断言和补 mock，不改语义。

### 8.3 全量检查

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm build
pnpm lint
pnpm test
```

验收：

- build 通过（重点确认 ESM `.js` 后缀、循环依赖）；
- lint 只允许既有的 5 条 `document.service.ts` 告警，新文件 0 告警；
- test 全绿，文件数与条数达到目标。

---

## 9. T8 端到端验收 + 清理 + 文档 / 画布

### 9.1 准备

1. 确认 Docker 依赖服务都在运行（PG / Mongo / ES / Neo4j / RabbitMQ / Redis）；
2. 给现有 PG 数据卷应用 v13 DDL（幂等）：

```bash
cd /d/AI-agent/knowledge-hub-learning
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub < init-scripts/postgresql/init.sql
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub -c "SELECT COUNT(*) FROM kh_ai_session; SELECT COUNT(*) FROM kh_ai_message;"
```

基线应为 0 / 0。

3. 启动一个 OpenAI 兼容的 stub LLM（例如 4011 端口，响应
   `POST /v1/chat/completions` → `{ choices: [{ message: { content: '根据资料，答案如下 [1]。' } }] }`），
   并统计被调用次数，用于断言「无命中 / 无 Key 不调 LLM」；
4. 启动主应用（3100）：

```bash
pnpm build
OPENAI_API_KEY=test-key \
OPENAI_BASE_URL=http://127.0.0.1:4011/v1 \
MODEL_NAME=stub-model \
PORT=3100 \
DOCUMENT_REQUIRE_APPROVAL=false \
RAG_RERANK_ENABLED=false \
EMBEDDING_PROVIDER=mock \
KG_EXTRACTION_PROVIDER=mock \
node dist/main.js
```

5. 启动无 Key 变体应用（3101），把三个 Key 环境变量都设为空：

```bash
OPENAI_API_KEY= LLM_API_KEY= DASHSCOPE_API_KEY= \
OPENAI_BASE_URL=http://127.0.0.1:4011/v1 \
PORT=3101 \
DOCUMENT_REQUIRE_APPROVAL=false \
RAG_RERANK_ENABLED=false \
EMBEDDING_PROVIDER=mock \
KG_EXTRACTION_PROVIDER=mock \
node dist/main.js
```

> 用进程环境变量覆盖测试配置，**不要读取 / 打印 / 修改 `.env`**。
> 用 Node `fetch` 脚本发中文 JSON（Git Bash curl 可能有编码问题）。

6. 登录基线账号 `admin` / `reviewer` / `user`（密码 `123456`），创建一篇
   已发布公开测试文档（`status: 1`、`isPublic: true`，内容包含可检索关键词，
   可复用 `test-files/rag-onboarding.json`），等待 MQ 消费完成、`kh_chunk`
   有该文档分块。

### 9.2 用例矩阵（目标 ≥ 60 项断言）

```text
鉴权与权限（≥ 8）
  - 无 token：GET /ai/sessions、POST /ai/sessions、POST /ai/chat → 401
  - user / reviewer / admin（都有 search 权限）访问会话列表 → 200
  - 临时回收 user 的 search 权限（角色绑定 4100000000000000007）：
    GET/POST /ai/sessions、GET messages、PATCH、DELETE、POST /ai/chat → 403
  - 恢复绑定后同一批接口恢复 200；权限绑定数回到 11

参数校验（≥ 12）
  - GET /ai/sessions?page=0 / page=abc / pageSize=0 / pageSize=101 / pageSize=abc → 400
  - GET /ai/sessions?foo=1 → 400（forbidNonWhitelisted）
  - POST /ai/sessions {"title":123} → 400；title 超 80 → 400；未知字段 → 400
  - PATCH /ai/sessions/:id 缺 title → 400；title="" → 400；title 超 80 → 400
  - POST /ai/chat sessionId=123 → 400；content="" → 400；topK=0 / 11 → 400

会话 CRUD 与归属（≥ 16）
  - user 新建会话（带首尾空格的标题）→ 201/200，返回 id 为字符串、title 已 trim
  - 不传 title 新建 → title="新对话"
  - 列表返回 { items, total, page, pageSize }；默认 page=1、pageSize=20；
    pageSize=1&page=2 分页正确
  - 列表只包含自己的会话，不包含其他账号会话；created_at/updated_at 字段存在
  - 新会话 messages 初始为 []
  - PATCH 重命名后 get 列表 / 查 DB title 更新；PATCH 别人的 / 不存在 id → 404
  - admin 读取 user 的 messages / 重命名 / 删除 user 的会话 → 404（无管理员特权）
  - reviewer 与 user 互相访问对方会话 → 404
  - DELETE 自己的空会话 → { message: '已删除' }；再查 messages → 404；
    列表中消失；DELETE 不存在 id → 404
  - 删除带消息的会话后，kh_ai_message 中该 session_id 行数为 0（无残留）

聊天落库（≥ 20）
  - user 发命中问题且不传 sessionId → 200，返回新 sessionId（字符串）；
    会话自动创建，title 来自问题（≤30 字）
  - 新建会话的 kh_ai_message 正好 2 条：user（content=trim 后问题，sources IS NULL）
    + assistant（content=stub 回答，sources 为 JSONB 数组）
  - response.sources 与 assistant 消息 sources 一致（documentId / index 等）
  - 用同一 sessionId 再聊一轮 → 返回同一 sessionId，消息变 4 条，顺序 user/assistant
    交替且 createdAt/id 升序；会话 updatedAt 变大，列表排最前
  - 第一问含换行 / 连续空格且超过 30 字 → 会话标题折叠空白、取前 30 + '…'
  - 标题为「新对话」的已有会话聊天 → 标题自动变成问题标题
  - PATCH 成自定义标题后聊天 → 标题保持不变
  - 无命中问题（如生僻串）→ answer="知识库里没有相关内容。"、sources=[]；
    会话自动创建并落 2 条消息，assistant.sources 为 NULL；stub 调用数不增加
  - 无命中问题 + 已有 sessionId → 追加 2 条到该会话，返回同一 id
  - 空白问题（"   "）+ sessionId → 200 answer="请输入问题。"、返回该 sessionId、
    消息数不变、stub 调用数不增加；不传 sessionId 时返回 sessionId=null 且不建会话
  - 用别人的 sessionId 聊天（命中 / 无命中）→ 404，且 user 名下会话 / 消息数不变
  - 用不存在的 sessionId 聊天 → 404；不产生新会话
  - 数据库字段核对：id 均为 bigint 字符串（无精度丢失），sources JSONB 可查询

无 Key 变体 3101（≥ 7）
  - 命中问题 + user → 503；kh_ai_session / kh_ai_message 行数不变；stub 调用数 0
  - 无命中问题 + user → 200 固定话术，正常建会话 + 2 条消息（无需 Key）
  - 空白问题 → 200 提示话术，不落库
  - 会话列表 / 新建 / 重命名 / 历史消息 / 删除仍全部可用
  - 无 token 仍 401

回归（≥ 8）
  - v11：POST /rag/search 返回命中；POST /ai/chat（3100 stub）answer
    含 [1] 且 sources 有引用
  - v10：GET /documents 列表 / 详情、GET /graph/nodes /graph/edges 正常
  - v12：GET /graph/overview 200 且结构完整
  - v7：GET /auth/me 200；无 token 401
  - 现有 Reply 字段未破坏：answer 仍是 string、sources 仍是数组

清理与基线（≥ 8）
  - 删除全部本次测试创建的会话（API 或按测试 ID 删）；两表归零
  - 软删测试文档并等待 MQ：PG 无活跃测试文档；ES kh_chunk / kh_document count=0；
    Neo4j 节点数 0
  - 权限 / 用户 / 团队基线与初始一致：11 条角色绑定 / 17 条权限 / 3 个活跃用户 /
    2 个团队 / 3 个成员
  - 杀掉 3100 / 3101 / stub 进程，端口释放；临时脚本与日志删除
```

### 9.3 清理清单

1. 删除本次 E2E 新建的会话与消息（通过 DELETE 接口或按记录 ID 清理），确认
   `kh_ai_session` / `kh_ai_message` 回到 0 行；
2. 软删测试文档，等待 2 秒确认 `kh_chunk` / `kh_document` ES count=0、Neo4j
   节点数 0、PG 无活跃测试文档；
3. 如临时回收过 `search` 权限，恢复绑定并确认 11 条角色绑定 / 17 权限 /
   3 活跃用户基线；
4. 杀掉 3100 / 3101 / stub 进程，确认端口释放；
5. 删除 E2E 临时脚本与日志（不留在仓库）；
6. 更新 `PROGRESS.md`：路线图 v13 `[x]`、当前任务 v13 完成、T1–T8 勾选、
   E2E 统计、历史回顾；
7. 更新画布：阶段 C 版本行 v13 标记 ✅，v13 区块放到 v12 下方（标题 /
   流程 / 规则 / 任务 / E2E / 页脚），按既有规则真实换行、测宽度 0 溢出，
   推送后重拉验证；
8. 等用户说「v13 完成了」再 commit + tag `learn-v13` + docs commit
   （不要提前 commit，不 push 远端）。

---

## 10. 推荐实现顺序

```text
T1 init.sql 两张表 + 两个实体 + 已有库应用 DDL → 查表结构
T2 chat.types.ts + ChatDto.sessionId + session.dto.ts → pnpm build
T3 ChatSessionService（先 helper / getOwned → CRUD → appendTurn）→ pnpm build
T4 AiChatService 接入 user/sessionId 落库 + 更新既有 spec 期望 → pnpm build
T5 AiController 5 个会话路由 + chat 传 CurrentUser → pnpm build
T6 AiModule provider + AppModule 实体注册 → pnpm build
T7 新增 chat-session.service.spec.ts + 扩展 ai-chat.service.spec.ts → build/lint/test 全绿
T8 PG 应用 DDL → 启动 stub / 3100 / 3101 → E2E 矩阵 → 清理 → PROGRESS / 画布
```

每完成一个 T 先跑 `pnpm build`；写 T3/T4 时保持既有测试意图不变，T7 统一
补齐新增断言。**不要提前 commit**，等用户验收并说「v13 完成了」再做收尾提交。

---

## 11. 验收清单

- [x] `init.sql` 追加 `kh_ai_session` / `kh_ai_message` 与两个索引，已有库重放成功；
- [x] 两个实体注册进 `AppModule`，所有 BIGINT 列挂 `bigintTransformer`；
- [x] `ChatSource` 移到 `chat.types.ts` 并从 `ai-chat.service.ts` 重导出；
- [x] `ChatDto` 支持可选 `sessionId`；会话 DTO 校验 page/pageSize/title；
- [x] `ChatSessionService` 实现分页列表、新建、重命名、删除、历史消息、
      `appendTurn`、`getOwned`、自动标题；
- [x] 所有会话读写按 `userId` 隔离；别人的 / 不存在的会话统一 404，管理员无特权；
- [x] `AiChatService` 空白 / 无命中 / 无 Key / LLM 失败 / 成功五个分支行为符合
      §0.3 表格；响应新增 `sessionId`，`answer/sources` 保持原形状；
- [x] `POST /ai/chat` 传当前用户与 `sessionId`；5 个会话接口全部要求登录 +
      `search` 权限；
- [x] 会话列表按 `updatedAt DESC` 分页；历史消息按 `createdAt ASC, id ASC`；
- [x] 首次提问自动生成标题（空白折叠、>30 字加 `…`）；自定义标题不被覆盖；
- [x] 单元测试新增 ≥ 18 条全绿（总数 ≥ 293 / 文件 29）；build 通过；
      lint 仅剩既有 5 条告警；
- [x] E2E ≥ 60 项断言通过（含鉴权、DTO 校验、CRUD 归属、落库、无 Key 变体、
      v10/v11/v12 回归）；
- [x] 测试数据 / 进程清理干净，数据库与权限恢复基线，PROGRESS 与画布已同步。

E2E 结果：**167 项断言全部通过（0 失败）**。覆盖无 token 401 / 三角色可访问 /
回收与恢复 `search` 权限 403/200、DTO 校验 17 项、会话 CRUD 与跨用户隔离（含
admin / reviewer 404）、对话落库（自动建会话、标题、两轮消息、sources JSONB、
`updatedAt` 刷新）、无命中（需 ES 索引为空）落库与无 Key 变体、空白不落库、
外部/不存在 sessionId 404、无 Key 命中 503 不落库、v7/v10/v11/v12 回归、清理
与基线恢复。清理后 `kh_ai_session` / `kh_ai_message` 均 0，测试文档软删，ES
`kh_chunk` / `kh_document` 与 Neo4j 节点归零，PG 无活跃文档；权限 / 用户 / 团队
基线 11 角色绑定 / 17 权限 / 3 活跃用户 / 2 团队 / 3 成员恢复；3100 / 3101 /
4011 端口释放，临时脚本与日志已删除。

## 12. 已知限制与 v14 交接

1. **历史消息尚未喂给 LLM**：v13 只负责把一问一答落库；`AiChatService` 仍然
   只用当前问题检索和调用 LLM，不会把该会话的历史消息拼进 prompt。多轮上下文 /
   查询改写留给 v16，Agent 工具循环留给 v17。
2. **非命中分支的 `sessionId` 归属校验发生在检索之后**：`appendTurn` 内部才
   调 `getOwned`，所以「命中 + 别人的 sessionId」会先检索（甚至调用 LLM）再
   返回 404；数据库不会写入任何数据。如果要避免这次无效检索，可以在
   `chat()` 开头增加归属预检查（参考实现没有，v13 保持一致）。
3. **重命名纯空白标题**：`UpdateSessionDto` 的 `@MinLength(1)` 无法拦截
   `"   "`，Service 中 `trim()` 后标题可能变成空串。参考实现如此；如后续
   前端需要更严格校验，可加 `@Matches(/\S/)` 或 Service 抛 400。
4. **没有事务包裹**：`appendTurn` 先保存会话再批量保存两条消息，两步之间进程
   崩溃可能留下「有会话无消息」；删除会话也是先删消息再删会话。学习版保持
   参考实现简单写法，后续可用 `em.transaction` 加固。
5. **分页为 offset 分页**：会话很多时 `skip` 性能下降；`updatedAt` 相同排序
   无第二排序键（消息表有 id 兜底，会话表没有）。当前学习规模足够。
6. **`sources` 是快照**：JSONB 里保存的是回答当时的文档标题 / 摘录，原文档
   后续改名、删除或重新发布不会回填历史消息里的 sources。
7. **硬删除、无共享**：删除会话直接删 DB 行（无软删除 / 回收站）；会话只属于
   创建者，不支持分享或管理员查看；消息没有错误状态、token 统计、模型名等
   元数据。
8. **无配额 / 限流**：未限制单用户会话数、消息长度和聊天频率；LLM 超时 /
   限流仍依赖 v11 的 `AI_CHAT_TIMEOUT_MS` 与 503。
9. **v14 交接**：SSE 流式输出时，`appendTurn` 仍可复用——建议等流式回答结束
   后一次性落库（或先落 user 消息、结束后落 assistant 消息，需处理中断 /
   失败场景）；联网搜索新增的来源字段不要破坏现有 `ChatSource` 形状。
