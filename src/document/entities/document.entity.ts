import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { bigintTransformer } from '../../common/transformers/bigint.transformer.js';
import { DocumentStatus } from '../document-status.js';

/**
 * 文档元数据（PostgreSQL kh_document）。
 *
 * 这里用 @PrimaryColumn 而不是 @PrimaryGeneratedColumn：
 * id 由业务层生成雪花 ID，数据库不负责自增。
 *
 * 所有 BIGINT 列都必须挂 bigintTransformer，读出时统一变成 string。
 * 雪花 ID 超过 Number.MAX_SAFE_INTEGER，交给 JS number 会丢精度。
 */
@Entity('kh_document')
export class DocumentEntity {
  /** 雪花 ID（BIGINT） */
  @PrimaryColumn({ type: 'bigint', transformer: bigintTransformer })
  id: string;

  /** 标题 */
  @Column({ type: 'varchar' })
  title: string;

  /**
   * MongoDB document_content 的 _id。
   * 使用 varchar 存 ObjectId 的十六进制字符串，而不是 BIGINT。
   */
  @Column({ name: 'content_id', type: 'varchar', unique: true })
  contentId: string;

  /** 摘要 */
  @Column({ type: 'varchar', nullable: true })
  summary: string | null;

  /** 分类 ID（BIGINT） */
  @Column({
    name: 'category_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  categoryId: string | null;

  /** 团队 ID（BIGINT） */
  @Column({
    name: 'team_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  teamId: string | null;

  /** 作者 ID（BIGINT） */
  @Column({
    name: 'author_id',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  authorId: string | null;

  /** 封面图 URL */
  @Column({ name: 'cover_image', type: 'varchar', nullable: true })
  coverImage: string | null;

  /** 标签，逗号分隔 */
  @Column({ type: 'varchar', nullable: true })
  tags: string | null;

  /** 状态：0 草稿 / 1 已发布 / 2 已归档 / 3 待审核 */
  @Column({ type: 'smallint', default: DocumentStatus.Draft })
  status: DocumentStatus;

  /** 备注 */
  @Column({ type: 'varchar', nullable: true })
  remark: string | null;

  /** 浏览数 */
  @Column({ name: 'view_count', type: 'int', default: 0 })
  viewCount: number;

  /** 点赞数 */
  @Column({ name: 'like_count', type: 'int', default: 0 })
  likeCount: number;

  /** 评论数 */
  @Column({ name: 'comment_count', type: 'int', default: 0 })
  commentCount: number;

  /** 收藏数 */
  @Column({ name: 'favourite_count', type: 'int', default: 0 })
  favouriteCount: number;

  /** 正文字数 */
  @Column({ name: 'word_count', type: 'int', default: 0 })
  wordCount: number;

  /** 发布时间；草稿为 null */
  @Column({ name: 'publish_time', type: 'timestamptz', nullable: true })
  publishTime: Date | null;

  /** 是否公开 */
  @Column({ name: 'is_public', type: 'boolean', default: false })
  isPublic: boolean;

  /** 创建时间，由 TypeORM 在插入时写入 */
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  /** 更新时间，由 TypeORM 在更新时写入 */
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  /** 创建人 ID（BIGINT） */
  @Column({
    name: 'create_by',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  createBy: string | null;

  /** 更新人 ID（BIGINT） */
  @Column({
    name: 'update_by',
    type: 'bigint',
    nullable: true,
    transformer: bigintTransformer,
  })
  updateBy: string | null;

  /** 逻辑删除 */
  @Column({ type: 'boolean', default: false })
  deleted: boolean;
}
