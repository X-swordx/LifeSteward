import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentController } from './document.controller.js';
import { DocumentReviewService } from './document-review.service.js';
import { DocumentService } from './document.service.js';
import { FileParserService } from './parser/file-parser.service.js';
import { MineruParser } from './parser/mineru.parser.js';
import { PipelineModule } from '../pipeline/pipeline.module.js';
import { NotificationModule } from '../notification/notification.module.js';
import { CategoryService } from './category.service.js';
import { CategoryController } from './category.controller.js';
import { DocumentSocialService } from './document-social.service.js';
import { DocumentShareService } from './document-share.service.js';
import { DocumentVersionService } from './document-version.service.js';
import { ShareController } from './share.controller.js';
import {
  DocumentEngagementController,
  FavoriteController,
} from './document-engagement.controller.js';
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
    NotificationModule,
  ],
  controllers: [
    DocumentController,
    CategoryController,
    ShareController,
    DocumentEngagementController,
    FavoriteController,
  ],
  providers: [
    DocumentService,
    DocumentReviewService,
    FileParserService,
    MineruParser,
    CategoryService,
    DocumentSocialService,
    DocumentShareService,
    DocumentVersionService,
  ],
  exports: [DocumentService, DocumentReviewService, FileParserService, MineruParser],
})
export class DocumentModule { }
