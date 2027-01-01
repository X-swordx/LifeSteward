import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

/**
 * 文档列表查询参数。
 *
 * query 参数到手时都是字符串，必须用 @Type(() => Number) 转成 number，
 * 否则 @IsInt() 会一直失败。
 */
export class QueryDocumentDto {
  /** 标题（模糊匹配） */
  @IsOptional()
  @IsString()
  title?: string;

  /** 标签（精确匹配逗号分隔标签中的某一项） */
  @IsOptional()
  @IsString()
  tag?: string;

  /** 分类 ID */
  @IsOptional()
  @IsString()
  categoryId?: string;

  /** 团队 ID */
  @IsOptional()
  @IsString()
  teamId?: string;

  /** 作者 ID */
  @IsOptional()
  @IsString()
  authorId?: string;

  /** 只看当前登录用户自己的文档（含草稿） */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === '1')
  @IsBoolean()
  mine?: boolean;

  /** 状态：0 草稿 / 1 已发布 / 2 已归档 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  status?: number;

  /** 页码，从 1 开始 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  /** 每页条数，上限 100 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize: number = 20;
}
