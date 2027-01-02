import type { Model } from 'mongoose';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentContentDocument } from '../document/schemas/document-content.schema.js';
import { DocumentStatus } from '../document/document-status.js';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import type { ChunkingService } from './chunking.service.js';
import type { EmbeddingService } from './embedding.service.js';
import type { GraphBuildService } from './graph-build.service.js';
import { PipelineOrchestrator } from './pipeline.orchestrator.js';
import type { SearchIndexService } from './search-index.service.js';
import type { DocumentChunk } from './types/pipeline.types.js';
import type { VectorIndexService } from './vector-index.service.js';

function makeDocument(): DocumentEntity {
  return {
    id: 'doc-1',
    title: '在家男女都能练的8个无器械燃脂基础动作',
    contentId: 'content-1',
    summary: null,
    categoryId: null,
    authorId: 'user-1',
    teamId: null,
    status: DocumentStatus.Published,
    tags: null,
    isPublic: true,
    viewCount: 0,
    likeCount: 0,
    commentCount: 0,
    publishTime: new Date('2027-01-02T04:43:00.000Z'),
    createdAt: new Date('2027-01-01T12:09:39.000Z'),
    updatedAt: new Date('2027-01-02T04:43:00.000Z'),
    deleted: false,
  } as DocumentEntity;
}

function createOrchestrator(embedBatch: ReturnType<typeof vi.fn>) {
  const indexChunks = vi.fn(async () => undefined);
  const em = { findOne: vi.fn().mockResolvedValue(makeDocument()) };
  const contentModel = {
    findOne: vi.fn(() => ({
      lean: async () => ({ content: '## 核心观点\n\n在家也能练的燃脂动作。' }),
    })),
  };
  const chunking = {
    chunk: vi.fn(() => {
      const chunks: DocumentChunk[] = [
        {
          chunkId: 'chunk-1',
          documentId: 'doc-1',
          documentTitle: '在家男女都能练的8个无器械燃脂基础动作',
          content: '## 核心观点\n\n在家也能练的燃脂动作。',
          heading: '核心观点',
          chunkIndex: 0,
          totalChunks: 1,
          isPublic: true,
          docStatus: DocumentStatus.Published,
          publishTime: '2027-01-02T04:43:00.000Z',
        },
      ];
      return chunks;
    }),
  };
  const orchestrator = new PipelineOrchestrator(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
    chunking as unknown as ChunkingService,
    { embedBatch } as unknown as EmbeddingService,
    {
      deleteByDocId: vi.fn(async () => undefined),
      indexChunks,
    } as unknown as VectorIndexService,
    {} as SearchIndexService,
    {} as GraphBuildService,
  );
  return { orchestrator, indexChunks };
}

describe('PipelineOrchestrator RAG 分支', () => {
  it('Embedding 失败时先写入无向量块，保证关键词可检索，并抛错触发 MQ 重试', async () => {
    const embedBatch = vi
      .fn()
      .mockRejectedValue(new Error('status=429 AccountQuotaExceeded'));
    const { orchestrator, indexChunks } = createOrchestrator(embedBatch);

    await expect(
      orchestrator.handleRagReindex('BY_DOC_IDS', ['doc-1']),
    ).rejects.toThrow('已降级关键词索引');

    expect(indexChunks).toHaveBeenCalledOnce();
    const chunks = indexChunks.mock.calls[0]![0] as DocumentChunk[];
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.embedding).toBeUndefined();
  });

  it('Embedding 成功时写入带向量的块，不抛错', async () => {
    const embedBatch = vi.fn().mockResolvedValue([[0.1, 0.2]]);
    const { orchestrator, indexChunks } = createOrchestrator(embedBatch);

    await orchestrator.handleRagReindex('BY_DOC_IDS', ['doc-1']);

    const chunks = indexChunks.mock.calls[0]![0] as DocumentChunk[];
    expect(chunks[0]!.embedding).toEqual([0.1, 0.2]);
  });
});
