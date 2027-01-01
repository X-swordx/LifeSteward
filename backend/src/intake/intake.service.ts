import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { PermissionCode } from '../common/constants/permissions.js';
import { RoleCode } from '../common/constants/roles.js';
import { DocumentService } from '../document/document.service.js';
import { DocumentStatus } from '../document/document-status.js';
import { FileParserService } from '../document/parser/file-parser.service.js';
import {
  decodeUploadFilename,
  getExtension,
} from '../document/parser/utils/markdown.util.js';
import type { DocumentAttachmentRecord } from '../document/schemas/document-content.schema.js';
import { RedisService } from '../redis/redis.service.js';
import { RustfsService } from '../storage/rustfs.service.js';
import type { CommitIntakeDto } from './dto/intake.dto.js';
import { IntakeDraftService, type IntakeSourceLink } from './intake-draft.service.js';
import {
  MAX_LINKS_PER_INTAKE,
  extractLinksFromText,
  stripLinksFromText,
} from './links/link-detector.js';
import { LinkParserService } from './links/link-parser.service.js';
import type {
  IntakeAnalysisRecord,
  IntakeAnalysisResponse,
  IntakeAnalysisStatus,
  IntakeAttachment,
  IntakeAttachmentKind,
  IntakeCommitResult,
  IntakeDraft,
  IntakeLink,
  IntakeStoredCommit,
  IntakeVisibility,
  IntakeWarning,
} from './intake.types.js';

export const INTAKE_TEXT_MAX_LENGTH = 5000;
export const INTAKE_MAX_FILES = 9;
export const INTAKE_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const INTAKE_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const INTAKE_TOTAL_MAX_BYTES = 100 * 1024 * 1024;
export const INTAKE_ANALYSIS_TTL_SECONDS = 30 * 60;
export const INTAKE_ANALYSIS_KEY_PREFIX = 'intake:analysis:';
export const MAX_CORE_POINTS = 5;

/**
 * 把核心观点写入正文的「## 核心观点」小节：已有则替换，没有则插到正文开头。
 * 这样用户编辑速览卡片后，保存的文档正文也会同步更新。
 */
export function applyCorePointsToContent(
  content: string,
  corePoints: string[],
): string {
  const points = corePoints.map((item) => item.trim()).filter(Boolean);
  if (points.length === 0) return content;
  const section = `## 核心观点\n\n${points.map((point) => `- ${point}`).join('\n')}`;
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const start = lines.findIndex((line) => /^##\s*核心观点\s*$/.test(line.trim()));
  if (start >= 0) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^#{1,2}\s+/.test(lines[i]!.trim())) {
        end = i;
        break;
      }
    }
    const next = [
      ...lines.slice(0, start),
      ...section.split('\n'),
      '',
      ...lines.slice(end),
    ];
    return next.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  return `${section}\n\n${normalized}`.trim();
}

const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'jp2',
]);

export interface AnalyzeIntakeInput {
  text?: string;
  files: Express.Multer.File[];
}

interface ParsedFileSource {
  name: string;
  content: string;
}

export function intakeStatusLabel(status: number): string {
  switch (status) {
    case DocumentStatus.Draft:
      return '已保存草稿';
    case DocumentStatus.Published:
      return '已发布';
    case DocumentStatus.PendingReview:
      return '待审核';
    case DocumentStatus.Archived:
      return '已归档';
    default:
      return '未知状态';
  }
}

@Injectable()
export class IntakeService {
  private readonly logger = new Logger(IntakeService.name);

  constructor(
    private readonly draftService: IntakeDraftService,
    private readonly fileParser: FileParserService,
    private readonly rustfs: RustfsService,
    private readonly documentService: DocumentService,
    private readonly redis: RedisService,
    private readonly linkParser: LinkParserService,
  ) {}

  /**
   * 解析文字与附件并生成结构化草稿。
   * 单个附件失败只标记该附件；全部来源不可用时返回 422。
   */
  async analyze(
    input: AnalyzeIntakeInput,
    actor: AuthUser,
  ): Promise<IntakeAnalysisResponse> {
    const rawText = input.text ?? '';
    if (rawText.length > INTAKE_TEXT_MAX_LENGTH) {
      throw new BadRequestException(
        `文字内容不能超过 ${INTAKE_TEXT_MAX_LENGTH} 字`,
      );
    }
    const text = rawText.trim();
    const files = input.files ?? [];

    if (files.length > INTAKE_MAX_FILES) {
      throw new BadRequestException(
        `附件最多 ${INTAKE_MAX_FILES} 个，请移除多余附件后重试`,
      );
    }
    if (!text && files.length === 0) {
      throw new BadRequestException('请填写内容、粘贴链接或上传附件');
    }

    let totalBytes = 0;
    for (const file of files) {
      const fileName = this.decodeFileName(file);
      const extension = getExtension(fileName);
      const kind: IntakeAttachmentKind = IMAGE_EXTENSIONS.has(extension)
        ? 'image'
        : 'file';
      const size = file.size ?? file.buffer?.length ?? 0;
      totalBytes += size;
      const maxBytes =
        kind === 'image' ? INTAKE_IMAGE_MAX_BYTES : INTAKE_FILE_MAX_BYTES;
      if (size > maxBytes) {
        const limitLabel = kind === 'image' ? '20 MB' : '50 MB';
        throw new BadRequestException(
          `${kind === 'image' ? '图片' : '文件'}「${fileName}」不能超过 ${limitLabel}`,
        );
      }
    }
    if (totalBytes > INTAKE_TOTAL_MAX_BYTES) {
      throw new BadRequestException('附件总大小不能超过 100 MB');
    }

    const attachments: IntakeAttachment[] = [];
    const warnings: IntakeWarning[] = [];
    const sources: ParsedFileSource[] = [];

    for (const file of files) {
      const fileName = this.decodeFileName(file);
      const extension = getExtension(fileName);
      const kind: IntakeAttachmentKind = IMAGE_EXTENSIONS.has(extension)
        ? 'image'
        : 'file';
      const size = file.size ?? file.buffer?.length ?? 0;
      const id = randomUUID();
      const base = {
        id,
        fileName,
        fileSize: size,
        fileExtension: extension,
        kind,
      };

      try {
        if (!file.buffer?.length) {
          throw new Error('文件内容为空');
        }
        if (!this.fileParser.isSupported(extension)) {
          throw new Error(
            `不支持的文件格式：${extension ? `.${extension}` : '(无扩展名)'}`,
          );
        }
        const markdown = await this.fileParser.parse({
          originalname: fileName,
          buffer: file.buffer,
          size,
        });

        let url: string | null = null;
        if (this.rustfs.isEnabled()) {
          try {
            url = await this.rustfs.uploadBytes(file.buffer, {
              fileName,
              contentType: file.mimetype || 'application/octet-stream',
              prefix: 'intake',
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            this.logger.warn(
              `附件原文件上传失败（保留解析内容）：${fileName}，${message}`,
            );
            warnings.push({
              code: 'UPLOAD_FAILED',
              message: `附件「${fileName}」原文件上传失败，已保留解析内容`,
              attachmentId: id,
            });
          }
        }

        attachments.push({ ...base, status: 'ok', url });
        sources.push({ name: fileName, content: markdown });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        attachments.push({
          ...base,
          status: 'failed',
          error: message,
          url: null,
        });
        warnings.push({
          code: 'ATTACHMENT_FAILED',
          message: `附件「${fileName}」解析失败：${message}`,
          attachmentId: id,
        });
      }
    }

    // 识别文字中粘贴的分享链接（小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页），
    // 逐个抓取并提取标题、正文、字幕或语音转写。
    const extractedLinks = extractLinksFromText(rawText);
    const linkCandidates = extractedLinks.slice(0, MAX_LINKS_PER_INTAKE);
    if (extractedLinks.length > MAX_LINKS_PER_INTAKE) {
      warnings.push({
        code: 'LINK_LIMIT_REACHED',
        message: `一次最多解析 ${MAX_LINKS_PER_INTAKE} 个链接，已忽略多余链接`,
      });
    }
    const links: IntakeLink[] = [];
    const linkSources: IntakeSourceLink[] = [];
    if (linkCandidates.length > 0) {
      const parsedLinks = await Promise.all(
        linkCandidates.map((item) => this.linkParser.parse(item.url)),
      );
      for (const parsed of parsedLinks) {
        const id = randomUUID();
        const link: IntakeLink = {
          id,
          url: parsed.url,
          platform: parsed.platform,
          platformLabel: parsed.platformLabel,
          title: parsed.title,
          contentKind: parsed.contentKind,
          status: parsed.status,
          transcriptSource: parsed.transcriptSource,
        };
        if (parsed.finalUrl) link.finalUrl = parsed.finalUrl;
        if (parsed.author) link.author = parsed.author;
        if (parsed.durationSeconds) link.durationSeconds = parsed.durationSeconds;
        if (parsed.coverUrl) link.coverUrl = parsed.coverUrl;
        if (parsed.error) link.error = parsed.error;
        if (parsed.notice) link.notice = parsed.notice;
        links.push(link);
        if (parsed.status === 'ok') {
          linkSources.push({
            platformLabel: parsed.platformLabel,
            title: parsed.title,
            author: parsed.author,
            durationSeconds: parsed.durationSeconds,
            url: parsed.url,
            contentKind: parsed.contentKind,
            transcriptSource: parsed.transcriptSource,
            content: parsed.content,
          });
          if (parsed.notice) {
            warnings.push({
              code: 'LINK_LIMITED',
              message: `${parsed.platformLabel}链接「${parsed.title}」：${parsed.notice}`,
              linkId: id,
            });
          }
        } else {
          warnings.push({
            code: 'LINK_FAILED',
            message: `${parsed.platformLabel}链接解析失败：${parsed.error ?? '未知错误'}`,
            linkId: id,
          });
        }
      }
    }

    const textRemainder = stripLinksFromText(text);
    const hasUsableLink = links.some((link) => link.status === 'ok');
    const failedLinkCount = links.filter((link) => link.status === 'failed').length;
    if (!textRemainder && sources.length === 0 && !hasUsableLink) {
      throw new HttpException(
        {
          code: 'ALL_SOURCES_FAILED',
          message: '所有来源均处理失败，请检查文件或链接后重试',
          attachments,
          links,
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    const draftInput: {
      text: string;
      files: ParsedFileSource[];
      links?: IntakeSourceLink[];
    } = {
      text,
      files: sources,
    };
    if (linkSources.length > 0) draftInput.links = linkSources;
    const outcome = await this.draftService.generate(draftInput);
    if (outcome.truncated) {
      warnings.push({
        code: 'SOURCE_TRUNCATED',
        message: '来源内容过长，已截断部分内容',
      });
    }

    const failedCount = attachments.filter((a) => a.status === 'failed').length;
    const status: IntakeAnalysisStatus = outcome.aiError
      ? 'degraded'
      : failedCount > 0 || failedLinkCount > 0
        ? 'partial'
        : 'ready';

    const analysisId = randomUUID();
    const response: IntakeAnalysisResponse = {
      analysisId,
      status,
      draft: outcome.draft,
      attachments,
      links,
      warnings,
    };
    if (outcome.aiError) response.aiError = outcome.aiError;

    const record: IntakeAnalysisRecord = {
      ...response,
      userId: actor.userId,
      createdAt: Date.now(),
    };
    await this.redis.set(
      this.analysisKey(analysisId),
      JSON.stringify(record),
      INTAKE_ANALYSIS_TTL_SECONDS,
    );

    this.logger.log(
      `智能录入整理完成：analysisId=${analysisId} status=${status} attachments=${attachments.length} links=${links.length} failed=${failedCount + failedLinkCount}`,
    );
    return response;
  }

  /**
   * 核对后的草稿保存为文档。同一用户同一 analysisId 重复提交幂等；
   * 草稿之后再次 submit 会在同一文档上补走发布流程。
   */
  async commit(
    dto: CommitIntakeDto,
    actor: AuthUser,
  ): Promise<IntakeCommitResult> {
    if (dto.action === 'submit' && !this.hasEditPermission(actor)) {
      throw new ForbiddenException('当前账号没有保存并提交的权限');
    }
    const draft = this.validateDraft(dto.draft);
    const visibility = this.resolveVisibility(dto.visibility, actor);
    const key = this.analysisKey(dto.analysisId);

    const record = await this.loadRecord(key);
    if (!record) {
      throw new HttpException(
        {
          code: 'ANALYSIS_EXPIRED',
          message: '本次整理已过期，请重新整理',
        },
        HttpStatus.GONE,
      );
    }
    if (record.userId !== actor.userId) {
      throw new ForbiddenException('无权访问本次整理');
    }

    const existing = record.commit;
    if (existing) {
      const alreadySubmitted =
        existing.action === 'submit' ||
        existing.status !== DocumentStatus.Draft;
      if (alreadySubmitted || dto.action === 'draft') {
        return this.toPublicResult(existing);
      }
      return this.publishExisting(record, key, actor);
    }

    const storedAttachments: DocumentAttachmentRecord[] =
      record.attachments.map((item) => ({
        id: item.id,
        fileName: item.fileName,
        fileUrl: item.url ?? null,
        fileSize: item.fileSize,
        fileExtension: item.fileExtension,
        kind: item.kind,
      }));
    const firstOk = record.attachments.find((item) => item.status === 'ok');
    const primaryAttachment = firstOk
      ? {
          fileName: firstOk.fileName,
          fileUrl: firstOk.url ?? null,
          fileSize: firstOk.fileSize,
          fileExtension: firstOk.fileExtension,
        }
      : null;

    const tags = draft.tags.length ? draft.tags.join(',') : undefined;
    const created = await this.documentService.create(
      {
        title: draft.title,
        summary: draft.summary || undefined,
        content: draft.content,
        tags,
        isPublic: visibility.isPublic,
        teamId: visibility.teamId,
        status: DocumentStatus.Draft,
      },
      actor,
    );

    try {
      await this.documentService.saveAttachments(
        created.id,
        storedAttachments,
        primaryAttachment,
      );
    } catch (error) {
      try {
        await this.documentService.remove(created.id, actor);
      } catch (rollbackError) {
        const message =
          rollbackError instanceof Error
            ? rollbackError.message
            : String(rollbackError);
        this.logger.error(
          `附件写入失败后回滚文档也失败：documentId=${created.id}，${message}`,
        );
      }
      throw error;
    }

    const publicVisibility: IntakeVisibility = visibility.teamId
      ? { scope: visibility.scope, teamId: visibility.teamId }
      : { scope: visibility.scope };
    const draftResult: IntakeStoredCommit = {
      action: 'draft',
      documentId: created.id,
      status: DocumentStatus.Draft,
      statusLabel: intakeStatusLabel(DocumentStatus.Draft),
      title: draft.title,
      visibility: publicVisibility,
      attachments: storedAttachments,
    };

    if (dto.action === 'draft') {
      record.commit = draftResult;
      await this.saveRecord(key, record);
      return this.toPublicResult(draftResult);
    }

    try {
      const published = await this.documentService.publish(created.id, actor);
      const status = published.status ?? DocumentStatus.Published;
      const submitted: IntakeStoredCommit = {
        ...draftResult,
        action: 'submit',
        status,
        statusLabel: intakeStatusLabel(status),
      };
      record.commit = submitted;
      await this.saveRecord(key, record);
      return this.toPublicResult(submitted);
    } catch (error) {
      // 发布失败：保留草稿与已创建的文档，记录草稿状态以便重试补发布
      record.commit = draftResult;
      await this.saveRecord(key, record);
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `提交发布失败，文档已保留为草稿：documentId=${created.id}，${message}`,
      );
      throw new HttpException(
        {
          code: 'PUBLISH_FAILED',
          message: `文档已保存为草稿，但提交发布失败：${message}`,
          documentId: created.id,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private async publishExisting(
    record: IntakeAnalysisRecord,
    key: string,
    actor: AuthUser,
  ): Promise<IntakeCommitResult> {
    const existing = record.commit;
    if (!existing) {
      throw new HttpException(
        { code: 'ANALYSIS_EXPIRED', message: '本次整理已过期，请重新整理' },
        HttpStatus.GONE,
      );
    }
    try {
      const published = await this.documentService.publish(
        existing.documentId,
        actor,
      );
      const status = published.status ?? DocumentStatus.Published;
      const submitted: IntakeStoredCommit = {
        ...existing,
        action: 'submit',
        status,
        statusLabel: intakeStatusLabel(status),
      };
      record.commit = submitted;
      await this.saveRecord(key, record);
      return this.toPublicResult(submitted);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `草稿补发布失败：documentId=${existing.documentId}，${message}`,
      );
      throw new HttpException(
        {
          code: 'PUBLISH_FAILED',
          message: `文档已保存为草稿，但提交发布失败：${message}`,
          documentId: existing.documentId,
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private validateDraft(draft: CommitIntakeDto['draft']): IntakeDraft {
    const title = (draft?.title ?? '').trim();
    if (!title) throw new BadRequestException('标题不能为空');
    if (title.length > 200) {
      throw new BadRequestException('标题不能超过 200 字');
    }
    const content = (draft?.content ?? '').trim();
    if (!content) throw new BadRequestException('正文不能为空');
    const summary = (draft?.summary ?? '').trim();
    if (summary.length > 500) {
      throw new BadRequestException('摘要不能超过 500 字');
    }

    const rawTags = draft?.tags ?? [];
    if (!Array.isArray(rawTags)) {
      throw new BadRequestException('标签格式不正确');
    }
    if (rawTags.length > 10) {
      throw new BadRequestException('标签最多 10 个');
    }
    const tags: string[] = [];
    for (const raw of rawTags) {
      if (typeof raw !== 'string') {
        throw new BadRequestException('标签格式不正确');
      }
      const tag = raw.trim();
      if (!tag) continue;
      if (tag.length > 20) {
        throw new BadRequestException('每个标签不能超过 20 字');
      }
      if (!tags.includes(tag)) tags.push(tag);
    }

    const rawCorePoints = draft?.corePoints ?? [];
    if (!Array.isArray(rawCorePoints)) {
      throw new BadRequestException('核心观点格式不正确');
    }
    const corePoints: string[] = [];
    for (const raw of rawCorePoints) {
      if (typeof raw !== 'string') {
        throw new BadRequestException('核心观点格式不正确');
      }
      const point = raw.trim();
      if (!point) continue;
      if (point.length > 200) {
        throw new BadRequestException('每条核心观点不能超过 200 字');
      }
      if (!corePoints.includes(point)) corePoints.push(point);
    }
    if (corePoints.length > MAX_CORE_POINTS) {
      throw new BadRequestException(`核心观点最多 ${MAX_CORE_POINTS} 条`);
    }

    return {
      title,
      summary,
      content: applyCorePointsToContent(content, corePoints),
      tags,
      corePoints,
    };
  }

  private resolveVisibility(
    visibility: CommitIntakeDto['visibility'],
    actor: AuthUser,
  ): { scope: IntakeVisibility['scope']; teamId?: string; isPublic: boolean } {
    if (!visibility || !visibility.scope) {
      throw new BadRequestException('请选择可见范围');
    }
    if (visibility.scope === 'private') {
      return { scope: 'private', teamId: undefined, isPublic: false };
    }
    if (visibility.scope === 'public') {
      return { scope: 'public', teamId: undefined, isPublic: true };
    }
    if (visibility.scope === 'team') {
      const teamId = visibility.teamId?.trim();
      if (!teamId) {
        throw new BadRequestException('请选择所属团队');
      }
      const accessible = actor.teamIds ?? [];
      if (!accessible.includes(teamId)) {
        throw new BadRequestException('所选团队不在您的团队范围内');
      }
      return { scope: 'team', teamId, isPublic: false };
    }
    throw new BadRequestException('可见范围不正确');
  }

  private hasEditPermission(actor: AuthUser): boolean {
    if ((actor.roles ?? []).includes(RoleCode.ADMIN)) return true;
    return (actor.permissions ?? []).includes(PermissionCode.documentEdit);
  }

  private decodeFileName(file: Express.Multer.File): string {
    const decoded = decodeUploadFilename(file.originalname);
    return decoded || '未命名附件';
  }

  private analysisKey(analysisId: string): string {
    return `${INTAKE_ANALYSIS_KEY_PREFIX}${analysisId}`;
  }

  private async loadRecord(
    key: string,
  ): Promise<IntakeAnalysisRecord | null> {
    const raw = await this.redis.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as IntakeAnalysisRecord;
    } catch {
      return null;
    }
  }

  private async saveRecord(
    key: string,
    record: IntakeAnalysisRecord,
  ): Promise<void> {
    await this.redis.set(
      key,
      JSON.stringify(record),
      INTAKE_ANALYSIS_TTL_SECONDS,
    );
  }

  private toPublicResult(commit: IntakeStoredCommit): IntakeCommitResult {
    return {
      documentId: commit.documentId,
      status: commit.status,
      statusLabel: commit.statusLabel,
      title: commit.title,
      visibility: commit.visibility,
      attachments: commit.attachments,
    };
  }
}
