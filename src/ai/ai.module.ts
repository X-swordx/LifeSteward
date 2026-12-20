import { Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { AiChatService } from './ai-chat.service.js';
import { AiStreamService } from './ai-stream.service.js';
import { AiController } from './ai.controller.js';
import { ChatSessionService } from './chat-session.service.js';
import { ChatShortMemoryService } from './chat-short-memory.service.js';
import { ChatQueryRewriteService } from './chat-query-rewrite.service.js';
import { ChatLongMemoryService } from './chat-long-memory.service.js';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { RerankerService } from './reranker.service.js';
import { WebSearchService } from './web-search.service.js';

@Module({
  imports: [PipelineModule],
  controllers: [AiController],
  providers: [
    AiChatService,
    AiStreamService,
    HybridRetrievalService,
    RerankerService,
    ChatSessionService,
    ChatShortMemoryService,
    ChatQueryRewriteService,
    ChatLongMemoryService,
    WebSearchService,
  ],
})
export class AiModule {}
