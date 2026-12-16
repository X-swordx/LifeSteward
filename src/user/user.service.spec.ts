import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import { RoleCode } from '../common/constants/roles.js';
import { DocumentEntity } from '../document/entities/document.entity.js';
import { UserService } from './user.service.js';
import { RoleEntity } from './entities/role.entity.js';
import { UserEntity } from './entities/user.entity.js';
import { UserRoleEntity } from './entities/user-role.entity.js';
import type { PermissionService } from './permission.service.js';
import type { TeamService } from '../team/team.service.js';

function makeUser(overrides: Partial<UserEntity> = {}): UserEntity {
  return {
    id: '10001',
    username: 'admin',
    password: 'hashed',
    email: null,
    realName: '管理员',
    avatar: null,
    status: 1,
    emailVerified: 1,
    deleted: false,
    lastLoginAt: null,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    ...overrides,
  } as UserEntity;
}

function makeRole(overrides: Partial<RoleEntity> = {}): RoleEntity {
  return {
    id: '20001',
    roleName: '普通用户',
    roleCode: RoleCode.USER,
    description: null,
    status: 1,
    ...overrides,
  } as RoleEntity;
}

function createService() {
  const qb = {
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    getRawMany: vi.fn(),
  };

  const userQb = {
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn(),
  };

  const docQb = {
    select: vi.fn().mockReturnThis(),
    addSelect: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    getRawOne: vi.fn(),
  };

  const userRepo = {
    findOne: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    update: vi.fn(async () => undefined),
    createQueryBuilder: vi.fn(() => userQb),
  };

  const roleRepo = {
    findOne: vi.fn(),
    find: vi.fn(),
  };

  const userRoleRepo = {
    findOne: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    delete: vi.fn(async () => undefined),
    createQueryBuilder: vi.fn(() => qb),
  };

  const documentRepo = {
    count: vi.fn(),
    createQueryBuilder: vi.fn(() => docQb),
  };

  const permissionService = {
    getUserPermissionCodes: vi.fn(),
  };

  const teamService = {
    listAccessibleTeamIds: vi.fn().mockResolvedValue([]),
  };

  const service = new UserService(
    userRepo as unknown as Repository<UserEntity>,
    roleRepo as unknown as Repository<RoleEntity>,
    userRoleRepo as unknown as Repository<UserRoleEntity>,
    documentRepo as unknown as Repository<DocumentEntity>,
    permissionService as unknown as PermissionService,
    teamService as unknown as TeamService,
  );

  return {
    service,
    userRepo,
    roleRepo,
    userRoleRepo,
    documentRepo,
    permissionService,
    teamService,
    qb,
    userQb,
    docQb,
  };
}

describe('UserService', () => {
  it('findByUsername：只查未删除用户', async () => {
    const { service, userRepo } = createService();
    const user = makeUser();
    userRepo.findOne.mockResolvedValue(user);

    await expect(service.findByUsername('admin')).resolves.toBe(user);
    expect(userRepo.findOne).toHaveBeenCalledWith({
      where: { username: 'admin', deleted: false },
    });
  });

  it('findByEmail：按邮箱查未删除用户', async () => {
    const { service, userRepo } = createService();
    const user = makeUser({ email: 'a@example.com' });
    userRepo.findOne.mockResolvedValue(user);

    await expect(service.findByEmail('a@example.com')).resolves.toBe(user);
    expect(userRepo.findOne).toHaveBeenCalledWith({
      where: { email: 'a@example.com', deleted: false },
    });
  });

  it('findByIdOrThrow：不存在抛 404', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne.mockResolvedValue(null);

    await expect(service.findByIdOrThrow('10001')).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.findByIdOrThrow('10001')).rejects.toThrow(
      '用户不存在',
    );
  });

  it('getRoleCodes：关联启用角色并按 userId 过滤', async () => {
    const { service, qb } = createService();
    qb.getRawMany.mockResolvedValue([
      { roleCode: RoleCode.ADMIN },
      { roleCode: RoleCode.USER },
    ]);

    await expect(service.getRoleCodes('10001')).resolves.toEqual([
      RoleCode.ADMIN,
      RoleCode.USER,
    ]);
    expect(qb.innerJoin).toHaveBeenCalledWith(
      RoleEntity,
      'r',
      'r.id = ur.role_id',
    );
    expect(qb.where).toHaveBeenCalledWith('ur.user_id = :userId', {
      userId: '10001',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('r.status = 1');
    expect(qb.select).toHaveBeenCalledWith('r.role_code', 'roleCode');
  });

  it('toAuthUser：只暴露鉴权需要的字段（含 teamIds）', () => {
    const { service } = createService();

    expect(
      service.toAuthUser(
        makeUser(),
        [RoleCode.USER],
        ['document:list'],
        ['80001', '80002'],
      ),
    ).toEqual({
      userId: '10001',
      username: 'admin',
      realName: '管理员',
      email: null,
      avatar: null,
      roles: [RoleCode.USER],
      permissions: ['document:list'],
      teamIds: ['80001', '80002'],
    });
  });

  it('toUserVO：暴露资料与角色，但绝不带 password', async () => {
    const { service, qb } = createService();
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.ADMIN }]);

    const vo = await service.toUserVO(makeUser());
    expect(vo).toMatchObject({
      id: '10001',
      username: 'admin',
      status: 1,
      roleCodes: [RoleCode.ADMIN],
    });
    expect(vo).not.toHaveProperty('password');
    expect(vo).not.toHaveProperty('deleted');
  });

  it('buildAuthUser：禁用账户抛 401，正常账户带角色 + 权限 + 团队返回', async () => {
    const { service, userRepo, qb, permissionService, teamService } =
      createService();
    userRepo.findOne.mockResolvedValueOnce(makeUser({ status: 0 }));

    await expect(service.buildAuthUser('10001')).rejects.toThrow('账户已禁用');

    userRepo.findOne.mockResolvedValueOnce(makeUser());
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.ADMIN }]);
    permissionService.getUserPermissionCodes.mockResolvedValue([
      'system:user',
      'document:list',
    ]);
    teamService.listAccessibleTeamIds.mockResolvedValue(['80001']);

    await expect(service.buildAuthUser('10001')).resolves.toMatchObject({
      userId: '10001',
      username: 'admin',
      roles: [RoleCode.ADMIN],
      permissions: ['system:user', 'document:list'],
      teamIds: ['80001'],
    });
    // 每次构建鉴权用户都要实时查权限 / 团队，不做 JWT 缓存
    expect(
      permissionService.getUserPermissionCodes,
    ).toHaveBeenCalledWith('10001');
    expect(teamService.listAccessibleTeamIds).toHaveBeenCalledWith('10001');
  });

  it('validateCredentials：用户不存在 / 密码错误 / 禁用 / 未激活分别抛 401', async () => {
    const { service, userRepo, qb, permissionService } = createService();
    permissionService.getUserPermissionCodes.mockResolvedValue([]);
    const password = await hash('123456', 10);

    userRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.validateCredentials('ghost', 'x')).rejects.toThrow(
      '用户名或密码错误',
    );

    userRepo.findOne.mockResolvedValueOnce(makeUser({ status: 0 }));
    await expect(service.validateCredentials('admin', 'x')).rejects.toThrow(
      '账户已禁用',
    );

    userRepo.findOne.mockResolvedValueOnce(
      makeUser({ status: 1, emailVerified: 0 }),
    );
    await expect(service.validateCredentials('admin', 'x')).rejects.toThrow(
      '账户未激活，请先验证邮箱',
    );

    userRepo.findOne.mockResolvedValueOnce(makeUser({ password }));
    await expect(service.validateCredentials('admin', 'wrong')).rejects.toThrow(
      '用户名或密码错误',
    );

    userRepo.findOne.mockResolvedValueOnce(makeUser({ password }));
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.ADMIN }]);
    await expect(
      service.validateCredentials('admin', '123456'),
    ).resolves.toMatchObject({
      userId: '10001',
      username: 'admin',
      roles: [RoleCode.ADMIN],
      permissions: [],
    });
  });

  it('register：重名抛 409，不创建用户', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());

    await expect(
      service.register({ username: 'admin', password: '123456' }),
    ).rejects.toThrow(ConflictException);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  it('register：邮箱重复抛 409', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeUser({ email: 'used@example.com' }));

    await expect(
      service.register({
        username: 'newbie',
        password: '123456',
        email: 'used@example.com',
      }),
    ).rejects.toThrow('邮箱已被使用');
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  it('register：密码加密落库并绑定 ROLE_USER', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne.mockResolvedValue(null);
    roleRepo.findOne.mockResolvedValue(makeRole());
    userRoleRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      username: 'newbie',
      password: '123456',
      email: 'newbie@example.com',
    });

    expect(result.userId).toMatch(/^\d+$/);
    expect(result.emailVerificationRequired).toBe(false);
    const created = userRepo.create.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(created.username).toBe('newbie');
    expect(created.password).not.toBe('123456');
    expect(await compare('123456', created.password as string)).toBe(true);
    expect(created.status).toBe(1);
    expect(created.emailVerified).toBe(1);

    expect(userRoleRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      userId: result.userId,
      roleId: '20001',
    });
    expect(userRoleRepo.save).toHaveBeenCalledTimes(1);
  });

  it('register：开启邮箱验证 → status=0 / emailVerified=0', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne.mockResolvedValue(null);
    roleRepo.findOne.mockResolvedValue(makeRole());
    userRoleRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      username: 'newbie',
      password: '123456',
      email: 'newbie@example.com',
      requireEmailVerification: true,
    });

    expect(result.emailVerificationRequired).toBe(true);
    const created = userRepo.create.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(created.status).toBe(0);
    expect(created.emailVerified).toBe(0);
    expect(userRoleRepo.save).toHaveBeenCalledTimes(1);
  });

  it('register：开了开关但没填邮箱 → 不进入待激活状态', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne.mockResolvedValue(null);
    roleRepo.findOne.mockResolvedValue(makeRole());
    userRoleRepo.findOne.mockResolvedValue(null);

    const result = await service.register({
      username: 'newbie',
      password: '123456',
      requireEmailVerification: true,
    });

    expect(result.emailVerificationRequired).toBe(false);
    const created = userRepo.create.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(created.status).toBe(1);
    expect(created.emailVerified).toBe(1);
  });

  it('createUser：默认 ROLE_USER，管理员创建无需邮箱激活', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeUser());
    roleRepo.find.mockResolvedValue([makeRole()]);

    const userId = await service.createUser({
      username: 'editor',
      password: '123456',
    });

    const created = userRepo.create.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(created.status).toBe(1);
    expect(created.emailVerified).toBe(1);
    expect(roleRepo.find).toHaveBeenCalledWith({
      where: { roleCode: expect.any(Object), status: 1 },
    });
    expect(userRoleRepo.delete).toHaveBeenCalledWith({ userId });
    expect(userRoleRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      userId,
      roleId: '20001',
    });
  });

  it('createUser：可指定多个角色', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeUser());
    roleRepo.find.mockResolvedValue([
      makeRole(),
      makeRole({ id: '20002', roleCode: RoleCode.REVIEWER }),
    ]);

    const userId = await service.createUser({
      username: 'editor',
      password: '123456',
      roleCodes: [RoleCode.USER, RoleCode.REVIEWER],
    });

    expect(userRoleRepo.save).toHaveBeenCalledTimes(2);
    expect(userRoleRepo.create).toHaveBeenNthCalledWith(1, {
      id: expect.any(String),
      userId,
      roleId: '20001',
    });
    expect(userRoleRepo.create).toHaveBeenNthCalledWith(2, {
      id: expect.any(String),
      userId,
      roleId: '20002',
    });
  });

  it('replaceRoles：缺角色 404 且不删除旧关联', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());
    roleRepo.find.mockResolvedValue([makeRole()]);

    await expect(
      service.replaceRoles('10001', [RoleCode.USER, 'ROLE_MISSING']),
    ).rejects.toThrow('角色不存在: ROLE_MISSING');
    expect(userRoleRepo.delete).not.toHaveBeenCalled();
  });

  it('replaceRoles：先删后插并返回最终集合', async () => {
    const { service, userRepo, roleRepo, userRoleRepo } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());
    roleRepo.find.mockResolvedValue([
      makeRole(),
      makeRole({ id: '20002', roleCode: RoleCode.REVIEWER }),
    ]);

    await expect(
      service.replaceRoles('10001', [RoleCode.USER, RoleCode.REVIEWER]),
    ).resolves.toEqual([RoleCode.USER, RoleCode.REVIEWER]);
    expect(userRoleRepo.delete).toHaveBeenCalledWith({ userId: '10001' });
    expect(userRoleRepo.save).toHaveBeenCalledTimes(2);
  });

  it('pageUsers：keyword / status / roleCode 条件与分页参数', async () => {
    const { service, userRepo, userQb, qb } = createService();
    userRepo.createQueryBuilder.mockReturnValue(userQb);
    userQb.getManyAndCount.mockResolvedValue([
      [makeUser(), makeUser({ id: '10002', username: 'user2' })],
      2,
    ]);
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.USER }]);

    const result = await service.pageUsers({
      keyword: ' admin ',
      status: 1,
      roleCode: RoleCode.REVIEWER,
      page: 2,
      pageSize: 10,
    });

    expect(userQb.where).toHaveBeenCalledWith('u.deleted = false');
    expect(userQb.andWhere).toHaveBeenCalledWith(
      '(u.username ILIKE :kw OR u.real_name ILIKE :kw OR u.email ILIKE :kw)',
      { kw: '%admin%' },
    );
    expect(userQb.andWhere).toHaveBeenCalledWith('u.status = :status', {
      status: 1,
    });
    expect(userQb.innerJoin).toHaveBeenCalledWith(
      UserRoleEntity,
      'ur',
      'ur.user_id = u.id',
    );
    expect(userQb.innerJoin).toHaveBeenCalledWith(
      RoleEntity,
      'r',
      'r.id = ur.role_id AND r.role_code = :roleCode',
      { roleCode: RoleCode.REVIEWER },
    );
    expect(userQb.orderBy).toHaveBeenCalledWith('u.createdAt', 'DESC');
    expect(userQb.skip).toHaveBeenCalledWith(10);
    expect(userQb.take).toHaveBeenCalledWith(10);
    expect(result).toMatchObject({ total: 2, page: 2, pageSize: 10 });
    expect(result.items).toHaveLength(2);
  });

  it('updateUser / updateProfile：只覆盖传入字段', async () => {
    const { service, userRepo, qb } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.USER }]);

    const updated = await service.updateUser('10001', {
      realName: '新名字',
      status: 0,
    });
    expect(updated.realName).toBe('新名字');
    expect(updated.status).toBe(0);
    expect(userRepo.save).toHaveBeenCalled();

    userRepo.findOne.mockResolvedValue(makeUser());
    const profile = await service.updateProfile('10001', {
      avatar: 'avatar.png',
    });
    expect(profile.avatar).toBe('avatar.png');
  });

  it('changePassword：旧密码错误 400，正确时写入新哈希', async () => {
    const { service, userRepo } = createService();
    const password = await hash('123456', 10);
    userRepo.findOne.mockResolvedValue(makeUser({ password }));

    await expect(
      service.changePassword('10001', 'wrong', 'abcdef'),
    ).rejects.toThrow(BadRequestException);
    expect(userRepo.save).not.toHaveBeenCalled();

    await service.changePassword('10001', '123456', 'abcdef');
    const saved = userRepo.save.mock.calls[0]![0] as UserEntity;
    expect(await compare('abcdef', saved.password)).toBe(true);
  });

  it('resetPassword：管理员重置直接写入新哈希', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());

    await service.resetPassword('10001', 'abcdef');

    const saved = userRepo.save.mock.calls[0]![0] as UserEntity;
    expect(await compare('abcdef', saved.password)).toBe(true);
  });

  it('resetPasswordByEmail：邮箱不存在 404，存在则改密', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne.mockResolvedValueOnce(null);
    await expect(
      service.resetPasswordByEmail('ghost@example.com', 'abcdef'),
    ).rejects.toThrow('该邮箱未注册');

    userRepo.findOne.mockResolvedValueOnce(
      makeUser({ email: 'a@example.com' }),
    );
    await service.resetPasswordByEmail('a@example.com', 'abcdef');
    expect(await compare('abcdef', (userRepo.save.mock.calls[0]![0] as UserEntity).password)).toBe(true);
  });

  it('activateEmail：未激活 → 置 1 并启用；已激活幂等', async () => {
    const { service, userRepo } = createService();
    userRepo.findOne.mockResolvedValueOnce(
      makeUser({ status: 0, emailVerified: 0 }),
    );

    await expect(service.activateEmail('10001')).resolves.toBe(
      '账户激活成功，请登录',
    );
    const saved = userRepo.save.mock.calls[0]![0] as UserEntity;
    expect(saved.status).toBe(1);
    expect(saved.emailVerified).toBe(1);

    userRepo.findOne.mockResolvedValueOnce(makeUser({ emailVerified: 1 }));
    await expect(service.activateEmail('10001')).resolves.toBe(
      '账户已激活，请直接登录',
    );
    expect(userRepo.save).toHaveBeenCalledTimes(1);
  });

  it('getUserStatistics：count 文档 + SUM 字符串转数字', async () => {
    const { service, userRepo, documentRepo, docQb } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());
    documentRepo.count.mockResolvedValue(3);
    docQb.getRawOne.mockResolvedValue({
      viewCount: '100',
      likeCount: '20',
      commentCount: '5',
    });

    await expect(service.getUserStatistics('10001')).resolves.toEqual({
      documentCount: 3,
      viewCount: 100,
      likeCount: 20,
      commentCount: 5,
    });
    expect(documentRepo.count).toHaveBeenCalledWith({
      where: { authorId: '10001', deleted: false },
    });
    expect(docQb.select).toHaveBeenCalledWith(
      'COALESCE(SUM(d.view_count), 0)',
      'viewCount',
    );
    expect(docQb.where).toHaveBeenCalledWith('d.author_id = :userId', {
      userId: '10001',
    });
  });

  it('getUserStatistics：没有文档时 SUM 为空按 0 处理', async () => {
    const { service, userRepo, documentRepo, docQb } = createService();
    userRepo.findOne.mockResolvedValue(makeUser());
    documentRepo.count.mockResolvedValue(0);
    docQb.getRawOne.mockResolvedValue(undefined);

    await expect(service.getUserStatistics('10001')).resolves.toEqual({
      documentCount: 0,
      viewCount: 0,
      likeCount: 0,
      commentCount: 0,
    });
  });

  it('assignRole：角色不存在 404；已绑定幂等；新绑定落库', async () => {
    const { service, roleRepo, userRoleRepo } = createService();

    roleRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.assignRole('10001', 'ROLE_UNKNOWN')).rejects.toThrow(
      '角色 ROLE_UNKNOWN 不存在',
    );

    roleRepo.findOne.mockResolvedValueOnce(makeRole());
    userRoleRepo.findOne.mockResolvedValueOnce({ id: '30001' });
    await service.assignRole('10001', RoleCode.USER);
    expect(userRoleRepo.save).not.toHaveBeenCalled();

    roleRepo.findOne.mockResolvedValueOnce(makeRole());
    userRoleRepo.findOne.mockResolvedValueOnce(null);
    await service.assignRole('10001', RoleCode.USER);
    expect(userRoleRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      userId: '10001',
      roleId: '20001',
    });
    expect(userRoleRepo.save).toHaveBeenCalledTimes(1);
  });

  it('touchLastLogin：更新 lastLoginAt', async () => {
    const { service, userRepo } = createService();

    await service.touchLastLogin('10001');

    expect(userRepo.update).toHaveBeenCalledWith('10001', {
      lastLoginAt: expect.any(Date),
    });
  });

  it('getUserIdsByRoleCode：只取启用未删除用户并输出字符串 ID', async () => {
    const { service, qb } = createService();
    qb.getRawMany.mockResolvedValue([
      { userId: '10001' },
      { userId: '10002' },
    ]);

    await expect(service.getUserIdsByRoleCode(RoleCode.REVIEWER)).resolves.toEqual(
      ['10001', '10002'],
    );
    expect(qb.innerJoin).toHaveBeenCalledWith(
      UserEntity,
      'u',
      'u.id = ur.user_id',
    );
    expect(qb.where).toHaveBeenCalledWith('r.role_code = :roleCode', {
      roleCode: RoleCode.REVIEWER,
    });
    expect(qb.andWhere).toHaveBeenCalledWith('u.deleted = false');
    expect(qb.andWhere).toHaveBeenCalledWith('u.status = 1');
    expect(qb.select).toHaveBeenCalledWith('u.id', 'userId');
  });
});
