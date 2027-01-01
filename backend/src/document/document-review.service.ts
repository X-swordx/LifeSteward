import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { InjectEntityManager } from '@nestjs/typeorm';
import { Model } from 'mongoose';
import { EntityManager, In, IsNull } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';
import { canSubmitReview, DocumentStatus } from './document-status.js';
import { QueryReviewTasksDto } from './dto/review.dto.js';
import {
  DocumentReviewEntity,
  ReviewResult,
} from './entities/document-review.entity.js';
import { DocumentEntity } from './entities/document.entity.js';
import {
  DocumentContent,
  DocumentContentDocument,
} from './schemas/document-content.schema.js';
import { canWriteDocument } from './document-access.js';
import type { AuthUser } from '../auth/auth-user.interface.js';

/**
 * 文档发布审核服务
 *
 * 与 kh_document_review 表对应：每次 submit 插入一条记录，approve/reject 回填结果。
 * 开关：环境变量 DOCUMENT_REQUIRE_APPROVAL（默认 true；false 时 publish 跳过本服务直接发布）。
 *
 * 不要注入 DocumentService：发布流程中 DocumentService 会调用本服务，
 * 反向注入会形成循环依赖。审核服务自己读文档、读正文、投递 MQ。
 */
@Injectable()
export class DocumentReviewService {
  private readonly logger = new Logger(DocumentReviewService.name);

  constructor(
    @InjectEntityManager()
    private readonly em: EntityManager,
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly pipelinePublisher: DocumentPipelinePublisher,
    private readonly config: ConfigService,
  ) { }

  /** 是否开启发布审核（默认 true，DOCUMENT_REQUIRE_APPROVAL=false 时免审） */
  isRequireApproval(): boolean {
    return (
      this.config.get<string>('DOCUMENT_REQUIRE_APPROVAL', 'true') !== 'false'
    );
  }

  /**
   * 提交审核：Draft / Published → PendingReview
   * 若来自 Published，先清索引（审核期间不可检索）
   */
  async submitForReview(
    documentId: string,
    actor?: AuthUser,
  ): Promise<DocumentEntity> {
    const doc = await this.findDocumentOrThrow(documentId);
    if (actor && !canWriteDocument(doc, actor)) {
      throw new ForbiddenException('无权提交该文档审核');
    }

    if (!canSubmitReview(doc.status)) {
      throw new BadRequestException('只有草稿或已发布状态的文档才能提交审核');
    }

    const pending = await this.em.findOne(DocumentReviewEntity, {
      where: { documentId, reviewResult: IsNull() },
    });
    // 同一文档同时只能有一条待审记录
    if (pending) {
      throw new BadRequestException('该文档已有待审核任务');
    }

    const beforeStatus = doc.status;
    // 先写审核流水，再改文档状态：
    // 若插入失败，文档仍是原状态；反过来会留下没有审核记录的待审文档。
    // review_result 留空表示待审
    const review = this.em.create(DocumentReviewEntity, {
      id: nextSnowflakeId(),
      documentId,
      beforeStatus,
      reviewResult: null,
    });
    await this.em.save(review);

    doc.status = DocumentStatus.PendingReview;
    if (actor?.userId) doc.updateBy = actor.userId;
    const saved = await this.em.save(doc);

    if (beforeStatus === DocumentStatus.Published) {
      await this.safeUnpublish(documentId);
    }

    this.logger.log(
      `文档已提交审核：documentId=${documentId}, reviewId=${review.id}, beforeStatus=${beforeStatus}`,
    );
    return saved;
  }

  /** 审核通过 → Published + 重建索引 */
  async approveReview(
    reviewId: string,
    reviewerId: string,
    reviewerName: string,
    reviewComment?: string,
  ): Promise<DocumentEntity> {
    const review = await this.findPendingReviewOrThrow(reviewId);

    review.reviewResult = ReviewResult.Approved;
    review.reviewerId = reviewerId;
    review.reviewerName = reviewerName;
    review.reviewComment = reviewComment ?? null;
    review.reviewedAt = new Date();
    await this.em.save(review);

    const doc = await this.findDocumentOrThrow(review.documentId);
    doc.status = DocumentStatus.Published;
    // 每次审核通过都刷新发布时间，表示「这一次正式对外发布」
    doc.publishTime = new Date();
    const saved = await this.em.save(doc);

    await this.safePublish(saved);

    this.logger.log(`审核通过：reviewId=${reviewId}, documentId=${doc.id}`);
    return saved;
  }

  /** 审核驳回 → Draft */
  async rejectReview(
    reviewId: string,
    reviewComment: string,
    reviewerId: string,
    reviewerName: string,
  ): Promise<DocumentEntity> {
    if (!reviewComment?.trim()) {
      throw new BadRequestException('驳回意见不能为空');
    }

    const review = await this.findPendingReviewOrThrow(reviewId);

    review.reviewResult = ReviewResult.Rejected;
    review.reviewerId = reviewerId;
    review.reviewerName = reviewerName;
    review.reviewComment = reviewComment.trim();
    review.reviewedAt = new Date();
    await this.em.save(review);

    const doc = await this.findDocumentOrThrow(review.documentId);
    doc.status = DocumentStatus.Draft;
    const saved = await this.em.save(doc);

    this.logger.log(`审核驳回：reviewId=${reviewId}, documentId=${doc.id}`);
    return saved;
  }

  /** 待办 / 已通过 / 已驳回 列表（过滤已删除文档，并附带文档标题） */
  async listTasks(query: QueryReviewTasksDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const qb = this.em
      .createQueryBuilder(DocumentReviewEntity, 'r')
      .innerJoin(DocumentEntity, 'd', 'd.id = r.documentId AND d.deleted = false');

    if (query.status === 'pending' || !query.status) {
      qb.andWhere('r.reviewResult IS NULL');
    } else if (query.status === 'approved') {
      qb.andWhere('r.reviewResult = :result', {
        result: ReviewResult.Approved,
      });
    } else if (query.status === 'rejected') {
      qb.andWhere('r.reviewResult = :result', {
        result: ReviewResult.Rejected,
      });
    }

    qb.orderBy('r.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [items, total] = await qb.getManyAndCount();
    const documentIds = [...new Set(items.map((item) => item.documentId))];
    const docs = documentIds.length
      ? await this.em.find(DocumentEntity, {
          where: { id: In(documentIds), deleted: false },
          select: { id: true, title: true },
        })
      : [];
    const titleById = new Map(docs.map((doc) => [doc.id, doc.title]));
    return {
      items: items.map((item) => ({
        ...item,
        documentTitle: titleById.get(item.documentId) ?? null,
      })),
      total,
      page,
      pageSize,
    };
  }

  /** 待办数量（只统计未删除文档） */
  async getPendingCount(): Promise<number> {
    const qb = this.em
      .createQueryBuilder(DocumentReviewEntity, 'r')
      .innerJoin(DocumentEntity, 'd', 'd.id = r.documentId AND d.deleted = false')
      .where('r.reviewResult IS NULL');
    return qb.getCount();
  }

  /** 该文档当前待审任务（无则 null） */
  async getCurrentReview(documentId: string) {
    return this.em.findOne(DocumentReviewEntity, {
      where: { documentId, reviewResult: IsNull() },
      order: { createdAt: 'DESC' },
    });
  }

  /** 该文档全部审核记录（含已通过、已驳回） */
  async getReviewHistory(documentId: string) {
    return this.em.find(DocumentReviewEntity, {
      where: { documentId },
      order: { createdAt: 'DESC' },
    });
  }

  /** 找待审记录：不存在 404，已处理 400 */
  private async findPendingReviewOrThrow(reviewId: string) {
    const review = await this.em.findOne(DocumentReviewEntity, {
      where: { id: reviewId },
    });
    if (!review) {
      throw new NotFoundException(`Review ${reviewId} not found`);
    }
    if (review.reviewResult != null) {
      throw new BadRequestException('该审核任务已处理');
    }
    return review;
  }

  private async findDocumentOrThrow(id: string) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    return doc;
  }

  /** 读取 Mongo 正文；正文缺失时回退空串（下游管道会跳过空正文） */
  /** 审核通过后重建索引；MQ 失败只告警，不回滚文档状态 */
  private async safePublish(doc: DocumentEntity) {
    try {
      await this.pipelinePublisher.afterPublish(doc);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `审核通过后索引投递失败：documentId=${doc.id}, ${message}`,
      );
    }
  }

  /** 从已发布状态提审时清旧索引；MQ 失败只告警，不回滚文档状态 */
  private async safeUnpublish(documentId: string) {
    try {
      await this.pipelinePublisher.afterUnpublish(documentId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `提交审核后索引清理失败：documentId=${documentId}, ${message}`,
      );
    }
  }
}
