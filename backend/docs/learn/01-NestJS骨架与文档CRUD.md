# 第 01 章 · NestJS 骨架与文档 CRUD

> 对应分支：**v1**（commit `b9caf8d`）
> 预计学时：3 小时
> 前置：[第 00 章](00-环境准备与学习方法.md)（PostgreSQL、MongoDB 已启动，lab 仓库就绪）
> 学完你能：独立用 NestJS 写出一套文档增删改查接口；元数据进 PostgreSQL、长正文进 MongoDB；理解雪花 ID 和双库协作。

---

## 1. 本章地图

本章要在第 00 章的空脚手架上，新增/修改这些文件（共 11 个源码文件）：

```
src/
├── main.ts                                    # 改：挂全局校验管道
├── app.module.ts                              # 改：接入两个数据库 + 文档模块
├── common/
│   ├── snowflake-id.ts                        # 雪花 ID 生成
│   └── transformers/bigint.transformer.ts    # BIGINT ↔ string
├── types/
│   └── snowflake-id.d.ts                      # 给缺类型的第三方包补声明
└── document/                                  # 文档功能模块（本章主角）
    ├── document.module.ts                     # 模块登记表
    ├── document.controller.ts                 # 路由层：5 个 HTTP 接口
    ├── document.service.ts                    # 业务层：双库读写逻辑
    ├── dto/
    │   ├── create-document.dto.ts             # 创建入参 + 校验规则
    │   ├── update-document.dto.ts             # 更新入参（全部可选）
    │   └── query-document.dto.ts              # 列表查询入参（分页/筛选）
    ├── entities/document.entity.ts            # PostgreSQL 表的 TS 映射
    └── schemas/document-content.schema.ts     # MongoDB 集合的 TS 映射
```

最终交付 5 个接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/documents` | 创建文档 |
| GET | `/documents` | 分页查询列表（只返回元数据） |
| GET | `/documents/:id` | 查询详情（含正文） |
| PATCH | `/documents/:id` | 更新文档 |
| DELETE | `/documents/:id` | 软删除文档 |

---

## 2. 概念课：动手前必须想明白的四件事

### 2.1 NestJS 的三层结构与依赖注入

如果你用过 Angular，NestJS 几乎是一套心智模型；只用 Vue/React 的话，看这张对照表：

| NestJS | 前端类比 | 职责 |
|---|---|---|
| **Controller** | 路由表 / 页面组件的事件处理 | 接收 HTTP 请求、取参数、调 service、返回结果。**不写业务逻辑** |
| **Service**（`@Injectable()`） | 组件里的 composable / Pinia store | 业务逻辑、数据库操作。可被任意 controller 注入复用 |
| **Module** | 组件注册树 / 依赖的容器边界 | 把 controller 和 service 打包登记，框架据此组装应用 |
| **DTO** | 接口请求的 TS 类型 + zod 校验 | 描述并校验"前端能传什么参数" |
| **Entity/Schema** | 带数据映射的 Model 类型 | 描述数据库里的数据长什么样 |

**依赖注入（DI）是 NestJS 的心脏**，先用前端能懂的方式理解：

```ts
// 普通写法：你自己 new 依赖
class DocumentController {
  service = new DocumentService(); // 如果 service 还依赖别的，你得一层层 new，灾难
}

// NestJS 写法：你声明"我需要一个 DocumentService"，框架负责造好并塞给你
class DocumentController {
  constructor(private readonly documentService: DocumentService) {}
}
```

框架在启动时会：扫描所有 `@Module` → 发现谁被 `providers` 登记了 → 实例化成**单例** → 谁构造函数里声明了依赖就自动传进去。你只管"声明需要什么"，不管"从哪来"。这和 Vue 的 `provide/inject` 神似，只不过容器是整个应用且自动装配。

**装饰器**（`@Controller`、`@Get`、`@Injectable` 这些 `@` 开头的东西）是一种贴在类/方法/参数上的"标签 + 元数据"。框架靠反射读取这些标签，知道"这个类处理 `/documents` 路由""这个参数从请求体取"。tsconfig 里必须开启装饰器支持（脚手架已开好：`experimentalDecorators` 和 `emitDecoratorMetadata`）。

### 2.2 为什么元数据放 PostgreSQL，正文放 MongoDB？

这是本系统第一个重要架构决策：

| 数据 | 例子 | 特点 | 存哪 |
|---|---|---|---|
| **元数据** | 标题、状态、作者、标签、字数、创建时间 | 字段固定、要按条件筛选/分页/排序、要保证一致 | **PostgreSQL**（关系型） |
| **正文** | 几万字的 Markdown | 体积大、字段少、基本整体读写、结构简单 | **MongoDB**（文档型） |

如果正文也塞 PostgreSQL：每行都很大，分页列表扫描会变慢，表结构臃肿。拆开后列表查询只碰小而规整的 PG 表，只有看详情时才去 Mongo 取正文。

两边是**一对一**关系，靠两个字段互相指认：

```mermaid
flowchart LR
  subgraph PG["PostgreSQL · kh_document（元数据）"]
    direction TB
    A["id 🔑（雪花 ID）"]
    B["content_id ───────▶"]
    C["title / status /<br/>author / tags / 字数 ..."]
  end
  subgraph MG["MongoDB · document_content（正文）"]
    direction TB
    D["◀─────── documentId"]
    E["_id（ObjectId） 🔑"]
    F["content（长 Markdown）<br/>version / deleted / summary"]
  end
  B -. 存 Mongo ObjectId .-> E
  D -. 存 PG 雪花 ID .-> A

  classDef pg fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef mg fill:#FFF9C4,stroke:#F9A825,color:#5d4037
  class A,B,C pg
  class D,E,F mg
```

- PG 的 `content_id` 存 Mongo 的 `_id`（ObjectId 字符串）；
- Mongo 的 `documentId` 存 PG 的 `id`（雪花 ID 字符串）。

冗余存两份 ID 是为了**两个方向都能一次查到**，代价是代码必须维护它们一致。

> 🎓 **知识点 · 关系型 vs 文档型数据库（本项目的选型理由）**
>
> | | PostgreSQL（关系型） | MongoDB（文档型） |
> |---|---|---|
> | 数据单位 | 行 + 列，结构固定 | 一条 JSON 文档，结构灵活 |
> | 擅长 | 多条件筛选、分页、事务、一致性 | 大块文本/JSON 的整体读写、水平扩展 |
> | 前端类比 | 严格 TypeScript interface + 结构化表格 | 直接存一个 JSON 对象到 localStorage |
>
> 工程上没有"谁更好"，只有"谁更适合这类数据"。这门课你会看到七个中间件并存——**成熟的后端是按数据特性选存储，而不是一个数据库用到底**。

### 2.3 雪花 ID 与"JS 整数精度陷阱"

课程不用数据库自增主键，而用**雪花算法**生成 ID（一个 64 位长整数，内部编码了时间戳+机器号+序列号）。好处：

- 多个服务实例同时插入也不会撞 ID（自增 ID 在分布式下要协调）；
- ID 大体随时间递增，索引友好；
- 外部无法通过 ID 猜出你的业务总量。

但这里有个前端可能没踩过的坑。在浏览器控制台输入：

```js
9007199254740992 + 1   // 9007199254740992  ← 加 1 等于自己！精度丢失
```

JS 的 `Number` 最多安全表示到 `Number.MAX_SAFE_INTEGER = 9007199254740991`（约 16 位）。雪花 ID 是 19 位左右的长整数，**超了**。如果用 number 接收，后几位会被悄悄改掉，导致 ID 对不上。

所以本系统铁律：**雪花 ID 从数据库到 API 全程用 string**。Postgres 列类型仍是 `BIGINT`，但通过 TypeORM 的 transformer 在读出时转成字符串（4.2 节实现）。

### 2.4 DTO 与全局校验管道

前端写表单会用 zod/yup 校验；NestJS 用 `class-validator` 的装饰器声明规则，再用一个**全局 ValidationPipe** 在请求进入 controller 前自动执行：

```ts
new ValidationPipe({
  whitelist: true,              // 没在 DTO 声明的字段，直接剔除
  forbidNonWhitelisted: true,   // 多传了字段，直接 400 报错（而不是静默剔除）
  transform: true,              // 把普通请求对象转成 DTO 类的实例，并做类型转换
})
```

`transform` 很关键：HTTP 查询参数（query string）传过来**全是字符串**，`?status=1` 的 status 是 `"1"` 而不是 `1`，需要 DTO 里用 `@Type(() => Number)` 显式转换。

---

## 3. 设计讲解

### 3.1 一个请求的生命周期

```mermaid
flowchart TB
  REQ["🌐 HTTP 请求"] --> PIPE{"🔧 全局 ValidationPipe<br/>按 DTO 校验 / 类型转换 / 拒绝多余字段"}
  PIPE -- 校验失败 --> ERR400["❌ 自动返回 400"]
  PIPE -- 通过 --> CTRL["🟦 Controller<br/>@Body / @Query / @Param 取参"]
  CTRL --> SVC["🟪 Service<br/>业务逻辑（你写的核心）"]
  SVC --> PG[("🟢 PostgreSQL<br/>TypeORM")]
  SVC --> MG[("🟡 MongoDB<br/>Mongoose")]
  PG & MG --> RESP["📦 返回 JSON 响应"]

  classDef io fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef gate fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef svc fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  class REQ,RESP io
  class PIPE,ERR400 gate
  class CTRL proc
  class SVC svc
  class PG,MG store
```

### 3.2 创建文档的双库写时序（本章最需要理解的设计）

写两个数据库没有跨库事务保护，不能让"PG 写成功、Mongo 写失败"这种半成品状态留下来。课程采用**先写 Mongo 拿到 ObjectId，再写 PG；PG 失败就补偿删除 Mongo**：

```mermaid
sequenceDiagram
  participant C as Controller
  participant S as Service
  participant M as MongoDB
  participant P as PostgreSQL

  C->>S: create(dto)
  S->>S: ① 生成雪花 ID、字数、状态、摘要
  S->>M: ② 插入正文文档
  M-->>S: 返回 ObjectId
  S->>P: ③ 拿 ObjectId 插入元数据
  alt 成功
    P-->>S: saved
    S-->>C: 文档（含正文）
  else 失败
    P-->>S: 抛错
    S->>M: ④ 补偿：删掉刚插入的正文
    S-->>C: 把错误抛出去（NestJS → 500）
  end
```

为什么顺序是"Mongo 先"？因为 PG 需要存 Mongo 的 ObjectId，而 ObjectId 是 Mongo 插入时才生成的；反过来 PG 的雪花 ID 是我们自己生成的，可以先告诉 Mongo。

> 🎓 **知识点 · 没有分布式事务时怎么办：补偿（Compensation）**
>
> 单机一个数据库里，多个操作可以包在一个**事务**里，要么全成要么全败。但操作横跨两个数据库时没有简单的全局事务。工程上常见的务实做法就是本章的模式：**先做能拿到关键结果的那步，下一步失败了，就写一段反向操作把前一步撤销**——这叫**补偿事务（Compensating Transaction）**，是 Saga 分布式事务模式的最小雏形。
>
> 它不完美（补偿自己也可能失败），但对本场景足够：第 03 章引入消息队列后，这类"最终要一致"的问题还会有更系统的解法。现在先建立这个直觉。

### 3.3 两个课程里的真实设计点（先打个招呼，别当成你的 bug）

1. `DocumentModule` 里**没有** `TypeOrmModule.forFeature([...])`。Service 通过 `@InjectEntityManager()` 直接拿全局 `EntityManager` 操作实体（forRoot 已提供）。Mongo 那边才用 `forFeature` 注册模型。
2. Mongo 初始化脚本建了业务账号 `knowledge_hub_user`，但应用实际用 root 账号 `mongo_user`（连接串带 `authSource=admin`）连接。第 00 章已经提过。

---

## 4. 动手实现

> 按顺序来。标 🟢 的给完整代码（属于"不看答案很难一次写对"的基础设施/强约束代码），标 ✏️ 的给骨架和提示、**由你亲手填**。建议：先读讲解，再合上教程自己写，卡住了再回来看骨架。

### 4.1 先把两个工具类写好

**🢢 文件：`src/common/snowflake-id.ts`** 🟢

```ts
// 引入第三方雪花 ID 库（一个 JS 包，类型我们在 .d.ts 里自己补）
import SnowflakeId from 'snowflake-id';

// 模块加载时就创建【唯一】一个生成器实例，整个应用复用。
// 不能每次调用都 new：实例内部按时间/序列发号，多个实例可能发出重复 ID。
const snowflake = new SnowflakeId({
  // mid = 机器号（0~1023）。多实例部署时每个实例要不同，避免并发撞号。
  // 从环境变量读，读不到时兜底为 1；env 读出来是字符串，用 Number() 转数字。
  mid: Number(process.env.SNOWFLAKE_WORKER_ID ?? 1),
  // offset = 纪元起点（毫秒）。发号时用「当前时间 - offset」，
  // 设成 2024-01-01 附近能让时间部分的数值更小、ID 更短。
  offset: Number(process.env.SNOWFLAKE_OFFSET ?? 1704067200000),
});

/** 生成雪花 ID。返回【字符串】而不是 number，避免 64 位整数精度丢失 */
export function nextSnowflakeId(): string {
  return snowflake.generate(); // 库内部拼装：时间戳 + 机器号 + 序列号
}
```

讲解：模块加载时创建**一个**生成器实例（单例复用）；`mid` 是机器号（多实例部署时各自不同），`offset` 是纪元起点，让 ID 更短。`.generate()` 返回字符串，正好避开精度问题。

`snowflake-id` 这个包没有自带 TypeScript 类型，不补声明 TS 会报 "Could not find a declaration file"，需要手写一个。

**🢢 文件：`src/types/snowflake-id.d.ts`** 🟢

```ts
// declare module 告诉 TS："这个模块的形状由我来描述"
// 文件名以 .d.ts 结尾 = 纯类型声明文件，编译后不产生任何 JS
declare module 'snowflake-id' {
  // 构造参数的类型
  interface SnowflakeIdOptions {
    /** 机器 ID（0–1023），分布式部署时各实例需唯一 */
    mid?: number; // ? 表示可选
    /** 纪元偏移（毫秒），会从当前时间中减去 */
    offset?: number;
  }

  // 描述这个包导出的类长什么样
  class SnowflakeId {
    constructor(options?: SnowflakeIdOptions); // 可传可不传参数
    /** 发号：返回字符串（JS number 装不下 64 位整数） */
    generate(): string;
  }

  // 对应代码里的 import SnowflakeId from 'snowflake-id'（CommonJS 导出）
  export = SnowflakeId;
}
```

这是给第三方 JS 包"补类型"的标准做法：`declare module '包名'`。以后遇到没类型的老包，照这个套路写即可。

**🢢 文件：`src/common/transformers/bigint.transformer.ts`** 🟢

```ts
// 引入 TypeORM 的转换器类型，它规定 to / from 两个钩子
import { ValueTransformer } from 'typeorm';

/**
 * Postgres BIGINT ↔ JS string 的转换器
 * 背景：雪花 ID 是 19 位整数，超过 JS 安全整数上限，
 * 数据库读出来若是 number 会丢精度，所以读出来一律转字符串。
 */
export const bigintTransformer: ValueTransformer = {
  // to：JS 值 → 写入数据库时调用
  // 我们的 id 本来就是字符串，pg 驱动能接受字符串形式的 BIGINT，所以原样返回
  to: (v) => v,

  // from：数据库值 → 读到 JS 时调用（每条记录的该列都会走这里）
  // v 可能是 null（可空列），null 时保持 null；否则强制 String() 转字符串
  from: (v) => (v == null ? v : String(v)),
};
```

`ValueTransformer` 是 TypeORM 的钩子：`to` 控制"JS → 数据库"，`from` 控制"数据库 → JS"。所有 BIGINT 列都会挂上它。

### 4.2 PostgreSQL 实体

**🢢 文件：`src/document/entities/document.entity.ts`** 🟢

一个实体类 = 一张表。`@Entity('kh_document')` 指定表名，每个 `@Column` 指定列。

```ts
// 从 typeorm 导入需要的"列装饰器"
import {
  Column,            // 普通列
  CreateDateColumn,  // 创建时间列（插入时自动填当前时间）
  Entity,            // 标记这是一个数据库实体（表）
  PrimaryColumn,     // 主键列
  UpdateDateColumn,  // 更新时间列（每次 save 自动更新）
} from 'typeorm';
// 引入雪花 ID 的 BIGINT↔string 转换器
import { bigintTransformer } from '../../common/transformers/bigint.transformer';

/**
 * 文档状态枚举。用枚举而不是裸数字 0/1/2，
 * 代码里写 DocumentStatus.Published 比写 1 更可读、防写错。
 */
export enum DocumentStatus {
  Draft = 0,     // 草稿：只有作者自己能看到
  Published = 1, // 已发布：进入知识库、能被检索
  Archived = 2,  // 已归档：历史留存，不会作为知识被检索
}

/**
 * 文档元数据实体，对应 PostgreSQL 的 kh_document 表
 * @Entity('表名') 把这个类和真实表绑定
 */
@Entity('kh_document')
export class DocumentEntity {
  // —— 主键：雪花 ID。bigint 列 + 转 string，防止精度丢失 ——
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  // 标题：非空字符串列。没写 name，列名就等于属性名 title（init.sql 里恰好也是 title）
  @Column({ type: 'varchar' })
  title: string;

  // 指向 Mongo 正文的 ObjectId。name 显式指定蛇形列名 content_id；
  // unique: true 表示唯一约束（一篇正文只能被一个元数据行引用）
  @Column({ name: 'content_id', type: 'varchar', unique: true })
  contentId: string;

  // 可空列三件套：@Column 加 nullable: true；TS 类型写 `?: string | null`
  @Column({ type: 'varchar', nullable: true })
  summary?: string | null;

  // —— 下面三个都是"可空的 BIGINT 外键样式 ID"，写法完全一致 ——
  // name 把驼峰属性映射到蛇形列名；transformer 保证读出是字符串
  @Column({ name: 'category_id', type: 'bigint', nullable: true, transformer: bigintTransformer })
  categoryId?: string | null;

  @Column({ name: 'team_id', type: 'bigint', nullable: true, transformer: bigintTransformer })
  teamId?: string | null;

  @Column({ name: 'author_id', type: 'bigint', nullable: true, transformer: bigintTransformer })
  authorId?: string | null;

  @Column({ name: 'cover_image', type: 'varchar', nullable: true })
  coverImage?: string | null;

  // 标签在本课程里用"逗号分隔的字符串"存（如 "入职,研发"），而不是独立标签表
  @Column({ type: 'varchar', nullable: true })
  tags?: string | null;

  // 状态：smallint（0/1/2 足够），默认草稿。TS 侧用枚举类型约束取值
  @Column({ type: 'smallint', default: DocumentStatus.Draft })
  status: DocumentStatus;

  @Column({ type: 'varchar', nullable: true })
  remark?: string | null;

  // —— 四个计数字段：int + 默认 0；都用 name 映射蛇形列名 ——
  @Column({ name: 'view_count', type: 'int', default: 0 })
  viewCount: number;

  @Column({ name: 'like_count', type: 'int', default: 0 })
  likeCount: number;

  @Column({ name: 'comment_count', type: 'int', default: 0 })
  commentCount: number;

  @Column({ name: 'favourite_count', type: 'int', default: 0 })
  favouriteCount: number;

  // 正文字数，由 service 计算后写入
  @Column({ name: 'word_count', type: 'int', default: 0 })
  wordCount: number;

  // 发布时间：普通 timestamp 可空列（业务代码在"首次发布"时手动赋值，
  // 不像 createdAt 那样自动）
  @Column({ name: 'publish_time', type: 'timestamp', nullable: true })
  publishTime?: Date | null;

  // 是否公开：布尔列默认 false（默认私有）
  @Column({ name: 'is_public', type: 'boolean', default: false })
  isPublic: boolean;

  // 创建/更新时间：用专用装饰器，由 TypeORM 自动维护，代码不用手动赋值
  @CreateDateColumn({ name: 'created_at', type: 'timestamp' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamp' })
  updatedAt: Date;

  // 审计字段：谁创建/谁更新（v7 有了用户体系后才有真实值）
  @Column({ name: 'create_by', type: 'bigint', nullable: true, transformer: bigintTransformer })
  createBy?: string | null;

  @Column({ name: 'update_by', type: 'bigint', nullable: true, transformer: bigintTransformer })
  updateBy?: string | null;

  // 软删除标记：true 表示已删除。所有查询都要带 deleted = false 条件
  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

**这一个实体里你要记住四种列写法：**

1. **主键**：`@PrimaryColumn`；普通列 `@Column`；自动时间用 `@CreateDateColumn/@UpdateDateColumn`；
2. **属性名驼峰、列名蛇形**：用 `name: 'category_id'` 对应。不写 name 时 TypeORM 默认按属性名找列，会找不到 `category_id`——本章高频踩坑点；
3. **BIGINT 列必挂 `bigintTransformer`**；**可空列**三件套：`nullable: true` + 类型 `?: T | null`；
4. `synchronize: false`（下一步 app.module 会见到）——**TypeORM 不帮你建表/改表**，表结构以第 00 章的 init.sql 为准。实体写错字段名启动不报错，运行查库时才炸。

### 4.3 MongoDB Schema

**🢢 文件：`src/document/schemas/document-content.schema.ts`** 🟢

```ts
// @nestjs/mongoose 提供的装饰器/工厂，用来把 TS 类变成 Mongo 集合结构
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
// HydratedDocument：带 Mongoose 内置方法的文档实例类型；Types.ObjectId：Mongo 主键类型
import { HydratedDocument, Types } from 'mongoose';

// 类型别名：从数据库查出来的一条正文文档的类型（service 里 Model<...> 要用）
export type DocumentContentDocument = HydratedDocument<DocumentContent>;

/**
 * 文档正文（MongoDB 集合 document_content）
 * 与 Postgres kh_document 一对一：Mongo _id ↔ PG content_id，documentId ↔ PG id
 */
// @Schema 描述集合级选项：
//   collection：显式指定集合名（默认 Mongoose 会把类名小写加复数，容易猜错，这里写死）
//   timestamps: true：自动维护 createdAt / updatedAt 两个字段
//   versionKey: false：不要 Mongoose 默认的 __v 内部版本字段
@Schema({
  collection: 'document_content',
  timestamps: true,
  versionKey: false,
})
export class DocumentContent {
  // Mongo 自动生成的主键，不用 @Prop，类型是 ObjectId（PG 的 content_id 存它的字符串）
  _id: Types.ObjectId;

  // 反向指向 PG 的雪花 ID；required 必填，index: true 给它建普通索引（按它查得快）
  @Prop({ type: String, required: true, index: true })
  documentId: string;

  // 真正的长正文，字符串；required + 默认空串
  @Prop({ type: String, required: true, default: '' })
  content: string;

  // 字符数（注意：PG 里还有个中英混合 wordCount，二者口径不同）
  @Prop({ type: Number, default: 0 })
  contentLength: number;

  // 列表预览用的摘要，由 service 从正文截取或用传入的 summary
  @Prop({ type: String, default: '' })
  contentSummary: string;

  // 正文版本号，每次更新内容 +1（service 用 $inc 原子自增）
  @Prop({ type: Number, default: 1 })
  version: number;

  // 软删除标记，和 PG 侧同步
  @Prop({ type: Boolean, default: false })
  deleted: boolean;
}

// 这一步把"带装饰器的类"编译成 Mongoose 真正认识的 Schema 对象，module 里会注册它
export const DocumentContentSchema =
  SchemaFactory.createForClass(DocumentContent);
```

讲解：`@Schema` 的 `timestamps: true` 让 Mongoose 自动维护 `createdAt/updatedAt`；`versionKey: false` 关掉默认的 `__v`；`HydratedDocument<T>` 是"带了 Mongoose 方法的文档实例"类型，`@InjectModel` 时要用。注意 Mongo 这边字段是**驼峰**（documentId），因为文档型库不依赖蛇形列名。

### 4.4 DTO（入参契约）

**🢢 文件：`src/document/dto/create-document.dto.ts`** 🟢（这是 DTO 写法的样板，认真看每个装饰器）

```ts
// class-validator 提供的"规则装饰器"，ValidationPipe 会读它们做校验
import { IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { DocumentStatus } from '../entities/document.entity';

/**
 * 创建文档的入参契约。
 * 规则：没加 @IsOptional 的字段 = 必填；加了的 = 可传可不传。
 * ValidationPipe 在进入 controller 前自动校验，不通过直接 400。
 */
export class CreateDocumentDto {
  // 只有 @IsString：必填，且必须是字符串（缺失/非字符串 → 400）
  @IsString()
  title: string;

  @IsString() // Markdown 正文，必填
  content: string;

  // @IsOptional 放最上面：字段没传就跳过后面所有校验；传了才要求是字符串
  @IsOptional()
  @IsString()
  summary?: string;

  // 雪花 ID 一律按【字符串】校验和声明——绝不能用 number，否则精度丢失
  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  teamId?: string;

  @IsOptional()
  @IsString()
  authorId?: string;

  @IsOptional()
  @IsString()
  coverImage?: string;

  @IsOptional()
  @IsString() // 逗号分隔的标签字符串
  tags?: string;

  // @IsEnum 限定只能取枚举里的 0/1/2，传 9 → 400
  @IsOptional()
  @IsEnum(DocumentStatus)
  status?: DocumentStatus;

  @IsOptional()
  @IsString()
  remark?: string;

  // 必须是布尔值（传 "true" 字符串不会自动算对，需要布尔类型）
  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;

  @IsOptional()
  @IsString() // 创建人 ID（v7 接入登录后会由 token 自动带入，现在前端显式传）
  createBy?: string;
}
```

注意：`title`、`content` 是**必填**；雪花 ID 字段全部字符串校验（不能用 number）；`status` 用 `@IsEnum` 限制只能 0/1/2。

**🢢 文件：`src/document/dto/query-document.dto.ts`** 🟢

```ts
// @Type 来自 class-transformer：负责"类型转换"（query 全是字符串，要手动转数字）
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/** 文档列表查询参数（对应 GET /documents?xxx=...） */
export class QueryDocumentDto {
  @IsOptional()
  @IsString() // 模糊关键字，字符串不用转换
  title?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  teamId?: string;

  @IsOptional()
  @IsString()
  authorId?: string;

  // 关键：query 里 ?status=1 拿到的是字符串 "1"。
  // @Type(() => Number) 先把它转成数字 1，@IsInt 校验才有意义。
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  status?: number;

  // 页码。顺序：先 @Type 转数字 → @IsInt 是整数 → @Min(1) 不小于 1
  // 字段后写 = 1 是 TS 默认值（当前端没传该字段时兜底）
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  // 每页条数，上限 100，防止有人传 pageSize=999999 把库拖垮
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;
}
```

`@Type(() => Number)` 是 query DTO 的灵魂：HTTP 查询参数到后端永远是字符串，不转换的话 `@IsInt()` 会把所有参数都判为非法。

**🢢 文件：`src/document/dto/update-document.dto.ts`** ✏️

更新接口的特点：**所有字段都可选**（PATCH 语义），但又不允许改 `createBy`，反而要接收 `updateBy`。NestJS 提供了两个工具类型避免重复写一遍字段：

- `PartialType(SomeDto)`：把所有字段变成可选；
- `OmitType(SomeDto, ['field'] as const)`：去掉指定字段。

请你自己组合：用 `PartialType(OmitType(CreateDocumentDto, ['createBy'] as const))` 作为基类继承，再额外加一个可选的、`@IsString()` 的 `updateBy?: string`。需要的 import：`PartialType, OmitType` from `@nestjs/mapped-types`。

### 4.5 Service（业务核心）

**🢢 文件：`src/document/document.service.ts`**

先给你类的整体结构和依赖、以及最容易写错的 `create()`（含补偿逻辑）完整实现；其余方法给**行为契约 + 实现提示**，由你完成。

```ts
// NestJS 的异常类（抛出后框架自动转成对应 HTTP 状态码）
import {
  Injectable,
  NotFoundException,    // → 404
  BadRequestException,  // → 400
} from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm'; // 注入 PG 的 EntityManager
import { InjectModel } from '@nestjs/mongoose';        // 注入 Mongo 模型
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { QueryDocumentDto } from './dto/query-document.dto';
import { DocumentEntity, DocumentStatus } from './entities/document.entity';
import {
  DocumentContent,
  DocumentContentDocument,
} from './schemas/document-content.schema';

// @Injectable：告诉 Nest 这个类可以被注入（也能注入别人）
@Injectable()
export class DocumentService {
  // 构造函数声明两个依赖，Nest 启动时自动注入
  constructor(
    // PG 侧：直接用全局 EntityManager（所以 module 里不必 forFeature 注册实体）
    @InjectEntityManager()
    private readonly em: EntityManager,
    // Mongo 侧：注入 document_content 集合对应的 Model；
    // DocumentContent.name 在运行时就是字符串 "DocumentContent"，
    // 必须和 module 里 forFeature 注册的 name 一致
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
  ) {}

  // —— create：见下方完整实现 ——
  // —— findAll / findOne / update / remove：你按契约实现 ——
  // —— buildContentSummary / countWords：私有工具，你实现 ——
}
```

**`create()` 完整实现（逐行注释，请读懂后自己敲一遍，而不是复制）：**

```ts
async create(dto: CreateDocumentDto) {
  // 1) 先生成业务主键（字符串雪花 ID），PG 和 Mongo 都用它关联
  const id = nextSnowflakeId();

  // 2) 算字数 / 确定状态 / 确定摘要，后面两个库都要用
  const wordCount = this.countWords(dto.content);       // 中英混合计数
  const status = dto.status ?? DocumentStatus.Draft;    // 没传状态默认草稿
  // 摘要优先用前端传的；没传就从正文自动截取 200 字
  const contentSummary = dto.summary ?? this.buildContentSummary(dto.content);

  // 3) 先写 Mongo（因为 PG 需要它生成的 ObjectId）
  //    Mongoose 的 create 等于 new + save，返回带 _id 的文档实例
  const contentDoc = await this.contentModel.create({
    documentId: id,            // 反向存 PG 主键，两边能互查
    content: dto.content,      // 长正文
    contentLength: dto.content.length, // 字符数（直接用 JS length）
    contentSummary,
    version: 1,                // 初版
    deleted: false,
  });
  // ObjectId 是对象，存进 PG 的 varchar 列前必须转字符串
  const contentId = String(contentDoc._id);

  try {
    // 4) em.create 只是在内存里 new 一个实体对象，此时还没写库
    const doc = this.em.create(DocumentEntity, {
      id,                       // 用我们自己生成的雪花 ID，不用数据库自增
      title: dto.title,
      contentId,                // 关键：挂上 Mongo 正文的 ObjectId
      summary: dto.summary,
      categoryId: dto.categoryId,
      teamId: dto.teamId,
      authorId: dto.authorId,
      coverImage: dto.coverImage,
      tags: dto.tags,
      status,
      remark: dto.remark,
      isPublic: dto.isPublic ?? false,
      wordCount,
      // 业务规则：创建时直接给"已发布"，发布时间=现在；否则为 null
      publishTime: status === DocumentStatus.Published ? new Date() : null,
      createBy: dto.createBy,
      updateBy: dto.createBy,   // 创建时更新人=创建人
      deleted: false,
    });

    // 5) em.save 才真正 INSERT 到 PostgreSQL
    const saved = await this.em.save(doc);
    // 返回给前端：元数据展开 + 正文（一次给全，省得前端再调详情）
    return { ...saved, content: dto.content };
  } catch (error) {
    // 6) 补偿：PG 写失败，把第 3 步已写入 Mongo 的正文物理删掉，
    //    否则会留下一条没有元数据的"孤儿正文"
    await this.contentModel.deleteOne({ _id: contentDoc._id });
    throw error; // 继续把错误抛给 Nest，框架转成 500 响应
  }
}
```

**你要实现的其余部分——行为契约（写代码前先逐条读懂，写完用它们自测）：**

`findAll(query: QueryDocumentDto)`
- 返回 `{ items, total, page, pageSize }`；默认 page=1、pageSize=20；
- 用 QueryBuilder：`this.em.createQueryBuilder(DocumentEntity, 'doc')`；
- **必须**默认排除 `deleted = true`；
- 有 `title` 时 `doc.title ILIKE :title`，参数值包 `%...%`（不区分大小写模糊）；
- categoryId/teamId/authorId/status 传了才加条件（注意列名是蛇形 `doc.category_id`）；
- 按 `doc.created_at DESC` 排序；
- `.skip((page-1)*pageSize).take(pageSize)`，最后 `.getManyAndCount()` 一次拿数据和总数。

`findOne(id: string, withContent = true)`
- `em.findOne(DocumentEntity, { where: { id, deleted: false } })`；
- 找不到抛 `NotFoundException`（NestJS 自动返回 404）；
- `withContent` 为 false 直接返回实体；
- 否则用 `contentModel.findOne({ _id: doc.contentId, deleted: false }).lean()` 取正文，返回 `{ ...doc, content: contentDoc?.content ?? '' }`。

`update(id: string, dto: UpdateDocumentDto)`
- 先查文档，找不到 404；
- 如果传了 `content`：更新 Mongo 的 content/contentLength/contentSummary（summary 没传就重新截取生成），并用 `$inc: { version: 1 }` 让版本号 +1；检查 `result.matchedCount === 0` 则抛 `BadRequestException`；同步 `doc.wordCount`；
- 没传 content 但传了 summary：只更新 Mongo 的 contentSummary；
- PG 元数据字段"传了才覆盖"（逐个 `if (dto.xxx !== undefined)`）；
- 状态处理：传了 status 时，若**新状态是 Published 且旧状态不是**，设置 `publishTime = new Date()`，然后再赋新状态；
- `em.save(doc)`；返回值规则：本次带了 content 就直接拼 `{ ...saved, content: dto.content }`，否则重新查一次 Mongo 再拼。

`remove(id: string)`
- 查不到 404；
- **软删除**：PG 的 `deleted` 置 true 并 save；Mongo 用 updateOne 把 `deleted` 置 true（不物理删）；
- 返回 `{ id, deleted: true }`。

> 🎓 **知识点 · 为什么删除是"打标记"而不是真删？**
>
> 几乎所有正经业务系统都用**软删除（soft delete）**：加一个 `deleted` 布尔列（或 `deleted_at` 时间戳），查询时默认过滤掉。原因：数据要留着审计、误删可恢复、外键引用不断、数据分析需要历史。
>
> 代价：**所有查询都不能忘记 `deleted = false` 这个条件**（本章 findAll/findOne 都有）。漏了它，已删除的数据就会"复活"——这是新手最常见的 bug。企业级系统还会配合"操作日志/回收站"，本课程的审核流程（v6）也建立在数据可追溯之上。

私有工具方法：

- `buildContentSummary(content, maxLen = 200)`：`trim()` → 用 `/\s+/g` 把连续空白压成一个空格 → 不超过 maxLen 直接返回，超过则 `slice(0, maxLen)` 并追加 `'...'`；
- `countWords(content)`：中英混合计数。提示：正则 `/[\u4e00-\u9fff]/g` match 出所有汉字，每个算 1；把汉字替换成空格后按 `/\s+/` 切分，剩余非空词块每个算 1；两者相加。空串返回 0。

> 先自己写。写完你会有几个地方拿不准（比如 ILIKE 参数、`$inc`、matchedCount），那正是第 6 节对照答案的意义。

### 4.6 Controller（路由层，很薄）

**🢢 文件：`src/document/document.controller.ts`** ✏️

给你契约，自己写（controller 应当薄到每个方法一行，只负责调 service）：

- 类装饰器 `@Controller('documents')`，构造函数注入 `DocumentService`；
- `@Post()` create：参数 `@Body() dto: CreateDocumentDto`；
- `@Get()` findAll：参数 `@Query() query: QueryDocumentDto`；
- `@Get(':id') findOne：`@Param('id') id: string`；
- `@Patch(':id')` update：id + `@Body() dto: UpdateDocumentDto`；
- `@Delete(':id')` remove：id。

需要的装饰器都从 `@nestjs/common` import。

### 4.7 Module 与应用接线

**🢢 文件：`src/document/document.module.ts`** 🟢

```ts
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentService } from './document.service';
import { DocumentController } from './document.controller';
import {
  DocumentContent,
  DocumentContentSchema,
} from './schemas/document-content.schema';

// @Module 是一张"登记表"，框架照它把这个功能模块组装起来
@Module({
  // imports：本模块要用到的、别处提供的东西
  imports: [
    // 把某个 Mongoose Schema 注册成可注入的 Model。
    // forFeature 注册后，service 才能用 @InjectModel(DocumentContent.name) 拿到它
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
    // 注意：PG 实体不在这里 forFeature 注册——
    // service 用的是全局 EntityManager（app.module 的 forRoot 已提供）
  ],
  controllers: [DocumentController],  // 这个模块提供哪些控制器（路由）
  providers: [DocumentService],       // 容器里创建并持有 DocumentService 单例
  exports: [DocumentService],         // 允许其他模块注入并复用 DocumentService
})
export class DocumentModule {}
```

注意 PG 实体不在这里注册（service 用全局 EntityManager）；`exports` 让别的模块以后能用 DocumentService。

**🢢 改写 `src/app.module.ts`** 🟢

```ts
import { Module } from '@nestjs/common';
// ConfigModule 负责加载 .env；ConfigService 用来在代码里读环境变量
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';   // PostgreSQL 接入
import { MongooseModule } from '@nestjs/mongoose'; // MongoDB 接入
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DocumentModule } from './document/document.module';
import { DocumentEntity } from './document/entities/document.entity';

@Module({
  imports: [
    // 读取项目根目录 .env；isGlobal:true 后所有模块都能直接注入 ConfigService
    ConfigModule.forRoot({ isGlobal: true }),

    // 建立 PostgreSQL 连接。forRootAsync = 先等 ConfigService 就绪，再用工厂函数出配置
    TypeOrmModule.forRootAsync({
      inject: [ConfigService], // 告诉 Nest：工厂函数需要 ConfigService
      useFactory: (config: ConfigService) => ({
        type: 'postgres' as const,
        // config.get('键', 兜底值)：env 有值用 env，没有用第二个参数
        host: config.get<string>('POSTGRES_HOST', 'localhost'),
        port: config.get<number>('POSTGRES_PORT', 5432),
        username: config.get<string>('POSTGRES_USER', 'user'),
        password: config.get<string>('POSTGRES_PASSWORD', '123456'),
        database: config.get<string>('POSTGRES_DB', 'knowledge_hub'),
        entities: [DocumentEntity], // 登记所有实体（随章节会越来越多）
        // ⚠️ 必须 false。true 会让 TypeORM 按实体自动改表，可能删列丢数据；
        // 我们用第 00 章的 init.sql 管理表结构
        synchronize: false,
      }),
    }),

    // 建立 MongoDB 连接，同样异步读 env
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        // 一个连接串包含：用户名:密码@主机:端口/库名?参数
        // authSource=admin 表示用 admin 库里的 root 账号认证（少了它会认证失败）
        uri: config.get<string>(
          'MONGO_URI',
          'mongodb://mongo_user:mongo_pass123@localhost:27017/knowledge_hub?authSource=admin',
        ),
      }),
    }),

    // 挂上自己写的功能模块（后续章节会继续往里加 auth、pipeline、ai……）
    DocumentModule,
  ],
  controllers: [AppController], // 脚手架自带的 Hello World
  providers: [AppService],
})
export class AppModule {}
```

讲解：

- `ConfigModule.forRoot({ isGlobal: true })`：自动读取项目根目录 `.env`，并让 ConfigService 全局可注入；
- `forRootAsync` + `useFactory`：等 ConfigService 准备好再用配置创建数据库连接，这是需要读 env 时的标准写法；
- `synchronize: false`：永远不要在真实项目开 true（它会自动改表结构，可能丢数据）；我们靠 init.sql 管表结构。

**🢢 改写 `src/main.ts`** 🟢

```ts
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common'; // 全局校验管道
import { AppModule } from './app.module';

// 应用启动入口。NestJS 支持顶层 await，但脚手架用传统 async 函数
async function bootstrap() {
  // 以根模块为起点创建应用实例，框架在这里完成依赖注入、连数据库等初始化
  const app = await NestFactory.create(AppModule);

  // 给【所有】接口统一挂上参数校验管道
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,              // 剥离 DTO 里没声明的多余字段
      forbidNonWhitelisted: true,   // 一旦有多传的字段，直接报 400（而不是静默删掉）
      transform: true,              // ① 把普通对象 new 成 DTO 实例
                                     // ② query 的字符串按 @Type 转成 number 等
    }),
  );

  // 监听端口：优先用 .env 的 PORT，没有就用 3000
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap(); // 文件被加载时立即启动
```

### 4.8 提交你的成果

每完成一章都建议在 lab 仓库提交：

```bash
git add -A
git commit -m "feat(v1): document crud with postgres + mongodb"
```

---

## 5. 运行验证

### 5.1 启动

确保数据库容器在跑（第 00 章），然后：

```bash
pnpm start:dev
```

启动日志里应该看到 NestJS 正常监听 3000，且**没有**数据库连接报错（TypeORM 和 Mongoose 都会打印连接信息）。

### 5.2 五个接口逐个验证

课程答案仓库提供了现成的长文本 curl（`curl.md`），你可以直接打开**答案仓库**根目录的 `f:\knowledge-hub-backend\curl.md` 复制第 1、4 节的长 JSON（在 lab 终端执行）。下面是验证逻辑：

**① 创建**（用一个简短 body 快速验证，正式长文本用 curl.md）：

```bash
curl -s -X POST http://localhost:3000/documents \
  -H 'Content-Type: application/json' \
  -d '{"title":"测试文档","content":"# 标题\n这是第一行。\nThis is an English line.","createBy":"10001"}'
```

验收断言：

- 返回里有 `id`，是一串 **19 位左右的数字字符串**（JSON 里带引号，证明没有精度丢失）；
- `wordCount`：中文"标题这是第一行"等逐字计数 + 英文词块，自己数一遍对得上；
- `status` 默认 0，`content` 原样返回，`contentId` 在 PG 里能找到。

把返回的 id 存成变量（Git Bash）：

```bash
DOC_ID='粘贴返回的id'
```

**② 列表 + 模糊搜索 + 分页**：

```bash
curl -s "http://localhost:3000/documents?page=1&pageSize=10&title=测试"
```

应返回 `{ items: [...], total, page, pageSize }`，且 items 里**不含正文**（列表只查 PG）。

**③ 详情**：

```bash
curl -s "http://localhost:3000/documents/$DOC_ID"
```

应包含 `content` 正文。再请求一个不存在的 id，应返回 **404** 状态和 NestJS 标准错误 JSON。

**④ 更新**：

```bash
curl -s -X PATCH "http://localhost:3000/documents/$DOC_ID" \
  -H 'Content-Type: application/json' \
  -d '{"title":"测试文档v2","content":"# 更新后的内容\n完全不同的正文。"}'
```

验证：标题变了；再查详情正文变了；去 Mongo 看 `version` 变成 2。

再验证发布时间逻辑：

```bash
curl -s -X PATCH "http://localhost:3000/documents/$DOC_ID" \
  -H 'Content-Type: application/json' -d '{"status":1}'
```

返回的 `publishTime` 应从 null 变成当前时间。

**⑤ 软删除**：

```bash
curl -s -X DELETE "http://localhost:3000/documents/$DOC_ID"
```

删除后：列表查不到、详情返回 404。

**⑥ 校验管道是否生效**：

```bash
# 缺必填 title → 应 400
curl -s -X POST http://localhost:3000/documents -H 'Content-Type: application/json' -d '{"content":"x"}'
# 多传未声明字段 → forbidNonWhitelisted 应 400
curl -s -X POST http://localhost:3000/documents -H 'Content-Type: application/json' -d '{"title":"x","content":"y","hacker":1}'
# status 传非法值 9 → @IsEnum 应 400
curl -s -X POST http://localhost:3000/documents -H 'Content-Type: application/json' -d '{"title":"x","content":"y","status":9}'
```

### 5.3 数据库侧眼见为实

接口通了还要确认数据真的落对了库：

```bash
# PG：元数据（软删后 deleted=true，但物理行还在）
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c 'select id, title, status, word_count, publish_time, deleted from kh_document;'

# Mongo：正文版本号与软删标记
docker exec -it knowledge_hub_mongodb mongosh -u mongo_user -p mongo_pass123 \
  --authenticationDatabase admin --eval 'db.getSiblingDB("knowledge_hub").document_content.find({}, {content:0}).forEach(printjson)'
```

确认：PG 的 id 和 Mongo 的 documentId 是同一个雪花字符串；软删后两边 `deleted` 都是 true。

---

## 6. 对照答案

你自己的代码跑通后，**一定要做这一步**，差异就是你的知识盲点清单。在答案仓库 `f:\knowledge-hub-backend` 执行：

```bash
# 看整份 service（重点对比你拿不准的 findAll / update）
git show b9caf8d:src/document/document.service.ts

# 看其他文件
git show b9caf8d:src/document/document.controller.ts
git show b9caf8d:src/app.module.ts
git show b9caf8d:src/document/dto/update-document.dto.ts

# 只看 v1 相对最初空仓库的增量（本课程新增的一切）
git diff 6046b16 b9caf8d --stat
```

对照方法：列出"我和答案不一样的三处"，区分两类——

- **写法不同但行为等价**（比如 QueryBuilder 条件组织顺序不同）：完全 OK，保留你的风格；
- **行为契约缺失**（比如漏了 deleted 过滤、漏了 publishTime 判断、没做补偿删除）：必须补上。

---

## 7. 踩坑点 & 方舟适配

**高频踩坑：**

1. **`column "category_id" does not exist`**：实体属性 `categoryId` 没加 `name: 'category_id'`，TypeORM 默认按 `categoryId` 找列；
2. **表不存在**：`synchronize: false`，必须靠 init.sql 建表。确认第 00 章容器首启时挂载成功（`\d kh_document` 能看到表）。改过 init.sql 想重跑要 `docker compose down -v`；
3. **Mongo 认证失败**：连接串少了 `?authSource=admin`；
4. **`status` 查询不生效**：query 传过来是字符串，QueryDocumentDto 漏了 `@Type(() => Number)`；
5. **id 精度问题**：如果哪天发现返回 id 末尾几位变了，检查那个 BIGINT 列是不是漏挂 `bigintTransformer`，以及代码里有没有把 id 当 number 用；
6. ValidationPipe 只在 HTTP 入口对 DTO 生效，service 内部方法之间传对象不会再校验；
7. 可空列 TS 类型要写 `string | null`，配合 strictNullChecks。

**火山方舟适配：**

本章没有任何模型调用（Embedding/LLM 要到第 03、05 章才登场），**不需要配置任何方舟 Key**。你的 Key 留到那时用。

---

## 8. 课后练习

1. **改健康检查**（第 00 章没做的话）：确认你 lab 的 compose healthcheck 用的是 `-d knowledge_hub`（答案 v1 写的是不存在的 `hello_pg`）。这是你第一次"发现并修正课程代码的瑕疵"。
2. **加一个排序参数**：给列表接口增加可选的 `sort` 参数（如 `createdAt` / `wordCount`），在 service 里映射成白名单内的列排序，非法值回退默认。思考：为什么不能直接把用户传入的字符串拼进 `orderBy`？（SQL 注入）
3. **思考题（写 3 句分析即可）**：当前补偿逻辑是"先写 Mongo，PG 失败就删 Mongo"。如果 PG 写成功了、但在响应返回前进程崩溃，下次重试可能产生什么数据？要彻底解决跨库一致性，工业上有哪些手段？（提示：本地消息表、Saga、把正文也放 PG 的 JSONB……能想到多少算多少，第 03 章的消息队列会给你新的思路。）

---

完成并对照完答案，进入 [第 02 章：文件上传解析与对象存储 →](02-文件上传解析与对象存储.md)
