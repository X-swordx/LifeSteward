# v8 · 用户 / 角色管理 + 邮箱激活 + 密码重置（Redis）

> 目标：把 v7 只有「登录 + 角色守卫」的最小用户体系，补成一套可运营的账号系统：
>
> **用户 CRUD → 角色 CRUD / 全量分配 → 个人资料 / 改密 / 统计 → 邮箱激活 → 邮箱验证码重置密码**
>
> 本版第一次引入 **Redis**（激活 token、重置验证码）和 **SMTP 邮件**（
> `@nestjs-modules/mailer` + `nodemailer`）。v9 再往上是 Permission 权限点。

## 0. 先理解：v7 还缺什么

### 0.1 v7 的四个缺口

```text
1. 用户只能注册，管理员无法创建 / 禁用 / 删除 / 改角色
2. 角色只能靠 init.sql 预置，没有管理接口
3. 没有邮箱激活：注册即启用；邮箱字段只是资料
4. 忘记密码没有找回路径；只有管理员能暴力重置（v8 才有）
```

另外还有两个「顺手补」：

- 当前用户无法维护自己的资料、头像；
- 没有「我的文档统计」（文档数 / 阅读 / 点赞 / 评论）。

### 0.2 本版方案总览

```text
                    ┌─────────────────────────────┐
                    │           AuthModule         │
公开放行 ───────────│ /auth/register login refresh │
                    │ verify-email                 │
                    │ password/reset/send-code     │
                    │ password/reset               │
                    │                              │
                    │ JwtAuthGuard → RolesGuard    │
                    └──────────────┬───────────────┘
                                   │ imports
                    ┌──────────────▼───────────────┐
                    │           UserModule         │
                    │ /users/*   （本人可用的 me/   │
                    │            password/change）  │
                    │ /roles/*   （ADMIN）          │
                    │ UserService / RoleService    │
                    └──────────────┬───────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              │                    │                    │
        PostgreSQL           Redis（新增）        SMTP（新增）
        kh_user(+email_     激活 token 24h      激活链接 / 验证码
        verified)           重置码 10min
        kh_role/kh_user_role
```

本版新增两条「无状态接口」：

| 接口 | 存储 | TTL | 说明 |
|------|------|-----|------|
| `GET /auth/verify-email?token=...` | Redis | 24h | token → userId，消费即删除 |
| `POST /auth/password/reset/send-code` | Redis | 10min | 邮箱 → 6 位验证码，60s 冷却 |
| `POST /auth/password/reset` | Redis | — | 校验验证码 → 改密 → 删 key |

### 0.3 为什么现在引入 Redis

v7 的 access / refresh token 都是**无状态 JWT**，不需要 Redis。但邮箱激活
和验证码重置是「一次性短生命周期凭证」，放数据库要建两张临时表 + 定时清理；
放 Redis 只需 `SET EX`，过期自动消失，天然适合。

```text
email:activation:token:<token>  → userId     （点链接时按 token 找人）
email:activation:user:<userId>  → token      （同一用户重发时作废旧 token）
password:reset:code:<email>     → code       （同一邮箱只保留最新验证码）
```

激活用**双 key**：既支持「按 token 查用户」，又支持「按用户作废旧 token」。
只存单 key 时，重发激活邮件会让旧链接在 24h 内一直可用；双 key 让「最新一封
邮件有效」成为明确语义。

### 0.4 邮箱验证开关

```dotenv
REQUIRE_EMAIL_VERIFICATION=false   # 默认：注册即可登录（v7 行为，E2E 友好）
REQUIRE_EMAIL_VERIFICATION=true    # 开启：注册后 status=0 / email_verified=0
```

打开开关且注册时填了 email：

1. `UserService.register` 建号：`status=0`、`emailVerified=0`；
2. `EmailActivationService.createToken` 生成 token（24h）；
3. `EmailService.sendActivationEmail` 发信；
4. 用户点链接 `GET /auth/verify-email?token=`；
5. `activateEmail`：`emailVerified=1`、`status=1`，之后才能登录。

**失败补偿**：邮件发送失败要删掉刚建的 Redis token，避免留下「查不到也发不出」
的孤儿凭证；注册接口返回 400 `激活邮件发送失败，请稍后再试`。

> 未激活账号同时 `status=0`。登录校验先看 `status`，所以实际提示是
> `账户已禁用`；`emailVerified=0` 的检查是兜底（例如运维把 status 改回 1、
> 但邮箱仍未验证的脏数据）。两者都拒绝登录，语义上不会放行。

### 0.5 四条工程原则

1. **本人接口只认 token**：`/users/me`、`/users/password/change` 的 userId
   来自 `@CurrentUser()`，绝不接受 body 传 userId。
2. **管理接口统一 `@Roles(RoleCode.ADMIN)`**：用户/角色 CRUD 全部管理员；
   普通用户访问 403。
3. **一次性凭证只存 Redis**：数据库不落地 token / 验证码，过期即消失。
4. **角色分配是「全量替换」**：`PUT /users/:id/roles` 传最终角色集合，
   不做增量 diff；校验全部角色存在后才删除旧关联，避免半套数据。

## 1. 交付范围与目录

```text
src/
├── redis/                                # 新增
│   ├── redis.module.ts                   # @Global 模块
│   └── redis.service.ts                  # get/set(EX)/del/ttl + quit
├── user/
│   ├── dto/
│   │   ├── create-user.dto.ts            # 管理员建用户
│   │   ├── query-user.dto.ts             # 分页查询
│   │   ├── update-user.dto.ts            # 管理员改资料/状态
│   │   ├── assign-roles.dto.ts           # 全量替换角色
│   │   ├── profile.dto.ts                # 本人改资料
│   │   ├── password.dto.ts               # 本人改密 / 管理员重置
│   │   └── extra.dto.ts                  # 重置验证码 + Role DTO
│   ├── vo/user.vo.ts                     # 对外用户视图（无 password）
│   ├── user.controller.ts                # /users/*
│   ├── role.controller.ts                # /roles/*
│   ├── user.module.ts                    # 导出两个 Service
│   ├── role.service.ts                   # 角色 CRUD
│   ├── user.service.ts                   # 扩展用户管理/资料/密码/统计
│   └── entities/user.entity.ts           # + email_verified
├── auth/
│   ├── email.service.ts                  # SMTP 发信
│   ├── email-activation.service.ts       # Redis 激活 token
│   ├── password-reset.service.ts         # Redis 重置验证码
│   ├── auth.service.ts                   # 注册开关/激活/重置
│   ├── auth.controller.ts                # + verify-email / reset / logout
│   └── auth.module.ts                    # 改为 import UserModule
├── app.module.ts                         # + RedisModule + MailerModule
docker-compose.yml                        # + redis + redisinsight
init-scripts/postgresql/init.sql          # + email_verified
.env.example                              # + REQUIRE_EMAIL_VERIFICATION/MAIL/REDIS
package.json                              # + mailer / ioredis / nodemailer
```

任务拆分：

| 任务 | 内容 | 完成标志 |
|------|------|----------|
| T1 | 依赖、Redis 容器、env、DB 列、实体、RedisModule、MailerModule | 应用能启动，Redis 可 ping |
| T2 | 用户 DTO/VO + UserService 扩展 + UserController | `/users/*` 可用 |
| T3 | RoleService / RoleController / UserModule 拆分 | `/roles/*` 可用 |
| T4 | Email / Activation / Reset 服务 + Auth 接入 | 激活与重置链路可用 |
| T5 | 单元测试 | 新增服务分支覆盖 |
| T6 | build / lint / test | 全绿（既有告警除外） |
| T7 | E2E | RBAC + CRUD + 激活 + 重置 + v7 回归 |
| T8 | 清理 + PROGRESS + 画布 | 等「v8 完成了」再 commit/tag |

## 2. T1 依赖、Redis、配置与数据模型

### 2.1 安装依赖

学习仓库是 NestJS 12，安装当时与之兼容的最新版：

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm add @nestjs-modules/mailer ioredis nodemailer
pnpm add -D @types/nodemailer
```

预期版本（2026-12，以实际安装为准）：

```text
@nestjs-modules/mailer  ^4.0.0
ioredis                 ^6.1.1
nodemailer              ^10.6.6
@types/nodemailer       ^8.0.2
```

> ioredis 6 在 NodeNext 下推荐 `import { Redis } from 'ioredis'`（命名导出），
> 默认导入会被 TS 解析成模块命名空间。

> 参考实现还装了 `@types/bcryptjs`，但学习仓库的 bcryptjs 3.x 自带类型，
> 不需要重复安装。

### 2.2 `docker-compose.yml` 增加 Redis

```yaml
  # Redis — 密码重置验证码 / 邮箱激活 token
  redis:
    image: redis:7-alpine
    container_name: knowledge_hub_redis
    restart: unless-stopped
    ports:
      - "6379:6379"
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/redis:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5

  # Redis Web GUI: RedisInsight
  redisinsight:
    image: redis/redisinsight:2.50
    container_name: knowledge_hub_redisinsight
    restart: always
    ports:
      - "5540:5540"
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/redisinsight:/data
    environment:
      - RI_HOST=0.0.0.0
    depends_on:
      redis:
        condition: service_healthy
```

启动并验证：

```bash
docker compose up -d redis
docker exec knowledge_hub_redis redis-cli ping
# PONG
```

### 2.3 `.env.example`

在 JWT 配置之后追加：

```dotenv
# 邮箱验证（默认 false：注册后立即可登录；true 时需邮件激活）
REQUIRE_EMAIL_VERIFICATION=false
APP_PUBLIC_URL=http://localhost:3000

# SMTP 邮件（@nestjs-modules/mailer + nodemailer）
MAIL_HOST=smtp.qq.com
MAIL_PORT=587
MAIL_SECURE=false
MAIL_USER=xx@xx.com
MAIL_PASS=xx
MAIL_FROM="Knowledge Hub <xx@xx.com>"

# Redis（激活 token / 密码重置验证码）
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=
REDIS_DB=0
```

`APP_PUBLIC_URL` 只用于拼激活链接，不参与验签；本地默认指向 3000，
E2E 用 3100 时在命令里覆盖。

### 2.4 数据库迁移

`init-scripts/postgresql/init.sql` 的 `kh_user` 增加一列：

```sql
email_verified SMALLINT NOT NULL DEFAULT 1,     -- 0 未验证 1 已验证
```

已有数据卷不会重跑 init.sql，必须手动执行：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub -c \
  "ALTER TABLE kh_user ADD COLUMN IF NOT EXISTS email_verified SMALLINT NOT NULL DEFAULT 1;"
```

验证：

```bash
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "\d kh_user" | grep email_verified
```

默认值 1 保证 v7 存量用户迁移后仍可登录；只有新注册且开启验证的用户才是 0。

### 2.5 `UserEntity`

```ts
/** 0 未验证 1 已验证 */
@Column({ name: 'email_verified', type: 'smallint', default: 1 })
emailVerified: number;
```

位置放在 `avatar` 与 `status` 之间，与表结构顺序一致（仅为可读性，无功能影响）。

### 2.6 Redis 模块

`src/redis/redis.service.ts`：

```ts
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly client: Redis;

  constructor(private readonly config: ConfigService) {
    const password = this.config.get<string>('REDIS_PASSWORD');
    this.client = new Redis({
      host: this.config.get<string>('REDIS_HOST', 'localhost'),
      port: this.config.get<number>('REDIS_PORT', 6379),
      password: password || undefined,
      db: this.config.get<number>('REDIS_DB', 0),
      maxRetriesPerRequest: 3,
    });
  }

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds !== undefined) {
      await this.client.set(key, value, 'EX', ttlSeconds);
      return;
    }
    await this.client.set(key, value);
  }

  async del(key: string): Promise<void> {
    await this.client.del(key);
  }

  async ttl(key: string): Promise<number> {
    return this.client.ttl(key);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }
}
```

`src/redis/redis.module.ts`：

```ts
import { Global, Module } from '@nestjs/common';
import { RedisService } from './redis.service.js';

@Global()
@Module({
  providers: [RedisService],
  exports: [RedisService],
})
export class RedisModule {}
```

说明：

- `@Global()` 让 EmailActivation / PasswordReset 不必各自 import；
- `password || undefined`：空字符串不能传给 ioredis，否则会走 AUTH 报错；
- `maxRetriesPerRequest: 3`：Redis 短暂不可用时快速失败，不挂死请求；
- `OnModuleDestroy` 里 `quit()`，避免测试进程残留连接。

### 2.7 `AppModule` 接入 Mailer 与 Redis

```ts
import { MailerModule } from '@nestjs-modules/mailer';
import { RedisModule } from './redis/redis.module.js';

imports: [
  ConfigModule.forRoot({ isGlobal: true }),
  RedisModule,
  MailerModule.forRootAsync({
    inject: [ConfigService],
    useFactory: (configService: ConfigService) => ({
      transport: {
        host: configService.get<string>('MAIL_HOST'),
        port: Number(configService.get<string>('MAIL_PORT')),
        secure: configService.get<string>('MAIL_SECURE') === 'true',
        auth: {
          user: configService.get<string>('MAIL_USER'),
          pass: configService.get<string>('MAIL_PASS'),
        },
      },
      defaults: {
        from: configService.get<string>('MAIL_FROM'),
      },
    }),
  }),
  ...
]
```

Mailer 的 transport 是懒连接：启动时不会连 SMTP，只有 `sendMail` 才真正发信。
E2E 未配置真实邮箱时，激活/重置接口会走「发送失败」分支，这是预期行为。

### 2.8 完成标准

- `pnpm build` 通过；
- 应用启动无 Redis / Mailer 注入错误；
- `docker exec knowledge_hub_redis redis-cli ping` → `PONG`；
- `kh_user` 有 `email_verified` 列；
- 现有 v7 登录 / 守卫测试仍通过。

## 3. T2 用户管理

### 3.1 DTO 一览

| 文件 | 类 | 用途 |
|------|-----|------|
| `create-user.dto.ts` | `CreateUserDto` | 管理员创建；username/password 必填，roleCodes 默认 USER |
| `query-user.dto.ts` | `QueryUserDto` | keyword/roleCode/status + page/pageSize（1–100） |
| `update-user.dto.ts` | `UpdateUserDto` | email/realName/avatar/status |
| `assign-roles.dto.ts` | `AssignRolesDto` | `roleCodes` 非空数组 |
| `profile.dto.ts` | `UpdateProfileDto` | 本人改 email/realName/avatar |
| `password.dto.ts` | `ChangePasswordDto` / `ResetPasswordDto` | 本人改密需旧密码；管理员重置只需新密码 |
| `extra.dto.ts` | `SendResetCodeDto` / `ResetPasswordByEmailDto` | 邮箱验证码重置 |

关键校验：

```ts
export class QueryUserDto {
  @IsOptional() @IsString() keyword?: string;
  @IsOptional() @IsString() roleCode?: string;

  @IsOptional() @Type(() => Number) @IsInt() status?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number = 1;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  pageSize?: number = 20;
}
```

`@Type(() => Number)` 必须加：query 参数都是字符串，`transform: true` 只在
有类型元数据时才转数字。

### 3.2 `UserVO`

对外永远不返回 `password`：

```ts
export class UserVO {
  id: string;
  username: string;
  email?: string | null;
  realName?: string | null;
  avatar?: string | null;
  status: number;
  lastLoginAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  roleCodes: string[];
}
```

`emailVerified` 暂不对外暴露（运营可在库/管理台看；前端暂不需要）。

### 3.3 `UserService` 扩展

注入第四个 Repository：`DocumentEntity`（用于统计）。

```ts
@InjectRepository(DocumentEntity)
private readonly documentRepo: Repository<DocumentEntity>,
```

#### 3.3.1 邮箱查询与登录校验

```ts
async findByEmail(email: string): Promise<UserEntity | null> {
  return this.userRepo.findOne({ where: { email, deleted: false } });
}
```

`validateCredentials` 在状态检查后增加兜底：

```ts
if (user.status !== 1) throw new UnauthorizedException('账户已禁用');
if (user.emailVerified === 0) {
  throw new UnauthorizedException('账户未激活，请先验证邮箱');
}
```

#### 3.3.2 注册支持激活开关

```ts
async register(input: {
  username: string;
  password: string;
  email?: string;
  realName?: string;
  requireEmailVerification?: boolean;
}): Promise<{ userId: string; emailVerificationRequired?: boolean }> {
  const exists = await this.findByUsername(input.username);
  if (exists) throw new ConflictException('用户名已存在');

  if (input.email) {
    const emailUsed = await this.findByEmail(input.email);
    if (emailUsed) throw new ConflictException('邮箱已被使用');
  }

  const userId = nextSnowflakeId();
  const needVerify = input.requireEmailVerification && !!input.email;
  await this.userRepo.save(this.userRepo.create({
    id: userId,
    username: input.username,
    password: await hash(input.password, 10),
    email: input.email ?? null,
    realName: input.realName ?? null,
    status: needVerify ? 0 : 1,
    emailVerified: needVerify ? 0 : 1,
  }));
  await this.assignRole(userId, RoleCode.USER);

  return { userId, emailVerificationRequired: needVerify };
}
```

注意：邮箱唯一性是**应用层**检查，没有数据库唯一索引。并发注册同一邮箱
理论上可穿透；学习版接受该限制，生产应加 `WHERE deleted = false` 的邮箱
唯一索引（与 username 同样做成部分索引）。

#### 3.3.3 管理员创建 / 更新 / 删除 / 分页

```ts
async createUser(dto: CreateUserDto): Promise<string> {
  const exists = await this.findByUsername(dto.username);
  if (exists) throw new ConflictException('用户名已存在');

  const userId = nextSnowflakeId();
  await this.userRepo.save(this.userRepo.create({
    id: userId,
    username: dto.username,
    password: await hash(dto.password, 10),
    email: dto.email ?? null,
    realName: dto.realName ?? null,
    avatar: dto.avatar ?? null,
    status: dto.status ?? 1,
    emailVerified: 1,
  }));

  const roleCodes = dto.roleCodes?.length ? dto.roleCodes : [RoleCode.USER];
  await this.replaceRoles(userId, roleCodes);
  return userId;
}
```

管理员创建的用户**强制已验证**：管理员当面创建，不需要再走邮箱激活。

```ts
async updateUser(userId: string, dto: UpdateUserDto): Promise<UserVO> {
  const user = await this.findByIdOrThrow(userId);
  if (dto.email !== undefined) user.email = dto.email;
  if (dto.realName !== undefined) user.realName = dto.realName;
  if (dto.avatar !== undefined) user.avatar = dto.avatar;
  if (dto.status !== undefined) user.status = dto.status;
  await this.userRepo.save(user);
  return this.toUserVO(user);
}

async deleteUser(userId: string): Promise<void> {
  const user = await this.findByIdOrThrow(userId);
  user.deleted = true;              // 软删除，保留审核/文档的作者引用
  await this.userRepo.save(user);
}
```

分页查询：

```ts
async pageUsers(query: QueryUserDto) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const qb = this.userRepo.createQueryBuilder('u')
    .where('u.deleted = false');

  if (query.keyword?.trim()) {
    const kw = `%${query.keyword.trim()}%`;
    qb.andWhere(
      '(u.username ILIKE :kw OR u.real_name ILIKE :kw OR u.email ILIKE :kw)',
      { kw },
    );
  }
  if (query.status !== undefined) {
    qb.andWhere('u.status = :status', { status: query.status });
  }
  if (query.roleCode) {
    qb.innerJoin(UserRoleEntity, 'ur', 'ur.user_id = u.id')
      .innerJoin(
        RoleEntity, 'r',
        'r.id = ur.role_id AND r.role_code = :roleCode',
        { roleCode: query.roleCode },
      );
  }

  qb.orderBy('u.created_at', 'DESC')
    .skip((page - 1) * pageSize)
    .take(pageSize);

  const [users, total] = await qb.getManyAndCount();
  const items = await Promise.all(users.map((u) => this.toUserVO(u)));
  return { items, total, page, pageSize };
}
```

`toUserVO` 逐条查角色，N 条用户就 N 次查询；pageSize ≤ 100 时可接受。
若做列表页性能优化，可一次性查所有 userId 的角色再内存组装（v9 再说）。

#### 3.3.4 角色查询 / 全量替换

```ts
async getUserRoleCodes(userId: string): Promise<string[]> {
  await this.findByIdOrThrow(userId);
  return this.getRoleCodes(userId);
}

async replaceRoles(userId: string, roleCodes: string[]): Promise<string[]> {
  await this.findByIdOrThrow(userId);

  const roles = await this.roleRepo.find({
    where: { roleCode: In(roleCodes), status: 1 },
  });
  if (roles.length !== roleCodes.length) {
    const found = new Set(roles.map((r) => r.roleCode));
    const missing = roleCodes.filter((c) => !found.has(c));
    throw new NotFoundException(`角色不存在: ${missing.join(', ')}`);
  }

  await this.userRoleRepo.delete({ userId });
  for (const role of roles) {
    await this.userRoleRepo.save(this.userRoleRepo.create({
      id: nextSnowflakeId(),
      userId,
      roleId: role.id,
    }));
  }
  return roleCodes;
}
```

**先校验、后删除**：所有 roleCode 都命中且 `status=1` 才进入写操作；
否则旧角色保持原样。传入重复 roleCode 时 `roles.length` 会小于数组长度，
会报「角色不存在」——如需允许重复，先去重再校验。

#### 3.3.5 个人资料 / 改密 / 管理员重置 / 激活

```ts
async updateProfile(userId: string, dto: UpdateProfileDto): Promise<UserVO> {
  const user = await this.findByIdOrThrow(userId);
  if (dto.email !== undefined) user.email = dto.email;
  if (dto.realName !== undefined) user.realName = dto.realName;
  if (dto.avatar !== undefined) user.avatar = dto.avatar;
  await this.userRepo.save(user);
  return this.toUserVO(user);
}

async changePassword(userId, oldPassword, newPassword): Promise<void> {
  const user = await this.findByIdOrThrow(userId);
  const ok = await compare(oldPassword, user.password);
  if (!ok) throw new BadRequestException('原密码错误');
  user.password = await hash(newPassword, 10);
  await this.userRepo.save(user);
}

async resetPassword(userId, newPassword): Promise<void> {
  const user = await this.findByIdOrThrow(userId);
  user.password = await hash(newPassword, 10);
  await this.userRepo.save(user);
}

async resetPasswordByEmail(email, newPassword): Promise<void> {
  const user = await this.findByEmail(email);
  if (!user) throw new NotFoundException('该邮箱未注册');
  user.password = await hash(newPassword, 10);
  await this.userRepo.save(user);
}

async activateEmail(userId: string): Promise<string> {
  const user = await this.findByIdOrThrow(userId);
  if (user.emailVerified === 1) return '账户已激活，请直接登录';
  user.emailVerified = 1;
  user.status = 1;
  await this.userRepo.save(user);
  return '账户激活成功，请登录';
}
```

激活幂等：链接被重复消费时 Redis token 已删除，会先报「无效或已过期」；
只有 token 尚存但账号已激活（极端并发）才会走到「已激活」分支。

#### 3.3.6 我的统计

```ts
async getUserStatistics(userId: string) {
  await this.findByIdOrThrow(userId);
  const documentCount = await this.documentRepo.count({
    where: { authorId: userId, deleted: false },
  });
  const raw = await this.documentRepo.createQueryBuilder('d')
    .select('COALESCE(SUM(d.view_count), 0)', 'viewCount')
    .addSelect('COALESCE(SUM(d.like_count), 0)', 'likeCount')
    .addSelect('COALESCE(SUM(d.comment_count), 0)', 'commentCount')
    .where('d.author_id = :userId', { userId })
    .andWhere('d.deleted = false')
    .getRawOne<{ viewCount: string; likeCount: string; commentCount: string }>();

  return {
    documentCount,
    viewCount: Number(raw?.viewCount ?? 0),
    likeCount: Number(raw?.likeCount ?? 0),
    commentCount: Number(raw?.commentCount ?? 0),
  };
}
```

`SUM()` 在 PostgreSQL 返回 `bigint`，pg 驱动给字符串；统一 `Number()`。

#### 3.3.7 `toUserVO`

```ts
async toUserVO(user: UserEntity): Promise<UserVO> {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    realName: user.realName,
    avatar: user.avatar,
    status: user.status,
    lastLoginAt: user.lastLoginAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    roleCodes: await this.getRoleCodes(user.id),
  };
}
```

### 3.4 `UserController`

**路由声明顺序很重要**：`me` / `password/change` 必须在 `:id` 之前，
否则 `GET /users/me` 会被 `GET /users/:id` 吞掉（并命中 ADMIN 守卫）。

```ts
@Controller('users')
export class UserController {
  // —— 本人（登录即可）——
  @Put('me')            updateMe(@CurrentUser() user, @Body() dto: UpdateProfileDto)
  @Get('me/stats')      getMyStats(@CurrentUser() user)
  @Put('password/change') changePassword(@CurrentUser() user, @Body() dto)

  // —— 管理员 ——
  @Get('page')          @Roles(RoleCode.ADMIN) pageUsers(@Query() query)
  @Get(':id')           @Roles(RoleCode.ADMIN) getUser(@Param('id') id)
  @Post()               @Roles(RoleCode.ADMIN) createUser(@Body() dto)   // 返回 VO
  @Put(':id')           @Roles(RoleCode.ADMIN) updateUser(...)
  @Delete(':id')        @Roles(RoleCode.ADMIN) deleteUser(...)          // {message}
  @Put(':id/password/reset') @Roles(RoleCode.ADMIN) resetPassword(...)
  @Get(':id/roles')     @Roles(RoleCode.ADMIN) getUserRoles(...)
  @Put(':id/roles')     @Roles(RoleCode.ADMIN) assignRoles(...)
}
```

返回约定：

| 接口 | 状态码 | 返回 |
|------|--------|------|
| `POST /users` | 201 | `UserVO`（含 roleCodes） |
| `PUT /users/me` | 200 | `UserVO` |
| `GET /users/me/stats` | 200 | `{documentCount,viewCount,likeCount,commentCount}` |
| `PUT /users/password/change` | 200 | `{message:'密码修改成功'}` |
| 删除 / 重置 / 分配 | 200 | `{message}` 或 `{userId,roleCodes}` |

### 3.5 `UserModule`

```ts
@Module({
  imports: [TypeOrmModule.forFeature([
    UserEntity, RoleEntity, UserRoleEntity, DocumentEntity,
  ])],
  controllers: [UserController, RoleController],
  providers: [UserService, RoleService],
  exports: [UserService, RoleService],
})
export class UserModule {}
```

`DocumentEntity` 只用来统计；不要从 DocumentModule 注入（避免循环依赖）。

## 4. T3 角色管理

### 4.1 `RoleService`

```ts
async listAll() {
  return this.roleRepo.find({
    where: { status: 1 },
    order: { roleName: 'ASC' },
  });
}

async getById(id: string) {
  const role = await this.roleRepo.findOne({ where: { id } });
  if (!role) throw new NotFoundException('角色不存在');
  return role;
}

async create(dto: CreateRoleDto) {
  const exists = await this.roleRepo.findOne({ where: { roleCode: dto.roleCode } });
  if (exists) throw new ConflictException('角色编码已存在');
  return this.roleRepo.save(this.roleRepo.create({
    id: nextSnowflakeId(),
    roleName: dto.roleName,
    roleCode: dto.roleCode,
    description: dto.description ?? null,
    status: 1,
  }));
}

async update(id: string, dto: UpdateRoleDto) {
  const role = await this.getById(id);
  if (dto.roleName !== undefined) role.roleName = dto.roleName;
  if (dto.description !== undefined) role.description = dto.description;
  if (dto.status !== undefined) role.status = dto.status;
  return this.roleRepo.save(role);
}

async delete(id: string) {
  const role = await this.getById(id);
  const bound = await this.userRoleRepo.count({ where: { roleId: id } });
  if (bound > 0) {
    throw new BadRequestException('角色仍有关联用户，无法删除');
  }
  await this.roleRepo.remove(role);
}
```

删除保护：只要还有 `kh_user_role` 关联就拒绝；否则用户会指向不存在的角色。
`ROLE_ADMIN` 等预置角色通常都有关联，天然删不掉。

### 4.2 `RoleController`

```ts
@Controller('roles')
@Roles(RoleCode.ADMIN)
export class RoleController { ... }
```

类级 `@Roles` 对整个 Controller 生效，不用每个方法重复写。

| 接口 | 返回 |
|------|------|
| `GET /roles/list` | `[{id,roleName,roleCode,description}]`（只含启用角色） |
| `GET /roles/:id` | 上述字段 + `status` |
| `POST /roles` | 201，同上摘要 |
| `PUT /roles/:id` | 同上摘要 + status |
| `DELETE /roles/:id` | `{message:'删除成功'}` |

列表不返回 `status` 是有意的：只列启用角色，前端无需再过滤。

### 4.3 `UserModule` 与 `AuthModule` 的关系

```text
AuthModule
  imports: [PassportModule, MailerModule, JwtModule, UserModule]
  providers: [AuthService, EmailService, EmailActivationService,
              PasswordResetService, JwtStrategy, JwtAuthGuard, RolesGuard]
  exports: [AuthService, UserModule]
```

- `UserModule` 提供 `UserService`，AuthService 注入它；
- `AuthModule` 不再自己 `TypeOrmModule.forFeature` 用户三表，避免重复注册
  Repository；
- `AppModule` 只 import `AuthModule`，User/Role Controller 随 UserModule 注册；
- `MailerModule`（不加 forRoot）加入 AuthModule imports：MailerModule 是全局
  模块，`forRootAsync` 已在 AppModule 配置，这里只是让 Nest 的模块图显式
  声明依赖。

## 5. T4 邮箱激活与密码重置

### 5.1 `EmailService`

依赖 `MailerService` + `ConfigService`，只做两封模板信：

```ts
async sendActivationEmail(email: string, username: string, token: string) {
  const baseUrl = this.config.get<string>('APP_PUBLIC_URL', 'http://localhost:3000');
  const link = `${baseUrl}/auth/verify-email?token=${token}`;
  await this.mailer.sendMail({
    to: email,
    subject: '激活您的知识库账户',
    text: `您好 ${username}，请点击以下链接激活账户（24 小时内有效）：\n${link}`,
    html: `<p>您好 <strong>${username}</strong>，</p>...<a href="${link}">${link}</a>...`,
  });
}

async sendResetCodeEmail(email: string, username: string, code: string) {
  await this.mailer.sendMail({
    to: email,
    subject: '密码重置验证码',
    text: `您好 ${username}，您的密码重置验证码是：${code}，10 分钟内有效，请勿泄露。`,
    html: `...验证码 ${code}...`,
  });
}
```

> 用户输入用于拼 HTML 时理论上存在注入风险；`username` 已在注册时限制为
> 字符串。生产可做 HTML 转义，本学习版按参考实现保留。

### 5.2 `EmailActivationService`

```ts
const TOKEN_PREFIX = 'email:activation:token:';
const USER_PREFIX = 'email:activation:user:';
export const ACTIVATION_TOKEN_TTL_SECONDS = 24 * 3600;

async createToken(userId: string): Promise<string> {
  const existing = await this.redis.get(this.userKey(userId));
  if (existing) await this.redis.del(this.tokenKey(existing));

  const token = randomBytes(32).toString('hex');
  await this.redis.set(this.tokenKey(token), userId, ACTIVATION_TOKEN_TTL_SECONDS);
  await this.redis.set(this.userKey(userId), token, ACTIVATION_TOKEN_TTL_SECONDS);
  return token;
}

async consumeToken(token: string): Promise<string | null> {
  const userId = await this.redis.get(this.tokenKey(token));
  if (!userId) return null;
  await this.redis.del(this.tokenKey(token));
  await this.redis.del(this.userKey(userId));
  return userId;
}

async deleteByToken(token: string): Promise<void> {
  const userId = await this.redis.get(this.tokenKey(token));
  await this.redis.del(this.tokenKey(token));
  if (userId) await this.redis.del(this.userKey(userId));
}
```

`randomBytes(32).toString('hex')` = 256 bit 随机，不可预测；不要用递增 ID。

### 5.3 `PasswordResetService`

```ts
const RESET_CODE_PREFIX = 'password:reset:code:';
export const RESET_CODE_TTL_SECONDS = 10 * 60;
export const RESET_CODE_COOLDOWN_SECONDS = 60;

private key(email: string): string {
  return `${RESET_CODE_PREFIX}${email.toLowerCase()}`;
}

async set(email, code) { await this.redis.set(this.key(email), code, RESET_CODE_TTL_SECONDS); }
async get(email) { return this.redis.get(this.key(email)); }
async getTtl(email) { return this.redis.ttl(this.key(email)); }
async verify(email, code) {
  const stored = await this.get(email);
  return stored !== null && stored === code;
}
async delete(email) { await this.redis.del(this.key(email)); }
```

邮箱统一 `toLowerCase()`：`Foo@x.com` 与 `foo@x.com` 共用一个验证码。

### 5.4 `AuthService` 改造

构造函数新增三个依赖：

```ts
private readonly emailService: EmailService,
private readonly emailActivation: EmailActivationService,
private readonly passwordReset: PasswordResetService,
```

#### 5.4.1 注册：按开关分流

```ts
async register(dto) {
  const result = await this.userService.register({
    ...dto,
    requireEmailVerification: this.requireEmailVerification(),
  });

  if (result.emailVerificationRequired && dto.email) {
    const token = await this.emailActivation.createToken(result.userId);
    try {
      await this.emailService.sendActivationEmail(dto.email, dto.username, token);
    } catch {
      await this.emailActivation.deleteByToken(token);
      throw new BadRequestException('激活邮件发送失败，请稍后再试');
    }
    return {
      userId: result.userId,
      message: '注册成功，请查收邮件激活账户',
      emailVerificationRequired: true,
    };
  }

  return { userId: result.userId, message: '注册成功，请登录' };
}
```

`requireEmailVerification()` 读 `REQUIRE_EMAIL_VERIFICATION === 'true'`，
默认 false（保持 v7 行为）。

#### 5.4.2 激活

```ts
async verifyEmail(token: string) {
  const userId = await this.emailActivation.consumeToken(token);
  if (!userId) throw new BadRequestException('激活链接无效或已过期');
  return { message: await this.userService.activateEmail(userId) };
}
```

#### 5.4.3 发送重置验证码（带 60s 冷却）

```ts
async sendResetCode(dto: SendResetCodeDto) {
  const user = await this.userService.findByEmail(dto.email);
  if (!user) throw new NotFoundException('该邮箱未注册');

  // 刚发出时 TTL≈600s；剩余 > 540s 说明距上次发送不足 60s
  const ttl = await this.passwordReset.getTtl(dto.email);
  if (ttl > RESET_CODE_TTL_SECONDS - RESET_CODE_COOLDOWN_SECONDS) {
    throw new BadRequestException('验证码已发送，请稍后再试');
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  await this.passwordReset.set(dto.email, code);
  try {
    await this.emailService.sendResetCodeEmail(dto.email, user.username, code);
  } catch {
    await this.passwordReset.delete(dto.email);
    throw new BadRequestException('邮件发送失败，请稍后再试');
  }
  return { message: '验证码已发送' };
}
```

冷却不用额外 key，直接用「验证码剩余 TTL」判断：

```text
t=0      set code, ttl=600
t=30s    ttl=570 > 540 → 拦截
t=61s    ttl=539 ≤ 540 → 允许覆盖为新码
```

Redis `TTL` 对不存在的 key 返回 `-2`，`-2 > 540` 为 false，正常放行。

#### 5.4.4 校验验证码并重置

```ts
async resetPasswordByEmail(dto: ResetPasswordByEmailDto) {
  if (!(await this.passwordReset.verify(dto.email, dto.code)) {
    throw new BadRequestException('验证码错误或已过期');
  }
  await this.userService.resetPasswordByEmail(dto.email, dto.newPassword);
  await this.passwordReset.delete(dto.email);
  return { message: '密码重置成功，请登录' };
}
```

成功后才删 key；验证失败保留原码，用户可在 TTL 内重试。生产建议加失败次数
计数（如 5 次作废），学习版不做。

### 5.5 `AuthController` 新增路由

```ts
@Public() @Get('verify-email')             verifyEmail(@Query('token') token: string)
@Public() @Post('password/reset/send-code') sendResetCode(@Body() dto: SendResetCodeDto)
@Public() @Post('password/reset')           resetPassword(@Body() dto: ResetPasswordByEmailDto)

/** 无状态 JWT：客户端丢弃 token 即可 */
@Post('logout') logout() { return { message: '已退出登录' }; }
```

`logout` 不加 `@Public()`：必须带有效 token 才能调，语义上「退出当前会话」。
真正的吊销（token 黑名单）留给 v9 + Redis。

### 5.6 `AuthModule` 重构

```ts
imports: [
  PassportModule.register({ defaultStrategy: 'jwt' }),
  MailerModule,
  JwtModule.registerAsync({ ... }),
  UserModule,
],
providers: [
  AuthService,
  EmailService,
  EmailActivationService,
  PasswordResetService,
  JwtStrategy,
  { provide: APP_GUARD, useClass: JwtAuthGuard },
  { provide: APP_GUARD, useClass: RolesGuard },
],
exports: [AuthService, UserModule],
```

删除原来的 `TypeOrmModule.forFeature` 与 `UserService` provider：Repository
归 UserModule 管理，AuthModule 只消费导出的 UserService。

## 6. T5 单元测试

Vitest 下新增/扩展：

| 文件 | 关键用例 |
|------|----------|
| `user.service.spec.ts` | 未激活登录 401；emailVerified=0 但 status=1 时 401 `账户未激活` |
| | 注册重名 / 邮箱重复 409；开关开且带 email → status=0、返回 required |
| | `createUser` 默认 ROLE_USER / 指定角色；`replaceRoles` 缺角色 404、成功先删后插 |
| | `pageUsers` keyword/status/roleCode 条件与分页参数 |
| | `updateProfile`、`changePassword` 旧密码错 400、`resetPassword`、`activateEmail` 幂等 |
| | `getUserStatistics` count + SUM 字符串转数字 |
| `role.service.spec.ts` | 列表只查 status=1；创建重复编码 409；删除有关联 400；无关联 remove |
| `email-activation.service.spec.ts` | 新 token 双 key；重发作废旧 token；consume 后双 key 删除；无效 token null |
| `password-reset.service.spec.ts` | set 带 TTL；verify 命中/未命中；email 小写归一 |
| `auth.service.spec.ts` | 开关 false → 直接登录；开关 true + 发信失败 → 删 token + 400 |
| | verifyEmail 无效 token 400；sendResetCode 未注册 404 / 冷却 400 / 发信失败清理 |
| | resetPasswordByEmail 错码 400、成功改密并删码 |

Redis 相关服务全部 mock `RedisService`，不连真 Redis：

```ts
const redis = { get: vi.fn(), set: vi.fn(), del: vi.fn(), ttl: vi.fn() };
const service = new PasswordResetService(redis as unknown as RedisService);
```

## 7. T6 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

预期：

- build 通过（注意 `.js` 后缀导入）；
- lint 不新增告警；
- 单测全绿：v7 基线 109 条 + v8 新增。

## 8. T7 端到端验收

### 8.1 环境

```bash
# 1) Redis
docker compose up -d redis
docker exec knowledge_hub_redis redis-cli ping   # PONG

# 2) 数据库列
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "ALTER TABLE kh_user ADD COLUMN IF NOT EXISTS email_verified SMALLINT NOT NULL DEFAULT 1;"

# 3) 应用（默认不开邮箱验证）
cd /d/AI-agent/knowledge-hub-learning
PORT=3100 REQUIRE_EMAIL_VERIFICATION=false pnpm start

# 4) 激活/重置用例再重启为 true，并指向本地 mock SMTP（见 8.5）
```

清空 Redis 测试残留：

```bash
docker exec knowledge_hub_redis redis-cli --scan --pattern 'email:activation:*' \
  | xargs -r docker exec -i knowledge_hub_redis redis-cli del
docker exec knowledge_hub_redis redis-cli --scan --pattern 'password:reset:*' \
  | xargs -r docker exec -i knowledge_hub_redis redis-cli del
```

### 8.2 用户 / 角色接口的 RBAC 矩阵

| 请求 | user token | reviewer token | admin token | 无 token |
|------|-----------|----------------|-------------|----------|
| `GET /users/page` | 403 | 403 | 200 | 401 |
| `GET /users/:id` | 403 | 403 | 200 | 401 |
| `POST /users` | 403 | 403 | 201 | 401 |
| `PUT/DELETE /users/:id` | 403 | 403 | 200 | 401 |
| `PUT /users/:id/roles` | 403 | 403 | 200 | 401 |
| `GET /roles/list` | 403 | 403 | 200 | 401 |
| `POST/PUT/DELETE /roles/*` | 403 | 403 | 200/201 | 401 |
| `PUT /users/me` | 200 | 200 | 200 | 401 |
| `GET /users/me/stats` | 200 | 200 | 200 | 401 |
| `PUT /users/password/change` | 200 | 200 | 200 | 401 |

### 8.3 用户分页与 CRUD

1. `GET /users/page?page=1&pageSize=10` → `{items,total,page,pageSize}`，
   种子 3 人，不含 password；
2. `?keyword=user`、`?roleCode=ROLE_REVIEWER`、`?status=1` 各命中预期；
3. `POST /users`（editor01 / 123456 / email / realName /
   `roleCodes:[ROLE_USER,ROLE_REVIEWER]`）→ 201，`roleCodes` 正确；
4. 重名 → 409 `用户名已存在`；角色不存在 → 404 `角色不存在: ...`；
5. `GET /users/:id` → 201 返回的 VO；
6. `PUT /users/:id` 改 realName/status → 200；
7. `DELETE /users/:id` → `{message:'删除成功'}`，再 `GET /users/:id` → 404，
   `GET /users/page` 不含该用户（软删除）；
8. 对已删除用户重复删除 → 404。

### 8.4 角色 CRUD 与分配

1. `GET /roles/list` → 3 个预置角色；
2. `POST /roles`（ROLE_EDITOR）→ 201；
3. 重复 `POST /roles` 同 roleCode → 409；
4. `GET /roles/:id` / `PUT /roles/:id`（改名/描述）→ 200；
5. `DELETE /roles/:id` → 200；
6. 删除有用户的角色（如 ROLE_REVIEWER）→ 400 `角色仍有关联用户，无法删除`；
7. `GET /users/:id/roles` → 当前角色；
8. `PUT /users/:id/roles` 全量替换 → 返回新集合；
   再查 → 旧角色全部消失；
9. 传不存在角色 → 404，且旧角色保持不变（先校验后删除）。

### 8.5 邮箱激活（`REQUIRE_EMAIL_VERIFICATION=true`）

真实 SMTP 在验收环境不可用，用一个**本地 mock SMTP**捕获邮件（临时脚本，
T8 删除）：

```js
// tmp-smtp.cjs —— 仅 E2E 使用
const net = require('net');
const messages = [];
net.createServer((socket) => {
  let inData = false, buf = '', rcpt = [], from = '';
  socket.write('220 localhost ESMTP\r\n');
  socket.on('data', (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
      if (inData) {
        if (line === '.') { inData = false; messages.push({ from, rcpt, data: buf }); }
        continue;
      }
      const cmd = line.toUpperCase();
      if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) {
        socket.write('250-localhost\r\n250 8BITMIME\r\n');
      } else if (cmd.startsWith('MAIL FROM')) { from = line; socket.write('250 OK\r\n'); }
      else if (cmd.startsWith('RCPT TO')) { rcpt.push(line); socket.write('250 OK\r\n'); }
      else if (cmd.startsWith('DATA')) { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
      else if (cmd.startsWith('QUIT')) { socket.write('221 Bye\r\n'); socket.end(); }
      else socket.write('250 OK\r\n');
    }
  });
}).listen(2525, '127.0.0.1');
```

启动：

```bash
node tmp-smtp.cjs
PORT=3100 REQUIRE_EMAIL_VERIFICATION=true APP_PUBLIC_URL=http://localhost:3100 \
  MAIL_HOST=127.0.0.1 MAIL_PORT=2525 MAIL_SECURE=false \
  MAIL_USER=e2e MAIL_PASS=e2e MAIL_FROM='Knowledge Hub <kh@test.local>' pnpm start
```

用例：

1. `POST /auth/register`（v8mail/123456/v8mail@test.local）→ 200，
   `emailVerificationRequired: true`，`message=注册成功，请查收邮件激活账户`；
2. 查 mock SMTP 捕获的正文 → 提取 `token=`；
3. 未激活直接登录 → 401 `账户已禁用`；
4. `GET /auth/verify-email?token=<token>` → 200 `账户激活成功，请登录`；
5. 再次登录 → 200，roles=[ROLE_USER]；
6. 重复消费同一 token → 400 `激活链接无效或已过期`；
7. 伪造 token → 400；
8. 不填 email 注册（开关开）→ 仍立即可登录，返回无 required；
9. 重复邮箱注册 → 409 `邮箱已被使用`；
10. 停掉 mock SMTP 后注册 → 400 `激活邮件发送失败，请稍后再试`，
    Redis 中不应残留该用户的激活 key（失败补偿）。

### 8.6 邮箱验证码重置密码

同一套 mock SMTP 环境：

1. `POST /auth/password/reset/send-code`（v8mail@test.local）→ 200
   `验证码已发送`；Redis 有 `password:reset:code:v8mail@test.local`，
   `TTL` 约 600；
2. mock SMTP 正文提取 6 位 code；
3. 60s 内再次发送 → 400 `验证码已发送，请稍后再试`；
4. `POST /auth/password/reset` 错误 code → 400 `验证码错误或已过期`；
5. 正确 code + newPassword=654321 → 200 `密码重置成功，请登录`；
6. 新密码登录 → 200；旧密码 → 401；
7. 再次用同一 code 重置 → 400（key 已删）；
8. 未注册邮箱 send-code → 404 `该邮箱未注册`；
9. 发信失败（停 mock SMTP）→ 400 `邮件发送失败，请稍后再试`，
   Redis key 已删除。

> 冷却测试不需要真等 60s：可手动
> `docker exec knowledge_hub_redis redis-cli expire password:reset:code:<email> 539`
> 把剩余 TTL 调到阈值内再发送。

### 8.7 管理员重置密码

1. admin `PUT /users/<user_id>/password/reset` `{newPassword:'123456'}` →
   `{message:'密码重置成功'}`；
2. 该用户旧密码登录失败，新密码登录成功；
3. 重置不存在用户 → 404；
4. 新密码 < 6 位 → 400。

### 8.8 v7 / v6 回归

- 种子三账号登录、refresh、401/403 矩阵不变；
- 审核全流程（user 上传 → publish → reviewer approve）不变；
- 文档 authorId/createBy 来自 JWT 不变；
- 不要开 `REQUIRE_EMAIL_VERIFICATION` 时跑 v7 用例（存量用户
  `email_verified` 默认 1，不受影响）；
- ES / Neo4j / MQ 队列最终归零。

### 8.9 清理

- 删除新建的 editor01 / v8mail 用户与 `kh_user_role`；
- 删除 ROLE_EDITOR 角色（若还在）；
- 清 Redis：`email:activation:*`、`password:reset:*`；
- 停 app / mock SMTP，确认 3100、2525 无监听；
- 删除临时脚本；`.env` 不动。

## 9. 推荐实现顺序

```text
T1 安装依赖 → docker redis → env → ALTER/init.sql → 实体 → RedisModule → AppModule
T2 DTO/VO → UserService → UserController → UserModule
T3 RoleService/RoleController
T4 EmailService → Activation/Reset → AuthService/Controller/Module
T5 单测 → T6 build/lint/test
T7 Redis + 建列 + mock SMTP E2E（含开关两种模式）
T8 清理 + PROGRESS + 画布
```

## 10. 验收清单

- [ ] `pnpm build` / `lint` / `test` 通过
- [ ] Redis 容器可 ping，`email_verified` 列存在
- [ ] `/users/*`、`/roles/*` 的 ADMIN 守卫矩阵符合 8.2
- [ ] 用户分页（keyword/roleCode/status）与 CRUD、软删除可用
- [ ] 角色 CRUD、有关联用户禁止删除、全量分配角色可用
- [ ] 本人资料 / 改密 / 我的统计可用
- [ ] `REQUIRE_EMAIL_VERIFICATION=true` 时注册 → 激活 → 登录闭环
- [ ] 激活 token 一次性、24h TTL、重发作废旧 token
- [ ] 邮箱验证码重置：60s 冷却、10min TTL、错误码、一次性消费
- [ ] 管理员重置密码可用
- [ ] v7/v6 回归通过，队列归零
- [ ] 测试数据 / Redis key / 临时脚本清理干净，`.env` 未改

## 11. 已知限制与 v9 交接

- **没有 Permission 权限点**：仍只有 ROLE_ADMIN/REVIEWER/USER 三个角色；
  v9 引入 `kh_permission` / `kh_role_permission` 与 `@RequirePermission()`。
- **没有 token 吊销 / 登出黑名单**：logout 只是客户端丢弃 token；改密后旧
  access token 仍有效。v9 可用 Redis 做 `jti` 黑名单。
- **没有登录限流**：失败次数 / 锁定未做。
- **邮箱唯一性无 DB 约束**：仅应用层检查，并发可穿透。
- **验证码无失败次数限制**：只靠 TTL 与一次性消费。
- **邮件无重试**：发送失败直接 400，由用户重试；生产可接队列重试。
- **激活链接指向 API GET**：生产更常见的是前端页面再调接口；本版保持
  参考实现的「邮件直达后端」。
- **团队 / 文档 ACL**：仍留给后续版本。
