import { describe, expect, it, vi } from 'vitest';
import type { Reflector } from '@nestjs/core';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { PermissionsGuard } from '../auth/permissions.guard.js';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator.js';
import { PERMISSIONS_KEY } from '../auth/decorators/require-permission.decorator.js';
import { IntakeController } from './intake.controller.js';
import type { IntakeService } from './intake.service.js';

function makeActor(permissions: string[]): AuthUser {
  return {
    userId: 'user-1',
    username: 'user',
    roles: ['ROLE_USER'],
    permissions,
    teamIds: [],
  };
}

function guardFor(required: string[] | undefined, user?: AuthUser) {
  const reflector = {
    getAllAndOverride: vi.fn((key: string) =>
      key === IS_PUBLIC_KEY ? false : required,
    ),
  };
  const guard = new PermissionsGuard(reflector as unknown as Reflector);
  const context = {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  return { guard, context };
}

describe('IntakeController 权限与委托', () => {
  it('analyze 与 commit 都声明 document:create 权限', () => {
    const analyzeHandler = Object.getOwnPropertyDescriptor(
      IntakeController.prototype,
      'analyze',
    )?.value as object;
    const commitHandler = Object.getOwnPropertyDescriptor(
      IntakeController.prototype,
      'commit',
    )?.value as object;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, analyzeHandler)).toEqual([
      'document:create',
    ]);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, commitHandler)).toEqual([
      'document:create',
    ]);
  });

  it('没有 document:create 的用户调用录入接口被权限守卫拒绝 403', () => {
    const { guard, context } = guardFor(['document:create'], makeActor(['search']));
    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
  });

  it('有 document:create 的用户可通过权限守卫', () => {
    const { guard, context } = guardFor(
      ['document:create'],
      makeActor(['document:create']),
    );
    expect(guard.canActivate(context)).toBe(true);
  });

  it('analyze 把 text 与 files 委托给 service', async () => {
    const intake = {
      analyze: vi.fn(async () => ({ analysisId: 'a1' })),
      commit: vi.fn(async () => ({ documentId: 'doc-1' })),
    };
    const controller = new IntakeController(intake as unknown as IntakeService);
    const actor = makeActor(['document:create']);
    const files = [{ originalname: 'a.pdf' }] as Express.Multer.File[];

    await controller.analyze({ text: '说明' }, files, actor);
    expect(intake.analyze).toHaveBeenCalledWith(
      { text: '说明', files },
      actor,
    );

    await controller.analyze({}, undefined, actor);
    expect(intake.analyze).toHaveBeenLastCalledWith(
      { text: undefined, files: [] },
      actor,
    );
  });

  it('commit 委托给 service', async () => {
    const intake = {
      analyze: vi.fn(),
      commit: vi.fn(async () => ({ documentId: 'doc-1' })),
    };
    const controller = new IntakeController(intake as unknown as IntakeService);
    const actor = makeActor(['document:create']);
    const dto = {
      analysisId: 'a1',
      draft: { title: '标题', content: '正文', tags: [] },
      visibility: { scope: 'private' as const },
      action: 'draft' as const,
    };

    await controller.commit(dto, actor);
    expect(intake.commit).toHaveBeenCalledWith(dto, actor);
  });
});
