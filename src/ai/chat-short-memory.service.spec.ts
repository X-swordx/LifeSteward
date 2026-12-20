import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatShortMemoryService } from './chat-short-memory.service.js';
import type { RedisService } from '../redis/redis.service.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function createRedis() {
  return {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
    del: vi.fn().mockResolvedValue(undefined),
  };
}

function createService(
  config: Record<string, string> = {},
  redis = createRedis(),
) {
  const service = new ChatShortMemoryService(
    createConfig(config),
    redis as unknown as RedisService,
  );
  return { service, redis };
}

describe('ChatShortMemoryService', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('默认 key / windowSize / TTL', async () => {
    const { service, redis } = createService();
    expect(service.windowSize).toBe(20);

    await service.save('u-1', 's-1', [{ role: 'user', content: '问' }]);

    expect(redis.set).toHaveBeenCalledWith(
      'kh:chat:u-1:s-1:messages',
      JSON.stringify([{ role: 'user', content: '问' }]),
      86400,
    );
  });

  it('自定义 prefix / maxMessages / ttl；非法配置回退默认', async () => {
    const custom = createService({
      CHAT_SHORT_MEMORY_KEY_PREFIX: '  test:prefix  ',
      CHAT_SHORT_MEMORY_MAX_MESSAGES: '3',
      CHAT_SHORT_MEMORY_TTL_SECONDS: '120',
    });
    expect(custom.service.windowSize).toBe(3);
    await custom.service.save('u-1', 's-1', [
      { role: 'user', content: '1' },
    ]);
    expect(custom.redis.set).toHaveBeenCalledWith(
      'test:prefix:u-1:s-1:messages',
      JSON.stringify([{ role: 'user', content: '1' }]),
      120,
    );

    const invalid = createService({
      CHAT_SHORT_MEMORY_MAX_MESSAGES: '0',
      CHAT_SHORT_MEMORY_TTL_SECONDS: 'nan',
    });
    expect(invalid.service.windowSize).toBe(20);
    await invalid.service.save('u-1', 's-1', [
      { role: 'user', content: '1' },
    ]);
    expect(invalid.redis.set).toHaveBeenCalledWith(
      'kh:chat:u-1:s-1:messages',
      expect.any(String),
      86400,
    );
  });

  it('tryLoad 命中解析为 WorkingMessage[] 并过滤脏数据', async () => {
    const redis = createRedis();
    redis.get.mockResolvedValue(
      JSON.stringify([
        { role: 'user', content: ' 问 ' },
        { role: 'system', content: '忽略' },
        { role: 'assistant', content: '答' },
      ]),
    );
    const { service } = createService({}, redis);

    await expect(service.tryLoad('u-1', 's-1')).resolves.toEqual([
      { role: 'user', content: '问' },
      { role: 'assistant', content: '答' },
    ]);
    expect(redis.get).toHaveBeenCalledWith('kh:chat:u-1:s-1:messages');
  });

  it('tryLoad 空串 / 非数组 / 非法 JSON / Redis 异常返回 null', async () => {
    const redis = createRedis();
    const { service } = createService({}, redis);

    redis.get.mockResolvedValue(null);
    await expect(service.tryLoad('u-1', 's-1')).resolves.toBeNull();

    redis.get.mockResolvedValue('');
    await expect(service.tryLoad('u-1', 's-1')).resolves.toBeNull();

    redis.get.mockResolvedValue('{"not":"array"}');
    await expect(service.tryLoad('u-1', 's-1')).resolves.toBeNull();

    redis.get.mockResolvedValue('not-json');
    await expect(service.tryLoad('u-1', 's-1')).resolves.toBeNull();

    redis.get.mockRejectedValue(new Error('redis down'));
    await expect(service.tryLoad('u-1', 's-1')).resolves.toBeNull();
  });

  it('save 只保留最后 maxMessages 条并 trim 内容', async () => {
    const { service, redis } = createService({
      CHAT_SHORT_MEMORY_MAX_MESSAGES: '2',
    });

    await service.save('u-1', 's-1', [
      { role: 'user', content: ' 1 ' },
      { role: 'assistant', content: '2' },
      { role: 'user', content: ' 3 ' },
    ]);

    expect(redis.set).toHaveBeenCalledWith(
      'kh:chat:u-1:s-1:messages',
      JSON.stringify([
        { role: 'assistant', content: '2' },
        { role: 'user', content: '3' },
      ]),
      86400,
    );
  });

  it('appendTurn 在历史上追加一问一答并截断窗口', async () => {
    const { service, redis } = createService({
      CHAT_SHORT_MEMORY_MAX_MESSAGES: '3',
    });

    await service.appendTurn(
      'u-1',
      's-1',
      [
        { role: 'assistant', content: '旧回答' },
        { role: 'user', content: '旧问题' },
      ],
      '新问题',
      '新回答',
    );

    expect(redis.set).toHaveBeenCalledWith(
      'kh:chat:u-1:s-1:messages',
      JSON.stringify([
        { role: 'user', content: '旧问题' },
        { role: 'user', content: '新问题' },
        { role: 'assistant', content: '新回答' },
      ]),
      86400,
    );
  });

  it('save / clear 异常只吞掉不抛出', async () => {
    const redis = createRedis();
    redis.set.mockRejectedValue(new Error('write fail'));
    redis.del.mockRejectedValue(new Error('del fail'));
    const { service } = createService({}, redis);

    await expect(
      service.save('u-1', 's-1', [{ role: 'user', content: '问' }]),
    ).resolves.toBeUndefined();
    await expect(service.clear('u-1', 's-1')).resolves.toBeUndefined();
  });

  it('clear 删除对应 key', async () => {
    const { service, redis } = createService();

    await service.clear('u-1', 's-1');

    expect(redis.del).toHaveBeenCalledWith('kh:chat:u-1:s-1:messages');
  });
});
