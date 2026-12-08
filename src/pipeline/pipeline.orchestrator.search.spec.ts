import type { Model } from 'mongoose';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentContentDocument } from '../document/schemas/document-content.schema.js';
import type { ChunkingService } from './chunking.service.js';
import type { EmbeddingService } from './embedding.service.js';
import type { GraphBuildService } from './graph-build.service.js';
import { PipelineOrchestrator } from './pipeline.orchestrator.js';
import type { SearchIndexService } from './search-index.service.js';
import type { VectorIndexService } from './vector-index.service.js';

function createOrchestrator() {
  const deleteByDocId = vi.fn(async () => undefined);
  const indexChunks = vi.fn(async () => undefined);
  const indexDocument = vi.fn(async () => undefined);
  const deleteDocument = vi.fn(async () => undefined);

  const vectorIndex = {
    deleteByDocId,
    indexChunks,
  } as unknown as VectorIndexService;
  const searchIndex = {
    indexDocument,
    deleteDocument,
  } as unknown as SearchIndexService;
  const graphBuild = {
    deleteForDocument: vi.fn(async () => undefined),
    buildBatch: vi.fn(async () => undefined),
  } as unknown as GraphBuildService;

  const orchestrator = new PipelineOrchestrator(
    {} as EntityManager,
    {} as Model<DocumentContentDocument>,
    {} as ChunkingService,
    {} as EmbeddingService,
    vectorIndex,
    searchIndex,
    graphBuild,
  );

  return {
    orchestrator,
    deleteByDocId,
    indexDocument,
    deleteDocument,
  };
}

describe('PipelineOrchestrator Search 分支', () => {
  it('INDEX 写入文档快照', async () => {
    const { orchestrator, indexDocument } = createOrchestrator();
    const snapshot = { id: 'doc-1', title: '年假制度' };

    await orchestrator.handleSearchIndex('INDEX', 'doc-1', snapshot);

    expect(indexDocument).toHaveBeenCalledOnce();
    expect(indexDocument).toHaveBeenCalledWith(snapshot);
  });

  it('DELETE 按 documentId 删除搜索索引', async () => {
    const { orchestrator, indexDocument, deleteDocument } =
      createOrchestrator();

    await orchestrator.handleSearchIndex('DELETE', 'doc-1');

    expect(deleteDocument).toHaveBeenCalledOnce();
    expect(deleteDocument).toHaveBeenCalledWith('doc-1');
    expect(indexDocument).not.toHaveBeenCalled();
  });

  it('INDEX 缺少快照时只告警，不写索引也不抛错', async () => {
    const { orchestrator, indexDocument } = createOrchestrator();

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
