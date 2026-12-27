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
import type { VectorIndexService } from './vector-index.service.js';

function makeDocument(
  overrides: Partial<DocumentEntity> = {},
): DocumentEntity {
  return {
    id: 'doc-1',
    title: '年假制度',
    contentId: 'content-1',
    summary: '年假摘要',
    categoryId: 'category-1',
    authorId: 'user-1',
    teamId: 'team-1',
    status: DocumentStatus.Published,
    tags: '年假,制度',
    isPublic: true,
    viewCount: 2,
    likeCount: 3,
    commentCount: 4,
    publishTime: new Date('2026-12-06T10:00:00.000Z'),
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-06T10:00:00.000Z'),
    deleted: false,
    ...overrides,
  } as DocumentEntity;
}

function createOrchestrator() {
  const deleteByDocId = vi.fn(async () => undefined);
  const indexChunks = vi.fn(async () => undefined);
  const indexDocument = vi.fn(async () => undefined);
  const deleteDocument = vi.fn(async () => undefined);
  const searchVisibility = vi.fn(async () => undefined);
  const vectorVisibility = vi.fn(async () => undefined);
  const graphVisibility = vi.fn(async () => undefined);

  const em = {
    findOne: vi.fn(),
  };

  const contentModel = {
    findOne: vi.fn(() => ({
      lean: async () => ({ content: '完整正文'.repeat(500) }),
    })),
  };

  const vectorIndex = {
    deleteByDocId,
    indexChunks,
    updateVisibility: vectorVisibility,
  } as unknown as VectorIndexService;
  const searchIndex = {
    indexDocument,
    deleteDocument,
    updateVisibility: searchVisibility,
  } as unknown as SearchIndexService;
  const graphBuild = {
    deleteForDocument: vi.fn(async () => undefined),
    buildBatch: vi.fn(async () => undefined),
    updateVisibility: graphVisibility,
  } as unknown as GraphBuildService;

  const orchestrator = new PipelineOrchestrator(
    em as unknown as EntityManager,
    contentModel as unknown as Model<DocumentContentDocument>,
    {} as ChunkingService,
    {} as EmbeddingService,
    vectorIndex,
    searchIndex,
    graphBuild,
  );

  return {
    orchestrator,
    em,
    contentModel,
    deleteByDocId,
    indexDocument,
    deleteDocument,
    searchVisibility,
    vectorVisibility,
    graphVisibility,
  };
}

describe('PipelineOrchestrator Search 分支', () => {
  it('INDEX 回查 PG + Mongo，写入完整正文与可见性字段', async () => {
    const { orchestrator, em, indexDocument } = createOrchestrator();
    em.findOne.mockResolvedValue(makeDocument());

    await orchestrator.handleSearchIndex('INDEX', 'doc-1');

    expect(indexDocument).toHaveBeenCalledOnce();
    expect(indexDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'doc-1',
        title: '年假制度',
        teamId: 'team-1',
        authorId: 'user-1',
        isPublic: true,
        status: DocumentStatus.Published,
      }),
    );
    const snapshot = indexDocument.mock.calls[0]![0] as Record<
      string,
      unknown
    >;
    // 消息不再带正文，消费侧必须回查全文（>1000 字也要完整）
    expect(String(snapshot.content)).toHaveLength(2000);
    expect(snapshot.publishTime).toBe('2026-12-06T10:00:00.000Z');
  });

  it('DELETE 按 documentId 删除搜索索引', async () => {
    const { orchestrator, indexDocument, deleteDocument } =
      createOrchestrator();

    await orchestrator.handleSearchIndex('DELETE', 'doc-1');

    expect(deleteDocument).toHaveBeenCalledOnce();
    expect(deleteDocument).toHaveBeenCalledWith('doc-1');
    expect(indexDocument).not.toHaveBeenCalled();
  });

  it('INDEX 文档不存在时只告警，不写索引也不抛错', async () => {
    const { orchestrator, em, indexDocument } = createOrchestrator();
    em.findOne.mockResolvedValue(null);

    await expect(
      orchestrator.handleSearchIndex('INDEX', 'doc-1'),
    ).resolves.toBeUndefined();
    expect(indexDocument).not.toHaveBeenCalled();
  });

  it('缺少 documentId 时直接跳过', async () => {
    const { orchestrator, indexDocument, deleteDocument } =
      createOrchestrator();

    await orchestrator.handleSearchIndex('DELETE', '');

    expect(indexDocument).not.toHaveBeenCalled();
    expect(deleteDocument).not.toHaveBeenCalled();
  });

  it('RAG DELETE_BY_DOC_IDS 按 ID 删除向量块', async () => {
    const { orchestrator, deleteByDocId } = createOrchestrator();

    await orchestrator.handleRagReindex('DELETE_BY_DOC_IDS', [
      'doc-1',
      'doc-2',
    ]);

    expect(deleteByDocId).toHaveBeenCalledTimes(2);
    expect(deleteByDocId).toHaveBeenNthCalledWith(1, 'doc-1');
    expect(deleteByDocId).toHaveBeenNthCalledWith(2, 'doc-2');
  });
});

describe('PipelineOrchestrator 可见性同步', () => {
  it('updateVisibility 并行同步三套索引', async () => {
    const {
      orchestrator,
      searchVisibility,
      vectorVisibility,
      graphVisibility,
    } = createOrchestrator();

    await orchestrator.updateVisibility(
      makeDocument({ isPublic: false, teamId: null }),
    );

    const expected = {
      isPublic: false,
      teamId: null,
      authorId: 'user-1',
    };
    expect(searchVisibility).toHaveBeenCalledWith('doc-1', expected);
    expect(vectorVisibility).toHaveBeenCalledWith('doc-1', expected);
    expect(graphVisibility).toHaveBeenCalledWith('doc-1', expected);
  });
});
