import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** 我的会话分页查询 */
export class QuerySessionDto {
  /** 页码，默认 1 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  /** 每页条数，默认 20，最大 100 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number = 20;
}

/** 新建会话 */
export class CreateSessionDto {
  /** 可选标题；不传 / 空白时使用默认标题「新对话」 */
  @IsOptional()
  @IsString()
  @MaxLength(80)
  title?: string;
}

/** 重命名会话 */
export class UpdateSessionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  title: string;
}
