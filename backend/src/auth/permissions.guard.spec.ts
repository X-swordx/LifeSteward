import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from './auth-user.interface.js';
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';
import { PERMISSIONS_KEY } from './decorators/require-permission.decorator.js';
import { PermissionsGuard } from './permissions.guard.js';

function createGuard(
  required?: string[],
  user?: Partial<AuthUser>,
  isPublic = false,
) {
  const reflector = {
    getAllAndOverride: vi.fn((key: string) => {
      if (key === IS_PUBLIC_KEY) return isPublic;
      return required;
    }),
  };
  const guard = new PermissionsGuard(reflector as unknown as Reflector);

  const context = {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;

  return { guard, reflector, context };
}

describe('PermissionsGuard', () => {
  it('@Public：即使标了权限码也放行', () => {
    const { guard, context } = createGuard(['system:user'], undefined, true);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('未标注 @RequirePermission 的接口直接放行', () => {
    const { guard, context } = createGuard(undefined, undefined);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('要求权限但无用户 → 403 权限不足', () => {
    const { guard, context } = createGuard(['system:user'], undefined);

    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    expect(() => guard.canActivate(context)).toThrow('权限不足');
  });

  it('管理员直接放行，不要求权限码命中', () => {
    const { guard, context } = createGuard(['system:user'], {
      userId: '10001',
      roles: [RoleCode.ADMIN],
      permissions: [],
    });

    expect(guard.canActivate(context)).toBe(true);
  });

  it('普通用户：任一权限码命中即放行（OR 语义）', () => {
    const { guard, context } = createGuard(
      ['system:user', 'system:role'],
      {
        userId: '10002',
        roles: [RoleCode.USER],
        permissions: ['document:list', 'system:role'],
      },
    );

    expect(guard.canActivate(context)).toBe(true);
  });

  it('普通用户：权限码不匹配 → 403', () => {
    const { guard, context } = createGuard(['system:user'], {
      userId: '10002',
      roles: [RoleCode.USER],
      permissions: ['document:list'],
    });

    expect(() => guard.canActivate(context)).toThrow('权限不足');
  });

  it('通过反射读取 permissions 元数据', () => {
    const { guard, reflector, context } = createGuard(
      ['system:user'],
      { userId: '10002', roles: [RoleCode.USER], permissions: ['system:user'] },
    );

    guard.canActivate(context);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
      PERMISSIONS_KEY,
      expect.any(Array),
    );
  });
});
