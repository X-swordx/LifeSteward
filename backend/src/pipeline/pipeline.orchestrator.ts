import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { InjectEntityManager } from '@nestjs/typeorm';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import {
  DocumentContent,
  DocumentContentDocument,
} from '../document/schemas/document-content.schema.js';
import { DocumentStatus } from '../document/document-status.js';
import { DocumentEntity } from '../document/entities/document.entity.js';
import type {
  DocumentChunk,
  PipelineDocument,
} from './types/pipeline.types.js';
import { ChunkingService } from './chunking.service.js';
import { EmbeddingService } from './embedding.service.js';
import { GraphBuildService } from './graph-build.service.js';
import { SearchIndexService } from './search-index.service.js';
import { VectorIndexService } from './vector-index.service.js';

/**
 * 知识管线编排：加载 PG 元数据 + Mongo 正文 → 分块 / 嵌入 / 建图。
 *
 * - RAG：分块 → Embedding → ES kh_chunk
 * - Search：文档快照 → ES kh_document
 * - KG：分块 → LLM 抽实体关系 → Neo4j
 *
 * 每篇文档单独 try/catch：一篇失败不能中断同批其他文档。
 */
@Injectable()
export class PipelineOrchestrator {
  private readonly logger = new Logger(PipelineOrchestrator.name);

  constructor(
    @InjectEntityManager()
    private readonly em: EntityManager,
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly chunking: ChunkingService,
    private readonly embedding: EmbeddingService,
    private readonly vectorIndex: VectorIndexService,
    private readonly searchIndex: SearchIndexService,
    private readonly graphBuild: GraphBuildService,
  ) {}

  async handleRagReindex(
    type: string,
    documentIds?: string[],
  ): Promise<void> {
    if (type === 'DELETE_BY_DOC_IDS') {
      if (!documentIds?.length) {
        this.logger.warn('RAG 删除消息缺少 documentIds，跳过');
        return;
      }
      for (const id of documentIds) {
        await this.vectorIndex.deleteByDocId(id);
      }
      return;
    }

    if (type !== 'BY_DOC_IDS' || !documentIds?.length) {
      this.logger.warn(
        `跳过 RAG 重建：type=${type}，documentIds=${documentIds?.join(',') ?? '空'}`,
      );
      return;
    }

    const documents = await this.loadDocumentsByIds(documentIds);
    const failures: string[] = [];
    for (const document of documents) {
      try {
        await this.reindexOne(document);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `RAG 重建失败：documentId=${document.id}，${message}`,
          error instanceof Error ? error.stack : undefined,
        );
        failures.push(`${document.id}: ${message}`);
      }
    }
    // 逐篇 catch 保证同批其他文档继续处理，但失败必须抛给 MQ 消费者触发重试，
    // 否则消息会被 ack 丢弃，文档永远停留在未建向量/未索引状态。
    if (failures.length > 0) {
      throw new Error(`RAG 重建失败 ${failures.length} 篇：${failures.join(' | ')}`);
    }
  }

  /**
   * 处理 Search 索引消息。
   *
   * INDEX：按 documentId 回查 PG + Mongo 组装完整快照后写 kh_document
   *        （不信任消息里的正文，避免 1000 字截断与并发快照不一致）；
   * DELETE：按 documentId 删除 kh_document。
   */
  async handleSearchIndex(type: string, documentId: string): Promise<void> {
    if (!documentId) {
      this.logger.warn(`Search 消息缺少 documentId：type=${type}`);
      return;
    }

    if (type === 'DELETE') {
      await this.searchIndex.deleteDocument(documentId);
      return;
    }

    if (type === 'INDEX') {
      const document = (await this.loadDocumentsByIds([documentId]))[0];
      if (!document) {
        this.logger.warn(
          `Search INDEX 文档不存在：documentId=${documentId}`,
        );
        return;
      }
      await this.searchIndex.indexDocument(this.toSearchIndexDoc(document));
      return;
    }

    this.logger.warn(`忽略未支持的 Search 消息：type=${type}`);
  }

  /**
   * 处理 KG 建图 / 删图消息。
   *
   * - DELETE_BY_DOC_IDS：逐 ID 删除文档图；单个失败不阻断其余 ID；
   * - BUILD_BY_DOC_IDS：按 ID 加载文档；
   * - BUILD_ALL：加载全部已发布文档，用于手工重建整图。
   */
  async handleKgBuild(
    type: string,
    documentIds?: string[],
  ): Promise<void> {
    if (type === 'DELETE_BY_DOC_IDS') {
      if (!documentIds?.length) {
        this.logger.warn('KG 删除消息缺少 documentIds，跳过');
        return;
      }
      for (const id of documentIds) {
        try {
          await this.graphBuild.deleteForDocument(id);
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          this.logger.error(
            `KG 删除失败：documentId=${id}，${message}`,
          );
        }
      }
      return;
    }

    const documents =
      type === 'BUILD_BY_DOC_IDS' && documentIds?.length
        ? await this.loadDocumentsByIds(documentIds)
        : type === 'BUILD_ALL'
          ? await this.loadAllPublishedDocuments()
          : [];

    if (documents.length === 0) {
      this.logger.warn(
        `忽略未支持或空的 KG 消息：type=${type}，documentIds=${documentIds?.join(',') ?? '空'}`,
      );
      return;
    }

    this.logger.log(
      `KG 开始建图：type=${type}, total=${documents.length}`,
    );
    // buildBatch 内部逐篇 catch：一篇失败不中断同批。
    await this.graphBuild.buildBatch(documents);
  }

  /**
   * 已发布文档改公开/所属团队：只同步三套索引上的可见性字段，
   * 不重跑 embedding / 抽实体。
   *
   * 三个 updateVisibility 都在内部 catch，Promise.all 不会因单个索引故障中断。
   */
  async updateVisibility(doc: DocumentEntity): Promise<void> {
    const vis = {
      isPublic: doc.isPublic ?? false,
      teamId: doc.teamId ?? null,
      authorId: doc.authorId ?? null,
    };
    this.logger.log(
      `同步可见性：documentId=${doc.id}, isPublic=${vis.isPublic}, teamId=${vis.teamId ?? '-'}`,
    );
    await Promise.all([
      this.searchIndex.updateVisibility(doc.id, vis),
      this.vectorIndex.updateVisibility(doc.id, vis),
      this.graphBuild.updateVisibility(doc.id, vis),
    ]);
  }

  /**
   * 已发布文档改标题 / 摘要 / 分类 / 标签：增量同步三套索引的元数据字段，
   * 不重跑分块 / embedding / 抽实体。
   *
   * 三个 updateMetadata 都在内部 catch，Promise.all 不会因单个索引故障中断。
   */
  async updateMetadata(doc: DocumentEntity): Promise<void> {
    const meta = {
      title: doc.title,
      summary: doc.summary ?? null,
      categoryId: doc.categoryId ?? null,
      tags: doc.tags ?? null,
      updatedAt: this.toIsoDate(doc.updatedAt) ?? new Date().toISOString(),
    };
    this.logger.log(`同步元数据：documentId=${doc.id}, title=${doc.title}`);
    await Promise.all([
      this.searchIndex.updateMetadata(doc.id, meta),
      this.vectorIndex.updateMetadata(doc.id, {
        title: meta.title,
        categoryId: meta.categoryId,
      }),
      this.graphBuild.updateMetadata(doc.id, {
        title: meta.title,
        summary: meta.summary,
        categoryId: meta.categoryId,
        tags: meta.tags ?? '',
        updatedAt: meta.updatedAt,
      }),
    ]);
  }

  private async loadDocumentsByIds(
    documentIds: string[],
  ): Promise<PipelineDocument[]> {
    const documents: PipelineDocument[] = [];

    for (const id of documentIds) {
      const document = await this.em.findOne(DocumentEntity, {
        where: { id, deleted: false },
      });
      if (!document) {
        this.logger.warn(`文档不存在或已删除，跳过：documentId=${id}`);
        continue;
      }

      const contentDoc = await this.contentModel
        .findOne({ _id: document.contentId, deleted: false })
        .lean();

      documents.push(
        this.toPipelineDoc(document, contentDoc?.content ?? ''),
      );
    }

    return documents;
  }

  /** 加载全部已发布且未删除的文档，供 BUILD_ALL 重建整图 */
  private async loadAllPublishedDocuments(): Promise<PipelineDocument[]> {
    const documents = await this.em.find(DocumentEntity, {
      where: { deleted: false, status: DocumentStatus.Published },
      order: { createdAt: 'ASC' },
    });

    const result: PipelineDocument[] = [];
    for (const document of documents) {
      const contentDoc = await this.contentModel
        .findOne({ _id: document.contentId, deleted: false })
        .lean();
      result.push(
        this.toPipelineDoc(document, contentDoc?.content ?? ''),
      );
    }
    return result;
  }

  /** PG 元数据 + Mongo 正文 → 各管道共用的文档快照 */
  private toPipelineDoc(
    document: DocumentEntity,
    content: string,
  ): PipelineDocument {
    return {
      id: document.id,
      title: document.title,
      content,
      summary: document.summary,
      categoryId: document.categoryId,
      authorId: document.authorId,
      teamId: document.teamId,
      status: document.status,
      tags: document.tags,
      isPublic: document.isPublic,
      viewCount: document.viewCount,
      likeCount: document.likeCount,
      commentCount: document.commentCount,
      publishTime: document.publishTime,
      createdAt: document.createdAt,
      updatedAt: document.updatedAt,
    };
  }

  private async reindexOne(document: PipelineDocument): Promise<void> {
    if (!document.content.trim()) {
      this.logger.warn(`文档正文为空，跳过索引：documentId=${document.id}`);
      return;
    }

    const startedAt = Date.now();

    // 重新发布：先删旧块，避免重复召回
    await this.vectorIndex.deleteByDocId(document.id);

    const chunks: DocumentChunk[] = this.chunking.chunk({
      documentId: document.id,
      documentTitle: document.title,
      content: document.content,
      categoryId: document.categoryId,
      authorId: document.authorId,
      teamId: document.teamId,
      isPublic: document.isPublic ?? false,
      docStatus: document.status,
      publishTime: this.toIsoDate(document.publishTime),
    });
    if (chunks.length === 0) {
      this.logger.warn(`分块结果为空，跳过索引：documentId=${document.id}`);
      return;
    }

    let embeddings: number[][] | null = null;
    try {
      embeddings = await this.embedding.embedBatch(
        chunks.map((chunk) => chunk.content),
      );
      if (embeddings.length !== chunks.length) {
        throw new Error(
          `Embedding 数量与分块数量不一致：chunks=${chunks.length}, embeddings=${embeddings.length}`,
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 向量服务失败（如 429 配额耗尽）时不阻塞文档上线：
      // 先写入无 embedding 的块，至少保证 BM25 关键词检索可用；
      // 同时抛错让 MQ 延迟重试，恢复后补上向量。
      this.logger.warn(
        `Embedding 失败，降级为关键词索引（无向量）：documentId=${document.id}, ` +
          `chunks=${chunks.length}, ${message}`,
      );
      await this.vectorIndex.indexChunks(chunks);
      throw new Error(`Embedding 失败，已降级关键词索引：${message}`);
    }
    chunks.forEach((chunk, index) => {
      chunk.embedding = embeddings[index];
    });

    await this.vectorIndex.indexChunks(chunks);

    this.logger.log(
      `RAG 索引完成：documentId=${document.id}, chunks=${chunks.length}, 耗时=${Date.now() - startedAt}ms`,
    );
  }

  /**
   * 组装写入 ES kh_document 的完整快照。
   * 必须带 teamId / isPublic / authorId，否则搜索侧 ACL 无法过滤。
   */
  private toSearchIndexDoc(
    doc: PipelineDocument,
  ): Record<string, unknown> {
    return {
      id: doc.id,
      title: doc.title,
      summary: doc.summary ?? null,
      content: doc.content ?? '',
      categoryId: doc.categoryId ?? null,
      tags: doc.tags ?? null,
      status: doc.status,
      isPublic: doc.isPublic ?? false,
      viewCount: doc.viewCount,
      likeCount: doc.likeCount,
      commentCount: doc.commentCount,
      authorId: doc.authorId ?? null,
      teamId: doc.teamId ?? null,
      publishTime: this.toIsoDate(doc.publishTime),
      createdAt: this.toIsoDate(doc.createdAt),
      updatedAt: this.toIsoDate(doc.updatedAt),
    };
  }

  /** ES date 字段只接受 ISO-8601；非法日期返回 null */
  private toIsoDate(
    value: Date | string | null | undefined,
  ): string | null {
    if (value == null) {
      return null;
    }
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return null;
    }
    return date.toISOString();
  }
}
