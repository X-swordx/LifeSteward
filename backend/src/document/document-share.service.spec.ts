import type { Model } from 'mongoose';
import { hash } from 'bcryptjs';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentShareService } from './document-share.service.js';
import { DocumentStatus } from './document-status.js';
import type { DocumentEntity } from './entities/document.entity.js';
import type { DocumentShareEntity } from './entities/document-share.entity.js';
import type { DocumentContentDocument } from './schemas/document-content.schema.js';

function createService() {
  const em = {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({
      ...data,
    })),
    save: vi.fn(async (value: unknown) => value),
  };
  const contentModel = {
    findOne: vi.fn(() => ({
      lean: async () => ({ content: '# 正文' }),
    })),
  };
  const service = new DocumentShareService(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
  );
  return { service, em, contentModel };
}

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: 'u1',
    username: 'alice',
    realName: '爱丽丝',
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
    summary: '摘要',
    authorId: 'author-1',
    teamId: null,
    isPublic: true,
    status: DocumentStatus.Published,
    deleted: false,
    wordCount: 0,
    ...overrides,
  } as DocumentEntity;
}

function makeShare(
  overrides: Partial<DocumentShareEntity> = {},
): DocumentShareEntity {
  return {
    id: 's1',
    documentId: 'd1',
    token: 'token-abc',
    requirePassword: false,
    passwordHash: null,
    expireAt: null,
    createdBy: 'u1',
    revoked: false,
    createdAt: new Date('2026-01-01'),
    ...overrides,
  } as DocumentShareEntity;
}

describe('DocumentShareService 创建 / 管理', () => {
  it('create 要求文档已发布；草稿 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc({ status: DocumentStatus.Draft }));

    await expect(
      service.create('d1', {}, makeUser({ userId: 'author-1' })),
    ).rejects.toThrow('只有已发布的文档可以分享');
    expect(em.save).not.toHaveBeenCalled();
  });

  it('create 作者可创建，返回视图不含密码哈希', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc());
    // newCode 查重
    em.findOne.mockResolvedValueOnce(null);

    const view = await service.create(
      'd1',
      { password: ' secret ', expireDays: 2 },
      makeUser({ userId: 'author-1' }),
    );

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.requirePassword).toBe(true);
    expect(payload.passwordHash).toBeTruthy();
    expect(payload.passwordHash).not.toBe('secret');
    expect(payload.expireAt).toBeInstanceOf(Date);
    expect(view).toMatchObject({
      documentId: 'd1',
      needPassword: true,
    });
    expect(view).not.toHaveProperty('passwordHash');
    expect((view.code as string).length).toBe(12);
  });

  it('create 不传密码/天数：无需密码且不过期', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc());
    em.findOne.mockResolvedValueOnce(null);

    const view = await service.create('d1', {}, makeUser({ userId: 'author-1' }));

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.requirePassword).toBe(false);
    expect(payload.passwordHash).toBeNull();
    expect(payload.expireAt).toBeNull();
    expect(view.needPassword).toBe(false);
  });

  it('create 短码连续冲突 5 次 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    await expect(
      service.create('d1', {}, makeUser({ userId: 'author-1' })),
    ).rejects.toThrow('生成分享码失败，请重试');
    expect(em.save).not.toHaveBeenCalled();
  });

  it('create 可读但非作者 → 403；不可读 → 403；管理员可创建', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: false, teamId: 't1' }),
    );
    await expect(service.create('d1', {}, makeUser())).rejects.toThrow(
      '无权查看该文档',
    );

    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: true }),
    );
    await expect(service.create('d1', {}, makeUser())).rejects.toThrow(
      '只有作者或管理员可以创建分享',
    );
    expect(em.save).not.toHaveBeenCalled();

    em.findOne
      .mockResolvedValueOnce(makeDoc({ authorId: 'other', isPublic: true }))
      .mockResolvedValueOnce(null);
    await expect(
      service.create('d1', {}, makeUser({ roles: [RoleCode.ADMIN] })),
    ).resolves.toMatchObject({ documentId: 'd1' });
  });

  it('list 仅作者或管理员可管理', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: true }),
    );
    await expect(service.list('d1', makeUser())).rejects.toThrow(
      '只有作者或管理员可以管理分享',
    );

    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: true }),
    );
    em.find.mockResolvedValueOnce([makeShare({ passwordHash: 'h' })]);
    const list = await service.list(
      'd1',
      makeUser({ roles: [RoleCode.ADMIN] }),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('passwordHash');
    expect(list[0]).toMatchObject({ id: 's1', needPassword: true });
  });

  it('revoke 404 / 403 / 成功关闭', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce(null);
    await expect(
      service.revoke('d1', 's404', makeUser({ userId: 'author-1' })),
    ).rejects.toThrow('分享不存在');

    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: true }),
    );
    await expect(service.revoke('d1', 's1', makeUser())).rejects.toThrow(
      '只有作者或管理员可以关闭分享',
    );

    const row = makeShare();
    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce(row);
    await expect(
      service.revoke('d1', 's1', makeUser({ userId: 'author-1' })),
    ).resolves.toEqual({ id: 's1' });
    expect(row.revoked).toBe(true);
  });
});

describe('DocumentShareService 公开访问', () => {
  it('preview 返回标题与是否需要密码', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(makeShare({ passwordHash: 'h' }))
      .mockResolvedValueOnce(makeDoc());

    await expect(service.preview('token-abc')).resolves.toMatchObject({
      code: 'token-abc',
      title: '标题',
      needPassword: true,
    });
  });

  it('findActive：不存在 / 已关闭 → 404，过期 → 400，文档未发布 → 404', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(null);
    await expect(service.preview('missing')).rejects.toThrow(
      '分享链接不存在或已关闭',
    );

    em.findOne
      .mockResolvedValueOnce(
        makeShare({ expireAt: new Date(Date.now() - 1000) }),
      );
    await expect(service.preview('token-abc')).rejects.toThrow(
      '分享链接已过期',
    );

    em.findOne
      .mockResolvedValueOnce(makeShare())
      .mockResolvedValueOnce(makeDoc({ status: DocumentStatus.Draft }));
    await expect(service.preview('token-abc')).rejects.toThrow(
      '文档未发布，分享暂不可用',
    );
  });

  it('access 无密码分享直接返回正文', async () => {
    const { service, em, contentModel } = createService();
    em.findOne
      .mockResolvedValueOnce(makeShare())
      .mockResolvedValueOnce(makeDoc());

    await expect(service.access('token-abc', {})).resolves.toMatchObject({
      title: '标题',
      summary: '摘要',
      content: '# 正文',
    });
    expect(contentModel.findOne).toHaveBeenCalledWith({
      _id: 'content-1',
      deleted: false,
    });
  });

  it('access 密码缺失或错误 → 403，正确 → 返回正文', async () => {
    const { service, em } = createService();
    const passwordHash = await hash('secret', 4);
    const mockActiveShare = () => {
      em.findOne.mockReset();
      em.findOne
        .mockResolvedValueOnce(
          makeShare({ requirePassword: true, passwordHash }),
        )
        .mockResolvedValueOnce(makeDoc());
    };

    mockActiveShare();
    await expect(service.access('token-abc', {})).rejects.toThrow(
      '分享密码不正确',
    );

    mockActiveShare();
    await expect(service.access('token-abc', { password: 'wrong' })).rejects.toThrow(
      '分享密码不正确',
    );

    mockActiveShare();
    await expect(
      service.access('token-abc', { password: 'secret' }),
    ).resolves.toMatchObject({ content: '# 正文' });
  });
});
