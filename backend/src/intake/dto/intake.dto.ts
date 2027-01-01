import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

/** multipart 字段：text 可选，附件由 FilesInterceptor 读取 */
export class AnalyzeIntakeDto {
  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: '文字内容不能超过 5000 字' })
  text?: string;
}

export class IntakeDraftDto {
  @IsString()
  @MaxLength(200, { message: '标题不能超过 200 字' })
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: '摘要不能超过 500 字' })
  summary?: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10, { message: '标签最多 10 个' })
  @IsString({ each: true })
  @MaxLength(20, { each: true, message: '每个标签不能超过 20 字' })
  tags?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5, { message: '核心观点最多 5 条' })
  @IsString({ each: true })
  @MaxLength(200, { each: true, message: '每条核心观点不能超过 200 字' })
  corePoints?: string[];
}

export class IntakeVisibilityDto {
  @IsIn(['private', 'team', 'public'])
  scope: 'private' | 'team' | 'public';

  @IsOptional()
  @IsString()
  teamId?: string;
}

export class CommitIntakeDto {
  @IsString()
  @IsNotEmpty()
  analysisId: string;

  @IsObject()
  @ValidateNested()
  @Type(() => IntakeDraftDto)
  draft: IntakeDraftDto;

  @IsObject()
  @ValidateNested()
  @Type(() => IntakeVisibilityDto)
  visibility: IntakeVisibilityDto;

  @IsIn(['draft', 'submit'])
  action: 'draft' | 'submit';
}
