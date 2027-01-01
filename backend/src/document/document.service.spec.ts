import type { Model } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { RoleCode } from '../common/constants/roles.js';
import { DocumentStatus } from './document-status.js';
import { DocumentService } from './document.service.js';
import type { DocumentReviewService } from './document-review.service.js';
import type { CreateDocumentDto } from './dto/create-document.dto.js';
import type { UpdateDocumentDto } from './dto/update-document.dto.js';
import type { DocumentEntity } from './entities/document.entity.js';
import type { FileParserService } from './parser/file-parser.service.js';
import type { DocumentContentDocument } from './schemas/document-content.schema.js';
import type { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';
import type { PipelineOrchestrator } from '../pipeline/pipeline.orchestrator.js';
import type { RustfsService } from '../storage/rustfs.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { CategoryService } from './category.service.js';
import type { DocumentVersionService } from './document-version.service.js';

function createService(approvalConfig?: string) {
  const em = {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn(
      (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    ),
    save: vi.fn(async (value: unknown) => value),
    createQueryBuilder: vi.fn(),
  };

  const contentModel = {
    create: vi.fn(async () => ({
      _id: { toString: () => 'content-1' },
    })),
    updateOne: vi.fn(async () => ({ matchedCount: 1 })),
    deleteOne: vi.fn(async () => ({ deletedCount: 1 })),
    findOne: vi.fn(() => ({
      lean: async () => ({ content: '# 正文', version: 1 }),
    })),
    findOneAndUpdate: vi.fn(() => ({
      lean: async () => ({ content: '新正文', version: 2 }),
    })),
  };

  const fileParserService = {
    isSupported: vi.fn(),
    parse: vi.fn(),
    supportedList: vi.fn(),
  };

  const rustfs = {
    isEnabled: vi.fn(() => false),
    uploadBytes: vi.fn(),
  };

  const publisher = {
    afterPublish: vi.fn(async () => undefined),
    afterUnpublish: vi.fn(async () => undefined),
  };

  const reviewService = {
    isRequireApproval: vi.fn(() => approvalConfig !== 'false'),
    submitForReview: vi.fn(async (id: string) => ({
      id,
      contentId: 'content-1',
      status: DocumentStatus.PendingReview,
    })),
  };

  const pipeline = {
    updateVisibility: vi.fn(async () => undefined),
    updateMetadata: vi.fn(async () => undefined),
  };

  const categories = {
    namesByIds: vi.fn(async () => new Map<string, string>()),
    assertActive: vi.fn(async () => undefined),
  };

  const versions = {
    recordInitial: vi.fn(async () => undefined),
    recordContentChange: vi.fn(async () => undefined),
  };

  const service = new DocumentService(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
    fileParserService as unknown as FileParserService,
    rustfs as unknown as RustfsService,
    publisher as unknown as DocumentPipelinePublisher,
    reviewService as unknown as DocumentReviewService,
    pipeline as unknown as PipelineOrchestrator,
    categories as unknown as CategoryService,
    versions as unknown as DocumentVersionService,
  );

  return {
    service,
    em,
    contentModel,
    fileParserService,
    rustfs,
    publisher,
    reviewService,
    pipeline,
    categories,
    versions,
  };
}

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: '10001',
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
    id: 'doc-1',
    title: '原标题',
    contentId: 'content-1',
    authorId: '10001',
    teamId: null,
    isPublic: false,
    status: DocumentStatus.Draft,
    deleted: false,
    publishTime: null,
    wordCount: 10,
    tags: '旧标签',
    ...overrides,
  } as DocumentEntity;
}

function createQueryBuilderMock() {
  const qb = {
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn(async () => [[], 0]),
    getRawMany: vi.fn(async (): Promise<{ tags: string }[]> => []),
  };
  return qb;
}

describe('DocumentService 创建', () => {
  it('创建已归档 / 待审状态 → 400，不写 Mongo', async () => {
    const { service, contentModel } = createService();
    const actor = makeActor();

    await expect(
      service.create(
        {
          title: '标题',
          content: '正文',
          status: DocumentStatus.Archived,
        } as CreateDocumentDto,
        actor,
      ),
    ).rejects.toThrow('创建文档仅允许草稿或已发布状态');

    await expect(
      service.create(
        {
          title: '标题',
          content: '正文',
          status: DocumentStatus.PendingReview,
        } as CreateDocumentDto,
        actor,
      ),
    ).rejects.toThrow('创建文档仅允许草稿或已发布状态');

    expect(contentModel.create).not.toHaveBeenCalled();
  });

  it('创建即发布 + 需审 → 400，不写 Mongo（防绕过审核）', async () => {
    const { service, contentModel } = createService();

    await expect(
      service.create(
        {
          title: '标题',
          content: '正文',
          status: DocumentStatus.Published,
        } as CreateDocumentDto,
        makeActor(),
      ),
    ).rejects.toThrow('开启审核时请先创建草稿，再提交发布/审核');
    expect(contentModel.create).not.toHaveBeenCalled();
  });

  it('创建即发布 + 免审 → 直接 Published 并投递索引', async () => {
    const { service, em, publisher } = createService('false');

    const result = await service.create(
      {
        title: '标题',
        content: '正文',
        status: DocumentStatus.Published,
      } as CreateDocumentDto,
      makeActor(),
    );

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.status).toBe(DocumentStatus.Published);
    expect(payload.publishTime).toBeInstanceOf(Date);
    expect(payload.authorId).toBe('10001');
    expect(result.status).toBe(DocumentStatus.Published);
    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterPublish).toHaveBeenCalledWith(
      expect.objectContaining({ id: payload.id }),
    );
  });

  it('创建草稿：写正文与元数据，不投递索引', async () => {
    const { service, em, contentModel, publisher } = createService();

    const result = await service.create(
      {
        title: '标题',
        content: '正文内容',
      } as CreateDocumentDto,
      makeActor(),
    );

    expect(contentModel.create).toHaveBeenCalledTimes(1);
    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.status).toBe(DocumentStatus.Draft);
    expect(payload.contentId).toBe('content-1');
    expect(payload.authorId).toBe('10001');
    expect(payload.createBy).toBe('10001');
    expect(payload.updateBy).toBe('10001');
    expect(payload.publishTime).toBeNull();
    expect(result).toMatchObject({ content: '正文内容', status: 0 });
    expect(publisher.afterPublish).not.toHaveBeenCalled();
  });

  it('Postgres 写入失败 → 物理删除刚写的 Mongo 正文', async () => {
    const { service, em, contentModel } = createService();
    em.save.mockRejectedValueOnce(new Error('pg down'));

    await expect(
      service.create(
        {
          title: '标题',
          content: '正文',
        } as CreateDocumentDto,
        makeActor(),
      ),
    ).rejects.toThrow('pg down');

    expect(contentModel.deleteOne).toHaveBeenCalledTimes(1);
  });
});

describe('DocumentService 列表读 ACL', () => {
  it('admin / reviewer（unrestricted）不追加 ACL 条件', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(qb);

    await service.findAll({}, makeActor({ roles: [RoleCode.ADMIN] }));

    expect(qb.andWhere).not.toHaveBeenCalled();

    const reviewerQb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(reviewerQb);
    await service.findAll({}, makeActor({ roles: [RoleCode.REVIEWER] }));
    expect(reviewerQb.andWhere).not.toHaveBeenCalled();
  });

  it('普通用户无团队：只放行 作者 ∪ 已发布公开', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(qb);

    await service.findAll({}, makeActor({ teamIds: [] }));

    const [sql, params] = qb.andWhere.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(sql).toContain('doc.authorId = :accessUserId');
    expect(sql).toContain('doc.isPublic = true');
    expect(sql).not.toContain('accessTeamIds');
    expect(params.accessUserId).toBe('10001');
    expect(params.accessPublished).toBe(DocumentStatus.Published);
  });

  it('普通用户有团队：追加 teamId IN 条件', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(qb);

    await service.findAll({}, makeActor({ teamIds: ['team-1', 'team-2'] }));

    const [sql, params] = qb.andWhere.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(sql).toContain('doc.teamId IN (:...accessTeamIds)');
    expect(params.accessTeamIds).toEqual(['team-1', 'team-2']);
  });

  it('不传 user 保持旧行为（不过滤）', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(qb);

    await service.findAll({});

    expect(qb.andWhere).not.toHaveBeenCalled();
  });

  it('tag 按逗号分隔标签精确匹配（含逗号边界）', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    em.createQueryBuilder.mockReturnValue(qb);

    await service.findAll({ tag: '制度' });

    const [sql, params] = qb.andWhere.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ];
    expect(sql).toContain('doc.tags ~* :tagPattern');
    expect(params.tagPattern).toBe('(^|[,，])\\s*制度\\s*([,，]|$)');
  });

  it('listTags 拆分、去重并排序，且按读权限过滤', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    qb.getRawMany.mockResolvedValue([
      { tags: '入职, 制度' },
      { tags: '制度，研发' },
      { tags: '' },
    ]);
    em.createQueryBuilder.mockReturnValue(qb);

    const tags = await service.listTags(makeActor({ teamIds: [] }));

    expect(tags).toEqual(['入职', '制度', '研发'].sort((a, b) => a.localeCompare(b, 'zh-CN')));
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('doc.authorId = :accessUserId'),
      expect.objectContaining({ accessUserId: '10001' }),
    );
  });
});

describe('DocumentService 详情读 ACL', () => {
  it('他人私有已发布文档 → 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ authorId: 'author-1', status: DocumentStatus.Published }),
    );

    await expect(
      service.findOne('doc-1', makeActor({ userId: 'other' })),
    ).rejects.toThrow('无权查看该文档');
  });

  it('作者 / 管理员可读', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(makeDoc({ authorId: '10001' }));

    await expect(
      service.findOne('doc-1', makeActor({ userId: '10001' })),
    ).resolves.toMatchObject({ id: 'doc-1', content: '# 正文' });

    em.findOne.mockResolvedValue(makeDoc({ authorId: 'other' }));
    await expect(
      service.findOne('doc-1', makeActor({ roles: [RoleCode.ADMIN] })),
    ).resolves.toMatchObject({ id: 'doc-1' });
  });
});

describe('DocumentService 更新', () => {
  it('待审核中改标题 / 正文 → 400', async () => {
    const { service, em, contentModel } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    await expect(
      service.update(
        'doc-1',
        { title: '新标题' } as UpdateDocumentDto,
        actor,
      ),
    ).rejects.toThrow('审核中的文档不可编辑');
    await expect(
      service.update(
        'doc-1',
        { content: '新正文' } as UpdateDocumentDto,
        actor,
      ),
    ).rejects.toThrow('审核中的文档不可编辑');
    expect(contentModel.updateOne).not.toHaveBeenCalled();
  });

  it('待审核中仅改标签 → 允许，不触发索引变更', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    const result = await service.update(
      'doc-1',
      { tags: '新标签' } as UpdateDocumentDto,
      makeActor(),
    );

    expect(result.tags).toBe('新标签');
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('PATCH Published→Draft：清索引；其余状态变更 → 400', async () => {
    const { service, em, publisher } = createService();
    const actor = makeActor();
    const doc = makeDoc({ status: DocumentStatus.Published });
    em.findOne.mockResolvedValue(doc);

    const result = await service.update(
      'doc-1',
      { status: DocumentStatus.Draft } as UpdateDocumentDto,
      actor,
    );

    expect(result.status).toBe(DocumentStatus.Draft);
    expect(publisher.afterUnpublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');

    em.findOne.mockResolvedValue(makeDoc());
    await expect(
      service.update(
        'doc-1',
        { status: DocumentStatus.Archived } as UpdateDocumentDto,
        actor,
      ),
    ).rejects.toThrow(
      '请使用 publish / archive / save-draft / 审核接口变更文档状态',
    );
  });

  it('已发布改正文 + 需审：保留旧索引，等重新提审', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    const result = await service.update(
      'doc-1',
      { content: '新正文' } as UpdateDocumentDto,
      makeActor(),
    );

    expect(result.content).toBe('新正文');
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('已发布改正文 + 免审：立即重建索引（单参数），不再重复同步元数据', async () => {
    const { service, em, publisher, pipeline } = createService('false');
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    await service.update(
      'doc-1',
      { content: '新正文', title: '新标题' } as UpdateDocumentDto,
      makeActor(),
    );

    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterPublish).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'doc-1',
        status: DocumentStatus.Published,
      }),
    );
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
    expect(pipeline.updateMetadata).not.toHaveBeenCalled();
  });

  it('已发布改 isPublic / teamId：调用三索引可见性同步，不重建全文', async () => {
    const { service, em, publisher, pipeline } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published, isPublic: false }),
    );

    await service.update(
      'doc-1',
      { isPublic: true } as UpdateDocumentDto,
      makeActor(),
    );

    expect(pipeline.updateVisibility).toHaveBeenCalledTimes(1);
    expect(pipeline.updateVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'doc-1', isPublic: true }),
    );
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('可见性未变化：不调用 updateVisibility', async () => {
    const { service, em, pipeline } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published, isPublic: true }),
    );

    await service.update(
      'doc-1',
      { isPublic: true } as UpdateDocumentDto,
      makeActor(),
    );

    expect(pipeline.updateVisibility).not.toHaveBeenCalled();
  });

  it('已发布改标题 / 摘要 / 标签 / 分类：增量同步元数据，不重建全文', async () => {
    const { service, em, publisher, pipeline } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({
        status: DocumentStatus.Published,
        title: '旧标题',
        summary: '旧摘要',
        tags: '旧标签',
        categoryId: null,
      }),
    );

    const result = await service.update(
      'doc-1',
      {
        title: '新标题',
        summary: '新摘要',
        tags: '新标签',
        categoryId: 'cat-1',
      } as UpdateDocumentDto,
      makeActor(),
    );

    expect(result.title).toBe('新标题');
    expect(pipeline.updateMetadata).toHaveBeenCalledTimes(1);
    expect(pipeline.updateMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'doc-1',
        title: '新标题',
        summary: '新摘要',
        tags: '新标签',
        categoryId: 'cat-1',
      }),
    );
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(pipeline.updateVisibility).not.toHaveBeenCalled();
  });

  it('已发布元数据未变化：不调用 updateMetadata', async () => {
    const { service, em, pipeline } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({
        status: DocumentStatus.Published,
        title: '原标题',
        tags: '旧标签',
      }),
    );

    await service.update(
      'doc-1',
      { title: '原标题', tags: '旧标签' } as UpdateDocumentDto,
      makeActor(),
    );

    expect(pipeline.updateMetadata).not.toHaveBeenCalled();
  });

  it('正文不存在 → 400', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(makeDoc());
    contentModel.findOne.mockReturnValueOnce({
      lean: async () => null,
    });

    await expect(
      service.update(
        'doc-1',
        { content: '新正文' } as UpdateDocumentDto,
        makeActor(),
      ),
    ).rejects.toThrow('Document content content-1 not found');
  });

  it('非作者 / 非 admin → 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(makeDoc({ authorId: 'other' }));

    await expect(
      service.update(
        'doc-1',
        { title: '新标题' } as UpdateDocumentDto,
        makeActor({ userId: '10001' }),
      ),
    ).rejects.toThrow('无权修改该文档');
    expect(em.save).not.toHaveBeenCalled();
  });
});

describe('DocumentService 状态流转', () => {
  it('publish + 需审：草稿转提交审核，不投递索引', async () => {
    const { service, em, reviewService, publisher } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(makeDoc());

    const result = await service.publish('doc-1', actor);

    expect(reviewService.submitForReview).toHaveBeenCalledWith('doc-1', actor);
    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(publisher.afterPublish).not.toHaveBeenCalled();
  });

  it('publish + 需审：已发布重新提审同样走 submitForReview', async () => {
    const { service, em, reviewService } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    const result = await service.publish('doc-1', actor);

    expect(reviewService.submitForReview).toHaveBeenCalledWith('doc-1', actor);
    expect(result.status).toBe(DocumentStatus.PendingReview);
  });

  it('publish 待审核 → 400', async () => {
    const { service, em, reviewService } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    await expect(service.publish('doc-1', makeActor())).rejects.toThrow(
      '文档审核中，请等待审核结果',
    );
    expect(reviewService.submitForReview).not.toHaveBeenCalled();
  });

  it('publish + 免审：直接发布并重建索引', async () => {
    const { service, em, reviewService, publisher } = createService('false');
    em.findOne.mockResolvedValue(makeDoc());

    const result = await service.publish('doc-1', makeActor());

    expect(reviewService.submitForReview).not.toHaveBeenCalled();
    expect(result.status).toBe(DocumentStatus.Published);
    expect(result.publishTime).toBeInstanceOf(Date);
    expect(result.content).toBe('# 正文');
    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
  });

  it('publish 非作者 → 403，不查审核', async () => {
    const { service, em, reviewService } = createService();
    em.findOne.mockResolvedValue(makeDoc({ authorId: 'other' }));

    await expect(
      service.publish('doc-1', makeActor({ userId: '10001' })),
    ).rejects.toThrow('无权修改该文档');
    expect(reviewService.submitForReview).not.toHaveBeenCalled();
  });

  it('archive：仅已发布可归档，归档后清索引', async () => {
    const { service, em, publisher } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(makeDoc());

    await expect(service.archive('doc-1', actor)).rejects.toThrow(
      '只有已发布文档可以归档',
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    const result = await service.archive('doc-1', actor);

    expect(result.status).toBe(DocumentStatus.Archived);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');
  });

  it('archive 非作者 → 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published, authorId: 'other' }),
    );

    await expect(
      service.archive('doc-1', makeActor({ userId: '10001' })),
    ).rejects.toThrow('无权修改该文档');
  });

  it('saveAsDraft：仅已发布可下架，下架后清索引', async () => {
    const { service, em, publisher } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Archived }),
    );

    await expect(service.saveAsDraft('doc-1', actor)).rejects.toThrow(
      '只有已发布文档可以保存为草稿',
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    const result = await service.saveAsDraft('doc-1', actor);

    expect(result.status).toBe(DocumentStatus.Draft);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');
  });

  it('saveAsDraft 非作者 → 403', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published, authorId: 'other' }),
    );

    await expect(
      service.saveAsDraft('doc-1', makeActor({ userId: '10001' })),
    ).rejects.toThrow('无权修改该文档');
  });

  it('remove：草稿不清理索引；已发布先清索引；不存在 404', async () => {
    const { service, em, contentModel, publisher } = createService();
    const actor = makeActor();
    em.findOne.mockResolvedValue(makeDoc());

    const draftResult = await service.remove('doc-1', actor);

    expect(draftResult).toEqual({ id: 'doc-1', deleted: true });
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
    expect(contentModel.updateOne).toHaveBeenCalledWith(
      { _id: 'content-1' },
      { $set: { deleted: true } },
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    await service.remove('doc-1', actor);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');

    em.findOne.mockResolvedValue(null);
    await expect(service.remove('doc-404', actor)).rejects.toThrow(
      'Document doc-404 not found',
    );
  });

  it('remove 非作者 → 403，不软删', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(makeDoc({ authorId: 'other' }));

    await expect(
      service.remove('doc-1', makeActor({ userId: '10001' })),
    ).rejects.toThrow('无权修改该文档');
    expect(em.save).not.toHaveBeenCalled();
    expect(contentModel.updateOne).not.toHaveBeenCalled();
  });
});

describe('DocumentService v21 分类 / mine / 版本 / NUL', () => {
  it('创建时校验分类并记录初始版本', async () => {
    const { service, em, categories, versions } = createService();

    await service.create(
      {
        title: '标题',
        content: '正文',
        categoryId: ' 7000000000000000001 ',
      } as CreateDocumentDto,
      makeActor(),
    );

    expect(categories.assertActive).toHaveBeenCalledWith('7000000000000000001');
    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.categoryId).toBe('7000000000000000001');
    expect(versions.recordInitial).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: payload.id,
        version: 1,
        title: '标题',
        content: '正文',
        userId: '10001',
      }),
    );
  });

  it('创建时空白分类归一化为 null，不调用校验', async () => {
    const { service, em, categories, versions } = createService();

    await service.create(
      { title: '标题', content: '正文', categoryId: '   ' } as CreateDocumentDto,
      makeActor(),
    );

    expect(categories.assertActive).not.toHaveBeenCalled();
    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.categoryId).toBeNull();
    expect(versions.recordInitial).toHaveBeenCalledTimes(1);
  });

  it('创建时分类不存在 → 透传错误且不写 Mongo', async () => {
    const { service, contentModel, categories } = createService();
    categories.assertActive.mockRejectedValueOnce(new Error('分类不存在'));

    await expect(
      service.create(
        {
          title: '标题',
          content: '正文',
          categoryId: 'missing',
        } as CreateDocumentDto,
        makeActor(),
      ),
    ).rejects.toThrow('分类不存在');
    expect(contentModel.create).not.toHaveBeenCalled();
  });

  it('列表 mine 覆盖 authorId，并回填 categoryName', async () => {
    const { service, em, categories } = createService();
    const qb = createQueryBuilderMock();
    qb.getManyAndCount.mockResolvedValueOnce([
      [makeDoc({ id: 'd1', categoryId: 'cat-1' })],
      1,
    ]);
    em.createQueryBuilder.mockReturnValue(qb);
    categories.namesByIds.mockResolvedValueOnce(
      new Map([['cat-1', '技术文档']]),
    );

    const result = await service.findAll(
      { mine: true, authorId: 'someone-else' } as never,
      makeActor({ userId: '10001', roles: [RoleCode.ADMIN] }),
    );

    expect(qb.andWhere).toHaveBeenCalledWith('doc.authorId = :authorId', {
      authorId: '10001',
    });
    expect(categories.namesByIds).toHaveBeenCalledWith(['cat-1']);
    expect(result.items[0]).toMatchObject({
      id: 'd1',
      categoryName: '技术文档',
    });
  });

  it('列表无分类时 categoryName 为 null，未传 mine 仍按 authorId 过滤', async () => {
    const { service, em } = createService();
    const qb = createQueryBuilderMock();
    qb.getManyAndCount.mockResolvedValueOnce([[makeDoc({ id: 'd2' })], 1]);
    em.createQueryBuilder.mockReturnValue(qb);

    const result = await service.findAll(
      { authorId: 'other' } as never,
      makeActor({ roles: [RoleCode.ADMIN] }),
    );

    expect(qb.andWhere).toHaveBeenCalledWith('doc.authorId = :authorId', {
      authorId: 'other',
    });
    expect(result.items[0]).toMatchObject({ id: 'd2', categoryName: null });
  });

  it('详情返回 categoryName；无分类为 null', async () => {
    const { service, em, categories } = createService();
    em.findOne.mockResolvedValue(makeDoc({ categoryId: 'cat-1' }));
    categories.namesByIds.mockResolvedValueOnce(
      new Map([['cat-1', '制度规范']]),
    );

    await expect(
      service.findOne('doc-1', makeActor()),
    ).resolves.toMatchObject({ categoryName: '制度规范' });

    categories.namesByIds.mockClear();
    em.findOne.mockResolvedValue(makeDoc());
    await expect(
      service.findOne('doc-1', makeActor()),
    ).resolves.toMatchObject({ categoryName: null });
    expect(categories.namesByIds).not.toHaveBeenCalled();
  });

  it('更新正文：清理 NUL、写下一版本并记录 previous/next', async () => {
    const { service, em, contentModel, versions } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ summary: '旧摘要', wordCount: 10 }),
    );

    const result = await service.update(
      'doc-1',
      {
        content: '新\u0000正文',
        title: '新标题',
      } as UpdateDocumentDto,
      makeActor(),
    );

    expect(contentModel.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'content-1', deleted: false },
      {
        $set: {
          content: '新正文',
          contentLength: 3,
          contentSummary: '新正文',
          version: 2,
        },
      },
      { new: true },
    );
    expect(versions.recordContentChange).toHaveBeenCalledWith({
      previous: {
        documentId: 'doc-1',
        version: 1,
        title: '原标题',
        content: '# 正文',
        summary: '旧摘要',
        wordCount: 10,
        userId: '10001',
      },
      next: {
        documentId: 'doc-1',
        version: 2,
        title: '新标题',
        content: '新正文',
        summary: '旧摘要',
        wordCount: 3,
        userId: '10001',
      },
    });
    expect(result.content).toBe('新正文');
    expect(result.wordCount).toBe(3);
  });

  it('更新正文：旧正文 version 缺失按 1 处理并递增', async () => {
    const { service, em, contentModel, versions } = createService();
    em.findOne.mockResolvedValue(makeDoc());
    contentModel.findOne.mockReturnValueOnce({
      lean: async () => ({ content: '旧正文' }),
    });

    await service.update(
      'doc-1',
      { content: '新正文' } as UpdateDocumentDto,
      makeActor(),
    );

    expect(contentModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        $set: expect.objectContaining({ version: 2 }),
      }),
      { new: true },
    );
    expect(versions.recordContentChange).toHaveBeenCalledWith(
      expect.objectContaining({
        previous: expect.objectContaining({ version: 1 }),
        next: expect.objectContaining({ version: 2 }),
      }),
    );
  });

  it('更新分类：校验新分类，空白归一化为 null', async () => {
    const { service, em, categories } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    const result = await service.update(
      'doc-1',
      { categoryId: 'cat-2' } as UpdateDocumentDto,
      makeActor(),
    );
    expect(categories.assertActive).toHaveBeenCalledWith('cat-2');
    expect(result.categoryId).toBe('cat-2');

    em.findOne.mockResolvedValue(makeDoc({ categoryId: 'cat-2' }));
    const cleared = await service.update(
      'doc-1',
      { categoryId: '' } as UpdateDocumentDto,
      makeActor(),
    );
    expect(cleared.categoryId).toBeNull();
  });

  it('详情返回原文件元数据，旧文档缺省为 null', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(makeDoc());
    contentModel.findOne.mockReturnValueOnce({
      lean: async () => ({
        content: '# 正文',
        version: 1,
        fileUrl: 'https://oss.example.com/a.pdf',
        fileName: 'a.pdf',
        fileSize: 1024,
        fileExtension: 'pdf',
      }),
    });

    await expect(
      service.findOne('doc-1', makeActor()),
    ).resolves.toMatchObject({
      fileUrl: 'https://oss.example.com/a.pdf',
      fileName: 'a.pdf',
      fileSize: 1024,
      fileExtension: 'pdf',
    });

    em.findOne.mockResolvedValue(makeDoc());
    await expect(
      service.findOne('doc-1', makeActor()),
    ).resolves.toMatchObject({
      fileUrl: null,
      fileName: null,
      fileSize: null,
      fileExtension: null,
    });
  });

  it('上传解析：创建文档后把原文件元数据写入 Mongo 正文文档', async () => {
    const { service, em, contentModel, fileParserService, rustfs } =
      createService();
    fileParserService.isSupported.mockReturnValue(true);
    fileParserService.parse.mockResolvedValue('# 解析正文');
    rustfs.isEnabled.mockReturnValue(true);
    rustfs.uploadBytes.mockResolvedValue(
      'https://oss.example.com/documents/a.pdf',
    );

    const result = await service.uploadAndCreateDocument(
      {
        originalname: 'a.pdf',
        buffer: Buffer.from('pdf'),
        size: 3,
        mimetype: 'application/pdf',
      } as Express.Multer.File,
      {} as never,
      makeActor(),
    );

    expect(result).toMatchObject({
      title: 'a',
      fileUrl: 'https://oss.example.com/documents/a.pdf',
      fileSize: 3,
      fileExtension: 'pdf',
      status: DocumentStatus.Draft,
    });
    const createdDoc = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(contentModel.updateOne).toHaveBeenCalledWith(
      { documentId: createdDoc.id, deleted: false },
      {
        $set: {
          fileUrl: 'https://oss.example.com/documents/a.pdf',
          fileName: 'a.pdf',
          fileSize: 3,
          fileExtension: 'pdf',
        },
      },
    );
  });

  it('上传解析：原文件元数据写入失败不影响文档创建', async () => {
    const { service, contentModel, fileParserService, rustfs } =
      createService();
    fileParserService.isSupported.mockReturnValue(true);
    fileParserService.parse.mockResolvedValue('# 解析正文');
    rustfs.isEnabled.mockReturnValue(false);
    contentModel.updateOne.mockRejectedValueOnce(new Error('mongo down'));

    await expect(
      service.uploadAndCreateDocument(
        {
          originalname: 'a.md',
          buffer: Buffer.from('md'),
          size: 2,
          mimetype: 'text/markdown',
        } as Express.Multer.File,
        {} as never,
        makeActor(),
      ),
    ).resolves.toMatchObject({
      fileUrl: null,
      fileExtension: 'md',
      status: DocumentStatus.Draft,
    });
  });
});

describe('DocumentService 多附件元数据', () => {
  it('findOne 返回 attachments；旧文档缺失时回退空数组并保留旧单文件字段', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    const attachments = [
      {
        id: 'att-1',
        fileName: 'a.pdf',
        fileUrl: 'https://oss.example.com/a.pdf',
        fileSize: 10,
        fileExtension: 'pdf',
        kind: 'file' as const,
      },
      {
        id: 'att-2',
        fileName: 'b.png',
        fileUrl: null,
        fileSize: 20,
        fileExtension: 'png',
        kind: 'image' as const,
      },
    ];
    contentModel.findOne.mockReturnValueOnce({
      lean: async () => ({ content: '# 正文', attachments }),
    } as never);

    const withAttachments = await service.findOne('doc-1', makeActor());
    expect(withAttachments.attachments).toEqual(attachments);

    contentModel.findOne.mockReturnValueOnce({
      lean: async () => ({
        content: '# 旧正文',
        fileUrl: 'https://oss.example.com/old.pdf',
        fileName: 'old.pdf',
        fileSize: 99,
        fileExtension: 'pdf',
      }),
    } as never);
    const legacy = await service.findOne('doc-1', makeActor());
    expect(legacy.attachments).toEqual([]);
    expect(legacy).toMatchObject({
      fileUrl: 'https://oss.example.com/old.pdf',
      fileName: 'old.pdf',
      fileSize: 99,
      fileExtension: 'pdf',
    });
  });

  it('saveAttachments 写入附件数组并把首个成功附件兼容写入单文件字段', async () => {
    const { service, contentModel } = createService();
    const attachments = [
      {
        id: 'att-1',
        fileName: 'bad.pdf',
        fileUrl: null,
        fileSize: 1,
        fileExtension: 'pdf',
        kind: 'file' as const,
      },
      {
        id: 'att-2',
        fileName: 'ok.png',
        fileUrl: 'https://oss.example.com/ok.png',
        fileSize: 2,
        fileExtension: 'png',
        kind: 'image' as const,
      },
    ];

    await service.saveAttachments('doc-1', attachments, {
      fileName: 'ok.png',
      fileUrl: 'https://oss.example.com/ok.png',
      fileSize: 2,
      fileExtension: 'png',
    });

    expect(contentModel.updateOne).toHaveBeenCalledWith(
      { documentId: 'doc-1', deleted: false },
      {
        $set: {
          attachments,
          fileUrl: 'https://oss.example.com/ok.png',
          fileName: 'ok.png',
          fileSize: 2,
          fileExtension: 'png',
        },
      },
    );
  });

  it('saveAttachments 找不到正文时抛错以便调用方回滚', async () => {
    const { service, contentModel } = createService();
    contentModel.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

    await expect(
      service.saveAttachments('doc-1', []),
    ).rejects.toThrow('Document content for doc-1 not found');
  });
});
