import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentController } from './document.controller.js';
import { DocumentReviewService } from './document-review.service.js';
import { DocumentService } from './document.service.js';
import { FileParserService } from './parser/file-parser.service.js';
import { MineruParser } from './parser/mineru.parser.js';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import {
  DocumentContent,
  DocumentContentSchema,
} from './schemas/document-content.schema.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
    // 已发布文档 PATCH 可见性时增量同步 ES / Neo4j（无循环依赖）
    PipelineModule,
  ],
  controllers: [DocumentController],
  providers: [
    DocumentService,
    DocumentReviewService,
    FileParserService,
    MineruParser,
  ],
  exports: [DocumentService, DocumentReviewService, FileParserService],
})
export class DocumentModule { }
