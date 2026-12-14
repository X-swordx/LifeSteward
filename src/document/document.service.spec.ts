import type { Model } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { DocumentStatus } from './document-status.js';
import { DocumentService } from './document.service.js';
import type { DocumentReviewService } from './document-review.service.js';
import type { CreateDocumentDto } from './dto/create-document.dto.js';
import type { UpdateDocumentDto } from './dto/update-document.dto.js';
import type { DocumentEntity } from './entities/document.entity.js';
import type { FileParserService } from './parser/file-parser.service.js';
import type { DocumentContentDocument } from './schemas/document-content.schema.js';
import type { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';
import type { RustfsService } from '../storage/rustfs.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';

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
      lean: async () => ({ content: '# 正文' }),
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

  const service = new DocumentService(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
    fileParserService as unknown as FileParserService,
    rustfs as unknown as RustfsService,
    publisher as unknown as DocumentPipelinePublisher,
    reviewService as unknown as DocumentReviewService,
  );

  return { service, em, contentModel, publisher, reviewService };
}

function makeDoc(overrides: Partial<DocumentEntity> = {}): DocumentEntity {
  return {
    id: 'doc-1',
    title: '原标题',
    contentId: 'content-1',
    status: DocumentStatus.Draft,
    deleted: false,
    publishTime: null,
    wordCount: 10,
    tags: '旧标签',
    ...overrides,
  } as DocumentEntity;
}

describe('DocumentService 创建', () => {
  it('创建已归档 / 待审状态 → 400，不写 Mongo', async () => {
    const { service, contentModel } = createService();

    await expect(
      service.create({
        title: '标题',
        content: '正文',
        status: DocumentStatus.Archived,
      } as CreateDocumentDto),
    ).rejects.toThrow('创建文档仅允许草稿或已发布状态');

    await expect(
      service.create({
        title: '标题',
        content: '正文',
        status: DocumentStatus.PendingReview,
      } as CreateDocumentDto),
    ).rejects.toThrow('创建文档仅允许草稿或已发布状态');

    expect(contentModel.create).not.toHaveBeenCalled();
  });

  it('创建即发布 + 需审 → 400，不写 Mongo（防绕过审核）', async () => {
    const { service, contentModel } = createService();

    await expect(
      service.create({
        title: '标题',
        content: '正文',
        status: DocumentStatus.Published,
      } as CreateDocumentDto),
    ).rejects.toThrow('开启审核时请先创建草稿，再提交发布/审核');
    expect(contentModel.create).not.toHaveBeenCalled();
  });

  it('创建即发布 + 免审 → 直接 Published 并投递索引', async () => {
    const { service, em, publisher } = createService('false');

    const result = await service.create({
      title: '标题',
      content: '正文',
      status: DocumentStatus.Published,
    } as CreateDocumentDto);

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.status).toBe(DocumentStatus.Published);
    expect(payload.publishTime).toBeInstanceOf(Date);
    expect(result.status).toBe(DocumentStatus.Published);
    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
  });

  it('创建草稿：写正文与元数据，不投递索引', async () => {
    const { service, em, contentModel, publisher } = createService();

    const result = await service.create({
      title: '标题',
      content: '正文内容',
      createBy: '10001',
    } as CreateDocumentDto);

    expect(contentModel.create).toHaveBeenCalledTimes(1);
    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.status).toBe(DocumentStatus.Draft);
    expect(payload.contentId).toBe('content-1');
    expect(payload.publishTime).toBeNull();
    expect(result).toMatchObject({ content: '正文内容', status: 0 });
    expect(publisher.afterPublish).not.toHaveBeenCalled();
  });

  it('Postgres 写入失败 → 物理删除刚写的 Mongo 正文', async () => {
    const { service, em, contentModel } = createService();
    em.save.mockRejectedValueOnce(new Error('pg down'));

    await expect(
      service.create({
        title: '标题',
        content: '正文',
      } as CreateDocumentDto),
    ).rejects.toThrow('pg down');

    expect(contentModel.deleteOne).toHaveBeenCalledTimes(1);
  });
});

describe('DocumentService 操作人默认填充（v7 JWT）', () => {
  const actor = {
    userId: '10001',
    username: 'admin',
    realName: '管理员',
    email: null,
    avatar: null,
    roles: ['ROLE_ADMIN'],
    permissions: [],
  } as AuthUser;

  it('创建：请求体缺省 authorId / createBy 时用 JWT 用户填充', async () => {
    const { service, em } = createService();

    await service.create(
      { title: '标题', content: '正文' } as CreateDocumentDto,
      actor,
    );

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.authorId).toBe('10001');
    expect(payload.createBy).toBe('10001');
    expect(payload.updateBy).toBe('10001');
  });

  it('创建：请求体显式作者字段优先', async () => {
    const { service, em } = createService();

    await service.create(
      {
        title: '标题',
        content: '正文',
        authorId: '20001',
        createBy: '20002',
      } as CreateDocumentDto,
      actor,
    );

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.authorId).toBe('20001');
    expect(payload.createBy).toBe('20002');
    expect(payload.updateBy).toBe('20002');
  });

  it('更新：未传 updateBy 时用 JWT 用户，显式值优先', async () => {
    const { service, em } = createService();

    em.findOne.mockResolvedValueOnce(makeDoc());
    const result = await service.update(
      'doc-1',
      { title: '新标题' } as UpdateDocumentDto,
      actor,
    );
    expect(result.updateBy).toBe('10001');

    em.findOne.mockResolvedValueOnce(makeDoc());
    const explicit = await service.update(
      'doc-1',
      { updateBy: '20001' } as UpdateDocumentDto,
      actor,
    );
    expect(explicit.updateBy).toBe('20001');
  });
});

describe('DocumentService 更新', () => {
  it('待审核中改标题 / 正文 → 400', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    await expect(
      service.update('doc-1', { title: '新标题' } as UpdateDocumentDto),
    ).rejects.toThrow('审核中的文档不可编辑');
    await expect(
      service.update('doc-1', { content: '新正文' } as UpdateDocumentDto),
    ).rejects.toThrow('审核中的文档不可编辑');
    expect(contentModel.updateOne).not.toHaveBeenCalled();
  });

  it('待审核中仅改标签 → 允许，不触发索引变更', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    const result = await service.update('doc-1', {
      tags: '新标签',
    } as UpdateDocumentDto);

    expect(result.tags).toBe('新标签');
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('PATCH Published→Draft：清索引；其余状态变更 → 400', async () => {
    const { service, em, publisher } = createService();
    const doc = makeDoc({ status: DocumentStatus.Published });
    em.findOne.mockResolvedValue(doc);

    const result = await service.update('doc-1', {
      status: DocumentStatus.Draft,
    } as UpdateDocumentDto);

    expect(result.status).toBe(DocumentStatus.Draft);
    expect(publisher.afterUnpublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');

    em.findOne.mockResolvedValue(makeDoc());
    await expect(
      service.update('doc-1', {
        status: DocumentStatus.Archived,
      } as UpdateDocumentDto),
    ).rejects.toThrow(
      '请使用 publish / archive / save-draft / 审核接口变更文档状态',
    );
  });

  it('已发布改正文 + 需审：保留旧索引，等重新提审', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    const result = await service.update('doc-1', {
      content: '新正文',
    } as UpdateDocumentDto);

    expect(result.content).toBe('新正文');
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('已发布改正文 + 免审：立即重建索引', async () => {
    const { service, em, publisher } = createService('false');
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    await service.update('doc-1', {
      content: '新正文',
    } as UpdateDocumentDto);

    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterPublish).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'doc-1', status: DocumentStatus.Published }),
      '新正文',
    );
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('正文不存在 → 400', async () => {
    const { service, em, contentModel } = createService();
    em.findOne.mockResolvedValue(makeDoc());
    contentModel.updateOne.mockResolvedValueOnce({ matchedCount: 0 });

    await expect(
      service.update('doc-1', { content: '新正文' } as UpdateDocumentDto),
    ).rejects.toThrow('Document content content-1 not found');
  });
});

describe('DocumentService 状态流转', () => {
  it('publish + 需审：草稿转提交审核，不投递索引', async () => {
    const { service, em, reviewService, publisher } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    const result = await service.publish('doc-1');

    expect(reviewService.submitForReview).toHaveBeenCalledWith('doc-1');
    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(publisher.afterPublish).not.toHaveBeenCalled();
  });

  it('publish + 需审：已发布重新提审同样走 submitForReview', async () => {
    const { service, em, reviewService } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );

    const result = await service.publish('doc-1');

    expect(reviewService.submitForReview).toHaveBeenCalledWith('doc-1');
    expect(result.status).toBe(DocumentStatus.PendingReview);
  });

  it('publish 待审核 → 400', async () => {
    const { service, em, reviewService } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.PendingReview }),
    );

    await expect(service.publish('doc-1')).rejects.toThrow(
      '文档审核中，请等待审核结果',
    );
    expect(reviewService.submitForReview).not.toHaveBeenCalled();
  });

  it('publish + 免审：直接发布并重建索引', async () => {
    const { service, em, reviewService, publisher } = createService('false');
    em.findOne.mockResolvedValue(makeDoc());

    const result = await service.publish('doc-1');

    expect(reviewService.submitForReview).not.toHaveBeenCalled();
    expect(result.status).toBe(DocumentStatus.Published);
    expect(result.publishTime).toBeInstanceOf(Date);
    expect(result.content).toBe('# 正文');
    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
  });

  it('archive：仅已发布可归档，归档后清索引', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    await expect(service.archive('doc-1')).rejects.toThrow(
      '只有已发布文档可以归档',
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    const result = await service.archive('doc-1');

    expect(result.status).toBe(DocumentStatus.Archived);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');
  });

  it('saveAsDraft：仅已发布可下架，下架后清索引', async () => {
    const { service, em, publisher } = createService();
    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Archived }),
    );

    await expect(service.saveAsDraft('doc-1')).rejects.toThrow(
      '只有已发布文档可以保存为草稿',
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    const result = await service.saveAsDraft('doc-1');

    expect(result.status).toBe(DocumentStatus.Draft);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');
  });

  it('remove：草稿不清理索引；已发布先清索引；不存在 404', async () => {
    const { service, em, contentModel, publisher } = createService();
    em.findOne.mockResolvedValue(makeDoc());

    const draftResult = await service.remove('doc-1');

    expect(draftResult).toEqual({ id: 'doc-1', deleted: true });
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
    expect(contentModel.updateOne).toHaveBeenCalledWith(
      { _id: 'content-1' },
      { $set: { deleted: true } },
    );

    em.findOne.mockResolvedValue(
      makeDoc({ status: DocumentStatus.Published }),
    );
    await service.remove('doc-1');
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');

    em.findOne.mockResolvedValue(null);
    await expect(service.remove('doc-404')).rejects.toThrow(
      'Document doc-404 not found',
    );
  });
});
