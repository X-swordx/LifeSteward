import { Injectable, Logger } from '@nestjs/common';
import type { ConsumeMessage } from 'amqplib';
import { PipelineOrchestrator } from '../pipeline/pipeline.orchestrator.js';
import { RAG_REINDEX_QUEUE } from './mq.constants.js';
import type { ReindexMessage } from './messages/pipeline.messages.js';
import { RabbitMqService } from './rabbitmq.service.js';

/**
 * 消费 RAG 重建消息 → 调 PipelineOrchestrator。
 *
 * 注册时机很关键：必须在构造函数里 registerHandler，
 * 这样 handler 一定在 RabbitMqService.onModuleInit 的 bindConsumers 之前
 * 进入 Map（Nest 先实例化所有 provider，再调用 onModuleInit）。
 */
@Injectable()
export class DocumentPipelineConsumer {
  private readonly logger = new Logger(DocumentPipelineConsumer.name);

  constructor(
    rabbit: RabbitMqService,
    private readonly orchestrator: PipelineOrchestrator,
  ) {
    rabbit.registerHandler(RAG_REINDEX_QUEUE, (message) =>
      this.handleRag(message),
    );
  }

  private async handleRag(message: ConsumeMessage): Promise<void> {
    const body = JSON.parse(
      message.content.toString('utf8'),
    ) as ReindexMessage;

    this.logger.log(
      `[RAG] 收到重建消息：type=${body.type}, taskId=${body.taskId}, ids=${(body.documentIds ?? []).join(',')}`,
    );

    await this.orchestrator.handleRagReindex(body.type, body.documentIds);
  }
}
