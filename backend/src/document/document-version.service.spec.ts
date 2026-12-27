import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentVersionService } from './document-version.service.js';
import { DocumentStatus } from './document-status.js';
import type { DocumentEntity } from './entities/document.entity.js';
import { DocumentVersionEntity } from './entities/document-version.entity.js';

function createService() {
  const em = {
    count: vi.fn(),
    find: vi.fn(),
    findOne: vi.fn(),
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({
      ...data,
    })),
    save: vi.fn(async (value: unknown) => value),
  };
  const service = new DocumentVersionService(em as unknown as EntityManager);
  return { service, em };
}

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: 'author-1',
    username: 'author',
    realName: null,
    email: null,
    avatar: null,
    roles: [RoleCode.USER],
    permissions: [],
    teamIds: [],
    ...overrides,
  };
}

function makeDoc(overrides: Partial<DocumentEntity> = {}): DocumentEntity {
  return {
    id: 'd1',
    title: '标题',
    contentId: 'content-1',
    authorId: 'author-1',
    teamId: null,
    isPublic: true,
    status: DocumentStatus.Published,
    deleted: false,
    ...overrides,
  } as DocumentEntity;
}

const previous = {
  documentId: 'd1',
  version: 1,
  title: '旧标题',
  content: '旧正文',
  summary: '旧摘要',
  wordCount: 3,
  userId: 'author-1',
};
const next = {
  documentId: 'd1',
  version: 2,
  title: '新标题',
  content: '新正文',
  summary: '新摘要',
  wordCount: 3,
  userId: 'author-1',
};

describe('DocumentVersionService', () => {
  it('recordContentChange 无历史时先补 previous 再写 next', async () => {
    const { service, em } = createService();
    em.count.mockResolvedValueOnce(0);

    await service.recordContentChange({ previous, next });

    expect(em.save).toHaveBeenCalledTimes(2);
    const first = em.create.mock.calls[0]![1] as Record<string, unknown>;
    const second = em.create.mock.calls[1]![1] as Record<string, unknown>;
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
  });

  it('recordContentChange 已有历史只写 next；版本相同不重复写', async () => {
    const { service, em } = createService();
    em.count.mockResolvedValueOnce(2);
    await service.recordContentChange({ previous, next });
    expect(em.save).toHaveBeenCalledTimes(1);
    expect((em.create.mock.calls[0]![1] as Record<string, unknown>).version).toBe(2);

    em.save.mockClear();
    em.create.mockClear();
    em.count.mockResolvedValueOnce(0);
    await service.recordContentChange({
      previous,
      next: { ...next, version: 1 },
    });
    expect(em.save).toHaveBeenCalledTimes(1);
    expect((em.create.mock.calls[0]![1] as Record<string, unknown>).version).toBe(1);
  });

  it('写入快照时清理 NUL 并转换 createBy', async () => {
    const { service, em } = createService();
    await service.recordInitial({
      ...previous,
      title: '标\u0000题',
      content: '正\u0000文',
      summary: '摘\u0000要',
      userId: 'u9',
    });

    expect(em.create).toHaveBeenCalledWith(
      DocumentVersionEntity,
      expect.objectContaining({
        documentId: 'd1',
        version: 1,
        title: '标题',
        content: '正文',
        summary: '摘要',
        createBy: 'u9',
      }),
    );

    em.create.mockClear();
    await service.recordInitial({ ...previous, summary: null, userId: null });
    expect((em.create.mock.calls[0]![1] as Record<string, unknown>).summary).toBeNull();
    expect((em.create.mock.calls[0]![1] as Record<string, unknown>).createBy).toBeNull();
  });

  it('唯一冲突 23505 忽略（顶层 code 与 driverError.code 都识别）', async () => {
    const { service, em } = createService();
    em.save.mockRejectedValueOnce({ code: '23505' });
    await expect(service.recordInitial(previous)).resolves.toBeUndefined();

    em.save.mockRejectedValueOnce({ driverError: { code: '23505' } });
    await expect(service.recordInitial(previous)).resolves.toBeUndefined();

    em.save.mockRejectedValueOnce(new Error('db down'));
    await expect(service.recordInitial(previous)).rejects.toThrow('db down');
  });

  it('list 要求作者或管理员，按 version 倒序', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc({ authorId: 'other' }));
    await expect(service.list('d1', makeUser())).rejects.toThrow(
      '只有作者或管理员可以查看版本',
    );

    em.findOne.mockResolvedValueOnce(null);
    await expect(service.list('d404', makeUser())).rejects.toThrow('文档不存在');

    em.findOne.mockResolvedValueOnce(makeDoc());
    em.find.mockResolvedValue([]);
    await service.list('d1', makeUser());
    expect(em.find).toHaveBeenCalledWith(DocumentVersionEntity, {
      where: { documentId: 'd1' },
      order: { version: 'DESC' },
    });

    em.findOne.mockResolvedValueOnce(makeDoc({ authorId: 'other' }));
    await expect(
      service.list('d1', makeUser({ roles: [RoleCode.ADMIN] })),
    ).resolves.toEqual([]);
  });

  it('get 返回指定版本；不存在 → 404；非作者 → 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc());
    const row = { id: 'v1', documentId: 'd1', version: 1 };
    em.findOne.mockResolvedValueOnce(row);
    await expect(service.get('d1', 'v1', makeUser())).resolves.toBe(row);

    em.findOne.mockResolvedValueOnce(makeDoc());
    em.findOne.mockResolvedValueOnce(null);
    await expect(service.get('d1', 'v404', makeUser())).rejects.toThrow(
      '版本不存在',
    );

    em.findOne.mockResolvedValueOnce(makeDoc({ authorId: 'other' }));
    await expect(service.get('d1', 'v1', makeUser())).rejects.toThrow(
      '只有作者或管理员可以查看版本',
    );
  });
});
