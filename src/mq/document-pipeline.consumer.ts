import { Injectable, Logger } from '@nestjs/common';
import type { ConsumeMessage } from 'amqplib';
import { PipelineOrchestrator } from '../pipeline/pipeline.orchestrator.js';
import {
  KG_GRAPH_QUEUE,
  RAG_REINDEX_QUEUE,
  SEARCH_INDEX_QUEUE,
} from './mq.constants.js';
import type {
  KgBuildMessage,
  ReindexMessage,
  SearchIndexMessage,
} from './messages/pipeline.messages.js';
import { RabbitMqService } from './rabbitmq.service.js';

/**
 * 消费 RAG / Search / KG 消息 → 调 PipelineOrchestrator。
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
    rabbit.registerHandler(SEARCH_INDEX_QUEUE, (message) =>
      this.handleSearch(message),
    );
    rabbit.registerHandler(KG_GRAPH_QUEUE, (message) =>
      this.handleKg(message),
    );
  }

  private async handleRag(message: ConsumeMessage): Promise<void> {
    const body = this.parseJson<ReindexMessage>(message);

    this.logger.log(
      `[RAG] 收到索引消息：type=${body.type}, taskId=${body.taskId}, ids=${(body.documentIds ?? []).join(',')}`,
    );

    await this.orchestrator.handleRagReindex(body.type, body.documentIds);
  }

  private async handleSearch(message: ConsumeMessage): Promise<void> {
    const body = this.parseJson<SearchIndexMessage>(message);

    this.logger.log(
      `[Search] 收到索引消息：type=${body.type}, taskId=${body.taskId}, documentId=${body.documentId}`,
    );

    await this.orchestrator.handleSearchIndex(
      body.type,
      body.documentId,
      body.document,
    );
  }

  private async handleKg(message: ConsumeMessage): Promise<void> {
    const body = this.parseJson<KgBuildMessage>(message);

    this.logger.log(
      `[KG] 收到建图消息：type=${body.type}, taskId=${body.taskId}, ids=${(body.documentIds ?? []).join(',')}`,
    );

    await this.orchestrator.handleKgBuild(body.type, body.documentIds);
  }

  private parseJson<T>(message: ConsumeMessage): T {
    return JSON.parse(message.content.toString('utf8')) as T;
  }
}
