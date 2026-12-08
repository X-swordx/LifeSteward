import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import {
  KG_GRAPH_EXCHANGE,
  KG_RK_BUILD_BY_IDS,
  KG_RK_DELETE,
  RAG_REINDEX_EXCHANGE,
  RAG_RK_BY_IDS,
  RAG_RK_DELETE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_RK_DELETE,
  SEARCH_RK_INDEX,
} from './mq.constants.js';
import type {
  KgBuildMessage,
  ReindexMessage,
  SearchIndexMessage,
} from './messages/pipeline.messages.js';
import { RabbitMqService } from './rabbitmq.service.js';

/**
 * 文档发布 / 删除后投递索引消息。
 *
 * - afterPublish：并行投递 RAG 重建 + Search 写入 + KG 建图
 * - afterUnpublish：并行投递 RAG 删除 + Search 删除 + KG 删图
 *
 * 投递失败只记录，不抛——主数据状态不回滚，之后重新发布 / 重新删除可修复。
 */
@Injectable()
export class DocumentPipelinePublisher {
  private readonly logger = new Logger(DocumentPipelinePublisher.name);

  constructor(private readonly rabbit: RabbitMqService) {}

  async afterPublish(
    document: DocumentEntity,
    content?: string | null,
  ): Promise<void> {
    await Promise.all([
      this.triggerRagReindex(document.id),
      this.triggerSearchIndex(document, content),
      this.triggerKgBuild(document.id),
    ]);
  }

  async afterUnpublish(documentId: string): Promise<void> {
    await Promise.all([
      this.triggerRagDelete(documentId),
      this.triggerSearchDelete(documentId),
      this.triggerKgDelete(documentId),
    ]);
  }

  private async triggerRagReindex(documentId: string): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),
      type: 'BY_DOC_IDS',
      documentIds: [documentId],
    };

    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_BY_IDS,
      message,
    );

    this.logger.log(
      `RAG 重建索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  private async triggerRagDelete(documentId: string): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),
      type: 'DELETE_BY_DOC_IDS',
      documentIds: [documentId],
    };

    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_DELETE,
      message,
    );

    this.logger.log(
      `RAG 删除索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  /**
   * Search INDEX 消息带文档快照，消费侧无需回查 PG / Mongo。
   * content 只截前 1000 字，控制消息体积。
   */
  private async triggerSearchIndex(
    document: DocumentEntity,
    content?: string | null,
  ): Promise<void> {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'INDEX',
      documentId: document.id,
      document: this.buildSearchIndexData(document, content),
    };

    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_INDEX,
      message,
    );

    this.logger.log(
      `ES 搜索索引${ok ? '已投递' : '投递失败'}：documentId=${document.id}, taskId=${message.taskId}`,
    );
  }

  private async triggerSearchDelete(documentId: string): Promise<void> {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'DELETE',
      documentId,
    };

    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_DELETE,
      message,
    );

    this.logger.log(
      `ES 搜索索引删除${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  /** KG：按文档 ID 建图（正文由消费侧查 Mongo，消息只带 ID） */
  private async triggerKgBuild(documentId: string): Promise<void> {
    const message: KgBuildMessage = {
      taskId: randomUUID(),
      type: 'BUILD_BY_DOC_IDS',
      documentIds: [documentId],
    };

    const ok = await this.rabbit.publish(
      KG_GRAPH_EXCHANGE,
      KG_RK_BUILD_BY_IDS,
      message,
    );

    this.logger.log(
      `KG 建图${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  private async triggerKgDelete(documentId: string): Promise<void> {
    const message: KgBuildMessage = {
      taskId: randomUUID(),
      type: 'DELETE_BY_DOC_IDS',
      documentIds: [documentId],
    };

    const ok = await this.rabbit.publish(
      KG_GRAPH_EXCHANGE,
      KG_RK_DELETE,
      message,
    );

    this.logger.log(
      `KG 删图${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }

  /** 组装写入 ES kh_document 的文档快照 */
  private buildSearchIndexData(
    document: DocumentEntity,
    content?: string | null,
  ): Record<string, unknown> {
    const contentPreview = content
      ? content.substring(0, 1000)
      : null;

    return {
      id: document.id,
      title: document.title,
      summary: document.summary ?? null,
      content: contentPreview,
      categoryId: document.categoryId ?? null,
      tags: document.tags ?? null,
      status: document.status,
      isPublic: document.isPublic ?? false,
      viewCount: document.viewCount ?? 0,
      likeCount: document.likeCount ?? 0,
      commentCount: document.commentCount ?? 0,
      authorId: document.authorId ?? null,
      teamId: document.teamId ?? null,
      publishTime: this.toIsoDate(document.publishTime),
      createdAt: this.toIsoDate(document.createdAt),
      updatedAt: this.toIsoDate(document.updatedAt),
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
