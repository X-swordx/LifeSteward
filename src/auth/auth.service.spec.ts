import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { UserService } from '../user/user.service.js';
import type { AuthUser } from './auth-user.interface.js';
import { AuthService } from './auth.service.js';
import type { EmailService } from './email.service.js';
import type { EmailActivationService } from './email-activation.service.js';
import type { PasswordResetService } from './password-reset.service.js';

function makeAuthUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: '10001',
    username: 'admin',
    realName: '管理员',
    email: null,
    avatar: null,
    roles: [RoleCode.ADMIN],
    permissions: [],
    teamIds: [],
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
    activateEmail: vi.fn(),
    findByEmail: vi.fn(),
    resetPasswordByEmail: vi.fn(async () => undefined),
  };

  const jwtService = {
    sign: vi.fn((payload: { type: string }) => `signed-${payload.type}`),
    verify: vi.fn(),
  };

  const config = {
    get: vi.fn((key: string, fallback?: string) => env[key] ?? fallback),
  };

  const emailService = {
    sendActivationEmail: vi.fn(),
    sendResetCodeEmail: vi.fn(),
  };

  const emailActivation = {
    createToken: vi.fn(),
    consumeToken: vi.fn(),
    deleteByToken: vi.fn(),
  };

  const passwordReset = {
    getTtl: vi.fn(),
    set: vi.fn(),
    verify: vi.fn(),
    delete: vi.fn(),
  };

  const service = new AuthService(
    userService as unknown as UserService,
    jwtService as unknown as JwtService,
    config as unknown as ConfigService,
    emailService as unknown as EmailService,
    emailActivation as unknown as EmailActivationService,
    passwordReset as unknown as PasswordResetService,
  );

  return {
    service,
    userService,
    jwtService,
    config,
    emailService,
    emailActivation,
    passwordReset,
  };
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

  it('register：开关关闭 → 直接注册成功，不发邮件', async () => {
    const { service, userService, emailService, emailActivation } =
      createService();
    userService.register.mockResolvedValue({
      userId: '10001',
      emailVerificationRequired: false,
    });

    await expect(
      service.register({
        username: 'newbie',
        password: '123456',
        email: 'newbie@example.com',
      }),
    ).resolves.toEqual({ userId: '10001', message: '注册成功，请登录' });
    expect(userService.register).toHaveBeenCalledWith({
      username: 'newbie',
      password: '123456',
      email: 'newbie@example.com',
      requireEmailVerification: false,
    });
    expect(emailActivation.createToken).not.toHaveBeenCalled();
    expect(emailService.sendActivationEmail).not.toHaveBeenCalled();
  });

  it('register：开关打开 → 创建 token 并发送激活邮件', async () => {
    const { service, userService, emailService, emailActivation } =
      createService({ REQUIRE_EMAIL_VERIFICATION: 'true' });
    userService.register.mockResolvedValue({
      userId: '10001',
      emailVerificationRequired: true,
    });
    emailActivation.createToken.mockResolvedValue('token-1');
    emailService.sendActivationEmail.mockResolvedValue(undefined);

    await expect(
      service.register({
        username: 'newbie',
        password: '123456',
        email: 'newbie@example.com',
      }),
    ).resolves.toEqual({
      userId: '10001',
      message: '注册成功，请查收邮件激活账户',
      emailVerificationRequired: true,
    });
    expect(userService.register).toHaveBeenCalledWith({
      username: 'newbie',
      password: '123456',
      email: 'newbie@example.com',
      requireEmailVerification: true,
    });
    expect(emailActivation.createToken).toHaveBeenCalledWith('10001');
    expect(emailService.sendActivationEmail).toHaveBeenCalledWith(
      'newbie@example.com',
      'newbie',
      'token-1',
    );
  });

  it('register：激活邮件发送失败 → 删除 token 并抛 400', async () => {
    const { service, userService, emailService, emailActivation } =
      createService({ REQUIRE_EMAIL_VERIFICATION: 'true' });
    userService.register.mockResolvedValue({
      userId: '10001',
      emailVerificationRequired: true,
    });
    emailActivation.createToken.mockResolvedValue('token-1');
    emailService.sendActivationEmail.mockRejectedValue(new Error('smtp down'));

    await expect(
      service.register({
        username: 'newbie',
        password: '123456',
        email: 'newbie@example.com',
      }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.register({
        username: 'newbie',
        password: '123456',
        email: 'newbie@example.com',
      }),
    ).rejects.toThrow('激活邮件发送失败，请稍后再试');
    expect(emailActivation.deleteByToken).toHaveBeenCalledWith('token-1');
  });

  it('verifyEmail：token 无效 400；有效则激活用户', async () => {
    const { service, userService, emailActivation } = createService();
    emailActivation.consumeToken.mockResolvedValue(null);
    await expect(service.verifyEmail('bad')).rejects.toThrow(
      '激活链接无效或已过期',
    );

    emailActivation.consumeToken.mockResolvedValue('10001');
    userService.activateEmail.mockResolvedValue('账户激活成功，请登录');
    await expect(service.verifyEmail('good')).resolves.toEqual({
      message: '账户激活成功，请登录',
    });
    expect(userService.activateEmail).toHaveBeenCalledWith('10001');
  });

  it('sendResetCode：未注册邮箱 404', async () => {
    const { service, userService, emailService } = createService();
    userService.findByEmail.mockResolvedValue(null);

    await expect(
      service.sendResetCode({ email: 'ghost@example.com' }),
    ).rejects.toThrow('该邮箱未注册');
    expect(emailService.sendResetCodeEmail).not.toHaveBeenCalled();
  });

  it('sendResetCode：距上次发送不足 60s → 400', async () => {
    const { service, userService, emailService, passwordReset } =
      createService();
    userService.findByEmail.mockResolvedValue({
      id: '10001',
      username: 'admin',
    });
    passwordReset.getTtl.mockResolvedValue(570);

    await expect(
      service.sendResetCode({ email: 'a@example.com' }),
    ).rejects.toThrow('验证码已发送，请稍后再试');
    expect(passwordReset.set).not.toHaveBeenCalled();
    expect(emailService.sendResetCodeEmail).not.toHaveBeenCalled();
  });

  it('sendResetCode：无冷却时生成 6 位码并发送', async () => {
    const { service, userService, emailService, passwordReset } =
      createService();
    userService.findByEmail.mockResolvedValue({
      id: '10001',
      username: 'admin',
    });
    passwordReset.getTtl.mockResolvedValue(-2);
    emailService.sendResetCodeEmail.mockResolvedValue(undefined);

    await expect(
      service.sendResetCode({ email: 'a@example.com' }),
    ).resolves.toEqual({ message: '验证码已发送' });
    expect(passwordReset.set).toHaveBeenCalledWith(
      'a@example.com',
      expect.stringMatching(/^\d{6}$/),
    );
    expect(emailService.sendResetCodeEmail).toHaveBeenCalledWith(
      'a@example.com',
      'admin',
      expect.stringMatching(/^\d{6}$/),
    );
  });

  it('sendResetCode：发信失败清理验证码并抛 400', async () => {
    const { service, userService, emailService, passwordReset } =
      createService();
    userService.findByEmail.mockResolvedValue({
      id: '10001',
      username: 'admin',
    });
    passwordReset.getTtl.mockResolvedValue(-2);
    emailService.sendResetCodeEmail.mockRejectedValue(new Error('smtp down'));

    await expect(
      service.sendResetCode({ email: 'a@example.com' }),
    ).rejects.toThrow('邮件发送失败，请稍后再试');
    expect(passwordReset.delete).toHaveBeenCalledWith('a@example.com');
  });

  it('resetPasswordByEmail：验证码错误 400，成功改密并删码', async () => {
    const { service, userService, passwordReset } = createService();
    passwordReset.verify.mockResolvedValue(false);

    await expect(
      service.resetPasswordByEmail({
        email: 'a@example.com',
        code: '000000',
        newPassword: 'abcdef',
      }),
    ).rejects.toThrow('验证码错误或已过期');
    expect(userService.resetPasswordByEmail).not.toHaveBeenCalled();
    expect(passwordReset.delete).not.toHaveBeenCalled();

    passwordReset.verify.mockResolvedValue(true);
    await expect(
      service.resetPasswordByEmail({
        email: 'a@example.com',
        code: '123456',
        newPassword: 'abcdef',
      }),
    ).resolves.toEqual({ message: '密码重置成功，请登录' });
    expect(userService.resetPasswordByEmail).toHaveBeenCalledWith(
      'a@example.com',
      'abcdef',
    );
    expect(passwordReset.delete).toHaveBeenCalledWith('a@example.com');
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
