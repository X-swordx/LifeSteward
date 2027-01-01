import { Module } from '@nestjs/common';
import { DocumentModule } from '../document/document.module.js';
import { IntakeController } from './intake.controller.js';
import { IntakeDraftService } from './intake-draft.service.js';
import { IntakeService } from './intake.service.js';
import { AsrService } from './links/asr.service.js';
import { LinkParserService } from './links/link-parser.service.js';
import { SafeHttpClient } from './links/safe-http.client.js';

@Module({
  imports: [DocumentModule],
  controllers: [IntakeController],
  providers: [
    IntakeService,
    IntakeDraftService,
    SafeHttpClient,
    AsrService,
    LinkParserService,
  ],
})
export class IntakeModule {}
