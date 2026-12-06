import { Global, Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { DocumentPipelineConsumer } from './document-pipeline.consumer.js';
import { DocumentPipelinePublisher } from './document-pipeline.publisher.js';
import { RabbitMqService } from './rabbitmq.service.js';

/**
 * @Global() 让 DocumentService 等其他模块无需显式 import 就能注入
 * RabbitMqService / DocumentPipelinePublisher，避免 DocumentModule ↔ MqModule
 * 形成模块图绕圈。
 */
@Global()
@Module({
  imports: [PipelineModule],
  providers: [
    RabbitMqService,
    DocumentPipelinePublisher,
    DocumentPipelineConsumer,
  ],
  exports: [RabbitMqService, DocumentPipelinePublisher],
})
export class MqModule {}
