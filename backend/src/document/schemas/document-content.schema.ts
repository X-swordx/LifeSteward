import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type DocumentContentDocument = HydratedDocument<DocumentContent>;

/**
 * 文档正文（MongoDB document_content）。
 *
 * 与 PostgreSQL kh_document 一对一：
 * - Mongo _id(ObjectId) ↔ kh_document.content_id(VARCHAR)
 * - documentId(string)   ↔ kh_document.id(BIGINT)
 *
 * versionKey: false 表示不生成 Mongoose 默认的 __v 字段；
 * timestamps: true 会生成 createdAt / updatedAt。
 */
@Schema({
  collection: 'document_content',
  timestamps: true,
  versionKey: false,
})
export class DocumentContent {
  /** ObjectId，由 MongoDB 生成，对应 kh_document.content_id */
  _id: Types.ObjectId;

  /** 关联的文档元数据 ID，对应 kh_document.id */
  @Prop({ type: String, required: true, unique: true })
  documentId: string;

  /** Markdown 正文 */
  @Prop({ type: String, required: true, default: '' })
  content: string;

  /** 正文字符数 */
  @Prop({ type: Number, default: 0 })
  contentLength: number;

  /** 正文摘要 / 预览 */
  @Prop({ type: String, default: '' })
  contentSummary: string;

  /** 正文版本号，由业务层在更新时自增 */
  @Prop({ type: Number, default: 1 })
  version: number;

  /** 逻辑删除，索引用于筛选未删除正文 */
  @Prop({ type: Boolean, default: false, index: true })
  deleted: boolean;
}

export const DocumentContentSchema =
  SchemaFactory.createForClass(DocumentContent);
