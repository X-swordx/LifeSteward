import { Logger } from '@nestjs/common';
import { PDFParse } from 'pdf-parse';
import { cleanMarkdown, toMarkdownTable } from '../utils/markdown.util.js';

const logger = new Logger('PdfParser');

/** 宽或高小于该值的图视为装饰图标/噪点，不上传 */
const MIN_IMAGE_DIMENSION = 50;

export type PdfImageUploader = (
  bytes: Uint8Array,
  fileName: string,
  contentType: string,
) => Promise<string>;

export interface ParsePdfOptions {
  /**
   * 图片上传回调。只有调用方传入时才抽图；
   * 传 undefined 表示不启用对象存储，走纯文本路径。
   */
  uploadImage?: PdfImageUploader;
}

interface ImageType {
  contentType: string;
  extension: string;
}

/** 按文件头魔法字节判断图片类型 */
function detectImageType(data: Uint8Array): ImageType {
  if (
    data.length >= 3 &&
    data[0] === 0xff &&
    data[1] === 0xd8 &&
    data[2] === 0xff
  ) {
    return { contentType: 'image/jpeg', extension: '.jpg' };
  }

  if (
    data.length >= 4 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return { contentType: 'image/png', extension: '.png' };
  }

  if (
    data.length >= 12 &&
    data[0] === 0x52 && // R
    data[1] === 0x49 && // I
    data[2] === 0x46 && // F
    data[3] === 0x46 && // F
    data[8] === 0x57 && // W
    data[9] === 0x45 && // E
    data[10] === 0x42 && // B
    data[11] === 0x50 // P
  ) {
    return { contentType: 'image/webp', extension: '.webp' };
  }

  // pdf-parse 内部通过 canvas 导出，默认就是 PNG；未知格式按 PNG 兜底
  return { contentType: 'image/png', extension: '.png' };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 抽图并逐张上传。单张失败只 warn 跳过，批量抽图失败降级纯文本，
 * 都不能影响整份文档的解析。
 */
async function extractAndUploadImages(
  parser: PDFParse,
  uploadImage: PdfImageUploader,
): Promise<Map<number, string[]>> {
  const urlsByPage = new Map<number, string[]>();

  try {
    const imageResult = await parser.getImage({
      imageThreshold: MIN_IMAGE_DIMENSION,
      imageBuffer: true,
      imageDataUrl: false,
    });

    for (const page of imageResult.pages ?? []) {
      for (const [index, image] of page.images.entries()) {
        if (
          image.width < MIN_IMAGE_DIMENSION ||
          image.height < MIN_IMAGE_DIMENSION
        ) {
          continue;
        }
        if (!image.data || image.data.length === 0) continue;

        const { contentType, extension } = detectImageType(image.data);
        const fileName = `pdf-page-${page.pageNumber}-${index + 1}${extension}`;

        try {
          const url = await uploadImage(image.data, fileName, contentType);
          const urls = urlsByPage.get(page.pageNumber) ?? [];
          urls.push(url);
          urlsByPage.set(page.pageNumber, urls);
        } catch (error) {
          logger.warn(
            `PDF 第 ${page.pageNumber} 页图片上传失败，已跳过：${errorMessage(error)}`,
          );
        }
      }
    }
  } catch (error) {
    logger.warn(`PDF 图片提取失败，降级为纯文本：${errorMessage(error)}`);
  }

  return urlsByPage;
}

/** getTable() 的返回结构不稳定，统一归一成 string[][] */
function normalizeTable(raw: unknown): string[][] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row): row is unknown[] => Array.isArray(row))
    .map((row) =>
      row.map((cell) => {
        if (typeof cell === 'string') return cell;
        if (typeof cell === 'number' || typeof cell === 'boolean') {
          return String(cell);
        }
        return '';
      }),
    );
}

/**
 * 尽力提取表格；失败不影响正文，只返回空数组。
 */
async function extractTables(parser: PDFParse): Promise<string[][][]> {
  try {
    const tableResult = await parser.getTable();
    const tables: string[][][] = [];

    for (const page of tableResult.pages ?? []) {
      for (const raw of page.tables ?? []) {
        const normalized = normalizeTable(raw);
        if (normalized.length > 0) tables.push(normalized);
      }
    }

    return tables;
  } catch (error) {
    logger.warn(`PDF 表格提取失败，已跳过：${errorMessage(error)}`);
    return [];
  }
}

/**
 * PDF → Markdown：逐页文本 + 每页图片 + 文末「检测到的表格」。
 *
 * 扫描版 PDF 抽不出文本，最终会由 FileParserService 判定为「解析结果为空」；
 * OCR 留到 v20 的 MinerU。
 */
export async function parsePdf(
  buffer: Buffer,
  options: ParsePdfOptions = {},
): Promise<string> {
  const parser = new PDFParse({ data: buffer });

  try {
    const textResult = await parser.getText();

    const imageUrlsByPage = options.uploadImage
      ? await extractAndUploadImages(parser, options.uploadImage)
      : new Map<number, string[]>();

    const parts: string[] = [];

    for (const page of textResult.pages ?? []) {
      const pageParts: string[] = [];
      const text = page.text.trim();
      if (text) pageParts.push(text);

      const urls = imageUrlsByPage.get(page.num) ?? [];
      if (urls.length > 0) {
        pageParts.push(urls.map((url) => `![](${url})`).join('\n'));
      }

      if (pageParts.length > 0) {
        parts.push(pageParts.join('\n\n'));
      }
    }

    // 没有分页信息时退回整篇文本
    if (parts.length === 0 && textResult.text.trim()) {
      parts.push(textResult.text.trim());
    }

    const body = parts.join('\n\n');
    const tables = await extractTables(parser);

    // 正文里已有 Markdown 表格时不再追加，避免重复
    if (tables.length > 0 && !body.includes('| ---')) {
      const tableMarkdown = tables
        .map((table) => toMarkdownTable(table).trimEnd())
        .join('\n\n');
      parts.push(`## 检测到的表格\n\n${tableMarkdown}`);
    }

    return cleanMarkdown(parts.join('\n\n'));
  } finally {
    // 内部有 wasm/pdfjs 资源，必须释放；释放失败不能掩盖原始异常
    await parser.destroy().catch((error: unknown) => {
      logger.warn(`PDF 解析器释放失败：${errorMessage(error)}`);
    });
  }
}
