import { describe, expect, it, vi } from 'vitest';
import { RedisService } from '../redis/redis.service.js';
import {
  ACTIVATION_TOKEN_TTL_SECONDS,
  EmailActivationService,
} from './email-activation.service.js';

function createService() {
  const redis = {
    get: vi.fn(),
    set: vi.fn(async () => undefined),
    del: vi.fn(async () => undefined),
    ttl: vi.fn(),
  };
  const service = new EmailActivationService(
    redis as unknown as RedisService,
  );
  return { service, redis };
}

describe('EmailActivationService', () => {
  it('createToken：生成 64 位十六进制 token，双 key 各设 24h TTL', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue(null);

    const token = await service.createToken('10001');

    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(redis.set).toHaveBeenNthCalledWith(
      1,
      `email:activation:token:${token}`,
      '10001',
      ACTIVATION_TOKEN_TTL_SECONDS,
    );
    expect(redis.set).toHaveBeenNthCalledWith(
      2,
      'email:activation:user:10001',
      token,
      ACTIVATION_TOKEN_TTL_SECONDS,
    );
    expect(ACTIVATION_TOKEN_TTL_SECONDS).toBe(24 * 3600);
  });

  it('createToken：重发时先作废旧 token', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue('old-token');

    await service.createToken('10001');

    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:token:old-token',
    );
    expect(redis.set).toHaveBeenCalledTimes(2);
  });

  it('consumeToken：命中时返回 userId 并删除双 key', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue('10001');

    await expect(service.consumeToken('token-1')).resolves.toBe('10001');
    expect(redis.get).toHaveBeenCalledWith(
      'email:activation:token:token-1',
    );
    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:token:token-1',
    );
    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:user:10001',
    );
  });

  it('consumeToken：无效或已过期 token → null，不删 key', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue(null);

    await expect(service.consumeToken('bad')).resolves.toBeNull();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('deleteByToken：清理 token 与反查 key', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue('10001');

    await service.deleteByToken('token-1');

    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:token:token-1',
    );
    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:user:10001',
    );
  });

  it('deleteByToken：token 不存在时只删 token key', async () => {
    const { service, redis } = createService();
    redis.get.mockResolvedValue(null);

    await service.deleteByToken('missing');

    expect(redis.del).toHaveBeenCalledTimes(1);
    expect(redis.del).toHaveBeenCalledWith(
      'email:activation:token:missing',
    );
  });
});
