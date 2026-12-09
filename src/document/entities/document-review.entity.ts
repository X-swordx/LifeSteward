import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';
import { DocumentStatus } from '../document-status.js';

/** 审核结果：1 通过，2 驳回 */
export enum ReviewResult {
  Approved = 1,
  Rejected = 2,
}

/**
 * 文档审核记录（PostgreSQL kh_document_review）。
 *
 * 生命周期：submitForReview 创建（review_result=null）→ approve / reject 结案。
 * 同一 document_id 可有多条历史记录，但同时最多一条待审。
 */
@Entity('kh_document_review')
export class DocumentReviewEntity {
  /** 审核记录 ID（雪花） */
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  /** 被审文档 ID */
  @Column({
    name: 'document_id',
    type: 'bigint',
    transformer: bigintTransformer,
  })
  documentId: string;

  /** 审核人 ID；待审时为 null */
  @Column({
    name: 'reviewer_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  reviewerId: string | null;

  /** 审核人姓名 */
  @Column({ name: 'reviewer_name', type: 'varchar', nullable: true })
  reviewerName: string | null;

  /** NULL=待审，1=通过，2=驳回 */
  @Column({ name: 'review_result', type: 'smallint', nullable: true })
  reviewResult: ReviewResult | null;

  /** 审核意见（驳回必填） */
  @Column({ name: 'review_comment', type: 'varchar', nullable: true })
  reviewComment: string | null;

  /** 提交审核前的文档 status */
  @Column({ name: 'before_status', type: 'smallint' })
  beforeStatus: DocumentStatus;

  /** 审核完成时间 */
  @Column({ name: 'reviewed_at', type: 'timestamptz', nullable: true })
  reviewedAt: Date | null;

  /** 提交审核时间，由 TypeORM 插入时写入 */
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
