import { IsBoolean, IsEnum, IsOptional, IsString } from 'class-validator';
import { DocumentStatus } from '../document-status.js';

/**
 * 创建文档请求体。
 *
 * 只有 title / content 必填；其余字段不传就保持 null / 数据库默认值。
 * createBy / authorId 从 v10 起完全由登录态决定，请求体不再接受。
 */
export class CreateDocumentDto {
  /** 标题 */
  @IsString()
  title: string;

  /** Markdown 正文 */
  @IsString()
  content: string;

  /** 摘要 */
  @IsOptional()
  @IsString()
  summary?: string;

  /** 分类 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  categoryId?: string;

  /** 团队 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  teamId?: string;

  /** 封面图 URL */
  @IsOptional()
  @IsString()
  coverImage?: string;

  /** 标签，逗号分隔 */
  @IsOptional()
  @IsString()
  tags?: string;

  /** 状态：0 草稿 / 1 已发布 / 2 已归档 */
  @IsOptional()
  @IsEnum(DocumentStatus)
  status?: DocumentStatus;

  /** 备注 */
  @IsOptional()
  @IsString()
  remark?: string;

  /** 是否公开 */
  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;
}
