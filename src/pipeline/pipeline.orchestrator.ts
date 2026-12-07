import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { InjectEntityManager } from '@nestjs/typeorm';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import {
  DocumentContent,
  DocumentContentDocument,
} from '../document/schemas/document-content.schema.js';
import { DocumentEntity } from '../document/entities/document.entity.js';
import type {
  DocumentChunk,
  PipelineDocument,
} from './types/pipeline.types.js';
import { ChunkingService } from './chunking.service.js';
import { EmbeddingService } from './embedding.service.js';
import { SearchIndexService } from './search-index.service.js';
import { VectorIndexService } from './vector-index.service.js';

/**
 * RAG 索引编排：加载 PG 元数据 + Mongo 正文 → 分块 → 嵌入 → 写 ES。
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
    for (const document of documents) {
      try {
        await this.reindexOne(document);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          `RAG 重建失败：documentId=${document.id}，${message}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
  }

  /**
   * 处理 Search 索引消息。
   *
   * INDEX：消息已带快照，直接写 kh_document；
   * DELETE：按 documentId 删除 kh_document。
   */
  async handleSearchIndex(
    type: string,
    documentId: string,
    document?: Record<string, unknown>,
  ): Promise<void> {
    if (!documentId) {
      this.logger.warn(`Search 消息缺少 documentId：type=${type}`);
      return;
    }

    if (type === 'DELETE') {
      await this.searchIndex.deleteDocument(documentId);
      return;
    }

    if (type === 'INDEX') {
      if (!document) {
        this.logger.warn(
          `Search INDEX 消息缺少 document 快照：documentId=${documentId}`,
        );
        return;
      }
      await this.searchIndex.indexDocument(document);
      return;
    }

    this.logger.warn(`忽略未支持的 Search 消息：type=${type}`);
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

      documents.push({
        id: document.id,
        title: document.title,
        content: contentDoc?.content ?? '',
        summary: document.summary,
        categoryId: document.categoryId,
        authorId: document.authorId,
        teamId: document.teamId,
        status: document.status,
        tags: document.tags,
        isPublic: document.isPublic,
        publishTime: document.publishTime,
        createdAt: document.createdAt,
        updatedAt: document.updatedAt,
      });
    }

    return documents;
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
      docStatus: document.status,
      publishTime: this.toIsoDate(document.publishTime),
    });
    if (chunks.length === 0) {
      this.logger.warn(`分块结果为空，跳过索引：documentId=${document.id}`);
      return;
    }

    const embeddings = await this.embedding.embedBatch(
      chunks.map((chunk) => chunk.content),
    );
    if (embeddings.length !== chunks.length) {
      throw new Error(
        `Embedding 数量与分块数量不一致：chunks=${chunks.length}, embeddings=${embeddings.length}`,
      );
    }
    chunks.forEach((chunk, index) => {
      chunk.embedding = embeddings[index];
    });

    await this.vectorIndex.indexChunks(chunks);

    this.logger.log(
      `RAG 索引完成：documentId=${document.id}, chunks=${chunks.length}, 耗时=${Date.now() - startedAt}ms`,
    );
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
