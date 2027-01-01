import {
  Body,
  Controller,
  Post,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { PermissionCode } from '../common/constants/permissions.js';
import { AnalyzeIntakeDto, CommitIntakeDto } from './dto/intake.dto.js';
import { IntakeService } from './intake.service.js';

@Controller('intake')
export class IntakeController {
  constructor(private readonly intake: IntakeService) {}

  /** 上传文字与附件，解析并由 LLM 生成结构化草稿 */
  @Post('analyze')
  @RequirePermission(PermissionCode.documentCreate)
  @UseInterceptors(
    FilesInterceptor('files', 9, {
      limits: { fileSize: 50 * 1024 * 1024, files: 9 },
    }),
  )
  analyze(
    @Body() dto: AnalyzeIntakeDto,
    @UploadedFiles() files: Express.Multer.File[] | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.intake.analyze(
      { text: dto?.text, files: files ?? [] },
      user,
    );
  }

  /** 保存草稿 / 保存并提交（action=submit 时服务层再校验 document:edit） */
  @Post('commit')
  @RequirePermission(PermissionCode.documentCreate)
  commit(@Body() dto: CommitIntakeDto, @CurrentUser() user: AuthUser) {
    return this.intake.commit(dto, user);
  }
}
