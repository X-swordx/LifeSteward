import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DocumentService } from './document.service.js';
import { CreateDocumentDto } from './dto/create-document.dto.js';
import { QueryDocumentDto } from './dto/query-document.dto.js';
import { UpdateDocumentDto } from './dto/update-document.dto.js';
import { UploadParseDto } from './dto/upload-parse.dto.js';

/**
 * 文档接口层：只负责接收参数并调用 Service，不写业务逻辑。
 *
 * 参数校验由 main.ts 的全局 ValidationPipe 完成：
 * whitelist + transform + forbidNonWhitelisted。
 */
@Controller('documents')
export class DocumentController {
  constructor(private readonly documentService: DocumentService) {}

  @Post()
  create(@Body() dto: CreateDocumentDto) {
    return this.documentService.create(dto);
  }

  /**
   * 上传文件并解析成 Markdown，创建草稿。
   * 表单字段名固定为 file；multer 默认存内存，file.buffer 可用。
   */
  @Post('upload/parse')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }),
  )
  uploadAndParse(
    @UploadedFile() file: Express.Multer.File,
    @Body() meta: UploadParseDto,
  ) {
    if (!file) {
      throw new BadRequestException(
        '请上传文件（form-data 字段名: file）',
      );
    }
    return this.documentService.uploadAndCreateDocument(file, meta);
  }

  @Get()
  findAll(@Query() query: QueryDocumentDto) {
    return this.documentService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.documentService.findOne(id);
  }

  /**
   * 发布是幂等动作：重复发布 = 重建索引，所以用 PUT 而不是 PATCH。
   * 返回 200（Nest 默认），不是 201。
   */
  @Put(':id/publish')
  publish(@Param('id') id: string) {
    return this.documentService.publish(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateDocumentDto) {
    return this.documentService.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.documentService.remove(id);
  }
}
