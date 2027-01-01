import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import { RoleCode } from '../common/constants/roles.js';
import { RoleService } from './role.service.js';
import { RoleEntity } from './entities/role.entity.js';
import type { RolePermissionEntity } from './entities/role-permission.entity.js';
import type { UserRoleEntity } from './entities/user-role.entity.js';

function makeRole(overrides: Partial<RoleEntity> = {}): RoleEntity {
  return {
    id: '20001',
    roleName: '普通用户',
    roleCode: RoleCode.USER,
    description: '默认角色',
    status: 1,
    ...overrides,
  } as RoleEntity;
}

function createService() {
  const roleRepo = {
    find: vi.fn(),
    findOne: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    remove: vi.fn(async (value: unknown) => value),
  };
  const userRoleRepo = {
    count: vi.fn(),
  };
  const rolePermissionRepo = {
    delete: vi.fn(async () => ({ affected: 0 })),
  };

  const service = new RoleService(
    roleRepo as unknown as Repository<RoleEntity>,
    userRoleRepo as unknown as Repository<UserRoleEntity>,
    rolePermissionRepo as unknown as Repository<RolePermissionEntity>,
  );

  return { service, roleRepo, userRoleRepo, rolePermissionRepo };
}

describe('RoleService', () => {
  it('listAll：只查启用角色并按名称排序，返回不含 status', async () => {
    const { service, roleRepo } = createService();
    roleRepo.find.mockResolvedValue([
      makeRole({ id: '20001', roleCode: RoleCode.ADMIN, roleName: '管理员' }),
      makeRole({ id: '20002', roleCode: RoleCode.USER, roleName: '普通用户' }),
    ]);

    const result = await service.listAll();

    expect(roleRepo.find).toHaveBeenCalledWith({
      where: { status: 1 },
      order: { roleName: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: '20001',
        roleName: '管理员',
        roleCode: RoleCode.ADMIN,
        description: '默认角色',
      },
      {
        id: '20002',
        roleName: '普通用户',
        roleCode: RoleCode.USER,
        description: '默认角色',
      },
    ]);
    expect(result[0]).not.toHaveProperty('status');
  });

  it('getById：不存在抛 404', async () => {
    const { service, roleRepo } = createService();
    roleRepo.findOne.mockResolvedValue(null);

    await expect(service.getById('404')).rejects.toThrow(NotFoundException);
    await expect(service.getById('404')).rejects.toThrow('角色不存在');
  });

  it('create：编码重复 409，不落库', async () => {
    const { service, roleRepo } = createService();
    roleRepo.findOne.mockResolvedValue(makeRole());

    await expect(
      service.create({
        roleName: '编辑',
        roleCode: 'ROLE_EDITOR',
      }),
    ).rejects.toThrow(ConflictException);
    expect(roleRepo.save).not.toHaveBeenCalled();
  });

  it('create：新角色默认启用并生成雪花 ID', async () => {
    const { service, roleRepo } = createService();
    roleRepo.findOne.mockResolvedValue(null);

    const created = await service.create({
      roleName: '编辑',
      roleCode: 'ROLE_EDITOR',
      description: '内容编辑',
    });

    expect(created).toMatchObject({
      roleName: '编辑',
      roleCode: 'ROLE_EDITOR',
      description: '内容编辑',
      status: 1,
    });
    expect(created.id).toMatch(/^\d+$/);
    expect(roleRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      roleName: '编辑',
      roleCode: 'ROLE_EDITOR',
      description: '内容编辑',
      status: 1,
    });
  });

  it('update：只覆盖传入字段', async () => {
    const { service, roleRepo } = createService();
    roleRepo.findOne.mockResolvedValue(
      makeRole({ roleCode: 'ROLE_EDITOR', roleName: '旧名' }),
    );

    const updated = await service.update('20001', {
      roleName: '新名',
      status: 0,
    });

    expect(updated.roleName).toBe('新名');
    expect(updated.status).toBe(0);
    expect(updated.description).toBe('默认角色');
    expect(roleRepo.save).toHaveBeenCalled();
  });

  it('delete：仍有关联用户 → 400；无关联则先清权限绑定再 remove', async () => {
    const { service, roleRepo, userRoleRepo, rolePermissionRepo } =
      createService();
    roleRepo.findOne.mockResolvedValue(makeRole({ roleCode: 'ROLE_EDITOR' }));
    userRoleRepo.count.mockResolvedValue(2);

    await expect(service.delete('20001')).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.delete('20001')).rejects.toThrow(
      '角色仍有关联用户，无法删除',
    );
    expect(rolePermissionRepo.delete).not.toHaveBeenCalled();
    expect(roleRepo.remove).not.toHaveBeenCalled();

    roleRepo.findOne.mockResolvedValue(makeRole({ roleCode: 'ROLE_EDITOR' }));
    userRoleRepo.count.mockResolvedValueOnce(0);
    await service.delete('20001');
    expect(rolePermissionRepo.delete).toHaveBeenCalledWith({ roleId: '20001' });
    expect(roleRepo.remove).toHaveBeenCalledWith(
      expect.objectContaining({ id: '20001' }),
    );
  });
});
