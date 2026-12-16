import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';

/** 全文搜索请求体（POST 便于后续扩展复杂查询） */
export class SearchDocumentsDto {
  /** 关键词，不能为空 */
  @IsString()
  @IsNotEmpty()
  keyword: string;

  /** 页码，从 1 开始 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  /** 每页条数，上限 50 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize?: number = 10;

  /** 分类筛选 */
  @IsOptional()
  @IsString()
  categoryId?: string;

  /** 作者筛选 */
  @IsOptional()
  @IsString()
  authorId?: string;
}
