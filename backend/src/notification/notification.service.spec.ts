import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { NotificationService } from './notification.service.js';
import type { NotificationEntity } from './notification.entity.js';

function createService() {
  const em = {
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({
      ...data,
    })),
    save: vi.fn(async (value: unknown) => value),
    find: vi.fn(),
    findAndCount: vi.fn(),
    count: vi.fn(),
    findOne: vi.fn(),
    update: vi.fn(async () => ({ affected: 1 })),
  };
  const service = new NotificationService(em as unknown as EntityManager);
  return { service, em };
}

function notif(overrides: Partial<NotificationEntity> = {}): NotificationEntity {
  return {
    id: 'n1',
    userId: 'u1',
    type: 'like',
    title: '标题',
    content: null,
    documentId: null,
    senderId: null,
    senderName: null,
    isRead: false,
    createdAt: new Date('2026-01-01'),
    ...overrides,
  } as NotificationEntity;
}

describe('NotificationService', () => {
  it('notify 无 userId 直接返回 null；否则截断超长字段后保存', async () => {
    const { service, em } = createService();

    await expect(
      service.notify({ userId: '', type: 'system', title: 'x' }),
    ).resolves.toBeNull();
    expect(em.save).not.toHaveBeenCalled();

    await service.notify({
      userId: 'u1',
      type: 'comment',
      title: 'a'.repeat(150),
      content: 'b'.repeat(2100),
      documentId: 'd1',
      senderId: 'u2',
      senderName: 'c'.repeat(80),
    });

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect((payload.title as string).length).toBe(100);
    expect((payload.content as string).length).toBe(2000);
    expect((payload.senderName as string).length).toBe(50);
    expect(payload.isRead).toBe(false);
    expect(payload.documentId).toBe('d1');
  });

  it('list 分页参数换算正确', async () => {
    const { service, em } = createService();
    em.findAndCount.mockResolvedValue([[notif()], 1]);

    const result = await service.list('u1', 3, 10);

    expect(em.findAndCount).toHaveBeenCalledWith(expect.any(Function), {
      where: { userId: 'u1' },
      order: { createdAt: 'DESC' },
      skip: 20,
      take: 10,
    });
    expect(result).toMatchObject({ total: 1, page: 3, pageSize: 10 });
  });

  it('unreadCount 只统计未读', async () => {
    const { service, em } = createService();
    em.count.mockResolvedValue(4);

    await expect(service.unreadCount('u1')).resolves.toEqual({ count: 4 });
    expect(em.count).toHaveBeenCalledWith(expect.any(Function), {
      where: { userId: 'u1', isRead: false },
    });
  });

  it('markRead 不存在 → 404；未读才保存；已读不重复写', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(null);
    await expect(service.markRead('u1', 'n404')).rejects.toThrow('通知不存在');

    const unread = notif({ isRead: false });
    em.findOne.mockResolvedValueOnce(unread);
    const marked = await service.markRead('u1', 'n1');
    expect(marked.isRead).toBe(true);
    expect(em.save).toHaveBeenCalledTimes(1);

    const read = notif({ isRead: true });
    em.findOne.mockResolvedValueOnce(read);
    await service.markRead('u1', 'n1');
    expect(em.save).toHaveBeenCalledTimes(1);
  });

  it('markAllRead 更新当前用户全部未读', async () => {
    const { service, em } = createService();
    await expect(service.markAllRead('u1')).resolves.toEqual({ ok: true });
    expect(em.update).toHaveBeenCalledWith(
      expect.any(Function),
      { userId: 'u1', isRead: false },
      { isRead: true },
    );
  });

  it('broadcast 标题/内容为空 → 400', async () => {
    const { service } = createService();
    await expect(
      service.broadcast({ title: ' ', content: '正文' }, { userId: 'a', name: '管理员' }),
    ).rejects.toThrow('标题和内容不能为空');
    await expect(
      service.broadcast({ title: '标题', content: '' }, { userId: 'a', name: '管理员' }),
    ).rejects.toThrow('标题和内容不能为空');
  });

  it('broadcast 指定 userIds 但无有效用户 → 400', async () => {
    const { service, em } = createService();
    em.find.mockResolvedValueOnce([]);

    await expect(
      service.broadcast(
        { title: '通知', content: '内容', userIds: ['u404'] },
        { userId: 'a', name: '管理员' },
      ),
    ).rejects.toThrow('没有可接收的用户');
  });

  it('broadcast 给有效用户各建一条 system 通知并截断', async () => {
    const { service, em } = createService();
    em.find.mockResolvedValueOnce([{ id: 'u1' }, { id: 'u2' }]);

    const result = await service.broadcast(
      { title: ` ${'标'.repeat(120)} `, content: ` ${'内'.repeat(2100)} ` },
      { userId: 'admin', name: '管'.repeat(80) },
    );

    expect(result).toEqual({ count: 2 });
    const rows = em.save.mock.calls[0]![0] as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      userId: 'u1',
      type: 'system',
      senderId: 'admin',
      isRead: false,
    });
    expect((rows[0]!.title as string).length).toBe(100);
    expect((rows[0]!.content as string).length).toBe(2000);
    expect((rows[0]!.senderName as string).length).toBe(50);
  });

  it('broadcast 不指定 userIds 时发给全部未删除启用用户', async () => {
    const { service, em } = createService();
    em.find.mockResolvedValueOnce([{ id: 'u1' }]);

    const result = await service.broadcast(
      { title: '通知', content: '内容' },
      { userId: 'admin', name: '管理员' },
    );

    expect(result).toEqual({ count: 1 });
    expect(em.find).toHaveBeenCalledWith(expect.any(Function), {
      where: { deleted: false, status: 1 },
    });
  });
});
