import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { InjectEntityManager } from '@nestjs/typeorm';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import {
  DocumentContent,
  DocumentContentDocument,
} from './schemas/document-content.schema.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import {
  canArchive,
  canEditContent,
  canPublishFrom,
  DocumentStatus,
} from './document-status.js';
import { DocumentEntity } from './entities/document.entity.js';
import { QueryDocumentDto } from './dto/query-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { UploadParseDto } from './dto/upload-parse.dto.js';
import { FileParserService } from './parser/file-parser.service.js';
import {
  decodeUploadFilename,
  getExtension,
  stripNullBytes,
  titleFromFilename,
} from './parser/utils/markdown.util.js';
import { RustfsService } from '../storage/rustfs.service.js';
import { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';
import { PipelineOrchestrator } from '../pipeline/pipeline.orchestrator.js';
import { DocumentReviewService } from './document-review.service.js';
import {
  accessFromUser,
  canReadDocument,
  canWriteDocument,
} from './document-access.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { CategoryService } from './category.service.js';
import { DocumentVersionService } from './document-version.service.js';

@Injectable()
export class DocumentService {
  private readonly logger = new Logger(DocumentService.name);

  constructor(
    /** Postgres 实体管理器 */
    @InjectEntityManager()
    private readonly em: EntityManager,
    /** Mongo 正文模型 */
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly fileParserService: FileParserService,
    private readonly rustfs: RustfsService,
    private readonly pipelinePublisher: DocumentPipelinePublisher,
    /** 发布审核：是否需审、提交 / 通过 / 驳回 */
    private readonly reviewService: DocumentReviewService,
    /** 已发布文档改可见性时的三套索引增量同步 */
    private readonly pipeline: PipelineOrchestrator,
    private readonly categories: CategoryService,
    private readonly versions: DocumentVersionService,
  ) { }

  /**
     * 创建文档
     * 流程：生成雪花 ID → 写 Mongo 正文（拿 ObjectId）→ 写 Postgres 元数据
     * 若 Postgres 写入失败，回滚删除已写入的 Mongo 正文，避免脏数据
     */
  async create(dto: CreateDocumentDto, actor: AuthUser) {
    const requestedStatus = dto.status ?? DocumentStatus.Draft;

    // 创建时只允许草稿或已发布；Archived / PendingReview 不能直接创建
    if (
      requestedStatus !== DocumentStatus.Draft &&
      requestedStatus !== DocumentStatus.Published
    ) {
      throw new BadRequestException('创建文档仅允许草稿或已发布状态');
    }

    // 开启审核时，「创建即发布」会绕过审核流水，必须先建草稿再走 publish
    if (
      requestedStatus === DocumentStatus.Published &&
      this.reviewService.isRequireApproval()
    ) {
      throw new BadRequestException('开启审核时请先创建草稿，再提交发布/审核');
    }

    const categoryId = await this.normalizeCategoryId(dto.categoryId);
    const id = nextSnowflakeId();
    const wordCount = this.countWords(dto.content);
    const status = requestedStatus;
    const contentSummary = dto.summary ?? this.buildContentSummary(dto.content);

    // 1. 写 Mongo 正文
    const contentDoc = await this.contentModel.create({
      documentId: id,
      content: dto.content,
      contentLength: dto.content.length,
      contentSummary,
      version: 1,
      deleted: false,
    });
    const contentId = contentDoc._id.toString();

    try {
      // 2. 再写 Postgres
      const doc = this.em.create(DocumentEntity, {
        id,
        title: dto.title,
        contentId,
        summary: dto.summary,
        categoryId,
        teamId: dto.teamId,
        authorId: actor.userId,
        coverImage: dto.coverImage,
        tags: dto.tags,
        status,
        remark: dto.remark,
        isPublic: dto.isPublic ?? false,
        wordCount,
        // 创建即发布时，记录发布时间
        publishTime: status === DocumentStatus.Published ? new Date() : null,
        createBy: actor.userId,
        updateBy: actor.userId,
        deleted: false,
      });

      const saved = await this.em.save(doc);
      await this.versions.recordInitial({
        documentId: id,
        version: 1,
        title: dto.title,
        content: dto.content,
        summary: dto.summary ?? null,
        wordCount,
        userId: actor.userId,
      });

      // 只有免审模式能走到这里；审核模式创建即发布已在上方拒绝
      if (status === DocumentStatus.Published) {
        await this.safePublish(saved);
      }

      return { ...saved, content: dto.content };
    } catch (error) {
      // 3. Postgres 失败：物理删除刚写的 Mongo 正文
      await this.contentModel.deleteOne({ _id: contentDoc._id });
      throw error;
    }
  }

  /**
   * 上传文件 → 解析成 Markdown → 创建草稿。请求在解析完成前不返回。
   *
   * 顺序是「解析 → 上传原文件 → 写库」：
   * - 先解析，不合格的文件不浪费对象存储；
   * - 写库放最后，create 内部已经处理 Mongo/Postgres 双写补偿。
   * 已知限制：create 失败会在 RustFS 留下孤儿对象，v2 接受这个残留。
   */
  async uploadAndCreateDocument(
    file: Express.Multer.File,
    meta: UploadParseDto,
    actor: AuthUser,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('文件内容为空');
    }

    // multipart 文件名常被按 latin1 解码，先还原中文
    const originalFilename = decodeUploadFilename(file.originalname);
    const extension = getExtension(originalFilename);

    // 先校验扩展名再解析，别浪费 CPU
    if (!this.fileParserService.isSupported(extension)) {
      throw new BadRequestException(
        `不支持的文件格式：${extension ? `.${extension}` : '(无扩展名)'}，支持：${this.fileParserService.supportedList()}`,
      );
    }

    this.logger.log(
      `上传解析：${originalFilename}，大小 ${file.size} 字节，扩展名 ${extension}`,
    );

    let parsedContent: string;
    try {
      parsedContent = await this.fileParserService.parse({
        originalname: originalFilename,
        buffer: file.buffer,
        size: file.size,
      });
    } catch (error) {
      // parser 抛出的 400 原样向上抛
      if (error instanceof BadRequestException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`文件解析失败：${message}`);
      throw new BadRequestException(`文件解析失败: ${message}`);
    }

    let fileUrl: string | null = null;
    if (this.rustfs.isEnabled()) {
      try {
        fileUrl = await this.rustfs.uploadBytes(file.buffer, {
          fileName: originalFilename,
          contentType: file.mimetype || 'application/octet-stream',
          prefix: 'documents',
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`原文件上传失败：${message}`);
        throw new BadRequestException(`原文件上传失败: ${message}`);
      }
    } else {
      this.logger.warn('对象存储未启用，跳过原文件上传');
    }

    const title = titleFromFilename(originalFilename);

    const created = await this.create(
      {
        title,
        content: parsedContent,
        categoryId: meta.categoryId,
        teamId: meta.teamId,
        tags: meta.tags,
        remark: meta.remark,
        isPublic: meta.isPublic,
        status: DocumentStatus.Draft,
      },
      actor,
    );

    // 原文件信息落在 Mongo 正文文档上（Postgres 无对应列，避免改表）；
    // 写失败只告警，不影响已创建成功的文档。
    try {
      await this.contentModel.updateOne(
        { documentId: created.id, deleted: false },
        {
          $set: {
            fileUrl,
            fileName: originalFilename,
            fileSize: file.size,
            fileExtension: extension,
          },
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `原文件元数据写入失败（不影响文档创建）：documentId=${created.id}, ${message}`,
      );
    }

    const previewLen = Math.min(200, parsedContent.length);
    this.logger.log(
      `文件解析并创建文档成功：documentId=${created.id}, title=${title}, ext=${extension}, chars=${parsedContent.length}, fileUrl=${fileUrl}`,
    );

    return {
      documentId: created.id,
      title,
      fileUrl,
      fileSize: file.size,
      fileExtension: extension,
      contentLength: parsedContent.length,
      contentPreview: parsedContent.slice(0, previewLen),
      status: DocumentStatus.Draft,
    };
  }

  /**
    * 分页查询文档列表（只返回 Postgres 元数据，不含正文）
    * 支持按标题模糊、分类 / 团队 / 作者 / 状态筛选
    * 普通用户只能看到：自己写的 ∪ 已发布且公开 ∪ 已发布且所在团队
    */
  async findAll(query: QueryDocumentDto, user?: AuthUser) {
    const page = query.page || 1;
    const pageSize = query.pageSize || 20;

    const qb = this.em.createQueryBuilder(DocumentEntity, 'doc')
      .where('doc.deleted = :deleted', { deleted: false });

    if (user) {
      const scope = accessFromUser(user);
      if (!scope.unrestricted) {
        const readable = [
          'doc.authorId = :accessUserId',
          'doc.status = :accessPublished AND doc.isPublic = true',
        ];
        if (scope.teamIds.length) {
          readable.push(
            'doc.status = :accessPublished AND doc.teamId IN (:...accessTeamIds)',
          );
        }
        qb.andWhere(`(${readable.join(' OR ')})`, {
          accessUserId: scope.userId,
          accessPublished: DocumentStatus.Published,
          accessTeamIds: scope.teamIds,
        });
      }
    }

    if (query.title) {
      qb.andWhere('doc.title ILIKE :title', { title: `%${query.title}%` });
    }
    if (query.tag?.trim()) {
      const tag = query.tag.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      qb.andWhere('doc.tags ~* :tagPattern', {
        tagPattern: `(^|[,，])\\s*${tag}\\s*([,，]|$)`,
      });
    }
    if (query.categoryId) {
      qb.andWhere('doc.categoryId = :categoryId', { categoryId: query.categoryId });
    }
    if (query.teamId) {
      qb.andWhere('doc.teamId = :teamId', { teamId: query.teamId });
    }
    if (query.mine) {
      qb.andWhere('doc.authorId = :authorId', { authorId: user?.userId ?? '' });
    } else if (query.authorId) {
      qb.andWhere('doc.authorId = :authorId', { authorId: query.authorId });
    }
    // 注意：status 可能是 0（草稿），所以要用 !== undefined 判断，而不是 if(query.status)
    if (query.status !== undefined) {
      qb.andWhere('doc.status = :status', { status: query.status });
    }
    // 按创建时间倒序，再分页
    qb.orderBy('doc.createdAt', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const [items, total] = await qb.getManyAndCount();
    const names = await this.categories.namesByIds(
      items
        .map((item) => item.categoryId)
        .filter((id): id is string => Boolean(id)),
    );

    return {
      items: items.map((item) =>
        Object.assign({}, item, {
          categoryName: item.categoryId
            ? (names.get(item.categoryId) ?? null)
            : null,
        }),
      ),
      total,
      page,
      pageSize,
    };
  }

  /**
   * 列出当前用户可见文档中出现过的标签（去重、排序）
   */
  async listTags(user?: AuthUser): Promise<string[]> {
    const qb = this.em
      .createQueryBuilder(DocumentEntity, 'doc')
      .select('doc.tags', 'tags')
      .where('doc.deleted = :deleted', { deleted: false })
      .andWhere('doc.tags IS NOT NULL');

    if (user) {
      const scope = accessFromUser(user);
      if (!scope.unrestricted) {
        const readable = [
          'doc.authorId = :accessUserId',
          'doc.status = :accessPublished AND doc.isPublic = true',
        ];
        if (scope.teamIds.length) {
          readable.push(
            'doc.status = :accessPublished AND doc.teamId IN (:...accessTeamIds)',
          );
        }
        qb.andWhere(`(${readable.join(' OR ')})`, {
          accessUserId: scope.userId,
          accessPublished: DocumentStatus.Published,
          accessTeamIds: scope.teamIds,
        });
      }
    }

    const rows = await qb.getRawMany<{ tags: string }>();
    const tags = new Set<string>();
    for (const row of rows) {
      for (const part of (row.tags ?? '').split(/[,，]/)) {
        const tag = part.trim();
        if (tag) tags.add(tag);
      }
    }
    return [...tags].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }

  /**
    * 查询文档详情
    * @param withContent 是否附带 Mongo 正文，默认 true
    */
  async findOne(id: string, user?: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    if (user && !canReadDocument(doc, accessFromUser(user))) {
      throw new ForbiddenException('无权查看该文档');
    }
    const categoryName = await this.categoryNameOf(doc.categoryId);
    // .lean() 返回普通对象，避免把 Mongoose Document 的额外行为带进返回值。
    // 正文缺失不让元数据一起 404：回退空串，便于暴露并修复不一致数据。
    const contentDoc = await this.contentModel
      .findOne({ _id: doc.contentId, deleted: false })
      .lean();
    return Object.assign({}, doc, {
      categoryName,
      content: contentDoc?.content ?? '',
      fileUrl: contentDoc?.fileUrl ?? null,
      fileName: contentDoc?.fileName ?? null,
      fileSize: contentDoc?.fileSize ?? null,
      fileExtension: contentDoc?.fileExtension ?? null,
      attachments: contentDoc?.attachments ?? [],
    });
  }

  /**
   * 把一次智能录入的全部附件写入 Mongo 正文文档，
   * 并兼容写入首个成功附件到原有单文件字段。
   *
   * 找不到正文时抛错，由调用方决定回滚刚创建的文档。
   */
  async saveAttachments(
    documentId: string,
    attachments: Array<{
      id: string;
      fileName: string;
      fileUrl: string | null;
      fileSize: number;
      fileExtension: string;
      kind: 'image' | 'file';
    }>,
    primaryAttachment?: {
      fileName: string;
      fileUrl: string | null;
      fileSize: number;
      fileExtension: string;
    } | null,
  ): Promise<void> {
    const primary = primaryAttachment ?? attachments[0] ?? null;
    const result = await this.contentModel.updateOne(
      { documentId, deleted: false },
      {
        $set: {
          attachments,
          fileUrl: primary?.fileUrl ?? null,
          fileName: primary?.fileName ?? null,
          fileSize: primary?.fileSize ?? null,
          fileExtension: primary?.fileExtension ?? null,
        },
      },
    );
    if (result.matchedCount === 0) {
      throw new BadRequestException(
        `Document content for ${documentId} not found`,
      );
    }
  }

  /**
     * 更新文档
     * - 有 content：同步更新 Mongo 正文，并递增 version
     * - 仅改 summary：同步更新 Mongo contentSummary
     * - 其余字段只更新 Postgres 元数据
     */
  async update(id: string, dto: UpdateDocumentDto, actor: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    this.assertWritable(doc, actor);

    const oldStatus = doc.status;
    const oldIsPublic = doc.isPublic;
    const oldTeamId = doc.teamId ?? null;
    const oldTitle = doc.title;
    const oldSummary = doc.summary ?? null;
    const oldCategoryId = doc.categoryId ?? null;
    const oldTags = doc.tags ?? null;

    // —— 状态与编辑权限（待审核中不可改正文）——
    if (doc.status === DocumentStatus.PendingReview) {
      if (dto.content !== undefined || dto.title !== undefined) {
        throw new BadRequestException('审核中的文档不可编辑');
      }
    } else if (!canEditContent(doc.status)) {
      throw new BadRequestException('当前文档状态不允许编辑');
    }
    // PATCH 不允许随意改 status；仅兼容 Published→Draft，其余走专用接口
    if (dto.status !== undefined && dto.status !== doc.status) {
      if (
        dto.status === DocumentStatus.Draft &&
        doc.status === DocumentStatus.Published
      ) {
        doc.status = DocumentStatus.Draft;
      } else {
        throw new BadRequestException(
          '请使用 publish / archive / save-draft / 审核接口变更文档状态',
        );
      }
    }

    let contentChanged = false;
    let newContent: string | undefined;

    if (dto.content !== undefined) {
      contentChanged = true;
      dto.content = stripNullBytes(dto.content);
      newContent = dto.content;
      const contentSummary = dto.summary ?? this.buildContentSummary(dto.content);
      const previous = await this.contentModel
        .findOne({ _id: doc.contentId, deleted: false })
        .lean();
      if (!previous) {
        throw new BadRequestException(
          `Document content ${doc.contentId} not found`,
        );
      }
      const oldVersion =
        previous.version && previous.version > 0 ? previous.version : 1;
      const newVersion = oldVersion + 1;
      const updated = await this.contentModel
        .findOneAndUpdate(
          { _id: doc.contentId, deleted: false },
          {
            $set: {
              content: dto.content,
              contentLength: dto.content.length,
              contentSummary,
              version: newVersion,
            },
          },
          { new: true },
        )
        .lean();
      if (!updated) {
        throw new BadRequestException(
          `Document content ${doc.contentId} not found`,
        );
      }
      const nextTitle = dto.title ?? doc.title;
      const nextSummary = dto.summary ?? doc.summary ?? null;
      const nextWordCount = this.countWords(dto.content);
      await this.versions.recordContentChange({
        previous: {
          documentId: doc.id,
          version: oldVersion,
          title: doc.title,
          content: previous.content ?? '',
          summary: doc.summary ?? null,
          wordCount: doc.wordCount ?? 0,
          userId: actor.userId,
        },
        next: {
          documentId: doc.id,
          version: newVersion,
          title: nextTitle,
          content: dto.content,
          summary: nextSummary,
          wordCount: nextWordCount,
          userId: actor.userId,
        },
      });
      doc.wordCount = nextWordCount;
    } else if (dto.summary !== undefined) {
      // 只改摘要：同步 Mongo 的预览字段
      const result = await this.contentModel.updateOne(
        { _id: doc.contentId, deleted: false },
        { $set: { contentSummary: dto.summary } },
      );
      if (result.matchedCount === 0) {
        throw new BadRequestException(`Document content ${doc.contentId} not found`);
      }
    }
    // —— 元数据字段（有传才覆盖）——
    if (dto.title !== undefined) doc.title = dto.title;
    if (dto.summary !== undefined) doc.summary = dto.summary;
    if (dto.categoryId !== undefined) {
      doc.categoryId = await this.normalizeCategoryId(dto.categoryId);
    }
    if (dto.teamId !== undefined) doc.teamId = dto.teamId;
    if (dto.coverImage !== undefined) doc.coverImage = dto.coverImage;
    if (dto.tags !== undefined) doc.tags = dto.tags;
    if (dto.remark !== undefined) doc.remark = dto.remark;
    if (dto.isPublic !== undefined) doc.isPublic = dto.isPublic;
    doc.updateBy = actor.userId;

    const saved = await this.em.save(doc);
    const finalContent = newContent ?? (await this.loadContent(doc.contentId));

    const visibilityChanged =
      saved.isPublic !== oldIsPublic ||
      (saved.teamId ?? null) !== oldTeamId;

    const metadataChanged =
      saved.title !== oldTitle ||
      (saved.summary ?? null) !== oldSummary ||
      (saved.categoryId ?? null) !== oldCategoryId ||
      (saved.tags ?? null) !== oldTags;

    await this.syncPipelineAfterUpdate(
      saved,
      oldStatus,
      saved.status,
      contentChanged,
      visibilityChanged,
      metadataChanged,
    );

    return { ...saved, content: finalContent };
  }

  /**
   * 发布文档。
   *
   * - 需审模式：Draft / Published → PendingReview（不建索引；
   *   来自 Published 时由 submitForReview 清掉旧索引）
   * - 免审模式：Draft / Published / Archived → Published + 建索引
   *
   * Archived 在需审模式下直接重新上架（不再走审核），PendingReview 一律拒绝。
   */
  async publish(id: string, actor: AuthUser) {
    this.logger.log(`发布文档：documentId=${id}`);

    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    this.assertWritable(doc, actor);

    if (!canPublishFrom(doc.status)) {
      throw new BadRequestException('当前文档状态不允许发布');
    }

    if (doc.status === DocumentStatus.PendingReview) {
      throw new BadRequestException('文档审核中，请等待审核结果');
    }

    if (this.reviewService.isRequireApproval()) {
      if (
        doc.status === DocumentStatus.Draft ||
        doc.status === DocumentStatus.Published
      ) {
        const saved = await this.reviewService.submitForReview(id, actor);
        const content = await this.loadContent(saved.contentId);
        return { ...saved, content };
      }
    }

    return this.directPublish(id, actor);
  }

  /**
   * 免审直接发布：状态置为 Published 并重建索引。
   *
   * 审核通过路径不调用它（approveReview 已自行改状态并投递），避免二次投递。
   */
  async directPublish(id: string, actor?: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

    if (
      doc.status !== DocumentStatus.Draft &&
      doc.status !== DocumentStatus.Published &&
      doc.status !== DocumentStatus.Archived &&
      doc.status !== DocumentStatus.PendingReview
    ) {
      throw new BadRequestException('当前文档状态不允许发布');
    }

    doc.status = DocumentStatus.Published;
    doc.publishTime = new Date();
    if (actor?.userId) doc.updateBy = actor.userId;
    const saved = await this.em.save(doc);
    const content = await this.loadContent(saved.contentId);
    await this.safePublish(saved);

    this.logger.log(`文档发布成功：documentId=${id}`);
    return { ...saved, content };
  }

  /** 归档：Published → Archived，清索引 */
  async archive(id: string, actor: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    this.assertWritable(doc, actor);
    if (!canArchive(doc.status)) {
      throw new BadRequestException('只有已发布文档可以归档');
    }

    doc.status = DocumentStatus.Archived;
    doc.updateBy = actor.userId;
    const saved = await this.em.save(doc);
    await this.safeUnpublish(id);

    this.logger.log(`文档已归档：documentId=${id}`);
    return saved;
  }

  /** 已发布 → 草稿（保存草稿），清索引 */
  async saveAsDraft(id: string, actor: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    this.assertWritable(doc, actor);
    if (doc.status !== DocumentStatus.Published) {
      throw new BadRequestException('只有已发布文档可以保存为草稿');
    }

    doc.status = DocumentStatus.Draft;
    doc.updateBy = actor.userId;
    const saved = await this.em.save(doc);
    await this.safeUnpublish(id);

    this.logger.log(`文档已保存为草稿：documentId=${id}`);
    return saved;
  }

  /**
   * 软删除文档。
   *
   * PG / Mongo 两侧 deleted=true（不物理删正文）；
   * 之后再异步清理 ES 两个索引（kh_chunk + kh_document）与 Neo4j 图谱。
   * MQ 投递失败只记日志，软删状态不回滚。
   */
  async remove(id: string, actor: AuthUser) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    this.assertWritable(doc, actor);

    // 只有已发布文档有索引；草稿 / 待审 / 归档删除时无需投递 unpublish
    if (doc.status === DocumentStatus.Published) {
      await this.safeUnpublish(id);
    }

    doc.deleted = true;
    doc.updateBy = actor.userId;
    await this.em.save(doc);

    await this.contentModel.updateOne(
      { _id: doc.contentId },
      { $set: { deleted: true } },
    );

    return { id, deleted: true };
  }

  /** 写归属：管理员 ∪ 作者本人；审核通过走审核通路，不受此限 */
  private assertWritable(doc: DocumentEntity, actor: AuthUser): void {
    if (!canWriteDocument(doc, actor)) {
      throw new ForbiddenException('无权修改该文档');
    }
  }

  /**
   * 更新后根据状态变化同步索引。
   *
   * - Published → 非 Published：立即清索引
   * - 仍为 Published 且正文变化：免审模式立即全量重建；
   *   需审模式等再次提审 / 通过
   * - 仍为 Published 且元数据变化：增量更新三套索引的元数据字段
   *   （若已因正文变化触发全量重建则跳过）
   * - 仍为 Published 且可见性变化：只补三套索引的可见性字段，
   *   不重跑 embedding / 抽实体（本文档未重建索引时尤其必要）
   */
  private async syncPipelineAfterUpdate(
    doc: DocumentEntity,
    oldStatus: DocumentStatus,
    newStatus: DocumentStatus,
    contentChanged: boolean,
    visibilityChanged: boolean,
    metadataChanged: boolean,
  ) {
    const wasPublished = oldStatus === DocumentStatus.Published;
    const isPublished = newStatus === DocumentStatus.Published;

    if (wasPublished && !isPublished) {
      await this.safeUnpublish(doc.id);
      return;
    }

    if (isPublished && contentChanged) {
      if (!this.reviewService.isRequireApproval()) {
        await this.safePublish(doc);
        return;
      }
    }

    if (isPublished && metadataChanged) {
      try {
        await this.pipeline.updateMetadata(doc);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `元数据同步失败（不影响文档保存）：documentId=${doc.id}, ${message}`,
        );
      }
    }

    if (isPublished && visibilityChanged) {
      try {
        await this.pipeline.updateVisibility(doc);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `可见性同步失败（不影响文档保存）：documentId=${doc.id}, ${message}`,
        );
      }
    }
  }

  private async normalizeCategoryId(categoryId?: string | null) {
    const next = categoryId?.trim() || null;
    if (!next) return null;
    await this.categories.assertActive(next);
    return next;
  }

  private async categoryNameOf(categoryId?: string | null) {
    if (!categoryId) return null;
    const names = await this.categories.namesByIds([categoryId]);
    return names.get(categoryId) ?? null;
  }

  /** 从 Mongo 读取正文（发布 / 审核通过后建索引用） */
  private async loadContent(contentId: string): Promise<string> {
    const contentDoc = await this.contentModel
      .findOne({ _id: contentId, deleted: false })
      .lean();
    return contentDoc?.content ?? '';
  }

  /** 投递 MQ：RAG + Search + KG；失败只告警，不回滚文档状态 */
  private async safePublish(doc: DocumentEntity) {
    try {
      await this.pipelinePublisher.afterPublish(doc);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `索引投递失败（不影响文档状态）：documentId=${doc.id}, ${message}`,
      );
    }
  }

  /** 投递 MQ 清理索引；失败只告警，不回滚文档状态 */
  private async safeUnpublish(documentId: string) {
    try {
      await this.pipelinePublisher.afterUnpublish(documentId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `索引清理投递失败：documentId=${documentId}, ${message}`,
      );
    }
  }

  /**
   * 统计正文字数：中文按字计，英文按空白分词计。
   *
   * 这是 v1 的近似口径，不追求和分词器完全一致；
   * 但不要用 content.length 代替，Markdown 符号和 UTF-16 长度都会失真。
   */
  private countWords(content: string): number {
    const text = content.trim();
    if (!text) return 0;

    const cjkCount = text.match(/[\u4e00-\u9fff]/g)?.length ?? 0;

    const latinWordCount = text
      .replace(/[\u4e00-\u9fff]/g, ' ')
      .split(/\s+/)
      .filter(Boolean).length;

    return cjkCount + latinWordCount;
  }

  /**
   * 生成正文预览，用于 Mongo 的 contentSummary。
   *
   * 注意它和 Postgres 的 summary 不是一回事：
   * summary 是用户显式填写的摘要，contentSummary 是正文截取的前 200 字。
   */
  private buildContentSummary(content: string, maxLen = 200): string {
    const normalized = content.trim().replace(/\s+/g, ' ');
    if (normalized.length <= maxLen) return normalized;
    return `${normalized.slice(0, maxLen)}...`;
  }
}
