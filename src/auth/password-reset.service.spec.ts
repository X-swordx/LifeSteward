import { describe, expect, it, vi } from 'vitest';
import { RedisService } from '../redis/redis.service.js';
import {
  PasswordResetService,
  RESET_CODE_COOLDOWN_SECONDS,
  RESET_CODE_TTL_SECONDS,
} from './password-reset.service.js';

function createService() {
  const redis = {
    get: vi.fn(),
    set: vi.fn(async () => undefined),
    del: vi.fn(async () => undefined),
    ttl: vi.fn(),
  };
  const service = new PasswordResetService(
    redis as unknown as RedisService,
  );
  return { service, redis };
}

describe('PasswordResetService', () => {
  it('set：邮箱小写作为 key，TTL 10 分钟', async () => {
    const { service, redis } = createService();

    await service.set('Foo@Example.COM', '123456');

    expect(redis.set).toHaveBeenCalledWith(
      'password:reset:code:foo@example.com',
      '123456',
      RESET_CODE_TTL_SECONDS,
    );
    expect(RESET_CODE_TTL_SECONDS).toBe(10 * 60);
    expect(RESET_CODE_COOLDOWN_SECONDS).toBe(60);
  });

  it('get / getTtl：同样按小写邮箱读取', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue('123456');
    redis.ttl.mockResolvedValue(540);

    await expect(service.get('Foo@Example.COM')).resolves.toBe('123456');
    await expect(service.getTtl('Foo@Example.COM')).resolves.toBe(540);
    expect(redis.get).toHaveBeenCalledWith(
      'password:reset:code:foo@example.com',
    );
    expect(redis.ttl).toHaveBeenCalledWith(
      'password:reset:code:foo@example.com',
    );
  });

  it('verify：命中返回 true，未命中或码不符返回 false', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValueOnce('123456');
    await expect(
      service.verify('foo@example.com', '123456'),
    ).resolves.toBe(true);

    redis.get.mockResolvedValueOnce('123456');
    await expect(
      service.verify('foo@example.com', '000000'),
    ).resolves.toBe(false);

    redis.get.mockResolvedValueOnce(null);
    await expect(
      service.verify('foo@example.com', '123456'),
    ).resolves.toBe(false);
  });

  it('delete：删除小写邮箱 key', async () => {
    const { service, redis } = createService();

    await service.delete('Foo@Example.COM');

    expect(redis.del).toHaveBeenCalledWith(
      'password:reset:code:foo@example.com',
    );
  });
});
