import {
  BadRequestException,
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
import { canEditContent, DocumentStatus } from './document-status.js';
import { DocumentEntity } from './entities/document.entity.js';
import { QueryDocumentDto } from './dto/query-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { UploadParseDto } from './dto/upload-parse.dto.js';
import { FileParserService } from './parser/file-parser.service.js';
import {
  decodeUploadFilename,
  getExtension,
  titleFromFilename,
} from './parser/utils/markdown.util.js';
import { RustfsService } from '../storage/rustfs.service.js';
import { DocumentPipelinePublisher } from '../mq/document-pipeline.publisher.js';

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
  ) { }

  /**
     * 创建文档
     * 流程：生成雪花 ID → 写 Mongo 正文（拿 ObjectId）→ 写 Postgres 元数据
     * 若 Postgres 写入失败，回滚删除已写入的 Mongo 正文，避免脏数据
     */
  async create(dto: CreateDocumentDto) {
    const id = nextSnowflakeId();
    const wordCount = this.countWords(dto.content);
    const status = dto.status ?? DocumentStatus.Draft;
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
        categoryId: dto.categoryId,
        teamId: dto.teamId,
        authorId: dto.authorId,
        coverImage: dto.coverImage,
        tags: dto.tags,
        status,
        remark: dto.remark,
        isPublic: dto.isPublic ?? false,
        wordCount,
        // 创建即发布时，记录发布时间
        publishTime: status === DocumentStatus.Published ? new Date() : null,
        createBy: dto.createBy,
        updateBy: dto.createBy,
        deleted: false,
      });

      const saved = await this.em.save(doc);
      return { ...saved, content: dto.content };
    } catch (error) {
      // 3. Postgres 失败：物理删除刚写的 Mongo 正文
      await this.contentModel.deleteOne({ _id: contentDoc._id });
      throw error;
    }
  }

  /**
   * 上传文件 → 解析成 Markdown → 创建草稿。
   *
   * 顺序是「解析 → 上传原文件 → 写库」：
   * - 先解析，不合格的文件不浪费对象存储；
   * - 写库放最后，create 内部已经处理 Mongo/Postgres 双写补偿。
   * 已知限制：create 失败会在 RustFS 留下孤儿对象，v2 接受这个残留。
   */
  async uploadAndCreateDocument(
    file: Express.Multer.File,
    meta: UploadParseDto = {},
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

    const created = await this.create({
      title,
      content: parsedContent,
      categoryId: meta.categoryId,
      teamId: meta.teamId,
      authorId: meta.authorId,
      tags: meta.tags,
      remark: meta.remark,
      createBy: meta.createBy,
      isPublic: meta.isPublic,
      status: DocumentStatus.Draft,
    });

    return {
      documentId: created.id,
      title,
      fileUrl,
      fileSize: file.size,
      fileExtension: extension,
      contentLength: parsedContent.length,
      contentPreview: parsedContent.slice(0, 200),
      status: DocumentStatus.Draft,
    };
  }

  /**
    * 分页查询文档列表（只返回 Postgres 元数据，不含正文）
    * 支持按标题模糊、分类 / 团队 / 作者 / 状态筛选
    * 普通用户只能看到：自己写的 ∪ 已发布且公开 ∪ 已发布且所在团队
    */
  async findAll(query: QueryDocumentDto) {
    const page = query.page || 1;
    const pageSize = query.pageSize || 20;

    const qb = this.em.createQueryBuilder(DocumentEntity, 'doc')
      .where('doc.deleted = :deleted', { deleted: false });

    if (query.title) {
      qb.andWhere('doc.title ILIKE :title', { title: `%${query.title}%` });
    }
    if (query.categoryId) {
      qb.andWhere('doc.categoryId = :categoryId', { categoryId: query.categoryId });
    }
    if (query.teamId) {
      qb.andWhere('doc.teamId = :teamId', { teamId: query.teamId });
    }
    if (query.authorId) {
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

    return { items, total, page, pageSize };
  }

  /**
    * 查询文档详情
    * @param withContent 是否附带 Mongo 正文，默认 true
    */
  async findOne(id: string) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    // .lean() 返回普通对象，避免把 Mongoose Document 的额外行为带进返回值。
    // 正文缺失不让元数据一起 404：回退空串，便于暴露并修复不一致数据。
    const contentDoc = await this.contentModel
      .findOne({ _id: doc.contentId, deleted: false })
      .lean();
    return { ...doc, content: contentDoc?.content ?? '' };
  }

  /**
     * 更新文档
     * - 有 content：同步更新 Mongo 正文，并递增 version
     * - 仅改 summary：同步更新 Mongo contentSummary
     * - 其余字段只更新 Postgres 元数据
     */
  async update(id: string, dto: UpdateDocumentDto) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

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

    if (dto.content !== undefined) {
      const contentSummary = dto.summary ?? this.buildContentSummary(dto.content);
      const result = await this.contentModel.updateOne(
        { _id: doc.contentId, deleted: false },
        {
          $set: {
            content: dto.content,
            contentLength: dto.content.length,
            contentSummary
          }, $inc: { version: 1 }
        },
      );
      if (result.matchedCount === 0) {
        throw new BadRequestException(`Document content ${doc.contentId} not found`);
      }
      doc.wordCount = this.countWords(dto.content);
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
    if (dto.categoryId !== undefined) doc.categoryId = dto.categoryId;
    if (dto.teamId !== undefined) doc.teamId = dto.teamId;
    if (dto.authorId !== undefined) doc.authorId = dto.authorId;
    if (dto.coverImage !== undefined) doc.coverImage = dto.coverImage;
    if (dto.tags !== undefined) doc.tags = dto.tags;
    if (dto.remark !== undefined) doc.remark = dto.remark;
    if (dto.isPublic !== undefined) doc.isPublic = dto.isPublic;
    if (dto.updateBy !== undefined) doc.updateBy = dto.updateBy;
    if (dto.status !== undefined) {
      if (
        dto.status === DocumentStatus.Published &&
        doc.status !== DocumentStatus.Published
      ) {
        doc.publishTime = new Date();
      }
      doc.status = dto.status;
    }

    const saved = await this.em.save(doc);
    if (dto.content !== undefined) {
      return { ...saved, content: dto.content };
    }

    const contentDoc = await this.contentModel.findOne({ _id: doc.contentId, deleted: false }).lean();
    return { ...saved, content: contentDoc?.content ?? '' };

  }

  /**
   * 发布文档 → 触发异步 RAG 重建 + 文档级搜索索引 + KG 建图。
   *
   * v3 只允许草稿 / 已发布进入：已归档、待审核留给后续版本的状态机。
   * 发布成功 ≠ 索引成功：MQ 投递失败只记录，不改变已发布状态；
   * 之后重新发布即可重建索引。
   */
  async publish(id: string) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }

    if (
      doc.status !== DocumentStatus.Draft &&
      doc.status !== DocumentStatus.Published
    ) {
      throw new BadRequestException('当前文档状态不允许发布');
    }

    doc.status = DocumentStatus.Published;
    doc.publishTime = new Date();
    const saved = await this.em.save(doc);

    const contentDoc = await this.contentModel
      .findOne({ _id: doc.contentId, deleted: false })
      .lean();
    const content = contentDoc?.content ?? '';

    try {
      await this.pipelinePublisher.afterPublish(saved, content);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `投递索引消息失败（发布状态不回滚）：documentId=${saved.id}，${message}`,
      );
    }

    return { ...saved, content };
  }

  /**
   * 软删除文档。
   *
   * PG / Mongo 两侧 deleted=true（不物理删正文）；
   * 之后再异步清理 ES 两个索引（kh_chunk + kh_document）与 Neo4j 图谱。
   * MQ 投递失败只记日志，软删状态不回滚。
   */
  async remove(id: string) {
    const doc = await this.em.findOne(DocumentEntity, {
      where: { id, deleted: false },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${id} not found`);
    }
    doc.deleted = true;
    await this.em.save(doc);

    await this.contentModel.updateOne(
      { _id: doc.contentId },
      { $set: { deleted: true } },
    );

    try {
      await this.pipelinePublisher.afterUnpublish(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `删除后索引清理投递失败（删除状态不回滚）：documentId=${id}，${message}`,
      );
    }

    return { id, deleted: true };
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
