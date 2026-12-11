import { UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { UserService } from '../user/user.service.js';
import type { AuthUser } from './auth-user.interface.js';
import { AuthService } from './auth.service.js';

function makeAuthUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: '10001',
    username: 'admin',
    realName: '管理员',
    email: null,
    avatar: null,
    roles: [RoleCode.ADMIN],
    ...overrides,
  };
}

function createService(env: Record<string, string> = {}) {
  const userService = {
    validateCredentials: vi.fn(),
    touchLastLogin: vi.fn(async () => undefined),
    register: vi.fn(),
    buildAuthUser: vi.fn(),
    getUserIdsByRoleCode: vi.fn(),
  };

  const jwtService = {
    sign: vi.fn((payload: { type: string }) => `signed-${payload.type}`),
    verify: vi.fn(),
  };

  const config = {
    get: vi.fn((key: string, fallback: string) => env[key] ?? fallback),
  };

  const service = new AuthService(
    userService as unknown as UserService,
    jwtService as unknown as JwtService,
    config as unknown as ConfigService,
  );

  return { service, userService, jwtService, config };
}

describe('AuthService', () => {
  it('login：签发 access / refresh 双 token 并刷新最后登录时间', async () => {
    const { service, userService, jwtService } = createService();
    const user = makeAuthUser();
    userService.validateCredentials.mockResolvedValue(user);

    const result = await service.login({
      username: 'admin',
      password: '123456',
    });

    expect(userService.validateCredentials).toHaveBeenCalledWith(
      'admin',
      '123456',
    );
    expect(userService.touchLastLogin).toHaveBeenCalledWith('10001');
    expect(result).toMatchObject({
      tokenType: 'Bearer',
      expiresIn: 7200,
      userInfo: user,
    });
    expect(result.accessToken).toBe('signed-access');
    expect(result.refreshToken).toBe('signed-refresh');
    expect(jwtService.sign).toHaveBeenNthCalledWith(
      1,
      { sub: '10001', username: 'admin', type: 'access' },
      { expiresIn: '2h' },
    );
    expect(jwtService.sign).toHaveBeenNthCalledWith(
      2,
      { sub: '10001', username: 'admin', type: 'refresh' },
      { expiresIn: '7d' },
    );
  });

  it('login：凭证校验失败时不刷新登录时间', async () => {
    const { service, userService } = createService();
    userService.validateCredentials.mockRejectedValue(
      new UnauthorizedException('用户名或密码错误'),
    );

    await expect(
      service.login({ username: 'admin', password: 'bad' }),
    ).rejects.toThrow('用户名或密码错误');
    expect(userService.touchLastLogin).not.toHaveBeenCalled();
  });

  it('expiresIn：按单位换算，非法值回落 7200', async () => {
    const minutes = createService({ JWT_ACCESS_EXPIRES: '30m' });
    minutes.userService.validateCredentials.mockResolvedValue(makeAuthUser());
    await expect(
      minutes.service.login({ username: 'admin', password: '123456' }),
    ).resolves.toMatchObject({ expiresIn: 1800 });

    const fallback = createService({ JWT_ACCESS_EXPIRES: 'abc' });
    fallback.userService.validateCredentials.mockResolvedValue(makeAuthUser());
    await expect(
      fallback.service.login({ username: 'admin', password: '123456' }),
    ).resolves.toMatchObject({ expiresIn: 7200 });
  });

  it('register：返回用户 ID 与提示语', async () => {
    const { service, userService } = createService();
    userService.register.mockResolvedValue({ userId: '10001' });

    await expect(
      service.register({ username: 'newbie', password: '123456' }),
    ).resolves.toEqual({ userId: '10001', message: '注册成功，请登录' });
    expect(userService.register).toHaveBeenCalledWith({
      username: 'newbie',
      password: '123456',
    });
  });

  it('refresh：有效 refresh token 重建用户并重新签发双 token', async () => {
    const { service, jwtService, userService } = createService();
    jwtService.verify.mockReturnValue({
      sub: '10001',
      username: 'admin',
      type: 'refresh',
    });
    const user = makeAuthUser();
    userService.buildAuthUser.mockResolvedValue(user);

    const result = await service.refresh('refresh-token');

    expect(jwtService.verify).toHaveBeenCalledWith('refresh-token');
    expect(userService.buildAuthUser).toHaveBeenCalledWith('10001');
    expect(result.accessToken).toBe('signed-access');
    expect(result.refreshToken).toBe('signed-refresh');
    expect(result.userInfo).toBe(user);
  });

  it('refresh：验签失败 / 类型不是 refresh → 401', async () => {
    const { service, jwtService } = createService();
    jwtService.verify.mockImplementationOnce(() => {
      throw new Error('jwt expired');
    });

    await expect(service.refresh('bad')).rejects.toThrow(
      'refresh token 无效或已过期',
    );

    jwtService.verify.mockReturnValueOnce({
      sub: '10001',
      username: 'admin',
      type: 'access',
    });
    await expect(service.refresh('access-token')).rejects.toThrow(
      '无效的 refresh token',
    );
  });

  it('getMe / getReviewerIds：透传用户服务', async () => {
    const { service, userService } = createService();
    const user = makeAuthUser();
    userService.buildAuthUser.mockResolvedValue(user);
    userService.getUserIdsByRoleCode.mockResolvedValue(['10001']);

    await expect(service.getMe('10001')).resolves.toBe(user);
    await expect(service.getReviewerIds()).resolves.toEqual(['10001']);
    expect(userService.getUserIdsByRoleCode).toHaveBeenCalledWith(
      RoleCode.REVIEWER,
    );
  });
});
