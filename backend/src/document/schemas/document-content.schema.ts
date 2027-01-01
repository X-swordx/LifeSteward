import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type DocumentContentDocument = HydratedDocument<DocumentContent>;

/** 随文档保存的原始附件元数据（H5 智能录入可一次提交多个） */
export interface DocumentAttachmentRecord {
  id: string;
  fileName: string;
  fileUrl: string | null;
  fileSize: number;
  fileExtension: string;
  kind: 'image' | 'file';
}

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

  /** 上传原文件的访问地址（对象存储未启用或非上传创建时为 null） */
  @Prop({ type: String, default: null })
  fileUrl?: string | null;

  /** 上传原文件名 */
  @Prop({ type: String, default: null })
  fileName?: string | null;

  /** 上传原文件大小（字节） */
  @Prop({ type: Number, default: null })
  fileSize?: number | null;

  /** 上传原文件扩展名（不含点） */
  @Prop({ type: String, default: null })
  fileExtension?: string | null;

  /** 多附件清单（H5 智能录入）；旧文档无此字段时由查询层回退空数组 */
  @Prop({
    type: [
      {
        id: { type: String, required: true },
        fileName: { type: String, required: true },
        fileUrl: { type: String, default: null },
        fileSize: { type: Number, default: 0 },
        fileExtension: { type: String, default: '' },
        kind: { type: String, default: 'file' },
      },
    ],
    default: [],
  })
  attachments?: DocumentAttachmentRecord[];

  /** 逻辑删除，索引用于筛选未删除正文 */
  @Prop({ type: Boolean, default: false, index: true })
  deleted: boolean;
}

export const DocumentContentSchema =
  SchemaFactory.createForClass(DocumentContent);
