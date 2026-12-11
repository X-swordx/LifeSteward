import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { describe, expect, it, vi } from 'vitest';
import { IS_PUBLIC_KEY } from './decorators/public.decorator.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';

function makeContext(): ExecutionContext {
  return {
    getHandler: () => function handler() {},
    getClass: () => class Controller {},
    switchToHttp: () => ({ getRequest: () => ({}) }),
  } as unknown as ExecutionContext;
}

function createGuard(isPublic: boolean) {
  const reflector = {
    getAllAndOverride: vi.fn(() => isPublic),
  };
  const guard = new JwtAuthGuard(reflector as unknown as Reflector);

  // 父类 passport 的 canActivate 会触发真实策略，单元测试里用 spy 隔离
  const passportProto = Object.getPrototypeOf(JwtAuthGuard.prototype) as {
    canActivate: (context: ExecutionContext) => Promise<boolean>;
  };
  const superCanActivate = vi
    .spyOn(passportProto, 'canActivate')
    .mockResolvedValue(true);

  return { guard, reflector, superCanActivate };
}

describe('JwtAuthGuard', () => {
  it('@Public 接口直接放行，不进入 passport 验签', async () => {
    const { guard, reflector, superCanActivate } = createGuard(true);

    expect(guard.canActivate(makeContext())).toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith(
      IS_PUBLIC_KEY,
      expect.any(Array),
    );
    expect(superCanActivate).not.toHaveBeenCalled();
  });

  it('非 @Public 接口交给 passport 校验', async () => {
    const { guard, superCanActivate } = createGuard(false);
    const context = makeContext();

    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(superCanActivate).toHaveBeenCalledWith(context);
  });

  it('handleRequest：无用户 / 验签失败统一 401', () => {
    const { guard } = createGuard(false);

    expect(() => guard.handleRequest(null, null)).toThrow(
      UnauthorizedException,
    );
    expect(() => guard.handleRequest(null, null)).toThrow(
      '未登录或 token 已失效',
    );

    const err = new Error('jwt malformed');
    expect(() => guard.handleRequest(err, undefined)).toThrow(err);
  });

  it('handleRequest：校验通过返回用户', () => {
    const { guard } = createGuard(false);
    const user = { userId: '10001' };

    expect(guard.handleRequest(null, user)).toBe(user);
  });
});
