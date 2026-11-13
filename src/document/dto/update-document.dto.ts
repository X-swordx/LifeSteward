import { OmitType, PartialType } from '@nestjs/mapped-types';
import { IsOptional, IsString } from 'class-validator';
import { CreateDocumentDto } from './create-document.dto.js';

/**
 * 更新文档请求体。
 *
 * PartialType 会把 CreateDocumentDto 的所有字段变成可选，并保留原校验规则。
 * createBy 不允许更新；更新人改为 updateBy。
 */
export class UpdateDocumentDto extends PartialType(
  OmitType(CreateDocumentDto, ['createBy'] as const),
) {
  /** 更新人 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  updateBy?: string;
}
