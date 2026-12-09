import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentController } from './document.controller.js';
import { DocumentReviewService } from './document-review.service.js';
import { DocumentService } from './document.service.js';
import { FileParserService } from './parser/file-parser.service.js';
import {
  DocumentContent,
  DocumentContentSchema,
} from './schemas/document-content.schema.js';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
  ],
  controllers: [DocumentController],
  providers: [DocumentService, DocumentReviewService, FileParserService],
  exports: [DocumentService, DocumentReviewService, FileParserService],
})
export class DocumentModule { }
