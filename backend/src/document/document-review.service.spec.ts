import type { ConfigService } from '@nestjs/config';
import type { Model } from 'mongoose';
import { describe, expect, it, vi } from 'vitest';
import type { EntityManager } from 'typeorm';
import { DocumentStatus } from './document-status.js';
import { DocumentReviewService } from './document-review.service.js';
import {
  DocumentReviewEntity,
  ReviewResult,
} from './entities/document-review.entity.js';
import { DocumentEntity } from './entities/document.entity.js';
import type { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';
import type { DocumentContentDocument } from './schemas/document-content.schema.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { RoleCode } from '../common/constants/roles.js';

function createService(approvalConfig?: string) {
  const qb = {
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn(),
    getCount: vi.fn(),
  };

  const em = {
    findOne: vi.fn(),
    find: vi.fn(),
    create: vi.fn(
      (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
    ),
    save: vi.fn(async (value: unknown) => value),
    count: vi.fn(),
    createQueryBuilder: vi.fn(() => qb),
  };

  const contentModel = {
    findOne: vi.fn(() => ({
      lean: async () => ({ content: '# 正文' }),
    })),
  };

  const publisher = {
    afterPublish: vi.fn(async () => undefined),
    afterUnpublish: vi.fn(async () => undefined),
  };

  const config = {
    get: vi.fn((_key: string, fallback: string) => approvalConfig ?? fallback),
  };

  const service = new DocumentReviewService(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
    publisher as unknown as DocumentPipelinePublisher,
    config as unknown as ConfigService,
  );

  return { service, em, contentModel, publisher, config, qb };
}

function makeDoc(overrides: Partial<DocumentEntity> = {}): DocumentEntity {
  return {
    id: 'doc-1',
    contentId: 'content-1',
    authorId: '10001',
    status: DocumentStatus.Draft,
    deleted: false,
    ...overrides,
  } as DocumentEntity;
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

function makePendingReview(overrides: Record<string, unknown> = {}) {
  return {
    id: 'review-1',
    documentId: 'doc-1',
    reviewerId: null,
    reviewerName: null,
    reviewResult: null,
    reviewComment: null,
    beforeStatus: DocumentStatus.Draft,
    reviewedAt: null,
    createdAt: new Date(),
    ...overrides,
  } as DocumentReviewEntity;
}

describe('DocumentReviewService', () => {
  it('isRequireApproval：默认 true，仅字面量 false 关闭', () => {
    expect(createService().service.isRequireApproval()).toBe(true);
    expect(createService('false').service.isRequireApproval()).toBe(false);
    expect(createService('FALSE').service.isRequireApproval()).toBe(true);
  });

  it('submitForReview 草稿：插入审核行并转为待审，不清理索引', async () => {
    const { service, em, publisher } = createService();
    const doc = makeDoc();
    em.findOne.mockResolvedValueOnce(doc).mockResolvedValueOnce(null);

    const result = await service.submitForReview('doc-1');

    const review = em.create.mock.calls[0][1] as Record<string, unknown>;
    expect(review.beforeStatus).toBe(DocumentStatus.Draft);
    expect(review.reviewResult).toBeNull();
    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('submitForReview 已发布：记录 beforeStatus=1 并清理旧索引', async () => {
    const { service, em, publisher } = createService();
    const doc = makeDoc({ status: DocumentStatus.Published });
    em.findOne.mockResolvedValueOnce(doc).mockResolvedValueOnce(null);

    const result = await service.submitForReview('doc-1');

    const review = em.create.mock.calls[0][1] as Record<string, unknown>;
    expect(review.beforeStatus).toBe(DocumentStatus.Published);
    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(publisher.afterUnpublish).toHaveBeenCalledTimes(1);
    expect(publisher.afterUnpublish).toHaveBeenCalledWith('doc-1');
  });

  it('submitForReview 已有待审记录 → 400', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(makeDoc())
      .mockResolvedValueOnce(makePendingReview());

    await expect(service.submitForReview('doc-1')).rejects.toThrow(
      '该文档已有待审核任务',
    );
  });

  it('submitForReview 传 actor：非作者 → 403，不改状态', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(makeDoc({ authorId: 'other' }));

    await expect(
      service.submitForReview('doc-1', makeActor({ userId: '10001' })),
    ).rejects.toThrow('无权提交该文档审核');
    expect(em.save).not.toHaveBeenCalled();
  });

  it('submitForReview 传 actor：作者可提交并回填 updateBy', async () => {
    const { service, em } = createService();
    const actor = makeActor({ userId: '10001' });
    const doc = makeDoc({ authorId: '10001' });
    em.findOne.mockResolvedValueOnce(doc).mockResolvedValueOnce(null);

    const result = await service.submitForReview('doc-1', actor);

    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(doc.updateBy).toBe('10001');
  });

  it('submitForReview 已归档 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(
      makeDoc({ status: DocumentStatus.Archived }),
    );

    await expect(service.submitForReview('doc-1')).rejects.toThrow(
      '只有草稿或已发布状态的文档才能提交审核',
    );
  });

  it('approveReview：回填审核结果并发布文档 + 重建索引', async () => {
    const { service, em, publisher } = createService();
    const review = makePendingReview();
    const doc = makeDoc();
    em.findOne.mockResolvedValueOnce(review).mockResolvedValueOnce(doc);

    const result = await service.approveReview(
      'review-1',
      '20001',
      '审核员张三',
      '通过',
    );

    expect(review.reviewResult).toBe(ReviewResult.Approved);
    expect(review.reviewerId).toBe('20001');
    expect(review.reviewerName).toBe('审核员张三');
    expect(review.reviewComment).toBe('通过');
    expect(review.reviewedAt).toBeInstanceOf(Date);
    expect(result.status).toBe(DocumentStatus.Published);
    expect(result.publishTime).toBeInstanceOf(Date);
    expect(publisher.afterPublish).toHaveBeenCalledTimes(1);
  });

  it('approveReview 已处理记录 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(
      makePendingReview({ reviewResult: ReviewResult.Approved }),
    );

    await expect(service.approveReview('review-1')).rejects.toThrow(
      '该审核任务已处理',
    );
  });

  it('approveReview 记录不存在 → 404', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(null);

    await expect(service.approveReview('review-404')).rejects.toThrow(
      'Review review-404 not found',
    );
  });

  it('rejectReview 空意见 → 400，且不查询审核记录', async () => {
    const { service, em } = createService();

    await expect(service.rejectReview('review-1', '   ')).rejects.toThrow(
      '驳回意见不能为空',
    );
    expect(em.findOne).not.toHaveBeenCalled();
  });

  it('rejectReview 正常驳回：回填结果、返回草稿、不投递索引', async () => {
    const { service, em, publisher } = createService();
    const review = makePendingReview();
    const doc = makeDoc({ status: DocumentStatus.PendingReview });
    em.findOne.mockResolvedValueOnce(review).mockResolvedValueOnce(doc);

    const result = await service.rejectReview(
      'review-1',
      '  内容不完整  ',
      '20001',
      '审核员张三',
    );

    expect(review.reviewResult).toBe(ReviewResult.Rejected);
    expect(review.reviewerId).toBe('20001');
    expect(review.reviewerName).toBe('审核员张三');
    expect(review.reviewComment).toBe('内容不完整');
    expect(review.reviewedAt).toBeInstanceOf(Date);
    expect(result.status).toBe(DocumentStatus.Draft);
    expect(publisher.afterPublish).not.toHaveBeenCalled();
    expect(publisher.afterUnpublish).not.toHaveBeenCalled();
  });

  it('listTasks 默认 pending：关联文档过滤软删除并回填标题，按 createdAt 倒序分页', async () => {
    const { service, em, qb } = createService();
    qb.getManyAndCount.mockResolvedValue([
      [{ id: 'review-1', documentId: 'doc-1' }],
      1,
    ]);
    em.find.mockResolvedValue([{ id: 'doc-1', title: '入职指南' }]);
    em.createQueryBuilder.mockReturnValue(qb);

    const result = await service.listTasks({});

    expect(qb.innerJoin).toHaveBeenCalledWith(
      DocumentEntity,
      'd',
      'd.id = r.documentId AND d.deleted = false',
    );
    expect(qb.andWhere).toHaveBeenCalledWith('r.reviewResult IS NULL');
    expect(qb.orderBy).toHaveBeenCalledWith('r.createdAt', 'DESC');
    expect(qb.skip).toHaveBeenCalledWith(0);
    expect(qb.take).toHaveBeenCalledWith(20);
    expect(em.find).toHaveBeenCalledWith(DocumentEntity, {
      where: { id: expect.anything(), deleted: false },
      select: { id: true, title: true },
    });
    expect(result).toEqual({
      items: [
        { id: 'review-1', documentId: 'doc-1', documentTitle: '入职指南' },
      ],
      total: 1,
      page: 1,
      pageSize: 20,
    });
  });

  it('listTasks 已通过 / 已驳回：按 reviewResult 过滤并正确分页', async () => {
    const approved = createService();
    approved.qb.getManyAndCount.mockResolvedValue([[], 0]);
    approved.em.createQueryBuilder.mockReturnValue(approved.qb);

    await approved.service.listTasks({
      status: 'approved',
      page: 2,
      pageSize: 10,
    });

    expect(approved.qb.andWhere).toHaveBeenCalledWith(
      'r.reviewResult = :result',
      { result: ReviewResult.Approved },
    );
    expect(approved.qb.skip).toHaveBeenCalledWith(10);
    expect(approved.qb.take).toHaveBeenCalledWith(10);

    const rejected = createService();
    rejected.qb.getManyAndCount.mockResolvedValue([[], 0]);
    rejected.em.createQueryBuilder.mockReturnValue(rejected.qb);

    await rejected.service.listTasks({ status: 'rejected' });

    expect(rejected.qb.andWhere).toHaveBeenCalledWith(
      'r.reviewResult = :result',
      { result: ReviewResult.Rejected },
    );
  });

  it('getPendingCount / getCurrentReview / getReviewHistory 返回形状正确', async () => {
    const { service, em, qb } = createService();

    qb.getCount.mockResolvedValue(3);
    await expect(service.getPendingCount()).resolves.toBe(3);
    expect(qb.innerJoin).toHaveBeenCalledWith(
      DocumentEntity,
      'd',
      'd.id = r.documentId AND d.deleted = false',
    );
    expect(qb.where).toHaveBeenCalledWith('r.reviewResult IS NULL');

    em.findOne.mockResolvedValue(null);
    await expect(service.getCurrentReview('doc-1')).resolves.toBeNull();
    expect(em.findOne).toHaveBeenCalledWith(DocumentReviewEntity, {
      where: {
        documentId: 'doc-1',
        reviewResult: expect.anything(),
      },
      order: { createdAt: 'DESC' },
    });

    const history = [makePendingReview()];
    em.find.mockResolvedValue(history);
    await expect(service.getReviewHistory('doc-1')).resolves.toEqual(history);
    expect(em.find).toHaveBeenCalledWith(DocumentReviewEntity, {
      where: { documentId: 'doc-1' },
      order: { createdAt: 'DESC' },
    });
  });
});
