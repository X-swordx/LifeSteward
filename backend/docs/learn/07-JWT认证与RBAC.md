# 第 07 章 · JWT 认证与 RBAC

> 对应分支：**v7**（commit `84bc6b1`，上一章 `95917a3`）
> 预计学时：3 小时
> 前置：[第 06 章](06-文档审核状态机.md)
> 学完你能：给所有接口加上"必须登录"的默认保护；实现注册/登录/刷新 Token；让审核接口只对审核员开放；把"当前用户"从请求体里搬到 Token 里，杜绝前端伪造审核人。

---

## 1. 本章地图

前六章的系统有一个尴尬的事实：**任何人都能调用任何接口**。第 04 章的 `curl3.md` 里，删除文档只要一个 ID；第 06 章的审核接口甚至允许请求体自己填 `reviewerId`——前端想填谁就填谁。本章把这两扇门同时关上。

```
init-scripts/postgresql/init.sql              # 改：kh_user / kh_role / kh_user_role + 预置账号
src/common/constants/roles.ts                 # 【新】角色编码常量
src/user/
├── entities/user.entity.ts                   # 【新】用户表实体
├── entities/role.entity.ts                   # 【新】角色表实体
├── entities/user-role.entity.ts              # 【新】用户-角色关联实体
└── user.service.ts                           # 【新】用户查询/注册/分配角色
src/auth/
├── auth-user.interface.ts                    # 【新】注入到 Controller 的当前用户形状
├── dto/auth.dto.ts                           # 【新】注册/登录/刷新 DTO
├── decorators/public.decorator.ts            # 【新】@Public 放行标记
├── decorators/roles.decorator.ts             # 【新】@Roles 角色要求
├── decorators/current-user.decorator.ts      # 【新】@CurrentUser 取当前用户
├── auth.service.ts                           # 【新】登录/注册/刷新/签发 Token
├── jwt.strategy.ts                           # 【新】Passport JWT 校验策略
├── jwt-auth.guard.ts                         # 【新】全局"必须登录"守卫
├── roles.guard.ts                            # 【新】全局角色守卫
├── auth.controller.ts                        # 【新】5 个认证接口
└── auth.module.ts                            # 【新】注册两个 APP_GUARD（全局生效）
src/app.module.ts                             # 改：注册三个用户实体 + AuthModule
src/app.controller.ts                         # 改：首页加 @Public
src/document/document.controller.ts           # 改：取当前用户 + 审核接口加 @Roles
src/document/document.service.ts              # 改：作者/更新人默认取当前用户
src/document/document-review.service.ts       # 改：审核人参数改为必填
src/document/dto/review.dto.ts                # 改：删掉 reviewerId / reviewerName
package.json                                  # + @nestjs/jwt / passport / passport-jwt / bcryptjs
.env.example                                  # + JWT_SECRET / JWT_ACCESS_EXPIRES / JWT_REFRESH_EXPIRES
```

本章结束后，接口的"门票"规则变成：

| 接口 | 是否需要登录 | 额外角色要求 |
|---|---|---|
| `POST /auth/register` | ❌ 公开 | — |
| `POST /auth/login` | ❌ 公开 | — |
| `POST /auth/refresh` | ❌ 公开（凭 refreshToken） | — |
| `GET /auth/me` | ✅ | — |
| `GET /auth/reviewer-ids` | ✅ | `ROLE_REVIEWER` 或 `ROLE_ADMIN` |
| `GET /`（首页） | ❌ 公开（`@Public`） | — |
| 其余所有 `/documents/*` | ✅ | — |
| 审核待办 / 通过 / 驳回 | ✅ | `ROLE_REVIEWER` 或 `ROLE_ADMIN` |

> ⚠️ 注意本章只做**粗粒度角色**（能不能进这个接口）。"这篇文档是不是你的""这个团队你有没有权限"属于**数据级权限**，第 09 章和第 15 章才逐步补齐。本章先把"你是谁"这件事做扎实。

---

## 2. 概念课

### 2.1 认证 ≠ 授权：两扇完全不同的门

这两个词中文只差一个字，职责却完全不同：

| | 认证（Authentication） | 授权（Authorization） |
|---|---|---|
| 回答的问题 | **你是谁？** | **你能干什么？** |
| 失败返回 | `401 Unauthorized` | `403 Forbidden` |
| 本章实现 | 登录、JWT 验签、`JwtAuthGuard` | `RolesGuard` + `@Roles` |
| 前端类比 | 有没有登录态（`localStorage.token` 存在且没过期） | 路由 meta 里的 `roles: ['admin']` |

前端同学一定写过这样的路由守卫：

```ts
// 前端（Vue Router）——只是"体验层"的拦截
router.beforeEach((to) => {
  if (to.meta.public) return true;              // 公开页
  if (!store.token) return '/login';            // 未登录 → 去登录页
  if (to.meta.roles && !hasRole(store.roles, to.meta.roles)) {
    return '/403';                              // 角色不够 → 403 页
  }
  return true;
});
```

后端的 Guard 是**同构的东西，但它是真正的门锁**：前端路由守卫可以被用户改代码、绕过页面直接 `fetch`；后端 Guard 在 HTTP 请求进入 Controller 之前执行，绕不过去。所以本章的核心心智模型是：

> **前端的拦截是 UX，后端的拦截才是安全。**

```mermaid
flowchart LR
  subgraph CLIENT["🖥️ 前端"]
    A["用户点击 / 请求"] --> B{"本地有 token？"}
    B -- 没有 --> L["跳登录页"]
    B -- 有 --> C["axios 拦截器<br/>Authorization: Bearer xxx"]
  end

  subgraph SERVER["🛡️ NestJS 后端"]
    C --> D["JwtAuthGuard<br/>（认证：你是谁）"]
    D -- token 无效 --> E["401"]
    D -- token 有效 --> F["RolesGuard<br/>（授权：你能干什么）"]
    F -- 角色不够 --> G["403"]
    F -- 通过 --> H["Controller 业务代码"]
  end

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class A,L,C input
  class B,D,F,H proc
  class E,G sec
```

### 2.2 JWT：一张"防伪身份证"

**JWT（JSON Web Token）** 是一个用点分成三段的字符串：

```
eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9   .   eyJzdWIiOiIxMDAwLi4uIiwidHlwZSI6ImFjY2VzcyJ9   .   签名
└────────── Header ──────────┘       └────────────── Payload ──────────────┘   └─ Signature ─┘
```

- **Header**：算法与类型（本课程用 HMAC-SHA256）；
- **Payload**：业务声明（claims），本章只放 `sub`（用户 ID）、`username`、`type`（access/refresh）；
- **Signature**：用服务端 `JWT_SECRET` 对前两段做 HMAC。**任何一段被改动，签名都对不上**。

🎓 **知识点 · JWT 是"签名"，不是"加密"**

Payload 只是 Base64URL 编码，**任何人拿到 Token 都能解出里面的内容**（你可以把中间那段粘到 jwt.io 看）。它保证的是"没被篡改"，不是"看不见"。

所以：

- ✅ 可以放：用户 ID、用户名、过期时间、token 类型；
- ❌ 绝不能放：密码、身份证号、内部密钥、完整权限列表（权限会变，签名却不会）。

> 前端类比：JWT 像一张**带防伪水印的临时工牌**。保安（服务端）扫一下水印就知道是不是伪造的；但工牌正面写的信息，路过的人都能看到。

**为什么用 JWT，而不是服务端 Session？**

| | Session（有状态） | JWT（无状态） |
|---|---|---|
| 登录态存哪 | 服务端内存/Redis | 客户端保存 Token |
| 每次请求 | 带 cookie/sessionId，服务端查存储 | 带 Token，服务端只验签 |
| 水平扩容 | 多实例要共享 Session | 天然支持（各实例共享密钥即可） |
| 主动踢人 | 删 Session 即可 | **难**（Token 签发后到期前一直有效） |
| 适合 | 传统 Web | API / 移动端 / 多服务 |

本课程选 JWT：后端是纯 API，后面还有 SSE、Agent 调用，Token 放 Header 最省事。

**为什么要两个 Token？**

```mermaid
stateDiagram-v2
    [*] --> 登录: 用户名 + 密码
    登录 --> AccessToken: 2h 有效<br/>每次请求都带
    登录 --> RefreshToken: 7d 有效<br/>只在刷新时用
    AccessToken --> 过期: 2h 后
    过期 --> 刷新: POST /auth/refresh<br/>带 RefreshToken
    刷新 --> AccessToken: 换一张新的
    刷新 --> 失败: RefreshToken 也过期/无效
    失败 --> 登录
```

- **AccessToken** 生命周期短（本章默认 2h），泄露了损失有限；
- **RefreshToken** 生命周期长（7d），只用来换新 AccessToken，不参与业务请求；
- 本章的 refresh 是**简单版**：验签 + 类型检查 + 重新查库签发。令牌轮换（rotation）、黑名单、单点登出属于生产化话题，第 18 章的进阶路线里会列出方向。

🎓 **知识点 · 本章为什么把角色放在数据库，而不是塞进 JWT？**

答案代码的 AccessToken 里只有 `sub/username/type`，**没有 `roles`**。每次请求由 `JwtStrategy.validate()` 回数据库查一次角色。

- 好处：管理员刚把你的审核员角色撤掉，**下一个请求立刻生效**；
- 代价：每个请求多两次数据库查询。

如果角色塞进 Token，撤权要等 Token 过期（最长 2h）才生效——对"审核权限"这种敏感角色不可接受。这是"无状态 Token + 有状态权限"的常见折中：**身份**无状态，**权限**实时查。第 09 章会把权限查询做得更细。

### 2.3 Guard：NestJS 的"路由守卫"

NestJS 的请求生命周期大致是：

```
中间件 Middleware → 守卫 Guard → 拦截器 Interceptor → 管道 Pipe → Controller 方法 → 拦截器 → 异常过滤器
```

**Guard 是第一个能读到"路由元数据"的环节**，所以最适合做认证/授权：

- `@Public()` / `@Roles()` 用 `SetMetadata` 把标记挂到路由上；
- Guard 用 `Reflector` 把标记读出来，决定放行还是抛异常。

```mermaid
flowchart TD
  R["HTTP 请求"] --> M["Middleware<br/>（日志、CORS 等）"]
  M --> G1["JwtAuthGuard<br/>（全局 APP_GUARD #1）"]
  G1 --> Q1{"@Public() ?"}
  Q1 -- 是 --> G2
  Q1 -- 否 --> V{"Bearer Token<br/>验签通过？"}
  V -- 否 --> E401["401 Unauthorized"]
  V -- 是 --> U["request.user = AuthUser"]
  U --> G2["RolesGuard<br/>（全局 APP_GUARD #2）"]
  G2 --> Q2{"有 @Roles 要求？"}
  Q2 -- 否 --> P["Pipe 校验 DTO"]
  Q2 -- 是 --> Q3{"user.roles 命中其一？"}
  Q3 -- 否 --> E403["403 Forbidden"]
  Q3 -- 是 --> P
  P --> H["Controller 方法"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class R,M,P,H proc
  class G1,G2,U,V,Q1,Q2,Q3 proc
  class E401,E403 sec
```

**`APP_GUARD` 是什么？**

普通守卫要写在每个 Controller 上：`@UseGuards(JwtAuthGuard)`。课程用 `APP_GUARD` 把它注册成**全局守卫**——所有路由默认生效，不需要逐個标注。这带来一个非常重要的默认值：

> **默认拒绝（deny by default）**：新写的接口天然需要登录；想公开必须显式 `@Public()`。

这比"默认公开、需要保护的自己加 Guard"安全得多——后者只要忘记加一次，就是一个裸奔接口。

### 2.4 RBAC：用户 → 角色 → 权限

**RBAC（Role-Based Access Control，基于角色的访问控制）** 的核心是把"人"和"权限"解耦，中间加一层"角色"：

```mermaid
erDiagram
    kh_user ||--o{ kh_user_role : "拥有"
    kh_role ||--o{ kh_user_role : "被分配"
    kh_user {
        bigint id PK
        varchar username
        varchar password "bcrypt 哈希"
        smallint status "0禁用 1启用"
        boolean deleted
    }
    kh_role {
        bigint id PK
        varchar role_name "展示名"
        varchar role_code "ROLE_ADMIN 等"
        smallint status
    }
    kh_user_role {
        bigint id PK
        bigint user_id FK
        bigint role_id FK
    }
```

为什么不直接在 `kh_user` 上放一个 `role` 字段？

- 一个用户可能有多个角色（预置的 `admin` 同时是管理员 + 审核员）；
- 角色是**数据**，可以后台新增/禁用，不该写死在代码里；
- 多对多关系是权限系统的基本盘，第 09 章还要加"角色-权限""用户-权限"两张表。

🎓 **知识点 · `role_code` 与 `role_name` 为什么要分开？**

- `role_name = '管理员'` 是给人看的，随时可以改文案；
- `role_code = 'ROLE_ADMIN'` 是给代码判断的，**一旦上线就不能改**（本章用 `RoleCode` 常量集中管理）。

这和前端 `status: 1` 配 `statusText: '已发布'` 是同一个思路：**机器用稳定的枚举，人用可变的展示名**。

### 2.5 密码为什么必须哈希，且必须慢

数据库里存的是 bcrypt 哈希，不是明文。三个关键点：

1. **单向**：哈希不可逆，库泄露也拿不到原密码；
2. **加盐（salt）**：同一个密码，每个用户哈希结果不同，防彩虹表；
3. **慢**：bcrypt 故意设计得慢（cost=10 表示 2¹⁰ 轮），暴力破解成本极高。

```ts
const stored = await hash('123456', 10);   // 注册：明文 → 哈希
const ok = await compare('123456', stored); // 登录：哈希比对（内部会取盐重新算）
```

> ⚠️ 永远不要在日志、接口响应、JWT 里出现 `password` 字段。本章的 `AuthUser` 接口**故意不包含 password**，就是为了从类型层面挡住"顺手把整个 user 实体返回"的坏习惯。

### 2.6 401 与 403：别混用

- **401 Unauthorized**：你没有证明"你是谁"——没带 Token、Token 过期、签名错误、用户被禁用；
- **403 Forbidden**：知道你是谁，但"你不配"——角色不足。

本章验证时你会看到：普通用户带合法 Token 访问审核待办，返回的是 **403 而不是 401**，因为认证已经通过，是授权失败。前端据此决定"跳登录页"还是"跳 403 页"。

---

## 3. 设计讲解

本章新增两个目录：`src/user/`（用户与角色数据）和 `src/auth/`（认证流程）。依赖方向是单向的：

```mermaid
flowchart TD
  APP["AppModule"] --> AUTH["AuthModule"]
  APP --> DOC["DocumentModule"]
  APP --> PIPE["PipelineModule / MqModule / StorageModule"]
  AUTH --> USER["UserService<br/>（查用户、分配角色）"]
  AUTH --> ENT["User / Role / UserRole 实体<br/>（TypeORM forFeature）"]
  DOC --> AUTHIF["AuthUser 接口<br/>（仅类型，无运行时依赖）"]
  AUTH -. 全局 APP_GUARD 生效于 .-> DOC

  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class APP,DOC,PIPE,AUTH,USER proc
  class ENT store
  class AUTHIF out
```

几个关键设计决定：

1. **AuthModule 负责 UserService**：v7 阶段用户模块还没有独立的 Controller（用户管理接口在第 08 章才补齐），所以 `UserService` 先挂在 AuthModule 下；`exports: [AuthService, UserService]` 方便后续模块复用。
2. **默认拒绝 + 白名单**：全局 `JwtAuthGuard`；只有 `@Public()` 的注册/登录/刷新/首页放行。**登录接口本身必须公开**，否则逻辑死锁。
3. **认证与授权分两个 Guard**：`JwtAuthGuard` 只管"票真不真"，`RolesGuard` 只管"角色够不够"。分开后，前者失败 401、后者失败 403，语义清晰。
4. **审核人身份从 Token 取**：第 06 章 DTO 里的 `reviewerId/reviewerName` 全部删除，Controller 用 `@CurrentUser()` 拿 JWT 里的用户 ID，再用数据库里的真实姓名回填。**客户端不能再自称审核员**——这是本章最重要的安全修复。
5. **作者/更新人做"默认值"而不是"强制值"**：`authorId: dto.authorId ?? actor?.userId`。管理后台仍可代传作者；普通接口不传就自动记为当前用户。真正的"只能改自己的文档"要到第 09/15 章。

---

## 4. 动手实现

### 4.1 安装依赖与环境变量

```bash
# 在练习仓库 f:\knowledge-hub-lab 下执行
pnpm add @nestjs/jwt@^11.0.2 @nestjs/passport@^11.0.5 passport@^0.7.0 passport-jwt@^4.0.1 bcryptjs@^3.0.3
pnpm add -D @types/bcryptjs@^3.0.0
```

| 包 | 作用 |
|---|---|
| `@nestjs/jwt` | 对 `jsonwebtoken` 的 Nest 封装，提供 `JwtService.sign/verify` |
| `@nestjs/passport` | 把 Passport 策略接入 Nest 的 `AuthGuard` |
| `passport` | 认证策略框架本体 |
| `passport-jwt` | Passport 的 JWT 策略：从 Header 取 Token 并验签 |
| `bcryptjs` | 纯 JS 的 bcrypt 实现（免编译，Windows 友好） |

`.env` 追加（`DOCUMENT_REQUIRE_APPROVAL` 第 06 章已经加过，这里一起给出完整段落）：

```bash
# JWT 鉴权（用户模块）
JWT_SECRET=dev-secret-change-me-in-production   # 签名密钥：生产必须换成足够长的随机串
JWT_ACCESS_EXPIRES=2h                            # AccessToken 有效期（格式：数字+ s/m/h/d）
JWT_REFRESH_EXPIRES=7d                           # RefreshToken 有效期

# 文档发布审核（true 默认：发布走 PendingReview）
DOCUMENT_REQUIRE_APPROVAL=true
```

> 🔐 `JWT_SECRET` 是"公章"。泄露等于任何人都能伪造任意用户的 Token。生产环境请用 `openssl rand -hex 32` 生成，并通过密钥管理服务注入，**不要提交到 git**。

### 4.2 数据库：三张表 + 预置账号（已有数据卷必须手工建）

和第 06 章一样，`init.sql` 只在 Postgres 数据卷**首次初始化**时执行。已有数据卷请手工执行：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub << 'SQL'
-- 用户表：登录凭证 + 展示信息
CREATE TABLE IF NOT EXISTS kh_user (
    id BIGINT PRIMARY KEY,                          -- 雪花 ID
    username VARCHAR(50) NOT NULL,                  -- 登录用户名
    password VARCHAR(255) NOT NULL,                 -- bcrypt 哈希，绝不放明文
    email VARCHAR(100),                             -- 邮箱（可选）
    real_name VARCHAR(50),                          -- 真实姓名 / 显示名
    avatar VARCHAR(500),                            -- 头像 URL
    status SMALLINT NOT NULL DEFAULT 1,             -- 0 禁用 1 启用
    last_login_at TIMESTAMP,                        -- 最后登录时间
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    deleted BOOLEAN NOT NULL DEFAULT false          -- 软删除
);
-- 用户名唯一：只约束未删除的行，删掉的用户名可以重新注册
CREATE UNIQUE INDEX IF NOT EXISTS uk_kh_user_username
    ON kh_user(username) WHERE deleted = false;

-- 角色表
CREATE TABLE IF NOT EXISTS kh_role (
    id BIGINT PRIMARY KEY,
    role_name VARCHAR(50) NOT NULL,                 -- 展示名，可改
    role_code VARCHAR(50) NOT NULL UNIQUE,          -- 代码判断用，不可改
    description VARCHAR(200),
    status SMALLINT NOT NULL DEFAULT 1              -- 0 禁用 1 启用
);

-- 用户-角色关联表（多对多）
CREATE TABLE IF NOT EXISTS kh_user_role (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES kh_user(id),
    role_id BIGINT NOT NULL REFERENCES kh_role(id),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, role_id)                       -- 同一人同一角色只分配一次
);
CREATE INDEX IF NOT EXISTS idx_kh_user_role_user_id ON kh_user_role(user_id);
SQL
```

再执行种子数据（预置角色 + 三个测试账号，密码**都是 `123456`**）：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub << 'SQL'
INSERT INTO kh_role (id, role_name, role_code, description) VALUES
    (2000000000000000001, '管理员', 'ROLE_ADMIN', '系统管理'),
    (2000000000000000002, '审核员', 'ROLE_REVIEWER', '文档审核'),
    (2000000000000000003, '普通用户', 'ROLE_USER', '默认角色')
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_user (id, username, password, email, real_name, status) VALUES
    (1000000000000000001, 'admin', '$2a$10$N.zmdr9k7uOCQb376NoUnuTJ8iAt6Z5EHsM8lE9lBOsl7iKTVKIUi', 'admin@company.com', '系统管理员', 1),
    (1000000000000000002, 'reviewer', '$2a$10$N.zmdr9k7uOCQb376NoUnuTJ8iAt6Z5EHsM8lE9lBOsl7iKTVKIUi', 'reviewer@company.com', '审核员张三', 1),
    (1000000000000000003, 'user', '$2a$10$N.zmdr9k7uOCQb376NoUnuTJ8iAt6Z5EHsM8lE9lBOsl7iKTVKIUi', 'user@company.com', '普通用户李四', 1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_user_role (id, user_id, role_id) VALUES
    (3000000000000000001, 1000000000000000001, 2000000000000000001),  -- admin → 管理员
    (3000000000000000002, 1000000000000000001, 2000000000000000002),  -- admin → 审核员
    (3000000000000000003, 1000000000000000002, 2000000000000000002),  -- reviewer → 审核员
    (3000000000000000004, 1000000000000000003, 2000000000000000003)   -- user → 普通用户
ON CONFLICT (id) DO NOTHING;
SQL
```

> 💡 上面那串 `$2a$10$...` 就是 `123456` 的 bcrypt 哈希（cost=10）。bcrypt 每次加的盐不同，**你自己算出来的哈希长得不一样是正常的**，`compare` 能认。

同时把这两段 SQL 同步补进练习仓库的 `init-scripts/postgresql/init.sql`，给将来全新初始化留档。

### 4.3 角色编码常量

**🟢 `src/common/constants/roles.ts`**

```ts
/** 预置角色编码（必须与 kh_role.role_code 一字不差） */
export const RoleCode = {
  ADMIN: 'ROLE_ADMIN',       // 管理员：系统管理
  REVIEWER: 'ROLE_REVIEWER', // 审核员：文档审核
  USER: 'ROLE_USER',         // 普通用户：注册后的默认角色
} as const;                  // as const 让每个值成为字面量类型，而不是宽泛的 string

/**
 * 从常量对象反推"所有合法角色值"的联合类型：
 * 'ROLE_ADMIN' | 'ROLE_REVIEWER' | 'ROLE_USER'
 * 这样 @Roles() 传错字符串时，TypeScript 会直接报错。
 */
export type RoleCodeValue = (typeof RoleCode)[keyof typeof RoleCode];
```

🎓 **知识点 · `as const` 在这里买到了什么？**

没有 `as const` 时，`RoleCode.ADMIN` 的类型是 `string`，`@Roles('ROLE_ADMINN')` 这种拼写错误编译器不会管；有了它，值是字面量类型，`RoleCodeValue` 是三个字符串的联合，拼错立刻标红。前端类比：把 `type Status = 'idle' | 'loading' | 'success'` 用在请求状态上——同一个思路，**用类型系统消灭低级拼写错误**。

### 4.4 三个实体

**🟢 `src/user/entities/user.entity.ts`**

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer';

/** 用户（PostgreSQL kh_user） */
@Entity('kh_user') // 表名与 init.sql 完全一致
export class UserEntity {
  // 雪花 ID：数据库是 BIGINT，JS 侧用 string 防精度丢失
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ type: 'varchar', length: 50 })
  username: string;

  // 存的是 bcrypt 哈希，不是明文；长度给 255 是因为 bcrypt 输出固定 60 字符，留足余量
  @Column({ type: 'varchar', length: 255 })
  password: string;

  // 下面这些展示字段都可空：注册时只强制用户名 + 密码
  @Column({ type: 'varchar', length: 100, nullable: true })
  email?: string | null;

  // 数据库列名 real_name → 实体属性 realName（驼峰），靠 name 显式映射
  @Column({ name: 'real_name', type: 'varchar', length: 50, nullable: true })
  realName?: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  avatar?: string | null;

  /** 0 禁用 1 启用：禁用后登录/验签都会被拒绝 */
  @Column({ type: 'smallint', default: 1 })
  status: number;

  @Column({ name: 'last_login_at', type: 'timestamp', nullable: true })
  lastLoginAt?: Date | null;

  // TypeORM 自动维护创建/更新时间，不用手写 NOW()
  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  // 软删除：查询时统一带 deleted: false；用户名唯一索引也建在未删除行上
  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

**🟢 `src/user/entities/role.entity.ts`**

```ts
import { Column, Entity, PrimaryColumn } from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer';

/** 角色（PostgreSQL kh_role） */
@Entity('kh_role')
export class RoleEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  // 展示名：'管理员'，允许运营改文案
  @Column({ name: 'role_name', type: 'varchar', length: 50 })
  roleName: string;

  // 代码标识：'ROLE_ADMIN'，与 src/common/constants/roles.ts 对齐
  @Column({ name: 'role_code', type: 'varchar', length: 50, unique: true })
  roleCode: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  description?: string | null;

  // 0 禁用 1 启用：禁用的角色不参与授权计算（getRoleCodes 会过滤）
  @Column({ type: 'smallint', default: 1 })
  status: number;
}
```

**🟢 `src/user/entities/user-role.entity.ts`**

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer';

/** 用户-角色关联（PostgreSQL kh_user_role） */
@Entity('kh_user_role')
export class UserRoleEntity {
  // 关联表也用自己的雪花主键，而不是复合主键：方便单独删除某一条授权
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  // 外键 1：指向 kh_user.id
  @Column({ name: 'user_id', type: 'bigint', transformer: bigintTransformer })
  userId: string;

  // 外键 2：指向 kh_role.id
  @Column({ name: 'role_id', type: 'bigint', transformer: bigintTransformer })
  roleId: string;

  // 分配时间：审计用（谁在什么时候拿到了这个角色）
  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
```

### 4.5 UserService：用户与角色查询

这是本章的数据访问层。注意两个 Join 查询：它们决定了"一个用户有哪些角色"和"某个角色有哪些用户"。

**🟢 `src/user/user.service.ts`**

```ts
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { compare, hash } from 'bcryptjs'; // 只导入用到的两个函数
import { nextSnowflakeId } from '../common/snowflake-id';
import { RoleCode } from '../common/constants/roles';
import { AuthUser } from '../auth/auth-user.interface';
import { UserEntity } from './entities/user.entity';
import { RoleEntity } from './entities/role.entity';
import { UserRoleEntity } from './entities/user-role.entity';

@Injectable()
export class UserService {
  constructor(
    // TypeORM 仓储：由 AuthModule 的 forFeature([...]) 提供
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
    @InjectRepository(RoleEntity)
    private readonly roleRepo: Repository<RoleEntity>,
    @InjectRepository(UserRoleEntity)
    private readonly userRoleRepo: Repository<UserRoleEntity>,
  ) {}

  /** 按用户名查未删除用户；查不到返回 null（由调用方决定报什么错） */
  async findByUsername(username: string): Promise<UserEntity | null> {
    return this.userRepo.findOne({
      where: { username, deleted: false },
    });
  }

  /** 按 ID 查用户；查不到直接 404（说明 Token 里的用户已被物理/软删除） */
  async findByIdOrThrow(userId: string): Promise<UserEntity> {
    const user = await this.userRepo.findOne({
      where: { id: userId, deleted: false },
    });
    if (!user) {
      throw new NotFoundException('用户不存在');
    }
    return user;
  }

  /**
   * 查用户的角色编码列表。
   * SQL 等价于：
   *   SELECT r.role_code FROM kh_user_role ur
   *   JOIN kh_role r ON r.id = ur.role_id
   *   WHERE ur.user_id = ? AND r.status = 1
   * 禁用角色（status=0）不参与授权。
   */
  async getRoleCodes(userId: string): Promise<string[]> {
    const rows = await this.userRoleRepo
      .createQueryBuilder('ur') // ur = kh_user_role 的别名
      .innerJoin(RoleEntity, 'r', 'r.id = ur.role_id') // 手写 ON 条件，便于只取需要的列
      .where('ur.user_id = :userId', { userId })       // 参数化查询，防 SQL 注入
      .andWhere('r.status = 1')
      .select('r.role_code', 'roleCode')                // 第二参数是结果字段别名
      .getRawMany<{ roleCode: string }>();              // 只要原始行，不实例化实体
    return rows.map((r) => r.roleCode);                 // 拍平成 ['ROLE_ADMIN', ...]
  }

  /** 把"数据库实体 + 角色"组装成可安全暴露给业务的用户对象（无 password） */
  toAuthUser(user: UserEntity, roles: string[]): AuthUser {
    return {
      userId: user.id,
      username: user.username,
      realName: user.realName,
      email: user.email,
      avatar: user.avatar,
      roles,
    };
  }

  /** 按 ID 组装当前用户；每次带 Token 的请求都会走到这里 */
  async buildAuthUser(userId: string): Promise<AuthUser> {
    const user = await this.findByIdOrThrow(userId);
    // 被禁用的账户：即使 Token 未过期，也不能继续访问
    if (user.status !== 1) {
      throw new UnauthorizedException('账户已禁用');
    }
    const roles = await this.getRoleCodes(userId);
    return this.toAuthUser(user, roles);
  }

  /** 登录校验：用户名存在 → 启用 → 密码匹配 */
  async validateCredentials(
    username: string,
    password: string,
  ): Promise<AuthUser> {
    const user = await this.findByUsername(username);
    // 用户不存在与密码错误返回同一句话：不给攻击者"用户名是否存在"的探测信息
    if (!user) {
      throw new UnauthorizedException('用户名或密码错误');
    }
    if (user.status !== 1) {
      throw new UnauthorizedException('账户已禁用');
    }
    // compare：用库里的盐重新哈希用户输入，再与库中哈希比对
    const ok = await compare(password, user.password);
    if (!ok) {
      throw new UnauthorizedException('用户名或密码错误');
    }
    const roles = await this.getRoleCodes(user.id);
    return this.toAuthUser(user, roles);
  }

  /** 注册：查重 → 生成雪花 ID → 哈希密码 → 写用户 → 默认分配 ROLE_USER */
  async register(input: {
    username: string;
    password: string;
    email?: string;
    realName?: string;
  }): Promise<{ userId: string }> {
    const exists = await this.findByUsername(input.username);
    if (exists) {
      throw new ConflictException('用户名已存在'); // 409
    }

    const userId = nextSnowflakeId();
    const user = this.userRepo.create({
      id: userId,
      username: input.username,
      password: await hash(input.password, 10), // 10 = cost，越大越慢越安全
      email: input.email ?? null,               // undefined 转 null，避免 TypeORM 写空串
      realName: input.realName ?? null,
      status: 1,                                // 简化注册：立即可用（邮箱激活在第 08 章）
    });
    await this.userRepo.save(user);
    await this.assignRole(userId, RoleCode.USER); // 新用户默认普通用户
    return { userId };
  }

  /** 给用户分配角色（幂等：已分配过就直接返回） */
  async assignRole(userId: string, roleCode: string): Promise<void> {
    const role = await this.roleRepo.findOne({ where: { roleCode } });
    if (!role) {
      throw new NotFoundException(`角色 ${roleCode} 不存在`);
    }
    const exists = await this.userRoleRepo.findOne({
      where: { userId, roleId: role.id },
    });
    if (exists) return; // 唯一索引会拦重复，但先查一次能避免抛数据库异常

    await this.userRoleRepo.save(
      this.userRoleRepo.create({
        id: nextSnowflakeId(), // 关联表也用它自己的雪花 ID
        userId,
        roleId: role.id,
      }),
    );
  }

  /** 登录成功后记录最后登录时间（失败不影响登录） */
  async touchLastLogin(userId: string): Promise<void> {
    await this.userRepo.update(userId, { lastLoginAt: new Date() });
  }

  /**
   * 查某个角色下的所有有效用户 ID。
   * 供 /auth/reviewer-ids 使用：后续做"提交审核后通知审核员"时需要知道发给谁。
   */
  async getUserIdsByRoleCode(roleCode: string): Promise<string[]> {
    const rows = await this.userRoleRepo
      .createQueryBuilder('ur')
      .innerJoin(RoleEntity, 'r', 'r.id = ur.role_id')
      .innerJoin(UserEntity, 'u', 'u.id = ur.user_id') // 再 Join 用户表，过滤禁用/删除
      .where('r.role_code = :roleCode', { roleCode })
      .andWhere('u.deleted = false')
      .andWhere('u.status = 1')
      .select('u.id', 'userId')
      .getRawMany<{ userId: string }>();
    // 驱动可能把 BIGINT 读成字符串或 number，统一 String() 防精度问题
    return rows.map((r) => String(r.userId));
  }
}
```

> 🔍 注意 `getRoleCodes` 用的是 `innerJoin(RoleEntity, 'r', ...)` 这种"实体类 + 别名 + ON 条件"的写法，而不是 `leftJoinAndSelect('ur.role', ...)`。前者只 SELECT `role_code` 一列，快且不实例化实体；后者会把整行角色对象都查回来。**查询只取需要的列**是后端性能的基本功。

### 4.6 认证的两种"形状"：AuthUser 与 DTO

**🟢 `src/auth/auth-user.interface.ts`**

```ts
/** JWT 校验后注入到 Controller 的当前用户 */
export interface AuthUser {
  userId: string;         // 雪花 ID，字符串
  username: string;
  realName?: string | null;
  email?: string | null;
  avatar?: string | null;
  roles: string[];        // ['ROLE_ADMIN', 'ROLE_REVIEWER'] 这种
}
```

> 这个接口**没有 password**。Controller/Service 只能拿到安全字段，从类型层面杜绝"顺手把用户实体整个返回"。

**🟢 `src/auth/dto/auth.dto.ts`**

```ts
import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';

/** 登录 */
export class LoginDto {
  @IsString()
  username: string;

  @IsString()
  password: string;
}

/** 注册（简化：注册后 status=1，立即可登录） */
export class RegisterDto {
  @IsString()
  username: string;

  @IsString()
  @MinLength(6) // 与种子账号的 123456 对齐；生产建议 8 位 + 复杂度
  password: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  realName?: string;
}

/** 刷新 Token */
export class RefreshTokenDto {
  @IsString()
  refreshToken: string;
}
```

> 全局 `ValidationPipe` 开了 `whitelist + forbidNonWhitelisted`：请求体里多传任何 DTO 没声明的字段，直接 400。所以登录时想顺便传个 `roles: ['ROLE_ADMIN']` 是行不通的——它在进入业务代码前就被拦掉了。

### 4.7 三个装饰器：把"元数据"挂到路由上

**🟢 `src/auth/decorators/public.decorator.ts`**

```ts
import { SetMetadata } from '@nestjs/common';

// 元数据的 key：Guard 读取时用的同一个字符串，抽成常量防手滑
export const IS_PUBLIC_KEY = 'isPublic';

/** 标记接口无需 JWT（login / register / refresh 等） */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
```

**🟢 `src/auth/decorators/roles.decorator.ts`**

```ts
import { SetMetadata } from '@nestjs/common';
import { RoleCodeValue } from '../../common/constants/roles';

export const ROLES_KEY = 'roles';

/** 要求用户拥有指定角色之一（需配合 RolesGuard） */
export const Roles = (...roles: RoleCodeValue[]) =>
  // 剩余参数：@Roles(A, B) 会把 ['ROLE_ADMIN', 'ROLE_REVIEWER'] 挂到路由元数据
  SetMetadata(ROLES_KEY, roles);
```

**🟢 `src/auth/decorators/current-user.decorator.ts`**

```ts
import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { AuthUser } from '../auth-user.interface';

/** 从 request.user 取当前登录用户（由 JwtStrategy.validate 写入） */
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser => {
    // switchToHttp()：把通用 ExecutionContext 收窄成 HTTP 上下文
    const request = ctx.switchToHttp().getRequest<{ user: AuthUser }>();
    // Passport 验签成功后会把 validate() 的返回值挂到 request.user
    return request.user;
  },
);
```

🎓 **知识点 · 自定义参数装饰器是怎么"变出"参数的？**

`@CurrentUser() user: AuthUser` 看起来像魔法，其实 Nest 在调用 Controller 方法前会依次执行参数装饰器：`createParamDecorator` 返回一个函数，Nest 把 `ExecutionContext` 交给它，它返回什么，Controller 就收到什么。前端类比：`function withUser(fn) { return (req, res) => fn(req.user, req, res) }` 这种高阶函数——只是 Nest 用装饰器语法把它藏起来了。

### 4.8 AuthService：签发、校验、刷新

**🟢 `src/auth/auth.service.ts`**

```ts
import {
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { AuthUser } from './auth-user.interface';
import { LoginDto, RegisterDto } from './dto/auth.dto';
import { UserService } from '../user/user.service';

/** 登录/刷新成功后的返回结构：前端存两个 token + 展示用户信息 */
export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer'; // 告诉前端 Authorization 头怎么拼
  expiresIn: number;   // AccessToken 剩余秒数，前端可据此提前刷新
  userInfo: AuthUser;
}

/** JWT 里我们自己的业务声明（不要放密码等敏感信息） */
interface TokenPayload {
  sub: string;                  // subject：用户 ID（JWT 标准字段）
  username: string;
  type: 'access' | 'refresh';   // 区分两种 Token，防止拿 refresh 当 access 用
}

@Injectable()
export class AuthService {
  constructor(
    private readonly userService: UserService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

  /** 读 AccessToken 有效期配置（字符串，如 '2h'） */
  private accessExpires(): string {
    return this.config.get<string>('JWT_ACCESS_EXPIRES', '2h');
  }

  /** 读 RefreshToken 有效期配置 */
  private refreshExpires(): string {
    return this.config.get<string>('JWT_REFRESH_EXPIRES', '7d');
  }

  /**
   * 把 '2h' 这种配置换算成秒，返回给前端的 expiresIn 用。
   * 只支持 数字 + s/m/h/d，与 .env 里的写法约定一致。
   */
  private accessExpiresSeconds(): number {
    const raw = this.accessExpires();
    const match = /^(\d+)([smhd])$/.exec(raw); // 例：'2h' → ['2h','2','h']
    if (!match) return 7200;                    // 配置格式不对时退回 2 小时
    const n = Number(match[1]);
    const unit = match[2];
    if (unit === 's') return n;
    if (unit === 'm') return n * 60;
    if (unit === 'h') return n * 3600;
    return n * 86400;                           // 'd'
  }

  /** 签发 AccessToken：短命，能调业务接口 */
  private signAccessToken(user: AuthUser): string {
    const payload: TokenPayload = {
      sub: user.userId,         // 雪花 ID 用字符串，避免 JSON 里丢精度
      username: user.username,
      type: 'access',
    };
    return this.jwtService.sign(payload, {
      // jsonwebtoken 的类型要求字面量模板，这里断言成 `${number}${单位}`
      expiresIn: this.accessExpires() as `${number}${'s' | 'm' | 'h' | 'd'}`,
    });
  }

  /** 签发 RefreshToken：长命，只能用来换新 Token */
  private signRefreshToken(user: AuthUser): string {
    const payload: TokenPayload = {
      sub: user.userId,
      username: user.username,
      type: 'refresh',
    };
    return this.jwtService.sign(payload, {
      expiresIn: this.refreshExpires() as `${number}${'s' | 'm' | 'h' | 'd'}`,
    });
  }

  /** 登录：校验凭证 → 记录登录时间 → 签发双 Token */
  async login(dto: LoginDto): Promise<LoginResult> {
    const user = await this.userService.validateCredentials(
      dto.username,
      dto.password,
    );
    await this.userService.touchLastLogin(user.userId);
    return this.buildLoginResult(user);
  }

  /** 注册：只返回 ID 和提示，不自动登录（前端再调一次 login） */
  async register(dto: RegisterDto): Promise<{ userId: string; message: string }> {
    const { userId } = await this.userService.register(dto);
    return {
      userId,
      message: '注册成功，请登录',
    };
  }

  /** 用 RefreshToken 换一对新 Token */
  async refresh(refreshToken: string): Promise<LoginResult> {
    let payload: TokenPayload;
    try {
      // verify 同时做两件事：验签 + 检查 exp 是否过期；失败直接抛异常
      payload = this.jwtService.verify<TokenPayload>(refreshToken);
    } catch {
      throw new UnauthorizedException('refresh token 无效或已过期');
    }
    // 拿 AccessToken 来刷新？签名可能有效，但 type 不对，必须拒绝
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('无效的 refresh token');
    }
    // 重新查库：确保用户没被删/禁用，并拿到最新角色
    const user = await this.userService.buildAuthUser(payload.sub);
    return this.buildLoginResult(user);
  }

  /** /auth/me：返回当前登录用户 */
  async getMe(userId: string): Promise<AuthUser> {
    return this.userService.buildAuthUser(userId);
  }

  /** 给 JwtStrategy 复用：按 ID 组装当前用户 */
  async buildAuthUser(userId: string): Promise<AuthUser> {
    return this.userService.buildAuthUser(userId);
  }

  /** 查所有审核员 ID（通知/待办分配用） */
  async getReviewerIds(): Promise<string[]> {
    return this.userService.getUserIdsByRoleCode('ROLE_REVIEWER');
  }

  /** 统一组装登录结果：两枚 Token + 过期秒数 + 用户信息 */
  private buildLoginResult(user: AuthUser): LoginResult {
    return {
      accessToken: this.signAccessToken(user),
      refreshToken: this.signRefreshToken(user),
      tokenType: 'Bearer',
      expiresIn: this.accessExpiresSeconds(),
      userInfo: user,
    };
  }
}
```

> 🧠 为什么要 `verify` 之后再查一次库？因为 JWT 只能证明"这张票是我们签的"，不能证明"这个人现在还有效"。用户可能已被禁用、角色已被撤销——**票是真的，人不一定还是那个人**。查库这一步就是"验票 + 核人"。

### 4.9 Passport 策略：验签并把用户挂到 request

**🟢 `src/auth/jwt.strategy.ts`**

```ts
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthService } from './auth.service';

interface JwtPayload {
  sub: string;
  username: string;
  type: 'access' | 'refresh';
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly authService: AuthService,
  ) {
    super({
      // 从 Authorization: Bearer <token> 里取 Token
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      // false = 过期就拒绝（千万别为了"方便调试"改成 true）
      ignoreExpiration: false,
      // 必须与 JwtModule 签发时用的 secret 完全一致，否则永远验签失败
      secretOrKey: config.get<string>('JWT_SECRET', 'dev-secret-change-me'),
    });
  }

  /** 验签通过后执行；返回值会被 Passport 挂到 request.user */
  async validate(payload: JwtPayload) {
    // refresh token 不能当 access token 用
    if (payload.type !== 'access') {
      throw new UnauthorizedException('无效的 access token');
    }
    // 查库拿最新用户信息与角色（禁用用户在这里被拦下）
    return this.authService.buildAuthUser(payload.sub);
  }
}
```

🎓 **知识点 · Passport 策略是什么？**

Passport 把"认证"抽象成**策略（Strategy）**：每种登录方式（JWT、OAuth、微信扫码、LDAP）都是一个策略，统一实现 `validate()`。业务代码只写 `AuthGuard('jwt')`，不关心 Token 怎么解析、签名怎么验。前端类比：`axios` 的 adapter——上层调用 `axios.get()` 不变，底层换 xhr/fetch/node 实现。后面要加"API Key 登录"时，再写一个 Strategy 即可，Controller 一行不用改。

### 4.10 两个全局守卫

**🟢 `src/auth/jwt-auth.guard.ts`**

```ts
import {
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';

/**
 * 全局 JWT 鉴权守卫：默认所有 HTTP 接口都需要登录。
 * 在 AuthModule 里通过 APP_GUARD 注册。
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super(); // 把 reflector 注入进来，用于读取 @Public()
  }

  canActivate(context: ExecutionContext) {
    // getAllAndOverride：方法上的元数据优先于类上的
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(), // 当前方法
      context.getClass(),   // 当前 Controller
    ]);
    if (isPublic) {
      return true; // 公开接口直接放行，不触发 Passport
    }
    // 非公开：交给父类 AuthGuard('jwt') → 触发 JwtStrategy.validate
    return super.canActivate(context);
  }

  /** Passport 回调：没有 user 或策略抛错时统一转成 401 */
  handleRequest<TUser>(err: Error | null, user: TUser): TUser {
    if (err || !user) {
      // 有原始错误就抛原始错误（比如「账户已禁用」），否则用通用文案
      throw err ?? new UnauthorizedException('未登录或 token 已失效');
    }
    return user; // 返回值会成为 request.user
  }
}
```

**🟢 `src/auth/roles.guard.ts`**

```ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthUser } from './auth-user.interface';
import { ROLES_KEY } from './decorators/roles.decorator';
import { RoleCodeValue } from '../common/constants/roles';

/**
 * 角色守卫（RBAC 简化版）。
 * 在 JwtAuthGuard 之后执行——此时 request.user 已经存在。
 */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    // 读取 @Roles(...) 挂上的角色要求（方法优先于类）
    const requiredRoles = this.reflector.getAllAndOverride<RoleCodeValue[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    // 没标 @Roles：只要求登录（JWT 守卫已经保证了），直接放行
    if (!requiredRoles?.length) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const user = request.user;
    // 理论上不该为空（JWT 守卫先执行），这里防御性处理
    if (!user?.roles?.length) {
      throw new ForbiddenException('权限不足');
    }

    // 满足任意一个角色即可（OR 语义）
    const ok = requiredRoles.some((role) => user.roles.includes(role));
    if (!ok) {
      throw new ForbiddenException('权限不足');
    }
    return true;
  }
}
```

> 🔍 `super.canActivate(context)` 是异步的（返回 Promise<boolean>）。Nest 支持 `boolean | Promise<boolean>`，所以直接 `return` 即可，不需要 `async/await`。

### 4.11 AuthController

**🟢 `src/auth/auth.controller.ts`**

```ts
import { Body, Controller, Get, Post } from '@nestjs/common';
import { AuthService } from './auth.service';
import { LoginDto, RefreshTokenDto, RegisterDto } from './dto/auth.dto';
import { Public } from './decorators/public.decorator';
import { CurrentUser } from './decorators/current-user.decorator';
import type { AuthUser } from './auth-user.interface';
import { Roles } from './decorators/roles.decorator';
import { RoleCode } from '../common/constants/roles';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  // 注册必须公开，否则新用户连账号都建不了
  @Public()
  @Post('register')
  register(@Body() dto: RegisterDto) {
    return this.authService.register(dto);
  }

  // 登录必须公开：此时用户还没有 Token
  @Public()
  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto);
  }

  // 刷新必须公开：AccessToken 已过期，不能拿它来换票
  @Public()
  @Post('refresh')
  refresh(@Body() dto: RefreshTokenDto) {
    return this.authService.refresh(dto.refreshToken);
  }

  // 需要登录：@CurrentUser 由 JWT 守卫填充
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.authService.getMe(user.userId);
  }

  // 需要登录 + 审核员/管理员角色
  @Get('reviewer-ids')
  @Roles(RoleCode.ADMIN, RoleCode.REVIEWER)
  getReviewerIds() {
    return this.authService.getReviewerIds();
  }
}
```

### 4.12 模块装配：全局守卫在这里生效

**🟢 `src/auth/auth.module.ts`**

```ts
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtStrategy } from './jwt.strategy';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';
import { UserService } from '../user/user.service';
import { UserEntity } from '../user/entities/user.entity';
import { RoleEntity } from '../user/entities/role.entity';
import { UserRoleEntity } from '../user/entities/user-role.entity';

@Module({
  imports: [
    // 注册默认 jwt 策略名，AuthGuard('jwt') 才能找到 JwtStrategy
    PassportModule.register({ defaultStrategy: 'jwt' }),
    // 异步注册：等 ConfigModule 就绪后再读 JWT_SECRET
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        // 签发与验签共用同一个 secret（JwtStrategy 里也读它）
        secret: config.get<string>('JWT_SECRET', 'dev-secret-change-me'),
      }),
    }),
    // 这三个实体在本模块内可注入 Repository
    TypeOrmModule.forFeature([UserEntity, RoleEntity, UserRoleEntity]),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    UserService,
    JwtStrategy,
    // APP_GUARD：注册成全局守卫，所有模块的路由都会经过它
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // 顺序很重要：先认证（JWT），再授权（Roles）
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
  // 导出给后续模块（第 08 章用户中心、第 09 章权限）复用
  exports: [AuthService, UserService],
})
export class AuthModule {}
```

**✏️ `src/app.module.ts`（自己改）**

三处改动：

1. 导入 `AuthModule` 与三个用户实体；
2. `TypeOrmModule.forRootAsync` 的 `entities` 数组追加 `UserEntity, RoleEntity, UserRoleEntity`；
3. `imports` 数组末尾追加 `AuthModule`。

```ts
// 只展示改动的关键片段
import { AuthModule } from './auth/auth.module';
import { UserEntity } from './user/entities/user.entity';
import { RoleEntity } from './user/entities/role.entity';
import { UserRoleEntity } from './user/entities/user-role.entity';

// ...
entities: [
  DocumentEntity,
  DocumentReviewEntity,
  UserEntity,      // 新增
  RoleEntity,      // 新增
  UserRoleEntity,  // 新增
],
// ...
imports: [
  // ...原有模块
  DocumentModule,
  AuthModule, // 新增
],
```

**✏️ `src/app.controller.ts`（自己改）**

全局守卫会把首页 `/` 也保护起来。它只是个探活/欢迎接口，加 `@Public()`：

```ts
import { Public } from './auth/decorators/public.decorator';

@Public() // 首页无需登录
@Get()
getHello(): string {
  return this.appService.getHello();
}
```

### 4.13 文档模块接入"当前用户"

这一节全部是**改动**，没有新文件。打开第 06 章的代码，按下面的差异改。片段里用 `// ...` 省略的部分保持你原来的写法不变。

**① `src/document/document.controller.ts`**

```ts
// 新增导入
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUser } from '../auth/auth-user.interface';
import { Roles } from '../auth/decorators/roles.decorator';
import { RoleCode } from '../common/constants/roles';

@Controller('documents')
export class DocumentController {
  // ① 创建：把当前用户传进 Service，用于默认作者/创建人
  @Post()
  create(@Body() dto: CreateDocumentDto, @CurrentUser() user: AuthUser) {
    return this.documentService.create(dto, user);
  }

  // ② 上传：同样传当前用户
  @Post('upload/parse')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 50 * 1024 * 1024 }, // 与第 02 章一致：50MB 上限
    }),
  )
  uploadAndParse(
    @UploadedFile() file: Express.Multer.File,
    @Body() meta: UploadParseDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) {
      throw new BadRequestException('请上传文件（form-data 字段名: file）');
    }
    return this.documentService.uploadAndCreateDocument(file, meta, user);
  }

  // ③ 审核待办：只有审核员/管理员能看
  @Get('reviews/tasks')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  listReviewTasks(@Query() query: QueryReviewTasksDto) {
    return this.reviewService.listTasks(query);
  }

  // ④ 待审数量：同样限角色
  @Get('reviews/tasks/pending-count')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  pendingReviewCount() {
    return this.reviewService.getPendingCount();
  }

  // ⑤ 审核通过：审核人从 Token 取，不再读 body
  @Post('reviews/tasks/:taskId/approve')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  approveReview(
    @Param('taskId') taskId: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reviewService.approveReview(
      taskId,
      user.userId,                       // 审核人 ID：Token 里来
      user.realName ?? user.username,    // 展示名：没填真实姓名就退回用户名
      dto.reviewComment,
    );
  }

  // ⑥ 驳回：同理
  @Post('reviews/tasks/:taskId/reject')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  rejectReview(
    @Param('taskId') taskId: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reviewService.rejectReview(
      taskId,
      dto.reviewComment ?? '',
      user.userId,
      user.realName ?? user.username,
    );
  }

  // ⑦ 更新：把当前用户传下去，用于默认 updateBy
  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDocumentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.update(id, dto, user);
  }
}
```

**② `src/document/document.service.ts`**

```ts
// 新增类型导入（只用于类型标注，不会产生运行时依赖）
import { AuthUser } from '../auth/auth-user.interface';

// 创建：actor 可选，管理后台代创建时可以不传
async create(dto: CreateDocumentDto, actor?: AuthUser) {
  // ...
  authorId: dto.authorId ?? actor?.userId,   // 请求体没传作者就记为当前用户
  // ...
  createBy: dto.createBy ?? actor?.userId,   // 创建人同理
  updateBy: dto.createBy ?? actor?.userId,

  // 更新：只有请求体没显式给 updateBy 时才用当前用户覆盖
  async update(id: string, dto: UpdateDocumentDto, actor?: AuthUser) {
    // ...
    if (dto.updateBy !== undefined) doc.updateBy = dto.updateBy;
    else if (actor?.userId) doc.updateBy = actor.userId;
  }
}

// 上传：接收 actor 并透传给 create
async uploadAndCreateDocument(
  file: Express.Multer.File,
  meta: UploadParseDto = {},
  actor?: AuthUser,
) {
  // ...
  const created = await this.create(
    {
      // ...
      authorId: meta.authorId,
      createBy: meta.createBy,
      // ...
    },
    actor, // 第二个参数
  );
}
```

> ⚠️ 注意这里是 `??`（只在 null/undefined 时回退），不是 `||`。如果用户 ID 是空字符串（理论上不会），`||` 会误判；`??` 只认 null/undefined，语义更准确。

**③ `src/document/document-review.service.ts`**

两个方法的审核人参数从"可选"改为"必填"，并去掉 `?? null / ?? '审核员'` 的兜底：

```ts
/** 审核通过 → Published + 重建索引 */
async approveReview(
  reviewId: string,
  reviewerId: string,                 // 改：必填
  reviewerName: string,               // 改：必填
  reviewComment?: string,
): Promise<DocumentEntity> {
  const review = await this.findPendingReviewOrThrow(reviewId);

  review.reviewResult = ReviewResult.Approved;
  review.reviewerId = reviewerId;     // 改：不再兜底 null
  review.reviewerName = reviewerName; // 改：不再兜底 '审核员'
  // ...
}

async rejectReview(
  reviewId: string,
  reviewComment: string,
  reviewerId: string,
  reviewerName: string,
): Promise<DocumentEntity> {
  // ...
  review.reviewResult = ReviewResult.Rejected;
  review.reviewerId = reviewerId;
  review.reviewerName = reviewerName;
  // ...
}
```

**④ `src/document/dto/review.dto.ts`**

删掉 `reviewerId` / `reviewerName` 两个字段，只留审核意见：

```ts
/** 审核通过 / 驳回请求体（审核人信息从 JWT 取，不在 body 传） */
export class ReviewDecisionDto {
  /** 审核意见（驳回时必填） */
  @IsOptional()
  @IsString()
  reviewComment?: string;
}
```

> 🔒 这一步是本章的"安全闭环"：DTO 不允许传审核人 → 就算前端硬传，`forbidNonWhitelisted` 也会 400；Controller 只从 `@CurrentUser()` 取 → 审核记录里的审核人**只能**是当前登录者。

---

## 5. 运行验证

启动前确认三件事：表已建、种子数据已插、`.env` 有 `JWT_SECRET`。

```bash
pnpm start:dev
```

### 5.1 登录拿 Token

```bash
export BASE=http://localhost:3000

# 普通用户
curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq

TOKEN='粘贴返回里的 accessToken'

# 审核员
curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"reviewer","password":"123456"}' | jq '{accessToken, userInfo}'

REVIEWER_TOKEN='粘贴 reviewer 的 accessToken'
```

期望看到：

```json
{
  "accessToken": "eyJhbGciOiJIUzI1NiIs...",
  "refreshToken": "eyJhbGciOiJIUzI1NiIs...",
  "tokenType": "Bearer",
  "expiresIn": 7200,
  "userInfo": {
    "userId": "1000000000000000003",
    "username": "user",
    "realName": "普通用户李四",
    "roles": ["ROLE_USER"]
  }
}
```

### 5.2 认证三连：带票 / 不带票 / 假票

```bash
# 1) 带合法 Token → 200，返回当前用户
curl -s "$BASE/auth/me" -H "Authorization: Bearer $TOKEN" | jq

# 2) 完全不带 Token → 401
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/auth/me"

# 3) 随便编一个 Token → 401
curl -s -o /dev/null -w '%{http_code}\n' \
  "$BASE/auth/me" -H "Authorization: Bearer not-a-real-token"
```

### 5.3 授权：401 与 403 的区别

```bash
# 普通用户访问审核员列表 → 403（已登录，但角色不够）
curl -s -o /dev/null -w '%{http_code}\n' \
  "$BASE/auth/reviewer-ids" -H "Authorization: Bearer $TOKEN"

# 审核员访问 → 200，返回审核员 ID 数组
curl -s "$BASE/auth/reviewer-ids" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" | jq
```

再验证文档接口也被全局保护：

```bash
# 不带 Token 查文档列表 → 401
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/documents"

# 带 Token → 200
curl -s "$BASE/documents?page=1&pageSize=5" \
  -H "Authorization: Bearer $TOKEN" | jq '.total'
```

### 5.4 注册 → 默认 ROLE_USER

```bash
curl -s -X POST "$BASE/auth/register" \
  -H 'Content-Type: application/json' \
  -d '{
    "username": "zhangsan",
    "password": "123456",
    "email": "zhangsan@company.com",
    "realName": "张三"
  }' | jq
```

用新账号登录，确认 `roles` 是 `["ROLE_USER"]`：

```bash
curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"zhangsan","password":"123456"}' | jq '.userInfo'
```

再试一次同名注册 → 409 `用户名已存在`；密码少于 6 位 → 400。

### 5.5 RefreshToken：能刷新，但不能当 AccessToken

```bash
REFRESH='粘贴 login 返回的 refreshToken'

# 用 refresh 换新票 → 200
curl -s -X POST "$BASE/auth/refresh" \
  -H 'Content-Type: application/json' \
  -d "{\"refreshToken\":\"$REFRESH\"}" | jq '{accessToken, expiresIn}'

# 反过来：拿 AccessToken 去刷新 → 401「无效的 refresh token」
curl -s -X POST "$BASE/auth/refresh" \
  -H 'Content-Type: application/json' \
  -d "{\"refreshToken\":\"$TOKEN\"}" | jq
```

> 🧪 这一步能跑通，说明 `type` 字段真的在起作用。如果把 `refresh` 方法里的 `payload.type !== 'refresh'` 判断删掉，两枚 Token 就等价了——安全性直接降一个档次。

### 5.6 作者/审核人自动取当前用户

```bash
# 普通用户上传（不再手传 authorId/createBy）
curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/02-production-release-sop.pdf' \
  -F 'tags=鉴权测试' | jq '{documentId, title, status}'

DOC_ID='粘贴 documentId'
```

到 pgAdmin（`http://localhost:8088`）或 psql 里查：

```bash
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "SELECT id, author_id, create_by, update_by FROM kh_document WHERE id = ${DOC_ID};"
```

期望 `author_id` / `create_by` 都是 `1000000000000000003`（`user` 的 ID），而不是空。

继续走审核：

```bash
# 1) 普通用户提交审核
curl -s -X PUT "$BASE/documents/${DOC_ID}/publish" \
  -H "Authorization: Bearer $TOKEN" | jq '{id, status}'

# 2) 普通用户看待办 → 403
curl -s -o /dev/null -w '%{http_code}\n' \
  "$BASE/documents/reviews/tasks" -H "Authorization: Bearer $TOKEN"

# 3) 审核员看待办 → 200
curl -s "$BASE/documents/reviews/tasks?status=pending" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" | jq '.items[0].id'

TASK_ID='粘贴待审任务 id'

# 4) 审核通过：body 里只传意见
curl -s -X POST "$BASE/documents/reviews/tasks/${TASK_ID}/approve" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reviewComment":"内容符合规范，准予发布"}' | jq '{id, status}'
```

查审核记录，确认审核人来自 Token：

```bash
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "SELECT reviewer_id, reviewer_name, review_result FROM kh_document_review WHERE id = ${TASK_ID};"
```

期望 `reviewer_id = 1000000000000000002`、`reviewer_name = 审核员张三`。

最后验证"伪造审核人"已被封死：

```bash
# 往 body 里塞 reviewerId → 400（DTO 没这个字段 + forbidNonWhitelisted）
curl -s -X POST "$BASE/documents/reviews/tasks/${TASK_ID}/approve" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reviewComment":"试试伪造","reviewerId":"1000000000000000003"}' | jq
```

### 5.7 可选：禁用用户立即失效

```bash
# 把 zhangsan 禁用
docker exec -it knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "UPDATE kh_user SET status = 0 WHERE username = 'zhangsan';"

# 拿他之前登录的 Token 再访问 → 401「账户已禁用」
curl -s "$BASE/auth/me" -H "Authorization: Bearer $ZHANGSAN_TOKEN" | jq
```

这验证了 2.2 节说的"身份无状态、权限实时查"：Token 没过期，但人已被禁用，照样进不来。

---

## 6. 对照答案

```bash
# 看本章全部改动清单
git diff 95917a3 84bc6b1 --stat

# 逐个文件对照
git show 84bc6b1:src/auth/auth.module.ts
git show 84bc6b1:src/auth/auth.service.ts
git show 84bc6b1:src/auth/jwt.strategy.ts
git show 84bc6b1:src/auth/jwt-auth.guard.ts
git show 84bc6b1:src/auth/roles.guard.ts
git show 84bc6b1:src/user/user.service.ts
git show 84bc6b1:src/common/constants/roles.ts

# 看文档模块的接入改动（只看这一块的 diff）
git diff 95917a3 84bc6b1 -- src/document/

# 看建表与种子数据
git diff 95917a3 84bc6b1 -- init-scripts/postgresql/init.sql
```

对照时重点看四处：

1. `auth.module.ts` 里两个 `APP_GUARD` 的**顺序**；
2. `jwt-auth.guard.ts` 里 `@Public()` 的读取与 `super.canActivate` 的分工；
3. `roles.guard.ts` 里"没标 @Roles 就放行"的默认分支；
4. `document.controller.ts` 里审核人**只从 `@CurrentUser()` 取**。

---

## 7. 踩坑点 & 方舟适配

### 7.1 启动就报 `relation "kh_user" does not exist`

你改完代码直接 `pnpm start:dev`，但 Postgres 数据卷是第 01 章建的，`init.sql` 不会重跑。按 4.2 节手工执行 DDL + 种子数据，或者清空 PG 数据卷重来（数据会全丢）。

### 7.2 登录一直 401，但密码明明是对的

按顺序排查：

1. **用户是否存在**：`SELECT username, status, deleted FROM kh_user;`；
2. **密码哈希是不是种子那串**：手工 `UPDATE` 过密码却没重新哈希，会导致 `compare` 永远失败；
3. **`status` 是不是 1**：0 会直接「账户已禁用」；
4. **请求体字段名**：`username` / `password`，不是 `userName`。

### 7.3 带 Token 还是 401：`invalid signature`

- 签发与验签用的 `JWT_SECRET` 不一致。本课程两处都读同一个环境变量，正常不会错；但如果你在 `.env` 改了 Secret 却没重启，或者用了两个不同的 `.env`（比如 `start:dev` 与 Docker 各一份），就会出现。
- 改完 `JWT_SECRET` 记得**重启进程**，并且旧 Token 全部作废——这是预期行为。

### 7.4 `Authorization` 头格式错

必须是：

```
Authorization: Bearer eyJhbGciOi...
```

常见错误：

- 少了 `Bearer ` 前缀（只有 Token）→ 401；
- `Bearer` 小写 → `passport-jwt` 的 `fromAuthHeaderAsBearerToken` 默认区分大小写 → 401；
- 用 `-H "Authorization: $TOKEN"` 忘了拼前缀。

### 7.5 401 和 403 傻傻分不清

记住：

- **JWT 守卫失败 → 401**（没登录 / 票假 / 票过期 / 用户禁用）；
- **角色守卫失败 → 403**（登录了，但角色不够）。

如果你用普通用户访问审核接口拿到了 401，先检查是不是 Token 拼错/过期，而不是角色问题。

### 7.6 两个 `APP_GUARD` 的顺序反了会怎样

`RolesGuard` 依赖 `request.user`。如果它排在 `JwtAuthGuard` 前面，匿名请求会在 `RolesGuard` 里看到 `user === undefined`，直接抛 403——**未登录的人得到 403 而不是 401**，前端会错误地跳 403 页。保持 `JwtAuthGuard` 在前。

### 7.7 新写的接口"莫名其妙"要登录

这不是 bug，是全局守卫的**默认拒绝**。给公开接口加 `@Public()` 即可。同理，如果你加了一个新的 `@Get('health')` 探活接口，忘了加 `@Public()`，监控会一直收到 401。

### 7.8 `expiresIn` 的格式

`JWT_ACCESS_EXPIRES` / `JWT_REFRESH_EXPIRES` 必须是 `数字 + s/m/h/d`：

- ✅ `2h`、`30m`、`7d`、`3600s`
- ❌ `2 hours`、`2H`、`120`（`.env` 里读出来是字符串 `"120"`，`jsonwebtoken` 会按 `ms` 库解析成 **120 毫秒**，得到一张几乎立刻过期的票）

### 7.9 bcrypt 与 bcryptjs 不要混用

`bcrypt`（原生 C++ 模块）和 `bcryptjs`（纯 JS）生成的哈希**互相兼容**，但本课程统一用 `bcryptjs`，Windows 上不需要编译工具链。不要一会儿 `import bcrypt from 'bcrypt'`、一会儿 `from 'bcryptjs'`，否则依赖装不全时启动就崩。

### 7.10 雪花 ID 在 Token 里必须保持字符串

`sub` 是字符串。任何时候都不要 `Number(payload.sub)`——雪花 ID 超过 `Number.MAX_SAFE_INTEGER`，转数字会丢精度，查库查不到人。

### 7.11 方舟适配

本章**不调用任何大模型**，方舟配置无需改动。JWT 是纯后端能力，跟模型厂商无关。唯一需要留意的环境差异是：如果你的 `.env` 里 `JWT_SECRET` 还是样例值，学习环境无所谓，但别把这个值带到任何公开部署。

---

## 8. 课后练习

1. **加一个"只有管理员能看"的接口**：在 `AuthController` 加 `GET /auth/all-users`，用 `@Roles(RoleCode.ADMIN)` 保护，返回 `username + roles`（不带 password）。用 `admin`、`reviewer`、`user` 三个账号分别验证 200/403/403。
2. **让禁用立即生效但不删 Token**：把 5.7 节的流程脚本化——登录 → 用 psql 禁用 → 再请求 → 确认 401。然后思考：如果角色也被撤销（`DELETE FROM kh_user_role ...`），下一个请求会返回什么？为什么不需要重新登录？
3. **给 RefreshToken 加"类型隔离"的反向测试**：把 `AuthService.refresh` 里的 `payload.type !== 'refresh'` 临时注释掉，重复 5.5 节最后一条 curl，观察 AccessToken 是否也能刷新。改回来，并在注释里写一句"为什么这行不能删"。
4. **（选做）** 把 `JwtAuthGuard` 换成"手动 `@UseGuards`"方案，只保护 `DocumentController` 和 `AuthController.me`。数一数你需要改多少个 Controller，再体会一次"默认拒绝 + 全局守卫"省了多少事。

---

> 下一章：[第 08 章 · 用户中心与邮件](08-用户中心与邮件.md)（Redis 验证码、邮箱激活、用户管理接口）。
