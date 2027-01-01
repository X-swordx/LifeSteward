import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DocumentReviewService } from './document-review.service.js';
import { DocumentService } from './document.service.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { QueryDocumentDto } from './dto/query-document.dto.js';
import { QueryReviewTasksDto, ReviewDecisionDto } from './dto/review.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { UploadParseDto } from './dto/upload-parse.dto.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { RoleCode } from '../common/constants/roles.js';
import { PermissionCode } from '../common/constants/permissions.js';
import { DocumentSocialService } from './document-social.service.js';

/**
 * 文档接口层：只负责接收参数并调用 Service，不写业务逻辑。
 *
 * v7 起默认需要 JWT；v10 起每个接口再校验功能权限码，
 * 审核相关接口额外保留 ROLE_REVIEWER / ROLE_ADMIN 角色门。
 *
 * 参数校验由 main.ts 的全局 ValidationPipe 完成：
 * whitelist + transform + forbidNonWhitelisted。
 *
 * 路由顺序：GET reviews/tasks 必须声明在 GET :id 之前，
 * 否则 reviews 会被当成 :id，请求落到详情接口并返回 404。
 */
@Controller('documents')
export class DocumentController {
  constructor(
    private readonly documentService: DocumentService,
    private readonly reviewService: DocumentReviewService,
    private readonly social: DocumentSocialService,
  ) {}

  @Post()
  @RequirePermission(PermissionCode.documentCreate)
  create(@Body() dto: CreateDocumentDto, @CurrentUser() user: AuthUser) {
    return this.documentService.create(dto, user);
  }

  /**
   * 上传文件并解析成 Markdown，创建草稿。
   * 表单字段名固定为 file；multer 默认存内存，file.buffer 可用。
   */
  @Post('upload/parse')
  @RequirePermission(PermissionCode.documentCreate)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 200 * 1024 * 1024 } }),
  )
  uploadAndParse(
    @UploadedFile() file: Express.Multer.File,
    @Body() meta: UploadParseDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) {
      throw new BadRequestException(
        '请上传文件（form-data 字段名: file）',
      );
    }
    return this.documentService.uploadAndCreateDocument(file, meta, user);
  }

  /** 审核任务列表：默认只返回待办（需审核员 / 管理员） */
  @Get('reviews/tasks')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  @RequirePermission(PermissionCode.documentReview)
  listReviewTasks(@Query() query: QueryReviewTasksDto) {
    return this.reviewService.listTasks(query);
  }

  /** 待办数量（审核员工作台角标） */
  @Get('reviews/tasks/pending-count')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  @RequirePermission(PermissionCode.documentReview)
  pendingReviewCount() {
    return this.reviewService.getPendingCount();
  }

  @Get()
  @RequirePermission(PermissionCode.documentList)
  findAll(
    @Query() query: QueryDocumentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.findAll(query, user);
  }

  /** 当前用户可见文档的标签列表（标签筛选下拉框用） */
  @Get('tags')
  @RequirePermission(PermissionCode.documentList)
  listTags(@CurrentUser() user: AuthUser) {
    return this.documentService.listTags(user);
  }

  /**
   * 发布是幂等动作：重复发布 = 重建索引，所以用 PUT 而不是 PATCH。
   * 返回 200（Nest 默认），不是 201。
   *
   * 需审模式下 Draft / Published 会被转成提交审核（返回 status=3）；
   * 免审模式下直接发布并建索引。
   */
  @Put(':id/publish')
  @RequirePermission(PermissionCode.documentEdit)
  publish(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.publish(id, user);
  }

  /** 归档：Published → Archived，清索引 */
  @Put(':id/archive')
  @RequirePermission(PermissionCode.documentEdit)
  archive(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.archive(id, user);
  }

  /** 下架为草稿：Published → Draft，清索引 */
  @Put(':id/save-draft')
  @RequirePermission(PermissionCode.documentEdit)
  saveAsDraft(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.saveAsDraft(id, user);
  }

  /** 单独提交审核（与 PUT :id/publish 的需审分支等价） */
  @Post(':id/reviews/submit')
  @RequirePermission(PermissionCode.documentEdit)
  submitReview(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.reviewService.submitForReview(id, user);
  }

  /** 该文档当前待审记录（无则 null） */
  @Get(':id/reviews/current')
  @RequirePermission(
    PermissionCode.documentList,
    PermissionCode.documentReview,
  )
  getCurrentReview(@Param('id') id: string) {
    return this.reviewService.getCurrentReview(id);
  }

  /** 该文档全部审核记录（含已通过 / 已驳回） */
  @Get(':id/reviews/history')
  @RequirePermission(
    PermissionCode.documentList,
    PermissionCode.documentReview,
  )
  getReviewHistory(@Param('id') id: string) {
    return this.reviewService.getReviewHistory(id);
  }

  /** 审核通过：PendingReview → Published + 重建索引（需审核员 / 管理员） */
  @Post('reviews/tasks/:taskId/approve')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  @RequirePermission(PermissionCode.documentReview)
  approveReview(
    @Param('taskId') taskId: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reviewService.approveReview(
      taskId,
      user.userId,
      user.realName ?? user.username,
      dto.reviewComment,
    );
  }

  /** 审核驳回：PendingReview → Draft，驳回意见必填 */
  @Post('reviews/tasks/:taskId/reject')
  @Roles(RoleCode.REVIEWER, RoleCode.ADMIN)
  @RequirePermission(PermissionCode.documentReview)
  rejectReview(
    @Param('taskId') taskId: string,
    @Body() dto: ReviewDecisionDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.reviewService.rejectReview(
      taskId,
      dto.reviewComment ?? '',
      user.userId,
      user.realName ?? user.username,
    );
  }

  @Get(':id')
  @RequirePermission(PermissionCode.documentList)
  async findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    const doc = await this.documentService.findOne(id, user);
    const flags = await this.social.flags(id, user.userId);
    return Object.assign({}, doc, flags);
  }

  @Patch(':id')
  @RequirePermission(PermissionCode.documentEdit)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateDocumentDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.documentService.update(id, dto, user);
  }

  @Delete(':id')
  @RequirePermission(PermissionCode.documentDelete)
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.documentService.remove(id, user);
  }
}
