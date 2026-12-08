import type { Model } from 'mongoose';
import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { DocumentStatus } from '../document/document-status.js';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import type { DocumentContentDocument } from '../document/schemas/document-content.schema.js';
import type { ChunkingService } from './chunking.service.js';
import type { EmbeddingService } from './embedding.service.js';
import type { GraphBuildService } from './graph-build.service.js';
import { PipelineOrchestrator } from './pipeline.orchestrator.js';
import type { SearchIndexService } from './search-index.service.js';
import type { VectorIndexService } from './vector-index.service.js';

function createDocument(id: string): DocumentEntity {
  return {
    id,
    title: `文档 ${id}`,
    contentId: `content-${id}`,
    status: DocumentStatus.Published,
    deleted: false,
  } as unknown as DocumentEntity;
}

function createOrchestrator() {
  const deleteForDocument = vi.fn(async (_id: string) => {
    void _id;
    return undefined;
  });
  const buildBatch = vi.fn(
    async (_docs: Array<{ id: string; content: string }>) => {
      void _docs;
      return undefined;
    },
  );
  const findOne = vi.fn(async () => createDocument('doc-1'));
  const find = vi.fn(async () => [createDocument('doc-1')]);
  const contentFindOne = vi.fn(() => ({
    lean: async () => ({ content: '## 正文\n\n内容' }),
  }));

  const em = { findOne, find } as unknown as EntityManager;
  const contentModel = {
    findOne: contentFindOne,
  } as unknown as Model<DocumentContentDocument>;
  const graphBuild = {
    deleteForDocument,
    buildBatch,
  } as unknown as GraphBuildService;

  const orchestrator = new PipelineOrchestrator(
    em,
    contentModel,
    {} as ChunkingService,
    {} as EmbeddingService,
    {} as VectorIndexService,
    {} as SearchIndexService,
    graphBuild,
  );

  return {
    orchestrator,
    deleteForDocument,
    buildBatch,
    findOne,
    find,
    contentFindOne,
  };
}

describe('PipelineOrchestrator KG 分支', () => {
  it('DELETE_BY_DOC_IDS 逐 ID 删除图谱', async () => {
    const { orchestrator, deleteForDocument } = createOrchestrator();

    await orchestrator.handleKgBuild('DELETE_BY_DOC_IDS', [
      'doc-1',
      'doc-2',
    ]);

    expect(deleteForDocument).toHaveBeenCalledTimes(2);
    expect(deleteForDocument).toHaveBeenNthCalledWith(1, 'doc-1');
    expect(deleteForDocument).toHaveBeenNthCalledWith(2, 'doc-2');
    expect(orchestrator).toBeDefined();
  });

  it('单个删除失败只记日志，继续删后续 ID', async () => {
    const { orchestrator, deleteForDocument } = createOrchestrator();
    deleteForDocument.mockRejectedValueOnce(new Error('neo4j down'));

    await expect(
      orchestrator.handleKgBuild('DELETE_BY_DOC_IDS', ['doc-1', 'doc-2']),
    ).resolves.toBeUndefined();

    expect(deleteForDocument).toHaveBeenCalledTimes(2);
  });

  it('BUILD_BY_DOC_IDS 加载文档后交给 buildBatch', async () => {
    const { orchestrator, buildBatch, findOne, contentFindOne } =
      createOrchestrator();

    await orchestrator.handleKgBuild('BUILD_BY_DOC_IDS', ['doc-1']);

    expect(findOne).toHaveBeenCalledOnce();
    expect(contentFindOne).toHaveBeenCalledOnce();
    expect(buildBatch).toHaveBeenCalledOnce();
    const docs = buildBatch.mock.calls[0][0];
    expect(docs[0].id).toBe('doc-1');
    expect(docs[0].content).toContain('正文');
  });

  it('BUILD_ALL 加载全部已发布文档', async () => {
    const { orchestrator, buildBatch, find } = createOrchestrator();

    await orchestrator.handleKgBuild('BUILD_ALL');

    expect(find).toHaveBeenCalledOnce();
    expect(buildBatch).toHaveBeenCalledOnce();
    const docs = buildBatch.mock.calls[0][0];
    expect(docs[0].id).toBe('doc-1');
  });

  it('未知类型 / 缺少 ID 时不调用图谱服务', async () => {
    const { orchestrator, buildBatch, deleteForDocument, find } =
      createOrchestrator();

    await orchestrator.handleKgBuild('UNKNOWN');
    await orchestrator.handleKgBuild('BUILD_BY_DOC_IDS', []);
    await orchestrator.handleKgBuild('DELETE_BY_DOC_IDS');

    expect(buildBatch).not.toHaveBeenCalled();
    expect(deleteForDocument).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });
});
