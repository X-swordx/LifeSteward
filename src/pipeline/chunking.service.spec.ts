import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { ChunkingService } from './chunking.service.js';

const CHUNK_SIZE = 60;
const CHUNK_OVERLAP = 10;

function createService(): ChunkingService {
  const config = {
    get: (key: string, fallback: unknown) =>
      (
        {
          RAG_CHUNK_SIZE: CHUNK_SIZE,
          RAG_CHUNK_OVERLAP: CHUNK_OVERLAP,
        } as Record<string, unknown>
      )[key] ?? fallback,
  };
  return new ChunkingService(config as unknown as ConfigService);
}

describe('ChunkingService', () => {
  it('空内容返回 []', () => {
    const service = createService();

    expect(
      service.chunk({
        documentId: 'doc-1',
        documentTitle: '空文档',
        content: '   \n\n  ',
      }),
    ).toEqual([]);
  });

  it('两个标题至少产生两个 chunk，heading 正确', () => {
    const service = createService();
    const chunks = service.chunk({
      documentId: 'doc-2',
      documentTitle: '员工手册',
      content: [
        '## 年假制度',
        '年假 5 天。',
        '## 报销制度',
        '报销需要发票。',
      ].join('\n'),
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.map((chunk) => chunk.heading)).toEqual([
      '年假制度',
      '报销制度',
    ]);
  });

  it('块内容带 ## 标题前缀', () => {
    const service = createService();
    const [chunk] = service.chunk({
      documentId: 'doc-3',
      documentTitle: '员工手册',
      content: '## 年假制度\n年假 5 天。',
    });

    expect(chunk.content.startsWith('## 年假制度\n\n')).toBe(true);
    expect(chunk.content).toContain('年假 5 天。');
  });

  it('长节每块正文不超过 chunkSize（标题前缀不计）', () => {
    const service = createService();
    const paragraphs = [
      '第一段讲年假申请流程和审批人。',
      '第二段讲年假跨年结转规则和有效期。',
      '第三段讲病假与年假冲突时的处理方式。',
      '第四段讲离职时未休年假的折算方法。',
    ];
    const chunks = service.chunk({
      documentId: 'doc-4',
      documentTitle: '员工手册',
      content: `## 年假制度\n${paragraphs.join('\n\n')}`,
    });

    expect(chunks.length).toBeGreaterThan(1);
    const headingPrefix = '## 年假制度\n\n';
    for (const chunk of chunks) {
      const body = chunk.content.startsWith(headingPrefix)
        ? chunk.content.slice(headingPrefix.length)
        : chunk.content;
      expect(body.length).toBeLessThanOrEqual(CHUNK_SIZE);
    }
  });

  it('相邻块存在重叠文本', () => {
    const service = createService();
    const paragraphs = [
      '这一段文字用来验证相邻分块之间的重叠逻辑是否生效',
      '这一段文字继续描述年假制度中的结转与清零规则说明',
      '这一段文字描述报销制度中的发票要求与审批流程细节',
    ];
    const chunks = service.chunk({
      documentId: 'doc-5',
      documentTitle: '制度',
      content: paragraphs.join('\n\n'),
    });

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (let index = 1; index < chunks.length; index++) {
      const previous = chunks[index - 1].content;
      const current = chunks[index].content;
      expect(current.includes(previous.slice(-CHUNK_OVERLAP))).toBe(true);
    }
  });

  it('chunkIndex 连续、totalChunks 回填、相同输入 chunkId 稳定', () => {
    const service = createService();
    const input = {
      documentId: 'doc-6',
      documentTitle: '员工手册',
      content: [
        '## 年假制度',
        '年假 5 天，需要提前申请。',
        '## 报销制度',
        '报销需要发票，月底提交。',
      ].join('\n'),
    };

    const first = service.chunk(input);
    const second = service.chunk(input);

    expect(first.map((chunk) => chunk.chunkIndex)).toEqual(
      first.map((_, index) => index),
    );
    expect(first.every((chunk) => chunk.totalChunks === first.length)).toBe(
      true,
    );
    expect(second.map((chunk) => chunk.chunkId)).toEqual(
      first.map((chunk) => chunk.chunkId),
    );
    expect(first.map((chunk) => chunk.chunkId)).toHaveLength(first.length);
  });
});
