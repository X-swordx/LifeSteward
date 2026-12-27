import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DocumentChunk } from './types/pipeline.types.js';

export interface ChunkInput {
  documentId: string;
  documentTitle: string;
  content: string;
  categoryId?: string | null;
  authorId?: string | null;
  teamId?: string | null;
  /** 文档是否公开；写进 chunk 供 ES ACL 过滤 */
  isPublic?: boolean;
  docStatus?: number | null;
  /** ISO-8601 字符串 */
  publishTime?: string | null;
}

interface Section {
  /** 原始的标题行，如 `## 年假制度` */
  headingLine: string | null;
  /** 标题文本，如 `年假制度` */
  headingText: string | null;
  body: string;
}

/**
 * Markdown 分块：标题感知 + 段落装箱 + 重叠。
 *
 * 配置单位是字符（RAG_CHUNK_SIZE / RAG_CHUNK_OVERLAP）。
 * 标题前缀不计入 chunkSize 约束，正文 packedBody 必须 <= chunkSize。
 */
@Injectable()
export class ChunkingService {
  private readonly logger = new Logger(ChunkingService.name);
  private readonly chunkSize: number;
  private readonly chunkOverlap: number;

  constructor(config: ConfigService) {
    this.chunkSize = Number(config.get<string>('RAG_CHUNK_SIZE', '1024'));
    this.chunkOverlap = Number(
      config.get<string>('RAG_CHUNK_OVERLAP', '128'),
    );

    if (!Number.isInteger(this.chunkSize) || this.chunkSize <= 0) {
      throw new Error(`RAG_CHUNK_SIZE 必须是正整数，当前值：${this.chunkSize}`);
    }
    if (
      !Number.isInteger(this.chunkOverlap) ||
      this.chunkOverlap < 0 ||
      this.chunkOverlap >= this.chunkSize
    ) {
      throw new Error(
        `RAG_CHUNK_OVERLAP 必须是 0 <= overlap < chunkSize 的整数，当前值：${this.chunkOverlap}`,
      );
    }
  }

  chunk(input: ChunkInput): DocumentChunk[] {
    if (!input.content || !input.content.trim()) {
      this.logger.warn(
        `文档正文为空，跳过分块：documentId=${input.documentId}`,
      );
      return [];
    }

    const sections = this.splitSections(input.content);
    const chunks: DocumentChunk[] = [];

    for (const section of sections) {
      const packedBodies = this.packSection(section);
      const headingPrefix = section.headingLine
        ? `${section.headingLine}\n\n`
        : '';

      for (const packedBody of packedBodies) {
        const content = `${headingPrefix}${packedBody}`.trim();
        if (!content) {
          continue;
        }

        chunks.push({
          chunkId: createHash('sha256')
            .update(`${input.documentId}:${chunks.length}`)
            .digest('hex')
            .slice(0, 64),
          documentId: input.documentId,
          documentTitle: input.documentTitle,
          content,
          heading: section.headingText,
          chunkIndex: chunks.length,
          // 切完回填
          totalChunks: 0,
          categoryId: input.categoryId ?? null,
          authorId: input.authorId ?? null,
          teamId: input.teamId ?? null,
          isPublic: input.isPublic ?? false,
          docStatus: input.docStatus ?? null,
          publishTime: input.publishTime ?? null,
        });
      }
    }

    const total = chunks.length;
    for (const chunk of chunks) {
      chunk.totalChunks = total;
    }

    return chunks;
  }

  /** 按 Markdown 标题行切节；文档开头没有标题时第一节 headingLine = null */
  private splitSections(content: string): Section[] {
    const lines = content.split(/\r?\n/);
    const sections: Section[] = [];
    let headingLine: string | null = null;
    let headingText: string | null = null;
    let bodyLines: string[] = [];

    const flush = () => {
      const body = bodyLines.join('\n').trim();
      if (headingLine !== null || body) {
        sections.push({ headingLine, headingText, body });
      }
    };

    for (const line of lines) {
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
      if (headingMatch) {
        flush();
        headingLine = line.trim();
        headingText = headingMatch[2].trim();
        bodyLines = [];
      } else {
        bodyLines.push(line);
      }
    }
    flush();

    return sections;
  }

  /**
   * 把一节正文装箱成若干块。
   *
   * - 整节（标题 + 正文）不超过 chunkSize：直接一块
   * - 否则按空行拆段落，长段落先按 chunkSize 硬切
   * - 贪心装箱，超长就 flush；新块开头带上一块末尾的 overlap 字符
   */
  private packSection(section: Section): string[] {
    const sectionText = section.headingLine
      ? `${section.headingLine}\n${section.body}`
      : section.body;

    if (sectionText.trim().length <= this.chunkSize) {
      const body = section.body.trim();
      return body ? [body] : [''];
    }

    const paragraphs = this.splitParagraphs(section.body);
    const packed: string[] = [];
    let current = '';

    for (const paragraph of paragraphs) {
      const candidate = current
        ? `${current}\n\n${paragraph}`
        : paragraph;

      if (candidate.length <= this.chunkSize) {
        current = candidate;
        continue;
      }

      if (current) {
        packed.push(current);
      }

      let next = paragraph;
      const previous = packed[packed.length - 1];
      if (previous && this.chunkOverlap > 0) {
        const overlap = this.overlapTail(previous, this.chunkOverlap);
        if (
          overlap &&
          overlap.length + next.length + 2 <= this.chunkSize
        ) {
          next = `${overlap}\n\n${next}`;
        } else if (overlap) {
          // 整段 overlap 放不下时，尽量保留一部分，保证正文不超 chunkSize
          const room = this.chunkSize - next.length - 2;
          const partial = room > 0 ? this.overlapTail(previous, room) : '';
          if (partial) {
            next = `${partial}\n\n${next}`;
          }
        }
      }
      current = next;
    }

    if (current) {
      packed.push(current);
    }

    return packed.length > 0 ? packed : [''];
  }

  /** 按空行拆段落；单段超过 chunkSize 时硬切 */
  private splitParagraphs(body: string): string[] {
    const paragraphs = body
      .split(/\n{2,}/)
      .map((paragraph) => paragraph.trim())
      .filter(Boolean);

    const result: string[] = [];
    for (const paragraph of paragraphs) {
      if (paragraph.length <= this.chunkSize) {
        result.push(paragraph);
        continue;
      }
      for (let start = 0; start < paragraph.length; start += this.chunkSize) {
        result.push(paragraph.slice(start, start + this.chunkSize));
      }
    }
    return result;
  }

  /**
   * 取上一块末尾的 overlap 个字符。
   * 尽量从空白处开始，避免从单词中间切开；找不到空白就原样截取。
   */
  private overlapTail(previous: string, overlap: number): string {
    if (overlap <= 0 || !previous) {
      return '';
    }

    let tail = previous.slice(-overlap);
    const whitespaceIndex = tail.search(/\s/);
    if (whitespaceIndex >= 0) {
      tail = tail.slice(whitespaceIndex + 1);
    }
    return tail.trim();
  }
}
