import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { RustfsService } from '../../storage/rustfs.service.js';
import { parseDocx } from './parsers/docx.parser.js';
import { parsePdf } from './parsers/pdf.parser.js';
import { parsePlainText } from './parsers/plain-text.parser.js';
import { parsePptx } from './parsers/pptx.parser.js';
import { parseXlsx } from './parsers/xlsx.parser.js';
import { getExtension } from './utils/markdown.util.js';

const SUPPORTED_EXTENSIONS = new Set([
  'pdf',
  'docx',
  'xlsx',
  'pptx',
  'txt',
  'md',
]);

export interface ParseInput {
  originalname: string;
  buffer: Buffer;
  size?: number;
}

/**
 * 解析分发层：按扩展名选择具体 parser。
 *
 * parser 本身保持纯函数，不感知对象存储；
 * PDF 抽图通过回调注入，以后换 OSS 只改这里。
 */
@Injectable()
export class FileParserService {
  private readonly logger = new Logger(FileParserService.name);

  constructor(private readonly rustfs: RustfsService) {}

  isSupported(ext: string): boolean {
    return SUPPORTED_EXTENSIONS.has(ext.toLowerCase());
  }

  supportedList(): string {
    return [...SUPPORTED_EXTENSIONS].join(', ');
  }

  async parse(file: ParseInput): Promise<string> {
    const extension = getExtension(file.originalname);

    if (!this.isSupported(extension)) {
      throw new BadRequestException(
        `不支持的文件格式：${extension ? `.${extension}` : '(无扩展名)'}，支持：${this.supportedList()}`,
      );
    }

    if (!file.buffer?.length) {
      throw new BadRequestException('文件内容为空');
    }

    const startedAt = Date.now();
    let markdown: string;

    switch (extension) {
      case 'txt':
      case 'md':
        markdown = parsePlainText(file.buffer);
        break;
      case 'docx':
        markdown = await parseDocx(file.buffer);
        break;
      case 'pptx':
        markdown = await parsePptx(file.buffer);
        break;
      case 'xlsx':
        markdown = await this.parseXlsxWithFallback(file.buffer);
        break;
      case 'pdf':
        markdown = await parsePdf(file.buffer, {
          uploadImage: this.rustfs.isEnabled()
            ? (bytes, fileName, contentType) =>
                this.rustfs.uploadBytes(bytes, {
                  fileName,
                  contentType,
                  prefix: 'pdf-images',
                })
            : undefined,
        });
        break;
      default:
        throw new BadRequestException(
          `不支持的文件格式，支持：${this.supportedList()}`,
        );
    }

    this.logger.log(
      `解析完成：${file.originalname}，耗时 ${Date.now() - startedAt}ms，字符数 ${markdown.length}`,
    );

    const trimmed = markdown.trim();
    if (!trimmed) {
      throw new BadRequestException(
        '解析结果为空，可能是扫描版文件或文件没有可提取的文本',
      );
    }

    return trimmed;
  }

  /** exceljs 失败时动态加载 officeparser 兜底（包比较重，只有兜底路径才加载） */
  private async parseXlsxWithFallback(buffer: Buffer): Promise<string> {
    try {
      return await parseXlsx(buffer);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`exceljs 解析失败，降级 officeparser：${message}`);

      const { parseOffice } = await import('officeparser');
      const ast = await parseOffice(buffer, { fileType: 'xlsx' });
      const { value } = await ast.to('md');
      return value ?? '';
    }
  }
}
