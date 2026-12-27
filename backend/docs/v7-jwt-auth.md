# v7 · JWT 认证 + 角色守卫

> 目标：把 v1–v6 里「谁都能调」的接口，升级成一套**默认全站登录、
> 审核接口限角色**的认证体系：
>
> **JWT（access + refresh）→ 全局守卫 → @Public 白名单 → @Roles 角色校验**
>
> v6 的审核人身份由请求体传入；v7 改为从 `request.user` 取。
> 细粒度 RBAC / 团队 / ACL 留给 v8–v10，v7 只做「登录 + 角色」两层。

## 0. 先理解：为什么是全局守卫 + 装饰器

### 0.1 v6 的遗留问题

```text
POST /documents          任何人都能创建，作者/创建人靠请求体传
GET  /documents          任何人都能查
POST /reviews/.../approve 任何人都能审核，审核人靠请求体传
```

三个风险：

1. **身份伪造**：`userId` 从 body 传，攻击者可以冒充任何作者/审核人。
2. **权限缺失**：普通用户可以调用审核接口。
3. **重复鉴权**：如果每个 Controller 手写 `@UseGuards`，漏写一个就裸奔。

### 0.2 方案：两个全局守卫 + 两个元数据装饰器

```text
请求
 │
 ├─ JwtAuthGuard（APP_GUARD #1）
 │    ├─ @Public()  → 直接放行（login/register/refresh/GET /）
 │    └─ 其他       → 解析 Bearer Token → JwtStrategy.validate
 │                     └─ 失败：401 未登录或 token 已失效
 │
 ├─ RolesGuard（APP_GUARD #2）
 │    ├─ 无 @Roles() → 放行（只要求已登录）
 │    └─ 有 @Roles() → request.user.roles 命中其一
 │                     └─ 失败：403 权限不足
 │
 └─ Controller
      └─ @CurrentUser() user: AuthUser  ← request.user
```

**关键点**：

- `APP_GUARD` 注册顺序决定执行顺序：**先 JWT，后 Roles**。
- `@Public()` 是方法/类级元数据，由 `Reflector.getAllAndOverride` 读取。
- `@Roles()` 只表达「角色之一」，不是权限点；v9 再引入 permission。
- JWT 只负责「你是谁」，RolesGuard 只负责「你能不能」。

### 0.3 Token 设计

| Token | 有效期 | payload `type` | 用途 |
|-------|--------|----------------|------|
| access | `JWT_ACCESS_EXPIRES=2h` | `access` | 调业务接口 |
| refresh | `JWT_REFRESH_EXPIRES=7d` | `refresh` | 换新 access |

payload 统一为：

```json
{ "sub": "<userId>", "username": "user", "type": "access" }
```

`JwtStrategy.validate` 会拒绝 `type !== 'access'` 的 token，防止 refresh
token 被直接拿来调业务接口。

### 0.4 预置角色与账号

| 用户名 | 密码 | 角色 |
|--------|------|------|
| admin | 123456 | `ROLE_ADMIN` + `ROLE_REVIEWER` |
| reviewer | 123456 | `ROLE_REVIEWER` |
| user | 123456 | `ROLE_USER` |

新注册用户默认 `ROLE_USER`，注册后立即可登录（无邮箱激活）。

### 0.5 四条工程原则

1. **身份只从 token 取**：Controller 不再接受 `reviewerId` / `reviewerName`。
2. **全局默认拒绝**：新接口默认需要登录，公开接口必须显式 `@Public()`。
3. **守卫顺序固定**：JWT 先于 Roles；Roles 依赖 `request.user`。
4. **密码只存哈希**：bcrypt cost 10；登录失败统一提示，不泄露账号是否存在。

## 1. 交付范围与目录

```text
src/
├── common/constants/roles.ts              # 角色编码常量
├── user/
│   ├── entities/user.entity.ts            # kh_user
│   ├── entities/role.entity.ts            # kh_role
│   ├── entities/user-role.entity.ts       # kh_user_role
│   └── user.service.ts                    # 用户查询/登录校验/注册/角色
├── auth/
│   ├── auth-user.interface.ts             # request.user 形状
│   ├── dto/auth.dto.ts                    # login/register/refresh
│   ├── auth.service.ts                    # 签发/刷新 token
│   ├── auth.controller.ts                 # /auth/*
│   ├── jwt.strategy.ts                    # passport-jwt
│   ├── jwt-auth.guard.ts                  # 全局 JWT 守卫
│   ├── roles.guard.ts                     # 全局角色守卫
│   ├── auth.module.ts                     # APP_GUARD 注册
│   └── decorators/
│       ├── current-user.decorator.ts
│       ├── public.decorator.ts
│       └── roles.decorator.ts
└── document/                              # 接入 @CurrentUser / @Roles
init-scripts/postgresql/init.sql           # 新表 + 预置账号
.env.example                               # JWT 配置
```

任务拆分：

| 任务 | 内容 | 完成标志 |
|------|------|----------|
| T1 | 依赖、env、DB 表、实体、AppModule | 应用能启动，表存在 |
| T2 | UserService | 登录校验 / 注册 / 角色查询可用 |
| T3 | Auth 模块（token + 守卫） | `/auth/login` 返回双 token |
| T4 | 文档接口接入登录态与角色 | 401/403 生效，审核人来自 JWT |
| T5 | 单元测试 | auth/user/guard 关键分支覆盖 |
| T6 | build / lint / test | 全绿（既有告警除外） |
| T7 | E2E | 登录/注册/刷新/401/403/审核全流程 + v6 回归 |
| T8 | 清理 + PROGRESS + 画布 | 等「v7 完成了」再 commit/tag |

## 2. T1 依赖、配置与数据模型

### 2.1 安装依赖

学习仓库是 NestJS 12，使用与之兼容的最新版：

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm add @nestjs/jwt @nestjs/passport passport passport-jwt bcryptjs
pnpm add -D @types/passport-jwt
```

预期版本（2026-12）：

```text
@nestjs/jwt       ^12.0.5
@nestjs/passport  ^12.0.2
passport          ^0.7.0
passport-jwt      ^4.0.1
bcryptjs          ^3.0.3
@types/passport-jwt ^4.0.1
```

> 注意：参考实现用 `import { compare, hash } from 'bcryptjs'`，bcryptjs 3.x
> 自带类型，无需 `@types/bcryptjs`。

### 2.2 `.env.example`

在 `DOCUMENT_REQUIRE_APPROVAL` 附近追加：

```dotenv
# JWT — 生产环境必须替换 JWT_SECRET
JWT_SECRET=dev-secret-change-me-in-production
JWT_ACCESS_EXPIRES=2h
JWT_REFRESH_EXPIRES=7d
```

`AuthModule` 与 `JwtStrategy` 读取同一个 `JWT_SECRET`；两者不一致会导致
「签发成功、验签失败」。

### 2.3 `init-scripts/postgresql/init.sql`

追加三张表与种子数据（完整 SQL 见参考实现，字段与实体一一对应）：

```sql
CREATE TABLE IF NOT EXISTS kh_user (
    id BIGINT PRIMARY KEY,
    username VARCHAR(50) NOT NULL,
    password VARCHAR(255) NOT NULL,      -- bcrypt 哈希
    email VARCHAR(100),
    real_name VARCHAR(50),
    avatar VARCHAR(500),
    status SMALLINT NOT NULL DEFAULT 1,  -- 0 禁用 1 启用
    last_login_at TIMESTAMP,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    deleted BOOLEAN NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS uk_kh_user_username
    ON kh_user(username) WHERE deleted = false;

CREATE TABLE IF NOT EXISTS kh_role (
    id BIGINT PRIMARY KEY,
    role_name VARCHAR(50) NOT NULL,
    role_code VARCHAR(50) NOT NULL UNIQUE,
    description VARCHAR(200),
    status SMALLINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS kh_user_role (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES kh_user(id),
    role_id BIGINT NOT NULL REFERENCES kh_role(id),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_kh_user_role_user_id ON kh_user_role(user_id);
```

种子数据：

```sql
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
    (3000000000000000001, 1000000000000000001, 2000000000000000001),
    (3000000000000000002, 1000000000000000001, 2000000000000000002),
    (3000000000000000003, 1000000000000000002, 2000000000000000002),
    (3000000000000000004, 1000000000000000003, 2000000000000000003)
ON CONFLICT (id) DO NOTHING;
```

### 2.4 已有数据卷必须手动建表

`init.sql` 只在 PostgreSQL **首次初始化空数据卷**时执行。
学习环境已有数据，必须手动跑上面的 SQL：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  < init-scripts/postgresql/init.sql
```

因为全部是 `CREATE ... IF NOT EXISTS` / `ON CONFLICT DO NOTHING`，
重复执行安全。

验证：

```bash
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "select username from kh_user order by id;"
# admin / reviewer / user
```

> 上线前先验证种子密码哈希确实对应 `123456`：
> `node -e "const b=require('bcryptjs');console.log(b.compareSync('123456', '<hash>'))"`。

### 2.5 实体

`src/user/entities/user.entity.ts`：

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';

@Entity('kh_user')
export class UserEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ type: 'varchar', length: 50 })
  username: string;

  @Column({ type: 'varchar', length: 255 })
  password: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  email?: string | null;

  @Column({ name: 'real_name', type: 'varchar', length: 50, nullable: true })
  realName?: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  avatar?: string | null;

  @Column({ type: 'smallint', default: 1 })
  status: number;

  @Column({ name: 'last_login_at', type: 'timestamp', nullable: true })
  lastLoginAt?: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

`role.entity.ts` / `user-role.entity.ts` 同样使用 `bigintTransformer`，
`userId` / `roleId` 列名必须显式映射为 `user_id` / `role_id`。

### 2.6 `app.module.ts`

```ts
import { AuthModule } from './auth/auth.module.js';
import { UserEntity } from './user/entities/user.entity.js';
import { RoleEntity } from './user/entities/role.entity.js';
import { UserRoleEntity } from './user/entities/user-role.entity.js';

// TypeOrmModule.forRootAsync 的 entities：
entities: [
  DocumentEntity,
  DocumentReviewEntity,
  UserEntity,
  RoleEntity,
  UserRoleEntity,
],

// imports 末尾：
DocumentModule,
AuthModule,
```

`app.controller.ts` 的 `GET /` 是健康检查，加 `@Public()`：

```ts
import { Public } from './auth/decorators/public.decorator.js';

@Public()
@Get()
getHello(): string { ... }
```

### 2.7 完成标准

- `pnpm build` 通过；
- 应用启动后 `GET /` 200，其他接口无 token 401；
- `kh_user` / `kh_role` / `kh_user_role` 三张表存在且有种子数据。

## 3. T2 UserService

文件：`src/user/user.service.ts`。注入三个 Repository：

```ts
constructor(
  @InjectRepository(UserEntity) private readonly userRepo: Repository<UserEntity>,
  @InjectRepository(RoleEntity) private readonly roleRepo: Repository<RoleEntity>,
  @InjectRepository(UserRoleEntity) private readonly userRoleRepo: Repository<UserRoleEntity>,
) {}
```

### 3.1 查询

```ts
async findByUsername(username: string): Promise<UserEntity | null> {
  return this.userRepo.findOne({ where: { username, deleted: false } });
}

async findByIdOrThrow(userId: string): Promise<UserEntity> {
  const user = await this.userRepo.findOne({
    where: { id: userId, deleted: false },
  });
  if (!user) throw new NotFoundException('用户不存在');
  return user;
}
```

### 3.2 角色

`getRoleCodes` 走 `kh_user_role → kh_role` 内连接，只取 `status = 1` 的角色：

```ts
const rows = await this.userRoleRepo
  .createQueryBuilder('ur')
  .innerJoin(RoleEntity, 'r', 'r.id = ur.role_id')
  .where('ur.user_id = :userId', { userId })
  .andWhere('r.status = 1')
  .select('r.role_code', 'roleCode')
  .getRawMany<{ roleCode: string }>();
return rows.map((r) => r.roleCode);
```

> 注意：`select('r.role_code', 'roleCode')` 的别名在 raw 结果里是
> `roleCode`，不是 `r_role_code`。TypeORM 版本差异下先用单测确认。

### 3.3 `AuthUser` 与登录校验

```ts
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

async buildAuthUser(userId: string): Promise<AuthUser> {
  const user = await this.findByIdOrThrow(userId);
  if (user.status !== 1) throw new UnauthorizedException('账户已禁用');
  return this.toAuthUser(user, await this.getRoleCodes(userId));
}

async validateCredentials(username: string, password: string): Promise<AuthUser> {
  const user = await this.findByUsername(username);
  if (!user) throw new UnauthorizedException('用户名或密码错误');
  if (user.status !== 1) throw new UnauthorizedException('账户已禁用');
  const ok = await compare(password, user.password);
  if (!ok) throw new UnauthorizedException('用户名或密码错误');
  return this.toAuthUser(user, await this.getRoleCodes(user.id));
}
```

**安全点**：用户不存在与密码错误返回同一文案，避免账号枚举。

### 3.4 注册

```ts
async register(input: { username; password; email?; realName? }) {
  const exists = await this.findByUsername(input.username);
  if (exists) throw new ConflictException('用户名已存在');

  const userId = nextSnowflakeId();
  await this.userRepo.save(this.userRepo.create({
    id: userId,
    username: input.username,
    password: await hash(input.password, 10),
    email: input.email ?? null,
    realName: input.realName ?? null,
    status: 1,
  }));
  await this.assignRole(userId, RoleCode.USER);
  return { userId };
}
```

`assignRole` 幂等：角色不存在 → 404；已分配 → 直接返回。

```ts
async assignRole(userId: string, roleCode: string): Promise<void> {
  const role = await this.roleRepo.findOne({ where: { roleCode } });
  if (!role) throw new NotFoundException(`角色 ${roleCode} 不存在`);
  const exists = await this.userRoleRepo.findOne({
    where: { userId, roleId: role.id },
  });
  if (exists) return;
  await this.userRoleRepo.save(this.userRoleRepo.create({
    id: nextSnowflakeId(),
    userId,
    roleId: role.id,
  }));
}
```

### 3.5 最后登录与审核员列表

```ts
async touchLastLogin(userId: string): Promise<void> {
  await this.userRepo.update(userId, { lastLoginAt: new Date() });
}

async getUserIdsByRoleCode(roleCode: string): Promise<string[]> {
  const rows = await this.userRoleRepo
    .createQueryBuilder('ur')
    .innerJoin(RoleEntity, 'r', 'r.id = ur.role_id')
    .innerJoin(UserEntity, 'u', 'u.id = ur.user_id')
    .where('r.role_code = :roleCode', { roleCode })
    .andWhere('u.deleted = false')
    .andWhere('u.status = 1')
    .select('u.id', 'userId')
    .getRawMany<{ userId: string }>();
  return rows.map((r) => String(r.userId));
}
```

`select('u.id', 'userId')` 返回的 BIGINT 可能是 string，统一 `String()`。

## 4. T3 Auth 模块（Token + 守卫）

### 4.1 常量与接口

`src/common/constants/roles.ts`：

```ts
export const RoleCode = {
  ADMIN: 'ROLE_ADMIN',
  REVIEWER: 'ROLE_REVIEWER',
  USER: 'ROLE_USER',
} as const;

export type RoleCodeValue = (typeof RoleCode)[keyof typeof RoleCode];
```

`src/auth/auth-user.interface.ts`：

```ts
export interface AuthUser {
  userId: string;
  username: string;
  realName?: string | null;
  email?: string | null;
  avatar?: string | null;
  roles: string[];
}
```

### 4.2 DTO

`src/auth/dto/auth.dto.ts`：

- `LoginDto`：`username` / `password`，都 `@IsString()`。
- `RegisterDto`：`password` 加 `@MinLength(6)`；`email` 加 `@IsEmail()` 且可选。
- `RefreshTokenDto`：`refreshToken` 必填字符串。

全局 `ValidationPipe` 已开启 `whitelist + forbidNonWhitelisted`，多余字段直接 400。

### 4.3 `AuthService`

依赖 `UserService`、`JwtService`、`ConfigService`。

```ts
export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  userInfo: AuthUser;
}

interface TokenPayload {
  sub: string;
  username: string;
  type: 'access' | 'refresh';
}
```

`expiresIn` 为秒，由 access 有效期字符串解析：

```ts
private accessExpiresSeconds(): number {
  const match = /^(\d+)([smhd])$/.exec(this.accessExpires());
  if (!match) return 7200;
  const n = Number(match[1]);
  const unit = match[2];
  if (unit === 's') return n;
  if (unit === 'm') return n * 60;
  if (unit === 'h') return n * 3600;
  return n * 86400;
}
```

签发：

```ts
private signAccessToken(user: AuthUser): string {
  return this.jwtService.sign(
    { sub: user.userId, username: user.username, type: 'access' },
    { expiresIn: this.accessExpires() },
  );
}
// refresh 同理，type: 'refresh'
```

登录 / 注册 / 刷新：

```ts
async login(dto: LoginDto): Promise<LoginResult> {
  const user = await this.userService.validateCredentials(dto.username, dto.password);
  await this.userService.touchLastLogin(user.userId);
  return this.buildLoginResult(user);
}

async register(dto: RegisterDto): Promise<{ userId: string; message: string }> {
  const { userId } = await this.userService.register(dto);
  return { userId, message: '注册成功，请登录' };
}

async refresh(refreshToken: string): Promise<LoginResult> {
  let payload: TokenPayload;
  try {
    payload = this.jwtService.verify<TokenPayload>(refreshToken);
  } catch {
    throw new UnauthorizedException('refresh token 无效或已过期');
  }
  if (payload.type !== 'refresh') {
    throw new UnauthorizedException('无效的 refresh token');
  }
  const user = await this.userService.buildAuthUser(payload.sub);
  return this.buildLoginResult(user);
}
```

刷新时重新查库：refresh token 有效期内被禁用/删除的账号不能再换新 token。

### 4.4 `JwtStrategy`

```ts
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(config: ConfigService, private readonly authService: AuthService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET', 'dev-secret-change-me'),
    });
  }

  async validate(payload: JwtPayload) {
    if (payload.type !== 'access') {
      throw new UnauthorizedException('无效的 access token');
    }
    return this.authService.buildAuthUser(payload.sub);
  }
}
```

返回值会被 Passport 挂到 `request.user`。

### 4.5 装饰器

```ts
// public.decorator.ts
export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

// roles.decorator.ts
export const ROLES_KEY = 'roles';
export const Roles = (...roles: RoleCodeValue[]) => SetMetadata(ROLES_KEY, roles);

// current-user.decorator.ts
export const CurrentUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser =>
    ctx.switchToHttp().getRequest<{ user: AuthUser }>().user,
);
```

### 4.6 `JwtAuthGuard`

```ts
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) { super(); }

  canActivate(context: ExecutionContext) {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;
    return super.canActivate(context);
  }

  handleRequest<TUser>(err: Error | null, user: TUser): TUser {
    if (err || !user) {
      throw err ?? new UnauthorizedException('未登录或 token 已失效');
    }
    return user;
  }
}
```

> `getAllAndOverride` 的顺序是 `[handler, class]`：方法级元数据优先。

### 4.7 `RolesGuard`

```ts
canActivate(context: ExecutionContext): boolean {
  const requiredRoles = this.reflector.getAllAndOverride<RoleCodeValue[]>(
    ROLES_KEY, [context.getHandler(), context.getClass()],
  );
  if (!requiredRoles?.length) return true;

  const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
  if (!user?.roles?.length) throw new ForbiddenException('权限不足');

  const ok = requiredRoles.some((role) => user.roles.includes(role));
  if (!ok) throw new ForbiddenException('权限不足');
  return true;
}
```

### 4.8 `AuthModule`

```ts
@Module({
  imports: [
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.get<string>('JWT_SECRET', 'dev-secret-change-me'),
      }),
    }),
    TypeOrmModule.forFeature([UserEntity, RoleEntity, UserRoleEntity]),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    UserService,
    JwtStrategy,
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
  exports: [AuthService, UserService],
})
export class AuthModule {}
```

### 4.9 `AuthController`

```ts
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public() @Post('register') register(@Body() dto: RegisterDto) { ... }
  @Public() @Post('login')    login(@Body() dto: LoginDto) { ... }
  @Public() @Post('refresh')  refresh(@Body() dto: RefreshTokenDto) { ... }

  @Get('me') me(@CurrentUser() user: AuthUser) {
    return this.authService.getMe(user.userId);
  }

  @Get('reviewer-ids')
  @Roles(RoleCode.ADMIN, RoleCode.REVIEWER)
  getReviewerIds() { return this.authService.getReviewerIds(); }
}
```

`/auth/me` 走 `buildAuthUser`，返回最新角色/资料；`/auth/reviewer-ids`
给前端分配审核任务用，普通用户 403。

## 5. T4 文档接口接入登录态与角色

### 5.1 Controller

```ts
// 创建 / 上传 / 更新：注入当前用户
create(@Body() dto: CreateDocumentDto, @CurrentUser() user: AuthUser) {
  return this.documentService.create(dto, user);
}

uploadAndParse(
  @UploadedFile() file, @Body() meta: UploadParseDto,
  @CurrentUser() user: AuthUser,
) {
  return this.documentService.uploadAndCreateDocument(file, meta, user);
}

update(
  @Param('id') id: string, @Body() dto: UpdateDocumentDto,
  @CurrentUser() user: AuthUser,
) {
  return this.documentService.update(id, dto, user);
}
```

审核相关接口加角色并改从 JWT 取审核人：

```ts
@Get('reviews/tasks')
@Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
listReviewTasks(...)

@Get('reviews/tasks/pending-count')
@Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
pendingReviewCount()

@Post('reviews/tasks/:taskId/approve')
@Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
approveReview(
  @Param('taskId') taskId: string,
  @Body() dto: ReviewDecisionDto,
  @CurrentUser() user: AuthUser,
) {
  return this.reviewService.approveReview(
    taskId, user.userId, user.realName ?? user.username, dto.reviewComment,
  );
}

@Post('reviews/tasks/:taskId/reject')
@Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
rejectReview(...) {
  return this.reviewService.rejectReview(
    taskId, dto.reviewComment ?? '', user.userId, user.realName ?? user.username,
  );
}
```

### 5.2 `DocumentService`

```ts
import type { AuthUser } from '../auth/auth-user.interface.js';

async create(dto: CreateDocumentDto, actor?: AuthUser) {
  ...
  authorId: dto.authorId ?? actor?.userId,
  createBy: dto.createBy ?? actor?.userId,
  updateBy: dto.createBy ?? actor?.userId,
}

async update(id: string, dto: UpdateDocumentDto, actor?: AuthUser) {
  ...
  if (dto.updateBy !== undefined) doc.updateBy = dto.updateBy;
  else if (actor?.userId) doc.updateBy = actor.userId;
}

async uploadAndCreateDocument(file, meta: UploadParseDto = {}, actor?: AuthUser) {
  ...
  const created = await this.create({ ... }, actor);
}
```

设计选择：body 里显式 `authorId/createBy` 优先，未传则由登录用户兜底。
这保留 v1–v6 的既有 E2E 兼容性，也保证新接口不会出现空作者。

### 5.3 `DocumentReviewService`

`approveReview` / `rejectReview` 的 `reviewerId` / `reviewerName` 改为必填，
删除默认值 `'审核员'` —— 审核人身份必须来自已验证的登录态。

### 5.4 `ReviewDecisionDto`

删除 `reviewerId` / `reviewerName` 字段，只保留可选 `reviewComment`。
全局 `forbidNonWhitelisted` 会让旧客户端多传这两个字段直接 400，
这正是想要的行为：**身份字段不允许从请求体注入**。

## 6. T5 单元测试

新增/改造测试建议：

### 6.1 `src/user/user.service.spec.ts`

用 mock Repository（参考文档服务测试的替身风格）：

| 用例 | 断言 |
|------|------|
| `validateCredentials` 用户不存在 | 401 `用户名或密码错误` |
| 密码错误 | 401 同一文案 |
| 账号禁用 | 401 `账户已禁用` |
| 正常登录 | 返回 `AuthUser`，roles 来自 `getRoleCodes` |
| `register` 重名 | 409 `用户名已存在` |
| `register` 正常 | 保存哈希（不是明文）、分配 `ROLE_USER` |
| `assignRole` 角色不存在 | 404 |
| `assignRole` 已存在 | 不重复插入 |

### 6.2 `src/auth/auth.service.spec.ts`

| 用例 | 断言 |
|------|------|
| `login` | 调用 `validateCredentials` + `touchLastLogin`，返回双 token |
| `refresh` 验签失败 | 401 `refresh token 无效或已过期` |
| `refresh` type=access | 401 `无效的 refresh token` |
| `refresh` 正常 | 重新 `buildAuthUser` 并签发新 token |
| `expiresIn` | `2h → 7200`、`7d → 604800`、非法值回退 7200 |

### 6.3 `src/auth/roles.guard.spec.ts` / `jwt-auth.guard.spec.ts`

| 用例 | 断言 |
|------|------|
| `@Public` 方法 | JwtAuthGuard 直接 true，不调用 passport |
| 无 token / 验签失败 | 401 |
| 无 `@Roles` | RolesGuard true |
| `@Roles` 且命中 | true |
| `@Roles` 且未命中 | 403 `权限不足` |
| `request.user` 缺失 | 403 |

守卫测试需要构造最小 `ExecutionContext` 替身（`getHandler/getClass/switchToHttp`）。

### 6.4 既有测试

- `document.service.spec.ts`：`create/update` 增加可选 actor 参数，原有调用不变；
- `document-review.service.spec.ts`：`approveReview/rejectReview` 的调用补上
  reviewer 参数，断言 reviewerId/name 来自入参。

## 7. T6 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

预期：

- build 通过；
- lint 仅保留 v1–v6 既有告警（不得新增）；
- 单测全绿（v6 基线 81 条 + v7 新增）。

## 8. T7 端到端验收

### 8.1 环境

- app: `PORT=3100 KG_EXTRACTION_PROVIDER=mock pnpm start`
- PostgreSQL 容器：`knowledge_hub_postgres`
- 已有数据卷：先执行 2.4 的建表 SQL
- ES / Neo4j / RabbitMQ / RustFS 与 v6 相同
- 验收前确认三张表为空或只有种子数据；测试用户 `zhangsan` 若已存在需先清理

### 8.2 认证主流程

1. `GET /` 免 token → 200；
2. `GET /documents` 无 token → 401；
3. `POST /auth/login`（user/123456）→ 200，含 `accessToken` /
   `refreshToken` / `tokenType=Bearer` / `expiresIn=7200` / `userInfo.roles=[ROLE_USER]`；
4. `GET /auth/me` 带 user token → username=user；
5. `GET /auth/me` 带 reviewer token → roles 含 `ROLE_REVIEWER`；
6. 错误密码 → 401 `用户名或密码错误`；不存在用户 → 同一文案；
7. `POST /auth/refresh` 用 refreshToken → 新 token 可调 `/auth/me`；
8. 用 accessToken 调 refresh → 401 `无效的 refresh token`；
9. 伪造/篡改 token → 401。

### 8.3 注册

1. `POST /auth/register`（zhangsan/123456/email/realName）→ 200，
   `message=注册成功，请登录`；
2. 重复注册 → 409 `用户名已存在`；
3. 密码少于 6 位 → 400；
4. 新用户登录 → `roles=[ROLE_USER]`；
5. `GET /auth/reviewer-ids` 用新用户 token → 403 `权限不足`；
6. 同接口 reviewer token → 200，返回 `reviewer` 与 `admin` 的 ID。

### 8.4 角色守卫

| 请求 | user token | reviewer token | admin token |
|------|-----------|----------------|-------------|
| `GET /documents/reviews/tasks` | 403 | 200 | 200 |
| `GET /documents/reviews/tasks/pending-count` | 403 | 200 | 200 |
| `POST .../approve` | 403 | 200 | 200 |
| `POST .../reject` | 403 | 200 | 200 |
| `GET /auth/reviewer-ids` | 403 | 200 | 200 |

无 token 全部 401（JWT 先于 Roles，不会直接 403）。

### 8.5 文档写入的登录态

1. user token `POST /documents` 不传 `authorId/createBy` → 落库
   `author_id` / `create_by` / `update_by` 均为 user 的 userId；
2. 上传接口同样自动填充；
3. `PATCH /documents/:id` 不传 `updateBy` → 落库为当前用户；
4. 显式传 `authorId` 仍以 body 为准（兼容旧行为）。

### 8.6 审核全流程（带 token）

1. user 上传 PDF → Draft；
2. user `PUT /documents/:id/publish` → status=3；
3. user token 调 `GET /documents/reviews/tasks` → 403；
4. reviewer token 调待办列表 → 包含该任务；
5. reviewer `approve`（body 只传 `reviewComment`）→ status=1；
6. 查审核历史 → `reviewer_id` = reviewer 的 userId，
   `reviewer_name` = `reviewer.realName`（审核员张三）；
7. 另起文档，reviewer `reject` → status=0，驳回意见必填；
8. 用 user token 调 approve/reject → 403；
9. body 传 `reviewerId` / `reviewerName` → 400（forbidNonWhitelisted）。

### 8.7 v6 回归

- 审核状态机 / 索引一致性 / 免审模式 / 上传解析 / RAG / Search / KG
  的关键断言全部重跑；
- 唯一变化是请求头带 token、审核人来自 JWT；
- 确认 ES / Neo4j / MQ 队列最终归零，审核表只保留本次验收行。

### 8.8 清理

- 删除测试文档（先等 MQ 队列 idle，避免 ES 版本冲突）；
- 清理 `zhangsan` 用户与 `kh_user_role` 关联；
- 停掉测试进程，确认无残留 node/端口；
- 临时脚本删除；`.env` 不动。

## 9. 推荐实现顺序

```text
T1 安装依赖 → env → init.sql → 实体 → AppModule/AppController
T2 UserService
T3 auth 常量/接口/DTO → AuthService → JwtStrategy → 守卫/装饰器 → Module/Controller
   （此时应用启动即可验证 401 与 /auth/login）
T4 document controller/service/review service/DTO 改造
T5 单测 → T6 build/lint/test
T7 手动建表 + E2E
T8 清理 + PROGRESS + 画布
```

## 10. 验收清单

- [ ] `pnpm build` / `lint` / `test` 通过
- [ ] `GET /` 公开，其余接口默认 401
- [ ] login 返回双 token，me 返回当前用户
- [ ] register 默认 ROLE_USER，可立即登录
- [ ] refresh 只接受 refresh token
- [ ] 审核接口 user 403 / reviewer 200
- [ ] 审核人身份来自 JWT，body 多余字段 400
- [ ] 文档 authorId/createBy/updateBy 自动填充
- [ ] v6 审核状态机与索引不变式回归通过
- [ ] 数据与队列清理干净，`.env` 未改

## 11. 已知限制与 v8 交接

- **只有角色，没有权限点**：`ROLE_ADMIN` 与 `ROLE_REVIEWER` 是硬编码字符串；
  v9 引入 `kh_permission` / `kh_role_permission` 后再做细粒度 RBAC。
- **没有 token 吊销**：refresh token 无黑名单，改密码/禁用账号后旧 access
  token 在有效期内仍可用；v8 引入 Redis 后可做登出与吊销。
- **没有登录限流**：v8 增加失败计数 / 锁定。
- **没有邮箱验证**：注册即启用，v8 接邮件。
- **文档 ACL 未做**：v7 只保证「登录才能写」，谁能读哪篇文档在 v10/v15。
- **审核人选择**：`reviewer-ids` 只是列表，任务分配仍由前端决定。
