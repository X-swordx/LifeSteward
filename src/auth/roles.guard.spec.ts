import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from './auth-user.interface.js';
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';
import { ROLES_KEY } from './decorators/roles.decorator.js';
import { RolesGuard } from './roles.guard.js';

function createGuard(
  requiredRoles?: string[],
  user?: Partial<AuthUser>,
  isPublic = false,
) {
  const reflector = {
    getAllAndOverride: vi.fn((key: string) =>
      key === IS_PUBLIC_KEY ? isPublic : requiredRoles,
    ),
  };
  const guard = new RolesGuard(reflector as unknown as Reflector);

  const context = {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;

  return { guard, reflector, context };
}

describe('RolesGuard', () => {
  it('@Public：类级 @Roles 存在时也放行，匿名可访问', () => {
    const { guard, context } = createGuard([RoleCode.ADMIN], undefined, true);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('未标注 @Roles 的接口：只要求已登录，直接放行', () => {
    const { guard, context } = createGuard(undefined);

    expect(guard.canActivate(context)).toBe(true);
  });

  it('@Roles：命中任一角色放行', () => {
    const { guard, reflector, context } = createGuard(
      [RoleCode.REVIEWER, RoleCode.ADMIN],
      { userId: '10001', roles: [RoleCode.ADMIN] },
    );

    expect(guard.canActivate(context)).toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
      ROLES_KEY,
      expect.any(Array),
    );
  });

  it('@Roles：无用户 / 无角色 / 角色不匹配 → 403 权限不足', () => {
    const anonymous = createGuard([RoleCode.ADMIN], undefined);
    expect(() => anonymous.guard.canActivate(anonymous.context)).toThrow(
      ForbiddenException,
    );
    expect(() => anonymous.guard.canActivate(anonymous.context)).toThrow(
      '权限不足',
    );

    const emptyRoles = createGuard([RoleCode.ADMIN], {
      userId: '10001',
      roles: [],
    });
    expect(() => emptyRoles.guard.canActivate(emptyRoles.context)).toThrow(
      '权限不足',
    );

    const mismatch = createGuard([RoleCode.REVIEWER, RoleCode.ADMIN], {
      userId: '10001',
      roles: [RoleCode.USER],
    });
    expect(() => mismatch.guard.canActivate(mismatch.context)).toThrow(
      '权限不足',
    );
  });
});
