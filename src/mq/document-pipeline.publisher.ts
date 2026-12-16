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

  async afterPublish(document: DocumentEntity): Promise<void> {
    await Promise.all([
      this.triggerRagReindex(document.id),
      this.triggerSearchIndex(document.id),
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
   * Search INDEX 消息只带 documentId，正文由消费侧回查 PG + Mongo。
   * 这样不会截断长文，也避免消息里的快照与库内数据不一致。
   */
  private async triggerSearchIndex(documentId: string): Promise<void> {
    const message: SearchIndexMessage = {
      taskId: randomUUID(),
      type: 'INDEX',
      documentId,
    };

    const ok = await this.rabbit.publish(
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_INDEX,
      message,
    );

    this.logger.log(
      `ES 搜索索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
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

}
