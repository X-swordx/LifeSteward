import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { DocumentController } from './document.controller.js';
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
  providers: [DocumentService, FileParserService],
  exports: [DocumentService, FileParserService],
})
export class DocumentModule { }
