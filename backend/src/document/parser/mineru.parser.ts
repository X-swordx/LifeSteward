import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import JSZip from 'jszip';
import path from 'path';
import { randomUUID } from 'crypto';
import { RustfsService } from '../../storage/rustfs.service.js';
import { cleanMarkdown, getExtension } from './utils/markdown.util.js';

export interface MineruParseInput {
  originalname: string;
  buffer: Buffer;
}

/** MinerU 精准解析单文件上限（文档：200MB） */
const MAX_FILE_BYTES = 200 * 1024 * 1024;
/** 单次批量图片 OCR 上限，避免一次链接解析创建过多任务 */
const MAX_OCR_BATCH_FILES = 50;

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jp2: 'image/jp2',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

interface MineruEnvelope<T> {
  code?: number;
  msg?: string;
  data?: T;
}

interface BatchCreated {
  batch_id?: string;
  file_urls?: string[];
}

interface ExtractItem {
  data_id?: string;
  file_name?: string;
  state?: string;
  full_zip_url?: string;
  err_msg?: string;
  extract_progress?: {
    extracted_pages?: number;
    total_pages?: number;
  };
}

interface BatchResult {
  extract_result?: ExtractItem[];
}

/**
 * MinerU 精准解析（本地文件上传）。
 *
 * 流程对齐官方 `/api/v4/file-urls/batch`：
 * 1. 申请上传链接；
 * 2. PUT 文件（不设置 Content-Type），服务端自动开始解析；
 * 3. 轮询 batch 结果，拿到 `full_zip_url`；
 * 4. 下载 zip，读 `full.md`，把 `images/` 上传到 RustFS 并替换 Markdown 中的相对路径。
 */
@Injectable()
export class MineruParser {
  private readonly logger = new Logger(MineruParser.name);

  constructor(
    private readonly config: ConfigService,
    private readonly rustfs: RustfsService,
  ) {}

  async parse(file: MineruParseInput): Promise<string> {
    if (file.buffer.length > MAX_FILE_BYTES) {
      throw new BadRequestException('文件超过 MinerU 限制（200MB）');
    }

    const zipUrl = await this.submitAndWait(file);
    const zipBytes = await this.downloadZip(zipUrl);
    return this.markdownFromZip(zipBytes);
  }

  isEnabled(): boolean {
    return Boolean(this.config.get<string>('MINERU_API_TOKEN')?.trim());
  }

  /**
   * 批量 OCR 图片，按输入顺序返回每张图片识别出的文本。
   * 返回内容已去掉图片引用、不依赖 RustFS；单张失败返回空串，批次级错误直接抛出。
   */
  async ocrImages(files: MineruParseInput[]): Promise<string[]> {
    if (files.length === 0) return [];
    if (files.length > MAX_OCR_BATCH_FILES) {
      throw new BadRequestException(
        `MinerU 单次最多解析 ${MAX_OCR_BATCH_FILES} 张图片`,
      );
    }
    for (const file of files) {
      if (file.buffer.length > MAX_FILE_BYTES) {
        throw new BadRequestException('文件超过 MinerU 限制（200MB）');
      }
    }

    const items = await this.submitBatch(files, true);
    const texts: string[] = [];
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]!;
      const item = items[index];
      if (!item || item.state !== 'done' || !item.full_zip_url) {
        const reason =
          item?.state === 'failed'
            ? item.err_msg || '未知错误'
            : '未返回结果压缩包';
        this.logger.warn(
          `MinerU 图片 OCR 未完成: name=${file.originalname}, reason=${reason}`,
        );
        texts.push('');
        continue;
      }
      try {
        const zipBytes = await this.downloadZip(item.full_zip_url);
        texts.push(await this.textFromZip(zipBytes));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `MinerU 图片 OCR 结果处理失败: name=${file.originalname}, ${message}`,
        );
        texts.push('');
      }
    }
    return texts;
  }

  private async submitAndWait(file: MineruParseInput): Promise<string> {
    const items = await this.submitBatch([file], false);
    const item = items[0];
    if (item?.state === 'done') {
      if (!item.full_zip_url) {
        throw new BadRequestException('MinerU 解析完成但未返回结果压缩包');
      }
      return item.full_zip_url;
    }
    if (item?.state === 'failed') {
      throw new BadRequestException(
        `MinerU 解析失败: ${item.err_msg || '未知错误'}`,
      );
    }
    throw new BadRequestException('MinerU 解析未返回结果');
  }

  private async submitBatch(
    files: MineruParseInput[],
    forceOcr: boolean,
  ): Promise<ExtractItem[]> {
    const token = this.token();
    const base = this.baseUrl();
    const usedNames = new Set<string>();
    const prepared = files.map((file) => {
      const baseName =
        path.posix.basename(file.originalname) ||
        `file.${getExtension(file.originalname) || 'bin'}`;
      const fileName = uniqueFileName(baseName, usedNames);
      return {
        file,
        fileName,
        extension: getExtension(fileName),
        dataId: randomUUID(),
      };
    });

    const created = await this.requestJson<BatchCreated>(
      `${base}/api/v4/file-urls/batch`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: prepared.map((item) => ({
            name: item.fileName,
            data_id: item.dataId,
            is_ocr: forceOcr || isImageExtension(item.extension),
          })),
          model_version: this.config.get<string>('MINERU_MODEL_VERSION', 'vlm'),
          enable_formula: this.boolConfig('MINERU_ENABLE_FORMULA', true),
          enable_table: this.boolConfig('MINERU_ENABLE_TABLE', true),
          language: this.config.get<string>('MINERU_LANGUAGE', 'ch'),
        }),
      },
    );

    const batchId = created.batch_id;
    const uploadUrls = created.file_urls ?? [];
    if (
      !batchId ||
      uploadUrls.length < prepared.length ||
      uploadUrls.some((url) => !url)
    ) {
      throw new BadRequestException('MinerU 未返回上传链接');
    }

    this.logger.log(
      `MinerU 已申请上传: batch=${batchId}, count=${prepared.length}`,
    );
    await Promise.all(
      prepared.map((item, index) =>
        this.uploadFile(uploadUrls[index]!, item.file.buffer),
      ),
    );

    const interval = this.numberConfig('MINERU_POLL_INTERVAL_MS', 3000);
    const timeout = this.numberConfig('MINERU_POLL_TIMEOUT_MS', 600_000);
    const deadline = Date.now() + timeout;
    let lastState = '';

    while (Date.now() < deadline) {
      let rawItems: ExtractItem[] = [];
      try {
        const result = await this.requestJson<BatchResult>(
          `${base}/api/v4/extract-results/batch/${batchId}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        rawItems = result.extract_result ?? [];
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`MinerU 轮询失败，稍后重试: ${message}`);
      }

      const items = prepared.map((item, index) => {
        const byDataId = rawItems.find((raw) => raw.data_id === item.dataId);
        if (byDataId) return byDataId;
        const byName = rawItems.find((raw) => raw.file_name === item.fileName);
        if (byName) return byName;
        return rawItems[index];
      });

      if (prepared.length === 1) {
        const item = items[0];
        const state = item?.state ?? 'waiting';
        if (state !== lastState) {
          const progress = item?.extract_progress;
          const pages =
            progress?.total_pages != null
              ? ` ${progress.extracted_pages ?? 0}/${progress.total_pages}`
              : '';
          this.logger.log(
            `MinerU 解析状态: batch=${batchId}, state=${state}${pages}`,
          );
          lastState = state;
        }
      } else {
        const stateKey = items.map((item) => item?.state ?? 'waiting').join(',');
        if (stateKey !== lastState) {
          this.logger.log(
            `MinerU 批量解析状态: batch=${batchId}, states=${stateKey}`,
          );
          lastState = stateKey;
        }
      }

      const allSettled = items.every(
        (item) => item?.state === 'done' || item?.state === 'failed',
      );
      if (allSettled) return items;

      await sleep(interval);
    }

    throw new BadRequestException(
      `MinerU 解析超时（${Math.round(timeout / 1000)}s），请稍后重试`,
    );
  }

  /** 官方要求上传时不要带 Content-Type，否则签名链接可能拒绝 */
  private async uploadFile(uploadUrl: string, bytes: Buffer): Promise<void> {
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new BadRequestException(
        `MinerU 文件上传失败（${response.status}）${detail.slice(0, 180)}`,
      );
    }
  }

  private async downloadZip(zipUrl: string): Promise<Buffer> {
    const response = await fetch(zipUrl, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new BadRequestException(
        `下载 MinerU 解析结果失败（${response.status}）`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) {
      throw new BadRequestException('MinerU 解析结果压缩包为空');
    }
    this.logger.log(`MinerU 结果已下载: bytes=${bytes.length}`);
    return bytes;
  }

  private async readFullMarkdown(
    zipBytes: Buffer,
  ): Promise<{ zip: JSZip; markdown: string; mdEntryName: string }> {
    const zip = await JSZip.loadAsync(zipBytes);
    const mdEntry = Object.values(zip.files).find(
      (entry) => !entry.dir && /(^|\/)full\.md$/i.test(entry.name),
    );
    if (!mdEntry) {
      throw new BadRequestException('MinerU 结果中没有 full.md');
    }
    return {
      zip,
      markdown: await mdEntry.async('string'),
      mdEntryName: mdEntry.name,
    };
  }

  /** 仅取 OCR 文本（图片笔记 / 图片链接）：去掉图片引用，不上传 RustFS */
  private async textFromZip(zipBytes: Buffer): Promise<string> {
    const { markdown } = await this.readFullMarkdown(zipBytes);
    return cleanMarkdown(stripMarkdownImages(markdown));
  }

  private async markdownFromZip(zipBytes: Buffer): Promise<string> {
    const { zip, markdown, mdEntryName } = await this.readFullMarkdown(zipBytes);
    const imageEntries = Object.values(zip.files).filter((entry) => {
      if (!isZipImage(entry.name, entry.dir)) return false;
      const rel = relativeImagePath(mdEntryName, entry.name);
      return markdown.includes(rel) || markdown.includes(`./${rel}`);
    });

    if (!imageEntries.length) {
      return cleanMarkdown(markdown);
    }

    if (!this.rustfs.isEnabled()) {
      throw new BadRequestException(
        '解析结果包含图片，但 RustFS 未启用，无法替换图片地址',
      );
    }

    const urlByPath = new Map<string, string>();
    for (const entry of imageEntries) {
      const rel = relativeImagePath(mdEntryName, entry.name);
      const bytes = await entry.async('nodebuffer');
      const ext = getExtension(entry.name);
      const url = await this.rustfs.uploadBytes(bytes, {
        fileName: path.posix.basename(entry.name),
        contentType: IMAGE_CONTENT_TYPES[ext] ?? 'application/octet-stream',
        prefix: 'document-images',
      });
      urlByPath.set(rel, url);
    }

    this.logger.log(`MinerU 图片已上传 RustFS: count=${urlByPath.size}`);
    return cleanMarkdown(rewriteImageUrls(markdown, urlByPath));
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: MineruEnvelope<T> | null = null;
    try {
      body = text ? (JSON.parse(text) as MineruEnvelope<T>) : null;
    } catch {
      body = null;
    }

    if (!response.ok || !body || body.code !== 0 || body.data == null) {
      const reason = body?.msg || text.slice(0, 180) || response.statusText;
      throw new BadRequestException(
        `MinerU 接口失败（${response.status}）: ${reason}`,
      );
    }
    return body.data;
  }

  private token(): string {
    const token = this.config.get<string>('MINERU_API_TOKEN')?.trim();
    if (!token) {
      throw new BadRequestException('未配置 MINERU_API_TOKEN，无法解析文件');
    }
    return token;
  }

  private baseUrl(): string {
    return (
      this.config.get<string>('MINERU_API_BASE') || 'https://mineru.net'
    ).replace(/\/$/, '');
  }

  private numberConfig(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private boolConfig(key: string, fallback: boolean): boolean {
    const raw = this.config.get<string | boolean>(key);
    if (raw == null || raw === '') return fallback;
    if (typeof raw === 'boolean') return raw;
    return raw.toLowerCase() !== 'false';
  }
}

function uniqueFileName(original: string, used: Set<string>): string {
  let name = original;
  if (used.has(name)) {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let seq = 2;
    do {
      name = `${stem}-${seq}${ext}`;
      seq += 1;
    } while (used.has(name));
  }
  used.add(name);
  return name;
}

/** 去掉 Markdown / HTML 图片引用，只保留 OCR 识别出的文字 */
export function stripMarkdownImages(markdown: string): string {
  return markdown
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/!\[[^\]]*\]\[[^\]]*\]/g, '')
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

function isImageExtension(extension: string): boolean {
  return Object.prototype.hasOwnProperty.call(IMAGE_CONTENT_TYPES, extension);
}

function isZipImage(name: string, dir: boolean): boolean {
  if (dir) return false;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.includes('__MACOSX/') || normalized.endsWith('.DS_Store')) {
    return false;
  }
  if (!/(^|\/)images\/[^/]+$/i.test(normalized)) return false;
  return isImageExtension(getExtension(normalized));
}

/** 相对 full.md 所在目录的路径，与 Markdown 里的 `images/...` 对齐 */
function relativeImagePath(mdEntryName: string, imageEntryName: string): string {
  const mdPath = mdEntryName.replace(/\\/g, '/');
  const imagePath = imageEntryName.replace(/\\/g, '/');
  const mdDir = path.posix.dirname(mdPath);
  const rel = path.posix.relative(mdDir === '.' ? '' : mdDir, imagePath);
  if (rel && !rel.startsWith('..')) return rel;
  const idx = imagePath.toLowerCase().lastIndexOf('images/');
  return idx >= 0 ? imagePath.slice(idx) : path.posix.basename(imagePath);
}

/** 把 Markdown / HTML 中的 `images/xxx` 换成 RustFS 地址 */
export function rewriteImageUrls(
  markdown: string,
  urlByPath: Map<string, string>,
): string {
  const entries: Array<[string, string]> = [];
  for (const [rel, url] of urlByPath) {
    const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized) entries.push([normalized, url]);
  }
  if (!entries.length) return markdown;

  const urlByRel = new Map(entries);
  const keys: string[] = [];
  for (const [rel] of entries) keys.push(rel, `./${rel}`);
  keys.sort((a, b) => b.length - a.length);

  const pattern = keys.map(escapeRegExp).join('|');
  // 单次扫描替换：避免 `images/a.png` 再次命中已插入 URL 中的同名字符串；
  // 同时排除前面紧邻 URL / 路径字符（`/ - .` 等）的片段。
  const regex = new RegExp(`(^|[^\\w./:%-])(${pattern})`, 'g');
  return markdown.replace(regex, (full, prefix: string, match: string) => {
    const normalized = match.startsWith('./') ? match.slice(2) : match;
    const url = urlByRel.get(normalized);
    return url ? `${prefix}${url}` : full;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
