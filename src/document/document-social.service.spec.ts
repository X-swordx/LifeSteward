import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentSocialService } from './document-social.service.js';
import { DocumentStatus } from './document-status.js';
import { CommentEntity } from './entities/comment.entity.js';
import { DocumentEntity } from './entities/document.entity.js';
import { DocumentFavoriteEntity } from './entities/document-favorite.entity.js';
import { DocumentLikeEntity } from './entities/document-like.entity.js';
import type { NotificationService } from '../notification/notification.service.js';

function createService() {
  const em = {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({
      ...data,
    })),
    save: vi.fn(async (value: unknown) => value),
    delete: vi.fn(async () => ({ affected: 1 })),
    update: vi.fn(async () => ({ affected: 1 })),
  };
  const notifications = {
    notify: vi.fn(async () => ({})),
  };
  const service = new DocumentSocialService(
    em as unknown as EntityManager,
    notifications as unknown as NotificationService,
  );
  return { service, em, notifications };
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
    authorId: 'author-1',
    teamId: null,
    isPublic: true,
    status: DocumentStatus.Published,
    deleted: false,
    wordCount: 0,
    likeCount: 0,
    commentCount: 0,
    favouriteCount: 0,
    ...overrides,
  } as DocumentEntity;
}

describe('DocumentSocialService 点赞 / 收藏', () => {
  it('flags 返回 liked / favorited', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce({ id: 'l1' })
      .mockResolvedValueOnce(null);

    await expect(service.flags('d1', 'u1')).resolves.toEqual({
      liked: true,
      favorited: false,
    });
  });

  it('toggleLike 首次点赞：建记录、+1、通知作者', async () => {
    const { service, em, notifications } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc({ likeCount: 2 }))
      .mockResolvedValueOnce(null);

    const result = await service.toggleLike('d1', makeUser());

    expect(result).toEqual({ liked: true, likeCount: 3 });
    expect(em.save).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: 'd1',
        userId: 'u1',
      }),
    );
    expect(em.update).toHaveBeenCalledWith(
      DocumentEntity,
      { id: 'd1' },
      { likeCount: 3 },
    );
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'author-1',
        type: 'like',
        title: '爱丽丝 赞了你的文档',
        documentId: 'd1',
      }),
    );
  });

  it('toggleLike 取消点赞：删除记录、计数向下 clamp 到 0、不通知', async () => {
    const { service, em, notifications } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc({ likeCount: 0 }))
      .mockResolvedValueOnce({ id: 'like-1', documentId: 'd1', userId: 'u1' });

    const result = await service.toggleLike('d1', makeUser());

    expect(result).toEqual({ liked: false, likeCount: 0 });
    expect(em.delete).toHaveBeenCalledWith(DocumentLikeEntity, { id: 'like-1' });
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('toggleLike 作者点赞自己文档不通知', async () => {
    const { service, em, notifications } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc({ authorId: 'u1' }))
      .mockResolvedValueOnce(null);

    await service.toggleLike('d1', makeUser({ userId: 'u1' }));

    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('toggleLike 通知写入失败不影响点赞结果', async () => {
    const { service, em, notifications } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce(null);
    notifications.notify.mockRejectedValueOnce(new Error('notify down'));

    await expect(service.toggleLike('d1', makeUser())).resolves.toEqual({
      liked: true,
      likeCount: 1,
    });
  });

  it('toggleLike 文档不存在 / 无权限 → 404 / 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(null);
    await expect(service.toggleLike('missing', makeUser())).rejects.toThrow(
      '文档不存在',
    );

    em.findOne.mockResolvedValueOnce(
      makeDoc({ authorId: 'other', isPublic: false }),
    );
    await expect(service.toggleLike('d1', makeUser())).rejects.toThrow(
      '无权查看该文档',
    );
  });

  it('toggleFavorite 收藏与取消收藏维护 favouriteCount', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc({ favouriteCount: 1 }))
      .mockResolvedValueOnce(null);
    const added = await service.toggleFavorite('d1', makeUser());
    expect(added).toEqual({ favorited: true, favouriteCount: 2 });

    em.findOne
      .mockResolvedValueOnce(makeDoc({ favouriteCount: 0 }))
      .mockResolvedValueOnce({ id: 'fav-1' });
    const removed = await service.toggleFavorite('d1', makeUser());
    expect(removed).toEqual({ favorited: false, favouriteCount: 0 });
    expect(em.delete).toHaveBeenCalledWith(DocumentFavoriteEntity, {
      id: 'fav-1',
    });
  });

  it('listFavorites 过滤已删 / 不可读文档后分页', async () => {
    const { service, em } = createService();
    em.find
      .mockResolvedValueOnce([
        { documentId: 'd1', userId: 'u1' },
        { documentId: 'd2', userId: 'u1' },
        { documentId: 'd3', userId: 'u1' },
      ])
      .mockResolvedValueOnce([
        makeDoc({ id: 'd1', isPublic: true }),
        makeDoc({ id: 'd2', authorId: 'other', isPublic: false, status: 0 }),
      ]);

    const result = await service.listFavorites(makeUser(), 1, 20);

    expect(result.total).toBe(1);
    expect(result.items.map((d) => d.id)).toEqual(['d1']);
  });

  it('listFavorites 无收藏不查文档', async () => {
    const { service, em } = createService();
    em.find.mockResolvedValueOnce([]);
    await expect(service.listFavorites(makeUser())).resolves.toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
    });
    expect(em.find).toHaveBeenCalledTimes(1);
  });
});

describe('DocumentSocialService 评论', () => {
  it('listComments 先校验可读，按创建时间正序', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc());
    em.find.mockResolvedValueOnce([]);

    await service.listComments('d1', makeUser());

    expect(em.find).toHaveBeenCalledWith(CommentEntity, {
      where: { documentId: 'd1', deleted: false },
      order: { createdAt: 'ASC' },
    });
  });

  it('addComment 空白内容 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc());

    await expect(
      service.addComment('d1', { content: '   ' }, makeUser()),
    ).rejects.toThrow('评论不能为空');
    expect(em.save).not.toHaveBeenCalled();
  });

  it('addComment 回复不存在的评论 / 回复二层评论 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc()).mockResolvedValueOnce(null);
    await expect(
      service.addComment('d1', { content: '回复', parentId: 'c404' }, makeUser()),
    ).rejects.toThrow('回复的评论不存在');

    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce({
        id: 'c2',
        parentId: 'c1',
        documentId: 'd1',
        deleted: false,
      });
    await expect(
      service.addComment('d1', { content: '回复', parentId: 'c2' }, makeUser()),
    ).rejects.toThrow('只能回复顶层评论');
  });

  it('addComment 成功：保存、计数 +1、通知作者摘要', async () => {
    const { service, em, notifications } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc({ commentCount: 1 }))
      .mockResolvedValueOnce({ id: 'c1', parentId: null });

    const result = await service.addComment(
      'd1',
      { content: '  写  得不错  ', parentId: 'c1' },
      makeUser(),
    );

    expect(result.commentCount).toBe(2);
    expect(result.comment).toMatchObject({
      documentId: 'd1',
      parentId: 'c1',
      content: '写  得不错',
      userName: '爱丽丝',
    });
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'comment',
        title: '爱丽丝 评论了你的文档',
        content: '《标题》：写 得不错',
      }),
    );
  });

  it('removeComment 他人评论 → 403；管理员可删并级联软删回复', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce({
        id: 'c1',
        documentId: 'd1',
        userId: 'someone',
        parentId: null,
        deleted: false,
      });
    await expect(
      service.removeComment('d1', 'c1', makeUser()),
    ).rejects.toThrow('只能删除自己的评论');

    em.findOne
      .mockResolvedValueOnce(makeDoc({ commentCount: 3 }))
      .mockResolvedValueOnce({
        id: 'c1',
        documentId: 'd1',
        userId: 'someone',
        parentId: null,
        deleted: false,
      })
      .mockResolvedValueOnce(makeDoc({ commentCount: 3 }));
    em.find.mockResolvedValueOnce([{ id: 'r1' }]);

    const result = await service.removeComment(
      'd1',
      'c1',
      makeUser({ roles: [RoleCode.ADMIN] }),
    );

    expect(result).toEqual({ commentCount: 1 });
    expect(em.update).toHaveBeenCalledWith(
      CommentEntity,
      { id: expect.anything() },
      { deleted: true },
    );
    expect(em.update).toHaveBeenCalledWith(
      DocumentEntity,
      { id: 'd1' },
      { commentCount: 1 },
    );
  });

  it('removeComment 不存在 → 404', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc()).mockResolvedValueOnce(null);
    await expect(
      service.removeComment('d1', 'c404', makeUser()),
    ).rejects.toThrow('评论不存在');
  });
});
