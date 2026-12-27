import { NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { ChatSessionService } from './chat-session.service.js';
import type { ChatShortMemoryService } from './chat-short-memory.service.js';
import type { ChatLongMemoryService } from './chat-long-memory.service.js';
import { AiMessageEntity } from './entities/ai-message.entity.js';
import { AiSessionEntity } from './entities/ai-session.entity.js';
import type { ChatSource } from './chat.types.js';

function createEm() {
  return {
    findAndCount: vi.fn(),
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn((_entity: unknown, data: unknown) => data),
    save: vi.fn(async (value: unknown) => value),
    delete: vi.fn().mockResolvedValue({ affected: 1 }),
  };
}

function createService() {
  const em = createEm();
  const shortMemory = { clear: vi.fn().mockResolvedValue(undefined) };
  const longMemory = { clearSession: vi.fn().mockResolvedValue(undefined) };
  const service = new ChatSessionService(
    em as unknown as EntityManager,
    shortMemory as unknown as ChatShortMemoryService,
    longMemory as unknown as ChatLongMemoryService,
  );
  return { service, em, shortMemory, longMemory };
}

function source(index = 1): ChatSource {
  return {
    index,
    documentId: 'doc-1',
    documentTitle: '文档',
    heading: '标题',
    excerpt: '摘录',
    score: 0.9,
  };
}

function session(overrides: Partial<AiSessionEntity> = {}): AiSessionEntity {
  return {
    id: 's-1',
    userId: 'u-1',
    title: '旧标题',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('ChatSessionService', () => {
  it('pageMine 默认分页并按 updatedAt 倒序查询当前用户', async () => {
    const { service, em } = createService();
    const items = [session()];
    em.findAndCount.mockResolvedValue([items, 5]);

    await expect(service.pageMine('u-1', {})).resolves.toEqual({
      items,
      total: 5,
      page: 1,
      pageSize: 20,
    });
    expect(em.findAndCount).toHaveBeenCalledWith(AiSessionEntity, {
      where: { userId: 'u-1' },
      order: { updatedAt: 'DESC' },
      skip: 0,
      take: 20,
    });
  });

  it('pageMine 按页码计算 skip 并回传 page/pageSize', async () => {
    const { service, em } = createService();
    em.findAndCount.mockResolvedValue([[], 0]);

    await expect(
      service.pageMine('u-1', { page: 2, pageSize: 10 }),
    ).resolves.toEqual({ items: [], total: 0, page: 2, pageSize: 10 });
    expect(em.findAndCount).toHaveBeenCalledWith(AiSessionEntity, {
      where: { userId: 'u-1' },
      order: { updatedAt: 'DESC' },
      skip: 10,
      take: 10,
    });
  });

  it('create 无标题时使用默认标题「新对话」并生成字符串 id', async () => {
    const { service, em } = createService();

    const created = await service.create('u-1', {});

    expect(created.title).toBe('新对话');
    expect(created.userId).toBe('u-1');
    expect(typeof created.id).toBe('string');
    expect(created.id.length).toBeGreaterThan(0);
    expect(em.save).toHaveBeenCalledWith(created);
  });

  it('create 会 trim 标题并截断到 80 字符', async () => {
    const { service } = createService();

    const trimmed = await service.create('u-1', { title: '  入职咨询  ' });
    expect(trimmed.title).toBe('入职咨询');

    const long = await service.create('u-1', { title: 'a'.repeat(100) });
    expect(long.title).toBe('a'.repeat(80));
  });

  it('rename 校验归属后 trim + 截断并保存', async () => {
    const { service, em } = createService();
    const owned = session();
    em.findOne.mockResolvedValue(owned);

    const result = await service.rename('u-1', 's-1', {
      title: `  ${'标'.repeat(90)}  `,
    });

    expect(em.findOne).toHaveBeenCalledWith(AiSessionEntity, {
      where: { id: 's-1', userId: 'u-1' },
    });
    expect(result.title).toBe('标'.repeat(80));
    expect(em.save).toHaveBeenCalledWith(owned);
  });

  it('rename 会话不存在或不属于当前用户时抛 404 且不保存', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(
      service.rename('u-1', 's-other', { title: '新标题' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(em.save).not.toHaveBeenCalled();
  });

  it('remove 先删消息再删会话，并清理短期记忆与会话层长期记忆', async () => {
    const { service, em, shortMemory, longMemory } = createService();
    em.findOne.mockResolvedValue(session());

    await expect(service.remove('u-1', 's-1')).resolves.toEqual({
      message: '已删除',
    });
    expect(em.delete).toHaveBeenNthCalledWith(1, AiMessageEntity, {
      sessionId: 's-1',
    });
    expect(em.delete).toHaveBeenNthCalledWith(2, AiSessionEntity, {
      id: 's-1',
    });
    expect(shortMemory.clear).toHaveBeenCalledWith('u-1', 's-1');
    expect(longMemory.clearSession).toHaveBeenCalledWith('u-1', 's-1');
  });

  it('remove 会话不存在时抛 404 且不执行删除', async () => {
    const { service, em, shortMemory, longMemory } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(service.remove('u-1', 's-other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(em.delete).not.toHaveBeenCalled();
    expect(shortMemory.clear).not.toHaveBeenCalled();
    expect(longMemory.clearSession).not.toHaveBeenCalled();
  });

  it('listMessages 先校验归属，再按 createdAt/id 升序查消息', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(session());
    const messages = [{ id: 'm-1' }];
    em.find.mockResolvedValue(messages);

    await expect(service.listMessages('u-1', 's-1')).resolves.toBe(messages);
    expect(em.findOne).toHaveBeenCalledWith(AiSessionEntity, {
      where: { id: 's-1', userId: 'u-1' },
    });
    expect(em.find).toHaveBeenCalledWith(AiMessageEntity, {
      where: { sessionId: 's-1' },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
  });

  it('listMessages 访问别人的会话抛 404 且不查询消息', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(service.listMessages('u-1', 's-other')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(em.find).not.toHaveBeenCalled();
  });

  it('listRecentMessages 校验归属，倒序取最近 N 条后反转成时间正序', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(session());
    em.find.mockResolvedValue([
      { id: 'm-5', role: 'assistant' },
      { id: 'm-4', role: 'user' },
      { id: 'm-3', role: 'assistant' },
    ]);

    const rows = await service.listRecentMessages('u-1', 's-1', 3);

    expect(em.findOne).toHaveBeenCalledWith(AiSessionEntity, {
      where: { id: 's-1', userId: 'u-1' },
    });
    expect(em.find).toHaveBeenCalledWith(AiMessageEntity, {
      where: { sessionId: 's-1' },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 3,
    });
    expect(rows.map((row: { id: string }) => row.id)).toEqual([
      'm-3',
      'm-4',
      'm-5',
    ]);
  });

  it('listRecentMessages limit < 1 时至少取 1 条', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(session());
    em.find.mockResolvedValue([]);

    await service.listRecentMessages('u-1', 's-1', 0);

    expect(em.find).toHaveBeenCalledWith(AiMessageEntity, {
      where: { sessionId: 's-1' },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 1,
    });
  });

  it('listRecentMessages 访问别人的会话抛 404 且不查询消息', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(
      service.listRecentMessages('u-1', 's-other', 10),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(em.find).not.toHaveBeenCalled();
  });

  it('appendTurn 无 sessionId：自动建会话、标题来自问题并保存两条消息', async () => {
    const { service, em } = createService();

    const result = await service.appendTurn(
      'u-1',
      undefined,
      '  入职  流程\n怎么走  ',
      '回答内容',
      [],
    );

    expect(result.title).toBe('入职 流程 怎么走');
    expect(result.userId).toBe('u-1');
    expect(em.create).toHaveBeenCalledTimes(3);

    const sessionCreate = em.create.mock.calls[0]?.[1] as {
      id: string;
      userId: string;
      title: string;
    };
    expect(em.create.mock.calls[0]?.[0]).toBe(AiSessionEntity);
    expect(sessionCreate.title).toBe('入职 流程 怎么走');
    expect(sessionCreate.userId).toBe('u-1');
    expect(typeof sessionCreate.id).toBe('string');

    const savedMessages = em.save.mock.calls.at(-1)?.[0] as AiMessageEntity[];
    expect(Array.isArray(savedMessages)).toBe(true);
    expect(savedMessages).toHaveLength(2);
    expect(savedMessages[0].role).toBe('user');
    expect(savedMessages[0].content).toBe('  入职  流程\n怎么走  ');
    expect(savedMessages[0].sessionId).toBe(result.id);
    expect(savedMessages[0].sources).toBeUndefined();
    expect(savedMessages[1].role).toBe('assistant');
    expect(savedMessages[1].content).toBe('回答内容');
    expect(savedMessages[1].sources).toBeNull();
    expect(savedMessages[1].sessionId).toBe(result.id);
  });

  it('appendTurn 已有「新对话」会话：标题改为问题标题并刷新 updatedAt', async () => {
    const { service, em } = createService();
    const oldUpdatedAt = new Date('2026-01-01T00:00:00Z');
    const owned = session({ title: '新对话', updatedAt: oldUpdatedAt });
    em.findOne.mockResolvedValue(owned);

    const question = '问'.repeat(40);
    const result = await service.appendTurn(
      'u-1',
      's-1',
      question,
      '回答',
      [source()],
    );

    expect(result.title).toBe(`${'问'.repeat(30)}…`);
    expect(result.updatedAt.getTime()).toBeGreaterThan(
      oldUpdatedAt.getTime(),
    );
    expect(em.create).toHaveBeenCalledTimes(2);
    expect(em.find).toHaveBeenCalledTimes(0);
    const savedMessages = em.save.mock.calls.at(-1)?.[0] as AiMessageEntity[];
    expect(savedMessages[0].sessionId).toBe('s-1');
    expect(savedMessages[1].sources).toEqual([source()]);
    const sessionUpdate = em.save.mock.calls[0]?.[0] as AiSessionEntity;
    expect(sessionUpdate.title).toBe(`${'问'.repeat(30)}…`);
  });

  it('appendTurn 已有自定义标题会话：保留标题不变', async () => {
    const { service, em } = createService();
    const owned = session({ title: '自定义标题' });
    em.findOne.mockResolvedValue(owned);

    const result = await service.appendTurn(
      'u-1',
      's-1',
      '新的问题',
      '回答',
      [],
    );

    expect(result.title).toBe('自定义标题');
    expect(em.create).toHaveBeenCalledTimes(2);
  });

  it('appendTurn 标题边界：30 字不截断，31 字截断为 30 + …', async () => {
    const { service } = createService();

    const exact = await service.appendTurn(
      'u-1',
      undefined,
      '字'.repeat(30),
      '回答',
      [],
    );
    expect(exact.title).toBe('字'.repeat(30));

    const overflow = await service.appendTurn(
      'u-1',
      undefined,
      '字'.repeat(31),
      '回答',
      [],
    );
    expect(overflow.title).toBe(`${'字'.repeat(30)}…`);
  });

  it('appendTurn 空问题直接调用时标题回落为「新对话」', async () => {
    const { service } = createService();

    const result = await service.appendTurn('u-1', undefined, '   ', '回答', []);

    expect(result.title).toBe('新对话');
  });

  it('appendTurn 使用别人的 sessionId：抛 404 且不写会话与消息', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(
      service.appendTurn('u-1', 's-other', '问题', '回答', [source()]),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(em.create).not.toHaveBeenCalled();
    expect(em.save).not.toHaveBeenCalled();
  });
  it('touchTitle 默认标题会话用问题标题覆盖并保存', async () => {
    const { service, em } = createService();
    const owned = session({ title: '新对话' });
    em.findOne.mockResolvedValue(owned);

    const result = await service.touchTitle('u-1', 's-1', '  入职  流程  ');

    expect(em.findOne).toHaveBeenCalledWith(AiSessionEntity, {
      where: { id: 's-1', userId: 'u-1' },
    });
    expect(result.title).toBe('入职 流程');
    expect(em.save).toHaveBeenCalledWith(owned);
  });

  it('touchTitle 自定义标题会话保持不变', async () => {
    const { service, em } = createService();
    const owned = session({ title: '我的标题' });
    em.findOne.mockResolvedValue(owned);

    const result = await service.touchTitle('u-1', 's-1', '新的问题');

    expect(result.title).toBe('我的标题');
    expect(em.save).toHaveBeenCalledWith(owned);
  });

  it('touchTitle 会话不存在或不属于当前用户时抛 404 且不保存', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(
      service.touchTitle('u-1', 's-other', '问题'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(em.save).not.toHaveBeenCalled();
  });
});
