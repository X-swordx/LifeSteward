import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString } from 'class-validator';

/**
 * 上传解析接口的元数据（multipart 表单字段）。
 *
 * 不接收 title / content / status：
 * - title 从文件名推导；
 * - content 来自解析结果；
 * - status 强制为草稿。
 */
export class UploadParseDto {
  /** 分类 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  categoryId?: string;

  /** 团队 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  teamId?: string;

  /** 作者 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  authorId?: string;

  /** 标签，逗号分隔 */
  @IsOptional()
  @IsString()
  tags?: string;

  /** 备注 */
  @IsOptional()
  @IsString()
  remark?: string;

  /** 创建人 ID（BIGINT 的字符串形式） */
  @IsOptional()
  @IsString()
  createBy?: string;

  /**
   * multipart 字段都是字符串，这里先转成真布尔再校验。
   * 装饰器顺序：转换 → 校验。
   */
  @IsOptional()
  @Transform(({ value }) => {
    if (value === true || value === 'true' || value === '1') return true;
    if (value === false || value === 'false' || value === '0') return false;
    return value;
  })
  @IsBoolean()
  isPublic?: boolean;
}
