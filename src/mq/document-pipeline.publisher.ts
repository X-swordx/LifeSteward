import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import {
  RAG_REINDEX_EXCHANGE,
  RAG_RK_BY_IDS,
} from './mq.constants.js';
import type { ReindexMessage } from './messages/pipeline.messages.js';
import { RabbitMqService } from './rabbitmq.service.js';

/**
 * 文档发布后投递 RAG 重建索引消息。
 *
 * 投递失败只记录，不抛——发布状态不回滚，之后重新发布即可重建索引。
 */
@Injectable()
export class DocumentPipelinePublisher {
  private readonly logger = new Logger(DocumentPipelinePublisher.name);

  constructor(private readonly rabbit: RabbitMqService) {}

  async afterPublish(document: DocumentEntity): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),
      type: 'BY_DOC_IDS',
      documentIds: [document.id],
    };

    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_BY_IDS,
      message,
    );

    this.logger.log(
      `RAG 重建索引${ok ? '已投递' : '投递失败'}：documentId=${document.id}, taskId=${message.taskId}`,
    );
  }
}
