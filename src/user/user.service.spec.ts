import { ConflictException, NotFoundException } from '@nestjs/common';
import { compare, hash } from 'bcryptjs';
import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import { RoleCode } from '../common/constants/roles.js';
import { UserService } from './user.service.js';
import { RoleEntity } from './entities/role.entity.js';
import { UserEntity } from './entities/user.entity.js';
import type { UserRoleEntity } from './entities/user-role.entity.js';

function makeUser(overrides: Partial<UserEntity> = {}): UserEntity {
  return {
    id: '10001',
    username: 'admin',
    password: 'hashed',
    email: null,
    realName: '管理员',
    avatar: null,
    status: 1,
    deleted: false,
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

  const userRepo = {
    findOne: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    update: vi.fn(async () => undefined),
  };

  const roleRepo = {
    findOne: vi.fn(),
  };

  const userRoleRepo = {
    findOne: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    createQueryBuilder: vi.fn(() => qb),
  };

  const service = new UserService(
    userRepo as unknown as Repository<UserEntity>,
    roleRepo as unknown as Repository<RoleEntity>,
    userRoleRepo as unknown as Repository<UserRoleEntity>,
  );

  return { service, userRepo, roleRepo, userRoleRepo, qb };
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

  it('toAuthUser：只暴露鉴权需要的字段', () => {
    const { service } = createService();

    expect(service.toAuthUser(makeUser(), [RoleCode.USER])).toEqual({
      userId: '10001',
      username: 'admin',
      realName: '管理员',
      email: null,
      avatar: null,
      roles: [RoleCode.USER],
    });
  });

  it('buildAuthUser：禁用账户抛 401，正常账户带角色返回', async () => {
    const { service, userRepo, qb } = createService();
    userRepo.findOne.mockResolvedValueOnce(makeUser({ status: 0 }));

    await expect(service.buildAuthUser('10001')).rejects.toThrow('账户已禁用');

    userRepo.findOne.mockResolvedValueOnce(makeUser());
    qb.getRawMany.mockResolvedValue([{ roleCode: RoleCode.ADMIN }]);

    await expect(service.buildAuthUser('10001')).resolves.toMatchObject({
      userId: '10001',
      username: 'admin',
      roles: [RoleCode.ADMIN],
    });
  });

  it('validateCredentials：用户不存在 / 密码错误 / 禁用分别抛 401', async () => {
    const { service, userRepo, qb } = createService();
    const password = await hash('123456', 10);

    userRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.validateCredentials('ghost', 'x')).rejects.toThrow(
      '用户名或密码错误',
    );

    userRepo.findOne.mockResolvedValueOnce(makeUser({ status: 0 }));
    await expect(service.validateCredentials('admin', 'x')).rejects.toThrow(
      '账户已禁用',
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
    const created = userRepo.create.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    expect(created.username).toBe('newbie');
    expect(created.password).not.toBe('123456');
    expect(await compare('123456', created.password as string)).toBe(true);
    expect(created.status).toBe(1);

    expect(userRoleRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      userId: result.userId,
      roleId: '20001',
    });
    expect(userRoleRepo.save).toHaveBeenCalledTimes(1);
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
