# v9 · RBAC 权限 + 团队

> 目标：把 v8 的「角色级」权限，升级成一套真正能配的 **RBAC 权限点**，并补上
> **组织架构（团队树 + 团队成员）**：
>
> **权限表 / 权限树 → `@RequirePermission()` + PermissionsGuard → 角色绑权限 →
> 用户直接绑权限 → 登录态合并权限 → 团队 CRUD / 树 / 成员**
>
> 本版不引入新中间件。三张权限表 + 两张团队表全部落 PostgreSQL；
> 过滤器顺序从 v8 的 `Jwt → Roles` 变成 `Jwt → Roles → Permissions`。

## 0. 先理解：v8 还缺什么

### 0.1 v8 的四个缺口

```text
1. 权限只有「角色」这一个粗粒度维度：ROLE_ADMIN / REVIEWER / USER
2. 角色不能勾权限，用户也不能拿到「角色之外的单点权限」
3. 前端菜单 / 按钮 / 接口没有统一的权限码，无法做动态菜单
4. 没有组织架构：kh_document.team_id 一直空着，团队只是表里的一个字段
```

v8 的角色守卫只能回答「你是不是管理员」，回答不了：

- 审核员能不能只拿「文档审核」，不拿「文档删除」？
- 某个普通用户能不能临时多给一个「创建文档」权限？
- 前端怎么知道该显示哪些菜单、哪些按钮？

### 0.2 本版方案总览

```text
                     ┌──────────────────────────────┐
请求 ──► JwtAuthGuard │ 验 token → request.user      │
                     └──────────────┬───────────────┘
                                    ▼
                     ┌──────────────────────────────┐
         RolesGuard  │ @Roles(...) 角色粗粒度外门    │
                     └──────────────┬───────────────┘
                                    ▼
                     ┌──────────────────────────────┐
   PermissionsGuard  │ @RequirePermission(...)      │
                     │ admin 放行 / 权限码命中放行   │
                     └──────────────┬───────────────┘
                                    ▼
                     ┌──────────────────────────────┐
                     │ Controller                   │
                     └──────────────────────────────┘

数据模型：
kh_user ──< kh_user_role >── kh_role ──< kh_role_permission >── kh_permission
   │                                                                ▲
   └──────────────< kh_user_permission >─────────────────────────────┘

kh_team（parent_id 自引用树） ──< kh_team_member >── kh_user
```

三条权限来源，最终合并成 `AuthUser.permissions`：

```text
直接权限    kh_user_permission  → permission_code
角色权限    kh_user_role → kh_role_permission → permission_code
管理员增强  roles 含 ROLE_ADMIN → ADMIN_OPERATION_PERMISSIONS 全量追加
```

### 0.3 为什么权限不放 JWT

v8 的 JWT payload 只有 `sub / username / type`；每次请求由
`JwtStrategy.validate()` 调 `AuthService.buildAuthUser()` **重新查库**组装
`AuthUser`。本版继续沿用这条路径：

- 管理员改了某个角色的权限，用户**下一次请求**立即生效，不用重新登录；
- token 里不存权限，避免「权限已回收但旧 token 还能用」的窗口；
- 代价是每请求多两条 join 查询，当前规模完全可接受。

如果把 permissions 塞进 JWT，就必须等 access token 过期（默认 2h）才生效，
或者再引入 token 版本号 / 黑名单——那是 v9 之后才值得做的事。

### 0.4 三个工程原则

1. **权限码是字符串，不是 ID**：`document:review` / `system:team` 这类 code
   写进 `@RequirePermission()`；ID 只用于角色/用户绑定的存储层。
2. **先校验、后删除**：给角色/用户重绑权限时，先确认所有 permissionId 都存在
   且启用，再 `DELETE` 旧关联，避免半套数据。
3. **admin 是超级权限，不靠表**：`ADMIN_OPERATION_PERMISSIONS` 在代码里写死，
   即使权限表是空的、管理员被误删了角色绑定，也不会把自己锁在门外。

### 0.5 与参考实现的两处刻意差异

学习仓库跟随参考提交 `64dedb2 v9`，但修两个问题：

| 问题 | 参考实现 | 学习版 |
|------|----------|--------|
| `@Public()` 只对 JwtAuthGuard 生效，`RolesGuard` 仍会按类级 `@Roles(ADMIN)` 拦截 | `GET /teams/tree` 标了 `@Public()`，但匿名访问实际 403 | `RolesGuard` / `PermissionsGuard` 也识别 `IS_PUBLIC_KEY`，匿名访问团队树真正 200 |
| `permission_code` 全表 `UNIQUE`，软删除后编码永久占用 | 删除 `document:export` 后再建同名权限 → 数据库唯一冲突 500 | 改成「未删除唯一」的部分索引，与 `kh_user.username` 一致，编码可复用 |

除此之外的接口路径、字段、种子数据与参考实现保持一致，方便逐行对照。

## 1. 交付范围与目录

```text
src/
├── common/constants/
│   └── permissions.ts                    # 新增：admin 增强权限 + PermissionType
├── auth/
│   ├── auth-user.interface.ts            # 修改：+ permissions
│   ├── permissions.guard.ts              # 新增：权限码守卫
│   ├── roles.guard.ts                    # 修改：识别 @Public()
│   ├── auth.module.ts                    # 修改：注册第三个 APP_GUARD
│   └── decorators/
│       └── require-permission.decorator.ts # 新增
├── user/
│   ├── dto/permission.dto.ts             # 新增：4 个 DTO
│   ├── entities/
│   │   ├── permission.entity.ts          # 新增 kh_permission
│   │   ├── role-permission.entity.ts     # 新增 kh_role_permission
│   │   └── user-permission.entity.ts     # 新增 kh_user_permission
│   ├── permission.service.ts             # 新增
│   ├── permission.controller.ts          # 新增
│   ├── role.controller.ts                # 修改：角色权限查询/分配
│   ├── user.controller.ts                # 修改：用户权限查询/分配
│   ├── user.service.ts                   # 修改：AuthUser 带 permissions
│   └── user.module.ts                    # 修改：注册实体/服务/控制器
├── team/                                 # 新增模块
│   ├── entities/team.entity.ts
│   ├── entities/team-member.entity.ts
│   ├── dto/team.dto.ts
│   ├── team.service.ts
│   ├── team.controller.ts
│   └── team.module.ts
└── app.module.ts                         # 修改：实体 + TeamModule

init-scripts/postgresql/init.sql          # 修改：权限/团队建表 + 种子
docs/v9-rbac-team.md                      # 本文
```

## 2. T1 数据模型、常量、装饰器与守卫

### 2.1 `init.sql`：三张权限表

追加到 `init-scripts/postgresql/init.sql` 末尾：

```sql
-- ==================== 权限 RBAC ====================

CREATE TABLE IF NOT EXISTS kh_permission (
    id BIGINT PRIMARY KEY,                          -- 权限 ID（雪花）
    parent_id BIGINT NOT NULL DEFAULT 0,            -- 父权限 ID，0 为根
    permission_name VARCHAR(50) NOT NULL,           -- 权限名称
    permission_code VARCHAR(100) NOT NULL,          -- 权限编码（运行时校验）
    permission_type SMALLINT NOT NULL,              -- 1 菜单 2 按钮 3 接口
    menu_url VARCHAR(200),                          -- 菜单路径
    api_url VARCHAR(500),                           -- 接口 URL 模式
    method VARCHAR(10),                             -- HTTP 方法
    icon VARCHAR(50),                               -- 图标
    sort INT NOT NULL DEFAULT 0,
    status SMALLINT NOT NULL DEFAULT 1,             -- 0 禁用 1 启用
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    deleted BOOLEAN NOT NULL DEFAULT false
);

-- 未删除的权限编码唯一：软删除后编码可以复用（参考实现是全表 UNIQUE）
CREATE UNIQUE INDEX IF NOT EXISTS uk_kh_permission_code
    ON kh_permission(permission_code) WHERE deleted = false;

CREATE TABLE IF NOT EXISTS kh_role_permission (
    id BIGINT PRIMARY KEY,
    role_id BIGINT NOT NULL REFERENCES kh_role(id),
    permission_id BIGINT NOT NULL REFERENCES kh_permission(id),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS kh_user_permission (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES kh_user(id),
    permission_id BIGINT NOT NULL REFERENCES kh_permission(id),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, permission_id)
);
```

设计说明：

- `parent_id = 0` 表示根节点，树在应用层递归组装，不引入 closure table；
- `permission_type` 用 `1/2/3` 区分菜单、按钮、接口，前端可按类型渲染；
- `role_permission` / `user_permission` 都是「硬删除」的关联表，重绑时
  delete-then-insert 即可，不需要 `deleted` 列。

### 2.2 权限种子数据

```sql
INSERT INTO kh_permission (id, parent_id, permission_name, permission_code, permission_type, menu_url, icon, sort) VALUES
    (4000000000000000001, 0, '首页', 'dashboard', 1, '/dashboard', 'DashboardOutlined', 1),
    (4000000000000000002, 0, '文档中心', 'document', 1, '/documents', 'FileTextOutlined', 2),
    (4000000000000000003, 0, '搜索', 'search', 1, '/search', 'SearchOutlined', 3),
    (4000000000000000004, 0, '个人中心', 'profile', 1, '/profile', 'UserOutlined', 4),
    (4000000000000000005, 0, '系统管理', 'system', 1, '/admin', 'SettingOutlined', 5)
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_permission (id, parent_id, permission_name, permission_code, permission_type, sort) VALUES
    (4000000000000000011, 4000000000000000002, '文档列表', 'document:list', 2, 1),
    (4000000000000000012, 4000000000000000002, '创建文档', 'document:create', 2, 2),
    (4000000000000000013, 4000000000000000002, '编辑文档', 'document:edit', 2, 3),
    (4000000000000000014, 4000000000000000002, '删除文档', 'document:delete', 2, 4),
    (4000000000000000015, 4000000000000000002, '文档审核', 'document:review', 2, 5)
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_permission (id, parent_id, permission_name, permission_code, permission_type, menu_url, sort) VALUES
    (4000000000000000021, 4000000000000000005, '用户管理', 'system:user', 1, '/admin/users', 1),
    (4000000000000000022, 4000000000000000005, '角色管理', 'system:role', 1, '/admin/roles', 2),
    (4000000000000000023, 4000000000000000005, '权限管理', 'system:permission', 1, '/admin/permissions', 3),
    (4000000000000000024, 4000000000000000005, '团队管理', 'system:team', 1, '/admin/teams', 4)
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_permission (id, parent_id, permission_name, permission_code, permission_type, sort) VALUES
    (4000000000000000041, 4000000000000000023, '新增权限', 'system:permission:create', 2, 1),
    (4000000000000000042, 4000000000000000023, '编辑权限', 'system:permission:edit', 2, 2),
    (4000000000000000043, 4000000000000000023, '删除权限', 'system:permission:delete', 2, 3)
ON CONFLICT (id) DO NOTHING;
```

角色绑定：

```sql
INSERT INTO kh_role_permission (id, role_id, permission_id) VALUES
    (4100000000000000001, 2000000000000000002, 4000000000000000011),  -- 审核员 → 文档列表
    (4100000000000000002, 2000000000000000002, 4000000000000000015),  -- 审核员 → 文档审核
    (4100000000000000003, 2000000000000000003, 4000000000000000001),  -- 普通用户 → 首页
    (4100000000000000004, 2000000000000000003, 4000000000000000002),  -- 普通用户 → 文档中心
    (4100000000000000005, 2000000000000000003, 4000000000000000011),  -- 普通用户 → 文档列表
    (4100000000000000006, 2000000000000000003, 4000000000000000012),  -- 普通用户 → 创建文档
    (4100000000000000007, 2000000000000000003, 4000000000000000003),  -- 普通用户 → 搜索
    (4100000000000000008, 2000000000000000003, 4000000000000000004)   -- 普通用户 → 个人中心
ON CONFLICT (id) DO NOTHING;
```

预期：

| 角色 | 角色权限 | 合并后 `userInfo.permissions` |
|------|----------|-------------------------------|
| `ROLE_ADMIN` | 无角色绑定 | 18 个 `ADMIN_OPERATION_PERMISSIONS`（代码追加） |
| `ROLE_REVIEWER` | 2 | `document:list`, `document:review` |
| `ROLE_USER` | 6 | `dashboard`, `document`, `document:list`, `document:create`, `search`, `profile` |

> 管理员账号在种子里同时拥有 `ROLE_ADMIN` 和 `ROLE_REVIEWER`，但 admin 增强是
> 并集，最终仍是 18 个 code；审核员的两条权限已被包含在其中。

### 2.3 团队表

```sql
-- ==================== 团队 ====================

CREATE TABLE IF NOT EXISTS kh_team (
    id BIGINT PRIMARY KEY,                          -- 团队 ID（雪花）
    team_name VARCHAR(100) NOT NULL,                -- 团队名称
    team_code VARCHAR(50),                          -- 团队编码
    description VARCHAR(500),                       -- 描述
    leader_id BIGINT,                               -- 负责人 → kh_user.id
    parent_id BIGINT NOT NULL DEFAULT 0,            -- 父团队 ID，0 为根
    sort INT NOT NULL DEFAULT 0,                    -- 排序
    status SMALLINT NOT NULL DEFAULT 1,             -- 0 禁用 1 启用
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    deleted BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_kh_team_parent_id ON kh_team(parent_id);

CREATE TABLE IF NOT EXISTS kh_team_member (
    id BIGINT PRIMARY KEY,                          -- 关联 ID（雪花）
    team_id BIGINT NOT NULL REFERENCES kh_team(id),
    user_id BIGINT NOT NULL REFERENCES kh_user(id),
    member_role VARCHAR(20) NOT NULL DEFAULT 'member', -- leader / member
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    UNIQUE (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_kh_team_member_user_id ON kh_team_member(user_id);

INSERT INTO kh_team (id, team_name, team_code, description, leader_id, parent_id, sort) VALUES
    (8000000000000000001, '技术中心', 'TECH_CENTER', '研发与技术团队', 1000000000000000001, 0, 1),
    (8000000000000000002, '后端开发组', 'BACKEND_TEAM', '后端开发', 1000000000000000001, 8000000000000000001, 1)
ON CONFLICT (id) DO NOTHING;

INSERT INTO kh_team_member (id, team_id, user_id, member_role) VALUES
    (9000000000000000001, 8000000000000000001, 1000000000000000001, 'leader'),
    (9000000000000000002, 8000000000000000002, 1000000000000000001, 'leader'),
    (9000000000000000003, 8000000000000000002, 1000000000000000003, 'member')
ON CONFLICT (id) DO NOTHING;
```

`member_role` 现在只有 `leader / member` 两个约定值；负责人 `leader_id` 是
团队属性，成员表里的 `leader` 行是成员身份，两者独立（参考实现也如此）。

### 2.4 在已有数据卷上迁移

`docker compose` 的 Postgres 数据卷不会自动重跑 `init.sql`。v9 没有改老表，
只新增表，所以直接把整个 `init.sql` 重放即可（全部语句幂等）：

```bash
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  < init-scripts/postgresql/init.sql
```

验证：

```bash
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub -c "\dt" \
  | grep -E "kh_(permission|role_permission|user_permission|team|team_member)"
docker exec knowledge_hub_postgres psql -U user -d knowledge_hub \
  -c "SELECT count(*) FROM kh_permission;"
# 17
```

### 2.5 权限实体

`src/user/entities/permission.entity.ts`：

```ts
import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';

@Entity('kh_permission')
export class PermissionEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({
    name: 'parent_id',
    type: 'bigint',
    default: '0',
    transformer: bigintTransformer,
  })
  parentId: string;

  @Column({ name: 'permission_name', type: 'varchar', length: 50 })
  permissionName: string;

  @Column({ name: 'permission_code', type: 'varchar', length: 100 })
  permissionCode: string;

  /** 1 菜单 2 按钮 3 接口 */
  @Column({ name: 'permission_type', type: 'smallint' })
  permissionType: number;

  @Column({ name: 'menu_url', type: 'varchar', length: 200, nullable: true })
  menuUrl?: string | null;

  @Column({ name: 'api_url', type: 'varchar', length: 500, nullable: true })
  apiUrl?: string | null;

  @Column({ type: 'varchar', length: 10, nullable: true })
  method?: string | null;

  @Column({ type: 'varchar', length: 50, nullable: true })
  icon?: string | null;

  @Column({ type: 'int', default: 0 })
  sort: number;

  @Column({ type: 'smallint', default: 1 })
  status: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

`role-permission.entity.ts` / `user-permission.entity.ts` 结构相同（只有
`roleId` 或 `userId` 的差别）：

```ts
@Entity('kh_role_permission')
export class RolePermissionEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ name: 'role_id', type: 'bigint', transformer: bigintTransformer })
  roleId: string;

  @Column({
    name: 'permission_id',
    type: 'bigint',
    transformer: bigintTransformer,
  })
  permissionId: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
```

### 2.6 团队实体

`src/team/entities/team.entity.ts`：

```ts
@Entity('kh_team')
export class TeamEntity {
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  @Column({ name: 'team_name', type: 'varchar', length: 100 })
  teamName: string;

  @Column({ name: 'team_code', type: 'varchar', length: 50, nullable: true })
  teamCode?: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  description?: string | null;

  @Column({
    name: 'leader_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  leaderId?: string | null;

  @Column({
    name: 'parent_id',
    type: 'bigint',
    default: '0',
    transformer: bigintTransformer,
  })
  parentId: string;

  @Column({ type: 'int', default: 0 })
  sort: number;

  @Column({ type: 'smallint', default: 1 })
  status: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;

  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
```

`TeamMemberEntity`：`teamId` / `userId` / `memberRole`（默认 `'member'`）/
`createdAt`，表名 `kh_team_member`。

### 2.7 权限常量

`src/common/constants/permissions.ts`：

```ts
import { RoleCode } from './roles.js';

/** 管理员自动拥有的操作权限（不依赖 kh_permission 表） */
export const ADMIN_OPERATION_PERMISSIONS = [
  'document:list',
  'document:create',
  'document:edit',
  'document:delete',
  'document:review',
  'document:category',
  'document:category:query',
  'document:tag',
  'document:version',
  'system:user',
  'system:role',
  'system:permission',
  'system:permission:create',
  'system:permission:edit',
  'system:permission:delete',
  'system:team',
  'system:statistics',
  'system:settings',
] as const;

export const ADMIN_ROLES = [RoleCode.ADMIN] as const;

/** 1 菜单 2 按钮 3 接口 */
export enum PermissionType {
  Menu = 1,
  Button = 2,
  Api = 3,
}
```

注意：`document:category`、`document:tag`、`document:version`、
`system:statistics`、`system:settings` 在 v9 的种子表里**还没有对应行**，
但管理员增强会先给出这些 code。前端拿到未知 code 时忽略即可；v10/v11 补
菜单表时再落库。

### 2.8 `@RequirePermission()` 装饰器

`src/auth/decorators/require-permission.decorator.ts`：

```ts
import { SetMetadata } from '@nestjs/common';

export const PERMISSIONS_KEY = 'permissions';

/** 要求用户拥有指定权限码之一（需配合 PermissionsGuard；ROLE_ADMIN 自动放行） */
export const RequirePermission = (...permissions: string[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);
```

与 `@Roles()` 一样，`getAllAndOverride([handler, class])` 的语义是：
**方法上的声明覆盖类上的声明**。本版没有类级 `@RequirePermission`，全部写在
方法上。

### 2.9 `PermissionsGuard`

`src/auth/permissions.guard.ts`：

```ts
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthUser } from './auth-user.interface.js';
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';
import { PERMISSIONS_KEY } from './decorators/require-permission.decorator.js';
import { RoleCode } from '../common/constants/roles.js';

/**
 * 权限码守卫（在 JwtAuthGuard、RolesGuard 之后执行）
 *
 * - @Public() → 放行
 * - 未标 @RequirePermission → 放行
 * - ROLE_ADMIN → 放行
 * - 否则 request.user.permissions 须命中其一
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const required = this.reflector.getAllAndOverride<string[]>(
      PERMISSIONS_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!required?.length) {
      return true;
    }

    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const user = request.user;
    if (!user) {
      throw new ForbiddenException('权限不足');
    }

    if (user.roles.includes(RoleCode.ADMIN)) {
      return true;
    }

    const owned = new Set(user.permissions ?? []);
    if (!required.some((p) => owned.has(p))) {
      throw new ForbiddenException('权限不足');
    }
    return true;
  }
}
```

语义采用 **OR**：`@RequirePermission('a','b')` 只要命中一个即可。如果以后要
「同时拥有」，把 `some` 改成 `every`，或者拆成两个装饰器——不要在业务代码里
隐式约定。

### 2.10 `RolesGuard` 识别 `@Public()`

参考实现里 `@Public()` 只被 `JwtAuthGuard` 读取，`RolesGuard` 仍会按类级
`@Roles(ADMIN)` 拦匿名请求，导致 `GET /teams/tree` 的「公开」承诺失效。
学习版在 `canActivate` 最前面补：

```ts
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';

// canActivate 内：
const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
  context.getHandler(),
  context.getClass(),
]);
if (isPublic) {
  return true;
}
```

三个守卫对 `@Public()` 的读取顺序一致：`JwtAuthGuard → RolesGuard →
PermissionsGuard`，任何一个先看到 public 都直接放行。

### 2.11 `AuthUser` 增加 `permissions`

```ts
export interface AuthUser {
  userId: string;
  username: string;
  realName?: string | null;
  email?: string | null;
  avatar?: string | null;
  roles: string[];
  permissions: string[];
}
```

### 2.12 `AuthModule` 注册第三个守卫

```ts
import { PermissionsGuard } from './permissions.guard.js';

providers: [
  AuthService,
  ...
  JwtStrategy,
  // 注册顺序即执行顺序：先验身份，再校验角色，最后校验权限码。
  { provide: APP_GUARD, useClass: JwtAuthGuard },
  { provide: APP_GUARD, useClass: RolesGuard },
  { provide: APP_GUARD, useClass: PermissionsGuard },
],
```

NestJS 的多个 `APP_GUARD` 按 provider 注册顺序执行，不要指望依赖注入顺序。

### 2.13 `AppModule` 注册实体与 TeamModule

```ts
import { PermissionEntity } from './user/entities/permission.entity.js';
import { RolePermissionEntity } from './user/entities/role-permission.entity.js';
import { UserPermissionEntity } from './user/entities/user-permission.entity.js';
import { TeamEntity } from './team/entities/team.entity.js';
import { TeamMemberEntity } from './team/entities/team-member.entity.js';
import { TeamModule } from './team/team.module.js';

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
],
imports: [
  ...
  AuthModule,
  TeamModule,
],
```

`UserModule` 的 `forFeature` 是「仓储注册」，`AppModule` 的 `entities` 是
「连接元数据」；没有 `autoLoadEntities` 时两者都要写。

### 2.14 完成标准

- `pnpm build` 通过；
- 应用启动无实体/守卫注入错误；
- 三张权限表与两张团队表存在，`kh_permission` 17 行；
- v7/v8 的登录、401/403 矩阵不变（admin 仍能访问，普通用户仍 403）。

## 3. T2 权限管理接口

### 3.1 DTO

`src/user/dto/permission.dto.ts`：

```ts
import { Type } from 'class-transformer';
import {
  IsArray,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

export class CreatePermissionDto {
  @IsString()
  permissionName: string;

  @IsString()
  permissionCode: string;

  @Type(() => Number)
  @IsInt()
  permissionType: number;

  @IsOptional()
  @IsString()
  parentId?: string;

  @IsOptional()
  @IsString()
  menuUrl?: string;

  @IsOptional()
  @IsString()
  apiUrl?: string;

  @IsOptional()
  @IsString()
  method?: string;

  @IsOptional()
  @IsString()
  icon?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  sort?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  status?: number;
}

export class UpdatePermissionDto {
  // 与 CreatePermissionDto 相同的字段，全部 @IsOptional()
}

export class QueryPermissionDto {
  @IsOptional()
  @IsString()
  keyword?: string;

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

export class AssignPermissionIdsDto {
  @IsArray()
  @IsString({ each: true })
  permissionIds: string[];
}
```

`AssignPermissionIdsDto` 允许空数组：`PUT` 传 `{"permissionIds":[]}` 表示
清空该角色/用户的全部权限。不要加 `@ArrayNotEmpty()`，否则「取消所有权限」
就无法表达。

### 3.2 PermissionService

```ts
@Injectable()
export class PermissionService {
  constructor(
    @InjectRepository(PermissionEntity)
    private readonly permRepo: Repository<PermissionEntity>,
    @InjectRepository(RolePermissionEntity)
    private readonly rolePermRepo: Repository<RolePermissionEntity>,
    @InjectRepository(UserPermissionEntity)
    private readonly userPermRepo: Repository<UserPermissionEntity>,
    @InjectRepository(UserRoleEntity)
    private readonly userRoleRepo: Repository<UserRoleEntity>,
    @InjectRepository(RoleEntity)
    private readonly roleRepo: Repository<RoleEntity>,
  ) {}
```

**查询**

```ts
async listAll() {
  return this.permRepo.find({
    where: { deleted: false, status: 1 },
    order: { sort: 'ASC', createdAt: 'ASC' },
  });
}

async getById(id: string) {
  const perm = await this.permRepo.findOne({ where: { id, deleted: false } });
  if (!perm) throw new NotFoundException('权限不存在');
  return perm;
}

async getChildren(parentId: string) {
  return this.permRepo.find({
    where: { parentId, deleted: false, status: 1 },
    order: { sort: 'ASC' },
  });
}
```

**创建**

```ts
async create(dto: CreatePermissionDto) {
  const exists = await this.permRepo.findOne({
    where: { permissionCode: dto.permissionCode, deleted: false },
  });
  if (exists) throw new ConflictException('权限编码已存在');
  return this.permRepo.save(
    this.permRepo.create({
      id: nextSnowflakeId(),
      parentId: dto.parentId ?? '0',
      permissionName: dto.permissionName,
      permissionCode: dto.permissionCode,
      permissionType: dto.permissionType,
      menuUrl: dto.menuUrl ?? null,
      apiUrl: dto.apiUrl ?? null,
      method: dto.method ?? null,
      icon: dto.icon ?? null,
      sort: dto.sort ?? 0,
      status: dto.status ?? 1,
    }),
  );
}
```

**更新**（编码冲突、父权限不能是自己）：

```ts
if (dto.permissionCode && dto.permissionCode !== perm.permissionCode) {
  const exists = await this.permRepo.findOne({
    where: { permissionCode: dto.permissionCode, deleted: false },
  });
  if (exists) throw new ConflictException('权限编码已存在');
  perm.permissionCode = dto.permissionCode;
}
if (dto.parentId !== undefined) {
  if (dto.parentId === id) throw new BadRequestException('父权限不能是自己');
  perm.parentId = dto.parentId;
}
```

**删除**（三层保护）：

```ts
async delete(id: string) {
  const perm = await this.getById(id);

  const childCount = await this.permRepo.count({
    where: { parentId: id, deleted: false },
  });
  if (childCount > 0) throw new BadRequestException('存在子权限，无法删除');

  const roleBound = await this.rolePermRepo.count({ where: { permissionId: id } });
  const userBound = await this.userPermRepo.count({ where: { permissionId: id } });
  if (roleBound > 0 || userBound > 0) {
    throw new BadRequestException('权限仍有关联角色或用户，无法删除');
  }

  perm.deleted = true;
  await this.permRepo.save(perm);
}
```

软删除只置 `deleted=true`；因为唯一索引是部分索引，同 code 可以重新创建。
`parent_id` 指向已软删除的权限时，树中不会出现该节点，子节点会成为孤儿——
所以「有子权限禁止删除」是必须的。

**分页**

```ts
async page(query: QueryPermissionDto) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const qb = this.permRepo.createQueryBuilder('p').where('p.deleted = false');
  if (query.keyword?.trim()) {
    qb.andWhere('(p.permission_name ILIKE :kw OR p.permission_code ILIKE :kw)', {
      kw: `%${query.keyword.trim()}%`,
    });
  }
  qb.orderBy('p.sort', 'ASC')
    .addOrderBy('p.created_at', 'ASC')
    .skip((page - 1) * pageSize)
    .take(pageSize);
  const [items, total] = await qb.getManyAndCount();
  return { items, total, page, pageSize };
}
```

**树**

```ts
async getTree() {
  const perms = await this.permRepo.find({
    where: { deleted: false, status: 1 },
    order: { sort: 'ASC', createdAt: 'ASC' },
  });
  const build = (parentId: string): unknown[] =>
    perms
      .filter((p) => p.parentId === parentId)
      .map((p) => ({ ...p, children: build(p.id) }));
  return build('0');
}
```

一次查全表、内存递归，避免 N+1；权限表规模有限，这个复杂度可以接受。

### 3.3 角色/用户权限绑定

```ts
async getRolePermissionIds(roleId: string): Promise<string[]> {
  await this.ensureRoleExists(roleId);
  const rows = await this.rolePermRepo.find({ where: { roleId } });
  return rows.map((r) => r.permissionId);
}

async assignRolePermissions(roleId: string, dto: AssignPermissionIdsDto) {
  await this.ensureRoleExists(roleId);
  await this.validatePermissionIds(dto.permissionIds);
  await this.rolePermRepo.delete({ roleId });
  for (const permissionId of dto.permissionIds) {
    await this.rolePermRepo.save(
      this.rolePermRepo.create({
        id: nextSnowflakeId(),
        roleId,
        permissionId,
      }),
    );
  }
  return dto.permissionIds;
}
```

**顺序很关键**：`ensureRoleExists` → `validatePermissionIds` → `delete` →
`insert`。如果先删后校验，传了一个不存在的权限 ID 就会把角色原有权限清空，
接口还返回 404，留下「越改越少」的数据。

用户的直接权限同理：

```ts
async getUserDirectPermissionIds(userId: string): Promise<string[]> {
  const rows = await this.userPermRepo.find({ where: { userId } });
  return rows.map((r) => r.permissionId);
}

async assignUserPermissions(userId: string, dto: AssignPermissionIdsDto) {
  await this.validatePermissionIds(dto.permissionIds);
  await this.userPermRepo.delete({ userId });
  for (const permissionId of dto.permissionIds) {
    await this.userPermRepo.save(
      this.userPermRepo.create({
        id: nextSnowflakeId(),
        userId,
        permissionId,
      }),
    );
  }
  return dto.permissionIds;
}
```

`PermissionService` 不校验用户是否存在；用户存在性由调用方
（`UserController` 的 `findByIdOrThrow`）保证，保持服务职责单一。

校验工具：

```ts
private async ensureRoleExists(roleId: string) {
  const role = await this.roleRepo.findOne({ where: { id: roleId } });
  if (!role) throw new NotFoundException('角色不存在');
}

private async validatePermissionIds(ids: string[]) {
  if (!ids.length) return;
  // 入参已在 assign* 里先做 new Set 去重；这里再防一层
  const uniqueIds = [...new Set(ids)];
  const found = await this.permRepo.find({
    where: { id: In(uniqueIds), deleted: false, status: 1 },
  });
  if (found.length !== uniqueIds.length) {
    throw new NotFoundException('部分权限不存在或已禁用');
  }
}
```

`assignRolePermissions` / `assignUserPermissions` 进入校验前都会先
`const permissionIds = [...new Set(dto.permissionIds)]`，因此重复 ID 不会被
误判为缺失，也只会插入一条，不会撞 `kh_role_permission` / `kh_user_permission`
的唯一约束。

### 3.4 合并权限码（本版核心）

```ts
async getUserPermissionCodes(userId: string): Promise<string[]> {
  // 1) 直接权限
  const direct = await this.userPermRepo
    .createQueryBuilder('up')
    .innerJoin(PermissionEntity, 'p', 'p.id = up.permission_id')
    .where('up.user_id = :userId', { userId })
    .andWhere('p.status = 1')
    .andWhere('p.deleted = false')
    .select('p.permission_code', 'code')
    .getRawMany<{ code: string }>();

  // 2) 角色权限
  const viaRole = await this.userRoleRepo
    .createQueryBuilder('ur')
    .innerJoin(RolePermissionEntity, 'rp', 'rp.role_id = ur.role_id')
    .innerJoin(PermissionEntity, 'p', 'p.id = rp.permission_id')
    .where('ur.user_id = :userId', { userId })
    .andWhere('p.status = 1')
    .andWhere('p.deleted = false')
    .select('DISTINCT p.permission_code', 'code')
    .getRawMany<{ code: string }>();

  // 3) 并集
  const set = new Set<string>([
    ...direct.map((r) => r.code),
    ...viaRole.map((r) => r.code),
  ]);

  // 4) 管理员增强：这里必须再查一次角色，不能用调用方传进来的 roles
  const roleCodes = await this.userRoleRepo
    .createQueryBuilder('ur')
    .innerJoin(RoleEntity, 'r', 'r.id = ur.role_id')
    .where('ur.user_id = :userId', { userId })
    .andWhere('r.status = 1')
    .select('r.role_code', 'roleCode')
    .getRawMany<{ roleCode: string }>();

  const isAdmin = roleCodes.some((r) =>
    (ADMIN_ROLES as readonly string[]).includes(r.roleCode),
  );
  if (isAdmin) {
    for (const code of ADMIN_OPERATION_PERMISSIONS) set.add(code);
  }

  return [...set];
}
```

为什么要再查角色：`getUserPermissionCodes(userId)` 是「给定用户算最终权限」的
纯函数式入口，不能依赖调用方先查过角色。`UserService` 本来就查了一次角色，
多这一次查询换来的是服务自洽，值得。

### 3.5 PermissionController

```ts
@Controller('permissions')
@Roles(RoleCode.ADMIN)
export class PermissionController {
  constructor(private readonly permissionService: PermissionService) {}

  @Get('list')
  @RequirePermission('system:permission')
  list() { return this.permissionService.listAll(); }

  @Get('tree')
  @RequirePermission('system:permission')
  tree() { return this.permissionService.getTree(); }

  @Get('page')
  @RequirePermission('system:permission')
  page(@Query() query: QueryPermissionDto) {
    return this.permissionService.page(query);
  }

  @Get(':id/children')
  @RequirePermission('system:permission')
  children(@Param('id') id: string) {
    return this.permissionService.getChildren(id);
  }

  @Get(':id')
  @RequirePermission('system:permission')
  getById(@Param('id') id: string) {
    return this.permissionService.getById(id);
  }

  @Post()
  @RequirePermission('system:permission:create')
  create(@Body() dto: CreatePermissionDto) {
    return this.permissionService.create(dto);
  }

  @Put(':id')
  @RequirePermission('system:permission:edit')
  update(@Param('id') id: string, @Body() dto: UpdatePermissionDto) {
    return this.permissionService.update(id, dto);
  }

  @Delete(':id')
  @RequirePermission('system:permission:delete')
  delete(@Param('id') id: string) {
    await this.permissionService.delete(id);
    return { message: '删除成功' };
  }
}
```

路由顺序：`list` / `tree` / `page` 必须写在 `:id` 之前，否则 `tree` 会被
当作 ID。Nest 的路由按声明顺序匹配，这一点和 v8 的 `/users/me` 相同。

### 3.6 UserModule 注册

```ts
TypeOrmModule.forFeature([
  UserEntity,
  RoleEntity,
  UserRoleEntity,
  PermissionEntity,
  RolePermissionEntity,
  UserPermissionEntity,
  DocumentEntity,
]),
controllers: [UserController, RoleController, PermissionController],
providers: [UserService, RoleService, PermissionService],
exports: [UserService, RoleService, PermissionService],
```

`PermissionService` 导出给 `UserService` 注入，`TeamModule` 不需要它。

### 3.7 完成标准

- `GET /permissions/tree` 返回 5 个根、`document` 下 5 个按钮、`system` 下 4 个菜单；
- 创建/更新/删除权限的 409 / 400 / 404 分支符合预期；
- 权限分页 `keyword=document` 命中 code/name；
- `pnpm build` 通过。

## 4. T3 角色/用户授权接口与登录态

### 4.1 角色权限接口

`src/user/role.controller.ts` 构造器增加 `PermissionService`，尾部追加：

```ts
@Get(':id/permissions')
@RequirePermission('system:role')
async getRolePermissions(@Param('id') id: string) {
  const permissionIds = await this.permissionService.getRolePermissionIds(id);
  return { roleId: id, permissionIds };
}

@Put(':id/permissions')
@RequirePermission('system:role')
async assignRolePermissions(
  @Param('id') id: string,
  @Body() dto: AssignPermissionIdsDto,
) {
  const permissionIds = await this.permissionService.assignRolePermissions(id, dto);
  return { roleId: id, permissionIds };
}
```

类级 `@Roles(ADMIN)` 已覆盖整个控制器，所以非 admin 会在 RolesGuard 就被拦；
`system:role` 是对管理员内部再做一层细分（例如以后有「只能看不能改」的管理员）。

### 4.2 用户权限接口

`src/user/user.controller.ts` 构造器增加 `PermissionService`：

```ts
@Get(':id/permissions')
@Roles(RoleCode.ADMIN)
@RequirePermission('system:user')
async getUserPermissions(@Param('id') id: string) {
  await this.userService.findByIdOrThrow(id);
  const permissionCodes =
    await this.permissionService.getUserPermissionCodes(id);
  const permissionIds =
    await this.permissionService.getUserDirectPermissionIds(id);
  return { userId: id, permissionCodes, directPermissionIds: permissionIds };
}

@Put(':id/permissions')
@Roles(RoleCode.ADMIN)
@RequirePermission('system:user')
async assignUserPermissions(
  @Param('id') id: string,
  @Body() dto: AssignPermissionIdsDto,
) {
  await this.userService.findByIdOrThrow(id);
  const permissionIds = await this.permissionService.assignUserPermissions(id, dto);
  return { userId: id, permissionIds };
}
```

返回里刻意区分：

- `permissionCodes`：**最终生效**权限（直接 + 角色 + admin 增强），给前端菜单用；
- `directPermissionIds`：用户在 `kh_user_permission` 里的直接绑定，给管理页回显用。

如果只返回 codes，「角色给的」和「单独给的」分不清，管理页无法正确回显复选框。

### 4.3 `UserService` 注入 PermissionService

```ts
constructor(
  @InjectRepository(UserEntity) private readonly userRepo: Repository<UserEntity>,
  @InjectRepository(RoleEntity) private readonly roleRepo: Repository<RoleEntity>,
  @InjectRepository(UserRoleEntity) private readonly userRoleRepo: Repository<UserRoleEntity>,
  @InjectRepository(DocumentEntity) private readonly documentRepo: Repository<DocumentEntity>,
  private readonly permissionService: PermissionService,
) {}
```

依赖方向：`UserService → PermissionService`，`PermissionService` 只依赖仓储，
不反向依赖 `UserService`，因此**没有循环依赖**。不要把 `PermissionService`
的 `getUserPermissionCodes` 挪进 `UserService`，否则两边会互相注入。

### 4.4 `toAuthUser` 与两条鉴权路径

```ts
toAuthUser(user: UserEntity, roles: string[], permissions: string[]): AuthUser {
  return {
    userId: user.id,
    username: user.username,
    realName: user.realName,
    email: user.email,
    avatar: user.avatar,
    roles,
    permissions,
  };
}
```

两条路径都要补权限，漏一条就会出现「登录时有权限、刷新后没有」或反过来：

```ts
// buildAuthUser（JwtStrategy 每请求调用）
const roles = await this.getRoleCodes(userId);
const permissions = await this.permissionService.getUserPermissionCodes(userId);
return this.toAuthUser(user, roles, permissions);

// validateCredentials（登录）
const roles = await this.getRoleCodes(user.id);
const permissions = await this.permissionService.getUserPermissionCodes(user.id);
return this.toAuthUser(user, roles, permissions);
```

登录返回的 `userInfo`、`/auth/me`、以及每个请求的 `request.user` 因此都带
`permissions`。

### 4.5 生效时机

```text
PUT /roles/:id/permissions
        │
        ▼
kh_role_permission 更新
        │
        ▼
用户下一次任意请求
        │
        ▼
JwtStrategy.validate → buildAuthUser → getUserPermissionCodes
        │
        ▼
request.user.permissions 已是新集合
```

不需要重新登录。这也是「权限不塞 JWT」的直接收益。

### 4.6 完成标准

- `GET /roles/:id/permissions` 返回种子绑定；
- `PUT /roles/:id/permissions` 全量替换，非法 ID → 404 且旧绑定不变；
- `GET /users/:id/permissions` 同时返回 codes 与 direct IDs；
- `POST /auth/login` 的 `userInfo.permissions` 正确；
- `GET /auth/me` 的 permissions 与登录一致。

## 5. T4 团队模块

### 5.1 DTO

`src/team/dto/team.dto.ts`：`CreateTeamDto` / `UpdateTeamDto` /
`QueryTeamDto`。字段与权限 DTO 同一套风格：

```ts
export class CreateTeamDto {
  @IsString()
  teamName: string;

  @IsOptional() @IsString() teamCode?: string;
  @IsOptional() @IsString() description?: string;
  @IsOptional() @IsString() leaderId?: string;
  @IsOptional() @IsString() parentId?: string;

  @IsOptional() @Type(() => Number) @IsInt() sort?: number;
  @IsOptional() @Type(() => Number) @IsInt() status?: number;
}
```

`QueryTeamDto`：`keyword?` / `status?` / `page=1` / `pageSize=20(max 100)`。

### 5.2 TeamService

**创建**

```ts
async create(dto: CreateTeamDto) {
  return this.teamRepo.save(
    this.teamRepo.create({
      id: nextSnowflakeId(),
      teamName: dto.teamName,
      teamCode: dto.teamCode ?? null,
      description: dto.description ?? null,
      leaderId: dto.leaderId ?? null,
      parentId: dto.parentId ?? '0',
      sort: dto.sort ?? 0,
      status: dto.status ?? 1,
    }),
  );
}
```

**更新**（父团队不能是自己）：

```ts
if (dto.parentId !== undefined) {
  if (dto.parentId === id) throw new BadRequestException('父团队不能是自己');
  team.parentId = dto.parentId;
}
```

**删除**（有子团队禁止）：

```ts
async delete(id: string) {
  const team = await this.findByIdOrThrow(id);
  const childCount = await this.teamRepo.count({
    where: { parentId: id, deleted: false },
  });
  if (childCount > 0) throw new BadRequestException('存在子团队，无法删除');

  team.deleted = true;
  await this.teamRepo.save(team);
  await this.memberRepo.delete({ teamId: id });
}
```

软删除团队后硬删除成员行：团队不会再出现在列表/树里，成员关系也没有保留
意义；`kh_document.team_id` 是历史归属，不跟着删。

**详情 / 分页**：`getDetail` 在实体上补 `memberCount`；`page` 按
`keyword(team_name/team_code ILIKE)` 与 `status` 过滤。

**树**：

```ts
async getTree(rootOnly = false) {
  const teams = await this.teamRepo.find({
    where: { deleted: false, status: 1 },
    order: { sort: 'ASC', createdAt: 'ASC' },
  });
  const build = (parentId: string): unknown[] =>
    teams
      .filter((t) => t.parentId === parentId)
      .map((t) => ({ ...t, children: rootOnly ? [] : build(t.id) }));

  return build('0');
}
```

`rootOnly=true` 只返回根节点（children 恒为空），给「上级团队选择器」这种
只需要一级的场景用；`rootOnly=false` 递归整棵树。

**成员**：

```ts
async addMembers(teamId: string, userIds: string[]) {
  await this.findByIdOrThrow(teamId);
  const users = await this.userRepo.find({
    where: { id: In(userIds), deleted: false },
  });
  if (users.length !== userIds.length) {
    throw new NotFoundException('部分用户不存在');
  }
  for (const userId of userIds) {
    const exists = await this.memberRepo.findOne({ where: { teamId, userId } });
    if (exists) continue;                       // 幂等：重复添加不报错
    await this.memberRepo.save(
      this.memberRepo.create({
        id: nextSnowflakeId(),
        teamId,
        userId,
        memberRole: 'member',
      }),
    );
  }
  return true;
}

async removeMembers(teamId: string, userIds: string[]) {
  await this.findByIdOrThrow(teamId);
  await this.memberRepo.delete({ teamId, userId: In(userIds) });
  return true;
}
```

添加成员不校验 `users.length !== userIds.length` 在**有重复 ID**时会误判；
团队侧本版约定调用方不传重复（权限绑定接口已做 `new Set` 去重，两者暂不一致）。

**成员列表**：

```ts
return this.memberRepo
  .createQueryBuilder('m')
  .innerJoin(UserEntity, 'u', 'u.id = m.user_id')
  .where('m.team_id = :teamId', { teamId })
  .andWhere('u.deleted = false')
  .select([
    'm.user_id AS "userId"',
    'm.member_role AS "memberRole"',
    'u.username AS username',
    'u.real_name AS "realName"',
  ])
  .getRawMany();
```

`getRawMany` 的列别名必须加双引号，保证返回 camelCase；Postgres 默认会把
未加引号的别名折叠成小写。

### 5.3 TeamController

```ts
@Controller('teams')
@Roles(RoleCode.ADMIN)
export class TeamController {
  @Post()
  @RequirePermission('system:team')
  create(@Body() dto: CreateTeamDto) { ... }

  @Put(':id')
  @RequirePermission('system:team')
  update(...) { ... }

  @Delete(':id')
  @RequirePermission('system:team')
  delete(...) { ... }

  @Get('page')
  @RequirePermission('system:team')
  page(...) { ... }

  @Public()
  @Get('tree')
  getTree(@Query('rootOnly') rootOnly?: string) {
    return this.teamService.getTree(rootOnly === 'true');
  }

  @Get(':id')
  @RequirePermission('system:team')
  getDetail(...) { ... }

  @Post(':id/members')
  @RequirePermission('system:team')
  addMembers(@Param('id') id: string, @Body() userIds: string[]) {
    return this.teamService.addMembers(id, userIds);
  }

  @Delete(':id/members')
  @RequirePermission('system:team')
  removeMembers(@Param('id') id: string, @Body() userIds: string[]) {
    return this.teamService.removeMembers(id, userIds);
  }

  @Get(':id/members')
  @RequirePermission('system:team')
  listMembers(...) { ... }
}
```

两个细节：

1. `GET tree` 必须在 `GET :id` 之前声明；
2. 成员接口的 body 是**裸数组** `["userId1","userId2"]`，没有包成对象。
   这是参考实现的契约，E2E / 前端按此调用。裸数组没有 DTO 校验，是已知限制
   （见 §11）。

`@Public()` 与类级 `@Roles(ADMIN)` 的冲突由 §2.10 的 RolesGuard 修复解决：
匿名 `GET /teams/tree` → 200，其余团队接口仍需 admin。

### 5.4 TeamModule

```ts
@Module({
  imports: [
    TypeOrmModule.forFeature([TeamEntity, TeamMemberEntity, UserEntity]),
  ],
  controllers: [TeamController],
  providers: [TeamService],
  exports: [TeamService],
})
export class TeamModule {}
```

`UserEntity` 只用于成员列表 join 和存在性校验，不给 `UserModule` 增加依赖。

### 5.5 完成标准

- 团队分页返回种子 2 条；
- 树返回「技术中心 → 后端开发组」，`rootOnly=true` 只返回技术中心；
- 创建/更新/详情/删除符合预期，父团队自引用 400，有子团队删除 400；
- 添加成员幂等，成员列表带 username/realName；
- 匿名团队树 200（修复后）。

## 6. T5 单元测试

新增/修改：

| 文件 | 关键用例 |
|------|----------|
| `permissions.guard.spec.ts` | 无 `@RequirePermission` → true；admin → true；权限码命中 → true；未命中 → 403；无 user → 403；`@Public` → true |
| `roles.guard.spec.ts` | 原有三条；新增 `@Public` → true（reflector mock 需按 key 返回） |
| `permission.service.spec.ts` | 重复 code 409；父权限自己 400；有子权限删除 400；有角色/用户绑定删除 400；软删后再建同 code 允许；`validatePermissionIds` 缺 ID 404；`getUserPermissionCodes` 直接∪角色∪admin；`assignRolePermissions` / `assignUserPermissions` 先校验后删且重复 ID 去重 |
| `team.service.spec.ts` | 父团队自己 400；有子团队删除 400；软删除团队并清成员；`addMembers` 缺用户 404 / 重复成员跳过；`removeMembers` delete 条件；`listMembers` join 条件；`getTree` rootOnly |
| `user.service.spec.ts` | `toAuthUser` 带 permissions；`buildAuthUser` / `validateCredentials` 调用 `getUserPermissionCodes` 并合并；五点构造器 |
| `auth.service.spec.ts` | `makeAuthUser` 补 `permissions: []`（类型必填） |

`roles.guard.spec.ts` 的 mock 要改成**按 key 返回**，否则 `IS_PUBLIC_KEY` 会拿到
`requiredRoles`，把所有用例都当成 public：

```ts
const reflector = {
  getAllAndOverride: vi.fn((key: string) =>
    key === IS_PUBLIC_KEY ? false : requiredRoles,
  ),
};
```

`PermissionService` 的仓储全部 mock；`getUserPermissionCodes` 的三个
`createQueryBuilder().getRawMany()` 用队列返回值：

```ts
const directQb = { ... };
const roleQb = { ... };
const roleCodeQb = { ... };
userPermRepo.createQueryBuilder.mockReturnValueOnce(directQb);
userRoleRepo.createQueryBuilder
  .mockReturnValueOnce(roleQb)
  .mockReturnValueOnce(roleCodeQb);
```

`user.service.spec.ts` 的构造器增加第 5 个参数：

```ts
const permissionService = {
  getUserPermissionCodes: vi.fn().mockResolvedValue([]),
};
new UserService(
  userRepo as unknown as Repository<UserEntity>,
  roleRepo as unknown as Repository<RoleEntity>,
  userRoleRepo as unknown as Repository<UserRoleEntity>,
  documentRepo as unknown as Repository<DocumentEntity>,
  permissionService as unknown as PermissionService,
);
```

## 7. T6 静态检查

```bash
pnpm build
pnpm lint
pnpm test
```

预期：

- build 通过（注意所有相对导入带 `.js`）；
- lint 不新增告警（v8 基线剩 5 条 `document.service` 既有告警）；
- 单测全绿：v8 基线 150 条 + v9 新增。

## 8. T7 端到端验收

### 8.1 环境

```bash
docker compose up -d postgres
docker exec -i knowledge_hub_postgres psql -U user -d knowledge_hub \
  < init-scripts/postgresql/init.sql

PORT=3100 pnpm start
```

登录拿三个 token：

```bash
BASE=http://localhost:3100
ADMIN_TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"123456"}' | jq -r .accessToken)
REVIEWER_TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"reviewer","password":"123456"}' | jq -r .accessToken)
USER_TOKEN=$(curl -s -X POST "$BASE/auth/login" -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq -r .accessToken)
```

### 8.2 登录态权限矩阵

| 账号 | `userInfo.permissions` 数量 | 应包含 |
|------|----------------------------|--------|
| admin | 18 | `document:review`, `system:permission:delete`, `system:team` |
| reviewer | 2 | `document:list`, `document:review` |
| user | 6 | `dashboard`, `document`, `document:list`, `document:create`, `search`, `profile` |

用例：

1. `POST /auth/login` 三个账号，逐一核对上述集合；
2. `GET /auth/me`（各自 token）返回同样的 permissions；
3. admin 的 permissions 不依赖 `kh_role_permission`：把 admin 的角色绑定清空后
   再登录，仍应有 18 条（`ADMIN_OPERATION_PERMISSIONS` 增强）。

> 不要真的清空 admin 的角色，恢复麻烦；可以只在单测里覆盖这条。

### 8.3 权限 CRUD / 树 / 分页

1. `GET /permissions/tree` → 5 个根；`document` 根下 5 个按钮；
   `system` 根下 `system:user/role/permission/team`，其中 `permission` 下 3 个按钮；
2. `GET /permissions/list` → 17 条（只含 status=1）；
3. `GET /permissions/page?keyword=document` → 命中 6 条（`document` + 5 个按钮）；
4. `POST /permissions`（`document:export`，parent=document，type=2）→ 201；
5. 重复 POST 同 code → 409 `权限编码已存在`；
6. `PUT /permissions/:id` 改 name / sort / status → 200；
7. `PUT /permissions/:id` 把 `parentId` 设成自己 → 400 `父权限不能是自己`；
8. `DELETE /permissions/:id`（新建的 document:export）→ 200；
9. 再 POST 同 code `document:export` → 201（软删除后编码可复用，学习版差异）；
10. `DELETE /permissions/4000000000000000002`（document 根）→ 400
    `存在子权限，无法删除`；
11. `GET /permissions/:id` 不存在 → 404 `权限不存在`；
12. `GET /permissions/:id/children` 返回直接子节点。

### 8.4 角色绑权限

1. `GET /roles/2000000000000000002/permissions` → `[document:list, document:review]` 的两个 ID；
2. `PUT /roles/.../permissions` 传 `{"permissionIds":[...]}` → 返回同一组；
   再 GET 校验；
3. 传不存在的 permissionId → 404 `部分权限不存在或已禁用`，且**旧绑定仍在**
   （先校验后删除）；
4. 传空数组 → 清空；reviewer 重新登录后 permissions 变成 `[]`；
5. 恢复 reviewer 的两条种子绑定；
6. 权限变更**不需要重新登录**：用旧 reviewer token 连续请求
   `GET /auth/me`，第一次改完后再请求就能看到新集合（JwtStrategy 每请求重查）。

### 8.5 用户直接绑权限

1. `GET /users/1000000000000000003/permissions` → `permissionCodes` 6 条，
   `directPermissionIds` 空；
2. `PUT /users/1000000000000000003/permissions`
   `{"permissionIds":["4000000000000000014"]}`（document:delete）→ 返回；
3. 用 user 的**旧 token** 请求 `GET /auth/me` → permissions 变成 7 条，
   多出 `document:delete`；
4. `GET /users/:id/permissions` → codes 7 条，direct 1 条；
5. 传空数组清空 → 回到 6 条；
6. 给不存在的用户绑 → 404 `用户不存在`。

### 8.6 团队 CRUD / 树 / 成员

1. `GET /teams/page?page=1`（admin）→ 2 条种子；
2. `GET /teams/tree`（**无 token**）→ 200，技术中心 → 后端开发组；
3. `GET /teams/tree?rootOnly=true` → 只有技术中心，children 为空；
4. `POST /teams`（前端组，parent=技术中心）→ 201；重复编码/名称允许（无唯一约束）；
5. `GET /teams/:id` → 带 `memberCount`；
6. `PUT /teams/:id` 改名 / sort / status → 200；
7. `PUT /teams/:id` 把 parentId 设成自己 → 400 `父团队不能是自己`；
8. `POST /teams/:id/members` body `["1000000000000000003"]` → true；
   再 POST 同数组 → 仍 true 且成员数不增加（幂等）；
9. 传不存在用户 → 404 `部分用户不存在`；
10. `GET /teams/:id/members` → `{userId, memberRole:'member', username, realName}`；
11. `DELETE /teams/:id/members` body `["..."]` → true，再查成员为空；
12. `DELETE /teams/<技术中心 id>` → 400 `存在子团队，无法删除`；
13. `DELETE /teams/<前端组 id>` → 200；再 GET → 404；树中不再出现；
14. 匿名访问 `GET /teams/page` → 401（@Public 只放行 tree）。

### 8.7 RBAC 矩阵

| 请求 | user | reviewer | admin | 无 token |
|------|------|----------|-------|----------|
| `GET /permissions/tree` | 403 | 403 | 200 | 401 |
| `POST/PUT/DELETE /permissions/*` | 403 | 403 | 201/200 | 401 |
| `GET/PUT /roles/:id/permissions` | 403 | 403 | 200 | 401 |
| `GET/PUT /users/:id/permissions` | 403 | 403 | 200 | 401 |
| `GET /teams/page` | 403 | 403 | 200 | 401 |
| `POST/PUT/DELETE /teams/*` | 403 | 403 | 201/200 | 401 |
| `GET /teams/tree` | 200 | 200 | 200 | 200（公开） |

> 说明：v9 的管理控制器仍带类级 `@Roles(ADMIN)`，所以「有权限点的非 admin」
> 依然进不来；`PermissionsGuard` 在本版主要是**为 v10 的接口级授权铺线**，
> 目前可观察的行为是 admin 自动放行、非 admin 在 RolesGuard 前被拦。
> 这条设计限制会在 §11 明确写出，不把它伪装成已经完成的细粒度授权。

### 8.8 v7 / v8 回归

- 三账号登录 / refresh / `/auth/me` 正常；
- 文档审核全流程（user 上传 → publish → reviewer approve）不变；
- 用户/角色 CRUD 与 v8 一致；
- 未开 `REQUIRE_EMAIL_VERIFICATION`，邮箱激活/重置不回归测试；
- ES / Neo4j / MQ 队列最终归零。

### 8.9 清理

- 删除 E2E 新建的权限（若残留）、团队与团队成员；
- 恢复 reviewer 角色绑定与 user 直接权限为空；
- 停 3100 应用，确认端口释放；
- `.env` 不动。

## 9. 推荐实现顺序

```text
T1 init.sql → 实体 → permissions 常量 → 装饰器/守卫 → AuthUser → 模块注册
T2 PermissionService → PermissionController → UserModule
T3 Role/User 授权接口 → UserService 注入 → 登录态 permissions
T4 Team 实体/DTO/Service/Controller/Module → AppModule
T5 单测（新增 4 个 spec + 修改 2 个）
T6 build / lint / test
T7 E2E（权限矩阵 / CRUD / 绑定 / 团队 / 回归）
T8 清理 + PROGRESS + 画布
```

## 10. 验收清单

- [ ] 5 张新表 + 17 条权限种子 + 2 个团队种子落库；
- [ ] 登录/me 返回 permissions，admin=18 / reviewer=2 / user=6；
- [ ] 权限树、分页、CRUD、软删后可复用 code；
- [ ] 角色/用户权限查询与全量替换，先校验后删除；
- [ ] 权限变更下一次请求生效（无需重登）；
- [ ] 团队 CRUD / 树 / rootOnly / 成员增删幂等；
- [ ] 匿名团队树 200，其余团队接口 admin-only；
- [ ] `pnpm build` / `lint` / `test` / E2E 全绿；
- [ ] v7/v8 回归通过；
- [ ] PROGRESS + 画布更新（等「v9 完成了」再 commit/tag）。

## 11. 已知限制与 v10 交接

1. **`PermissionsGuard` 目前是「铺线」而非「生效」**：所有管理接口仍以
   `@Roles(ADMIN)` 为外层，非 admin 即使有权限码也会在 RolesGuard 被拦。
   v10 做 ACL 时，需要把文档读取/搜索接口的类级角色门去掉，改成
   `@RequirePermission('document:list')` 之类的方法级权限码。
2. **权限点不落 JWT**：每请求重查换来即时生效；如果以后 QPS 上来，可加
   短 TTL 缓存（userId → codes），并在角色/用户授权时失效缓存。
3. **成员接口 body 是裸数组**：没有 DTO 校验，也没有 `@ArrayNotEmpty()`；
   前端传错类型只能靠服务层 `In()` 报错。v10 可以包成
   `{userIds: string[]}` 并加校验。
4. **团队 parentId 不校验存在性**：只校验「不能是自己」；给不存在的父团队
   也能建成功。后续可加 `ensureParentExists`。
5. **团队树公开**：匿名能看到团队名称/负责人 ID。如果生产环境不希望暴露组织
   架构，去掉 `@Public()` 并让 RolesGuard 恢复类级拦截即可。
6. **成员角色只有 member**：接口添加的成员固定 `member_role='member'`，
   `leader` 只能靠种子/手工改库；v10 可加「设负责人」接口。
7. **团队成员 ID 未去重**：权限绑定已在服务层 `new Set` 去重，但
   `addMembers` 仍以入参长度校验，重复用户 ID 会误判 404；暂约定前端不传重复，
   v10 可与权限接口统一成服务层去重。
8. **token 吊销仍未做**：v8 交接里提到的 jti 黑名单不在 v9 范围；本版只解决
   权限即时生效，不解决「封禁后旧 token 仍可用」。
