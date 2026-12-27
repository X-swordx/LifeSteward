import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import {
  ADMIN_OPERATION_PERMISSIONS,
  ADMIN_ROLES,
} from '../common/constants/permissions.js';
import { RoleCode } from '../common/constants/roles.js';
import { PermissionEntity } from './entities/permission.entity.js';
import { RolePermissionEntity } from './entities/role-permission.entity.js';
import { UserPermissionEntity } from './entities/user-permission.entity.js';
import { UserRoleEntity } from './entities/user-role.entity.js';
import { RoleEntity } from './entities/role.entity.js';
import { PermissionService } from './permission.service.js';

function makePermission(
  overrides: Partial<PermissionEntity> = {},
): PermissionEntity {
  return {
    id: '30001',
    parentId: '0',
    permissionName: '用户管理',
    permissionCode: 'system:user',
    permissionType: 2,
    menuUrl: null,
    apiUrl: null,
    method: null,
    icon: null,
    sort: 0,
    status: 1,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    deleted: false,
    ...overrides,
  } as PermissionEntity;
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
  const permQb = {
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    addOrderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn(),
  };
  const directQb = {
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    getRawMany: vi.fn(),
  };
  const userRoleQb = {
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    getRawMany: vi.fn(),
  };

  const permRepo = {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    count: vi.fn(),
    createQueryBuilder: vi.fn(() => permQb),
  };
  const rolePermRepo = {
    find: vi.fn(),
    delete: vi.fn(async () => undefined),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    count: vi.fn(),
  };
  const userPermRepo = {
    find: vi.fn(),
    delete: vi.fn(async () => undefined),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    count: vi.fn(),
    createQueryBuilder: vi.fn(() => directQb),
  };
  const userRoleRepo = {
    createQueryBuilder: vi.fn(() => userRoleQb),
  };
  const roleRepo = {
    findOne: vi.fn(),
  };

  const service = new PermissionService(
    permRepo as unknown as Repository<PermissionEntity>,
    rolePermRepo as unknown as Repository<RolePermissionEntity>,
    userPermRepo as unknown as Repository<UserPermissionEntity>,
    userRoleRepo as unknown as Repository<UserRoleEntity>,
    roleRepo as unknown as Repository<RoleEntity>,
  );

  return {
    service,
    permRepo,
    rolePermRepo,
    userPermRepo,
    userRoleRepo,
    roleRepo,
    permQb,
    directQb,
    userRoleQb,
  };
}

describe('PermissionService', () => {
  it('getById：不存在抛 404', async () => {
    const { service, permRepo } = createService();
    permRepo.findOne.mockResolvedValue(null);

    await expect(service.getById('30001')).rejects.toThrow(NotFoundException);
    await expect(service.getById('30001')).rejects.toThrow('权限不存在');
  });

  it('create：编码重复抛 409，不落库', async () => {
    const { service, permRepo } = createService();
    permRepo.findOne.mockResolvedValue(makePermission());

    await expect(
      service.create({
        permissionName: '用户管理',
        permissionCode: 'system:user',
        permissionType: 2,
      }),
    ).rejects.toThrow(ConflictException);
    expect(permRepo.save).not.toHaveBeenCalled();
  });

  it('create：默认 parentId=0 / sort=0 / status=1', async () => {
    const { service, permRepo } = createService();
    permRepo.findOne.mockResolvedValue(null);

    await service.create({
      permissionName: '新权限',
      permissionCode: 'demo:new',
      permissionType: 2,
    });

    expect(permRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.any(String),
        parentId: '0',
        sort: 0,
        status: 1,
      }),
    );
    expect(permRepo.save).toHaveBeenCalled();
  });

  it('create：软删除后同 code 可复用（查重视野只含未删除）', async () => {
    const { service, permRepo } = createService();
    permRepo.findOne.mockResolvedValue(null);

    await service.create({
      permissionName: '再次创建',
      permissionCode: 'reuse:code',
      permissionType: 2,
    });

    expect(permRepo.findOne).toHaveBeenCalledWith({
      where: { permissionCode: 'reuse:code', deleted: false },
    });
  });

  it('update：父权限不能是自己 / 编码重复 409', async () => {
    const { service, permRepo } = createService();
    permRepo.findOne.mockResolvedValueOnce(makePermission());
    await expect(
      service.update('30001', { parentId: '30001' }),
    ).rejects.toThrow('父权限不能是自己');

    permRepo.findOne
      .mockResolvedValueOnce(makePermission())
      .mockResolvedValueOnce(makePermission({ id: '30002' }));
    await expect(
      service.update('30001', { permissionCode: 'system:role' }),
    ).rejects.toThrow('权限编码已存在');
    expect(permRepo.save).not.toHaveBeenCalled();
  });

  it('delete：有子权限 / 仍被角色或用户绑定 → 400 且不软删', async () => {
    const { service, permRepo, rolePermRepo, userPermRepo } = createService();
    permRepo.findOne.mockResolvedValue(makePermission());

    permRepo.count.mockResolvedValueOnce(1);
    await expect(service.delete('30001')).rejects.toThrow(
      '存在子权限，无法删除',
    );

    permRepo.count.mockResolvedValueOnce(0);
    rolePermRepo.count.mockResolvedValueOnce(1);
    await expect(service.delete('30001')).rejects.toThrow(
      '权限仍有关联角色或用户，无法删除',
    );

    permRepo.count.mockResolvedValueOnce(0);
    rolePermRepo.count.mockResolvedValueOnce(0);
    userPermRepo.count.mockResolvedValueOnce(1);
    await expect(service.delete('30001')).rejects.toThrow(
      '权限仍有关联角色或用户，无法删除',
    );

    expect(permRepo.save).not.toHaveBeenCalled();
  });

  it('delete：无关联时软删除', async () => {
    const { service, permRepo, rolePermRepo, userPermRepo } = createService();
    const perm = makePermission();
    permRepo.findOne.mockResolvedValue(perm);
    permRepo.count.mockResolvedValue(0);
    rolePermRepo.count.mockResolvedValue(0);
    userPermRepo.count.mockResolvedValue(0);

    await service.delete('30001');

    expect(permRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: '30001', deleted: true }),
    );
  });

  it('page：keyword / 分页参数与排序', async () => {
    const { service, permQb } = createService();
    permQb.getManyAndCount.mockResolvedValue([[makePermission()], 1]);

    const result = await service.page({
      keyword: ' user ',
      page: 2,
      pageSize: 5,
    });

    expect(permQb.where).toHaveBeenCalledWith('p.deleted = false');
    expect(permQb.andWhere).toHaveBeenCalledWith(
      '(p.permission_name ILIKE :kw OR p.permission_code ILIKE :kw)',
      { kw: '%user%' },
    );
    expect(permQb.orderBy).toHaveBeenCalledWith('p.sort', 'ASC');
    expect(permQb.skip).toHaveBeenCalledWith(5);
    expect(permQb.take).toHaveBeenCalledWith(5);
    expect(result).toMatchObject({ total: 1, page: 2, pageSize: 5 });
  });

  it('getTree：按 parentId 递归组装 children', async () => {
    const { service, permRepo } = createService();
    permRepo.find.mockResolvedValue([
      makePermission({ id: '30001', parentId: '0', permissionCode: 'system' }),
      makePermission({ id: '30002', parentId: '30001', permissionCode: 'a' }),
      makePermission({ id: '30003', parentId: '30001', permissionCode: 'b' }),
    ]);

    const tree = (await service.getTree()) as Array<{
      id: string;
      children: Array<{ id: string }>;
    }>;
    expect(tree).toHaveLength(1);
    expect(tree[0]!.id).toBe('30001');
    expect(tree[0]!.children).toHaveLength(2);
  });

  it('getRolePermissionIds：角色不存在 404；存在返回绑定 ID', async () => {
    const { service, roleRepo, rolePermRepo } = createService();
    roleRepo.findOne.mockResolvedValueOnce(null);
    await expect(service.getRolePermissionIds('20001')).rejects.toThrow(
      '角色不存在',
    );

    roleRepo.findOne.mockResolvedValueOnce(makeRole());
    rolePermRepo.find.mockResolvedValue([
      { permissionId: '30001' },
      { permissionId: '30002' },
    ]);
    await expect(service.getRolePermissionIds('20001')).resolves.toEqual([
      '30001',
      '30002',
    ]);
  });

  it('assignRolePermissions：缺权限 ID 404，且不删除旧绑定', async () => {
    const { service, roleRepo, permRepo, rolePermRepo } = createService();
    roleRepo.findOne.mockResolvedValue(makeRole());
    permRepo.find.mockResolvedValue([makePermission({ id: '30001' })]);

    await expect(
      service.assignRolePermissions('20001', {
        permissionIds: ['30001', '30099'],
      }),
    ).rejects.toThrow('部分权限不存在或已禁用');
    expect(rolePermRepo.delete).not.toHaveBeenCalled();
  });

  it('assignRolePermissions：去重后先删后插', async () => {
    const { service, roleRepo, permRepo, rolePermRepo } = createService();
    roleRepo.findOne.mockResolvedValue(makeRole());
    permRepo.find.mockResolvedValue([
      makePermission({ id: '30001' }),
      makePermission({ id: '30002' }),
    ]);

    await expect(
      service.assignRolePermissions('20001', {
        permissionIds: ['30001', '30001', '30002'],
      }),
    ).resolves.toEqual(['30001', '30002']);
    expect(rolePermRepo.delete).toHaveBeenCalledWith({ roleId: '20001' });
    expect(rolePermRepo.save).toHaveBeenCalledTimes(2);
  });

  it('assignUserPermissions：去重后先删后插', async () => {
    const { service, permRepo, userPermRepo } = createService();
    permRepo.find.mockResolvedValue([
      makePermission({ id: '30001' }),
      makePermission({ id: '30002' }),
    ]);

    await expect(
      service.assignUserPermissions('10001', {
        permissionIds: ['30001', '30002', '30002'],
      }),
    ).resolves.toEqual(['30001', '30002']);
    expect(userPermRepo.delete).toHaveBeenCalledWith({ userId: '10001' });
    expect(userPermRepo.save).toHaveBeenCalledTimes(2);
  });

  it('getUserPermissionCodes：直接 ∪ 角色 ∪ 管理员增强', async () => {
    const { service, directQb, userRoleQb } = createService();
    directQb.getRawMany.mockResolvedValue([{ code: 'document:list' }]);
    userRoleQb.getRawMany
      .mockResolvedValueOnce([{ code: 'document:review' }])
      .mockResolvedValueOnce([{ roleCode: ADMIN_ROLES[0] }]);

    const codes = await service.getUserPermissionCodes('10001');

    expect(codes).toEqual(
      expect.arrayContaining([
        'document:list',
        'document:review',
        ADMIN_OPERATION_PERMISSIONS[0],
      ]),
    );
  });

  it('getUserPermissionCodes：非管理员不追加运营权限', async () => {
    const { service, directQb, userRoleQb } = createService();
    directQb.getRawMany.mockResolvedValue([{ code: 'document:list' }]);
    userRoleQb.getRawMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ roleCode: RoleCode.USER }]);

    const codes = await service.getUserPermissionCodes('10002');

    expect(codes).toEqual(['document:list']);
  });
});
