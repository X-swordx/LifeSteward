import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type { EmbeddingService } from '../pipeline/embedding.service.js';
import type { VectorIndexService } from '../pipeline/vector-index.service.js';
import type { RerankerService } from './reranker.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import type { AuthUser } from '../auth/auth-user.interface.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function hit(chunkId: string, score = 0.5): ChunkHit {
  return {
    chunkId,
    documentId: 'doc',
    documentTitle: '标题',
    content: `正文-${chunkId}`,
    heading: null,
    score,
  };
}

function createDeps(values: Record<string, string> = {}) {
  const embedding = { embed: vi.fn().mockResolvedValue([0.1, 0.2]) };
  const vectorIndex = {
    searchHybrid: vi.fn().mockResolvedValue([hit('a'), hit('b'), hit('c')]),
  };
  const reranker = {
    rerank: vi.fn().mockResolvedValue(null),
  };
  const service = new HybridRetrievalService(
    createConfig(values),
    embedding as unknown as EmbeddingService,
    vectorIndex as unknown as VectorIndexService,
    reranker as unknown as RerankerService,
  );
  return { service, embedding, vectorIndex, reranker };
}

describe('HybridRetrievalService', () => {
  it('空白 query 返回 []，不调 embedding / vectorIndex', async () => {
    const { service, embedding, vectorIndex } = createDeps();

    await expect(service.retrieve('   ', 5)).resolves.toEqual([]);
    expect(embedding.embed).not.toHaveBeenCalled();
    expect(vectorIndex.searchHybrid).not.toHaveBeenCalled();
  });

  it('默认配置透传 hybridTopK=20、rrfC=60，未传 user 时 fail closed', async () => {
    const { service, vectorIndex } = createDeps();

    await service.retrieve(' 年假 ', 3);

    expect(vectorIndex.searchHybrid).toHaveBeenCalledWith({
      query: '年假',
      queryVector: [0.1, 0.2],
      hybridTopK: 20,
      rrfC: 60,
      scope: { unrestricted: false, userId: '', teamIds: [] },
    });
  });

  it('普通用户：scope 来自 accessFromUser（userId + teamIds）', async () => {
    const { service, vectorIndex } = createDeps();
    const user: AuthUser = {
      userId: 'user-1',
      username: 'user',
      roles: ['ROLE_USER'],
      permissions: ['search'],
      teamIds: ['team-1'],
    };

    await service.retrieve('年假', 5, user);

    expect(vectorIndex.searchHybrid).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { unrestricted: false, userId: 'user-1', teamIds: ['team-1'] },
      }),
    );
  });

  it('admin / reviewer：scope.unrestricted=true', async () => {
    const { service, vectorIndex } = createDeps();
    for (const role of ['ROLE_ADMIN', 'ROLE_REVIEWER']) {
      const user: AuthUser = {
        userId: 'u-1',
        username: role,
        roles: [role],
        permissions: ['search'],
        teamIds: [],
      };
      await service.retrieve('年假', 5, user);
    }

    expect(vectorIndex.searchHybrid).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        scope: { unrestricted: true, userId: 'u-1', teamIds: [] },
      }),
    );
    expect(vectorIndex.searchHybrid).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        scope: { unrestricted: true, userId: 'u-1', teamIds: [] },
      }),
    );
  });

  it('环境变量覆盖 hybridTopK 与 rrfC', async () => {
    const { service, vectorIndex } = createDeps({
      RAG_HYBRID_TOP_K: '30',
      RAG_RRF_C: '10',
    });

    await service.retrieve('年假');

    expect(vectorIndex.searchHybrid).toHaveBeenCalledWith(
      expect.objectContaining({ hybridTopK: 30, rrfC: 10 }),
    );
  });

  it('embedding 抛错时降级为 queryVector=null 仍返回 RRF 结果', async () => {
    const { service, embedding, vectorIndex } = createDeps();
    embedding.embed.mockRejectedValue(new Error('embed down'));

    const result = await service.retrieve('年假', 2);

    expect(vectorIndex.searchHybrid).toHaveBeenCalledWith(
      expect.objectContaining({ query: '年假', queryVector: null }),
    );
    expect(result.map((item) => item.chunkId)).toEqual(['a', 'b']);
  });

  it('reranker 返回重排结果时截断 topK', async () => {
    const { service, reranker } = createDeps();
    reranker.rerank.mockResolvedValue([
      hit('c', 0.9),
      hit('a', 0.8),
      hit('b', 0.7),
    ]);

    const result = await service.retrieve('年假', 2);

    expect(reranker.rerank).toHaveBeenCalledWith(
      '年假',
      expect.any(Array),
      3,
    );
    expect(result.map((item) => item.chunkId)).toEqual(['c', 'a']);
  });

  it('默认 RAG_MIN_SCORE=0.4：rerank 全量候选后过滤低分再截断 topK', async () => {
    const { service, reranker } = createDeps();
    reranker.rerank.mockResolvedValue([
      hit('c', 0.9),
      hit('b', 0.8),
      hit('a', 0.39),
    ]);

    const result = await service.retrieve('年假', 5);

    expect(reranker.rerank).toHaveBeenCalledWith('年假', expect.any(Array), 3);
    expect(result.map((item) => item.chunkId)).toEqual(['c', 'b']);
  });

  it('重排结果全部低于阈值时返回 []，不回退 RRF', async () => {
    const { service, reranker } = createDeps();
    reranker.rerank.mockResolvedValue([hit('a', 0.39), hit('b', 0.1)]);

    await expect(service.retrieve('年假', 2)).resolves.toEqual([]);
  });

  it('RAG_MIN_SCORE=0 时不按阈值过滤，仍截断 topK', async () => {
    const { service, reranker } = createDeps({ RAG_MIN_SCORE: '0' });
    reranker.rerank.mockResolvedValue([
      hit('c', 0.9),
      hit('b', 0.2),
      hit('a', 0),
    ]);

    const result = await service.retrieve('年假', 2);

    expect(result.map((item) => item.chunkId)).toEqual(['c', 'b']);
  });

  it('自定义 RAG_MIN_SCORE 生效；非法数字兜底为 0.4', async () => {
    const custom = createDeps({ RAG_MIN_SCORE: '0.85' });
    custom.reranker.rerank.mockResolvedValue([
      hit('a', 0.9),
      hit('b', 0.8),
    ]);
    await expect(custom.service.retrieve('年假', 5)).resolves.toHaveLength(1);

    const invalid = createDeps({ RAG_MIN_SCORE: 'abc' });
    invalid.reranker.rerank.mockResolvedValue([
      hit('a', 0.5),
      hit('b', 0.39),
    ]);
    const result = await invalid.service.retrieve('年假', 5);
    expect(result.map((item) => item.chunkId)).toEqual(['a']);
  });

  it('reranker 返回 null 时降级为 fused 前 topK', async () => {
    const { service, reranker } = createDeps();
    reranker.rerank.mockResolvedValue(null);

    const result = await service.retrieve('年假', 2);

    expect(result.map((item) => item.chunkId)).toEqual(['a', 'b']);
  });

  it('searchHybrid 返回 [] 时返回 [] 且不调 reranker', async () => {
    const { service, vectorIndex, reranker } = createDeps();
    vectorIndex.searchHybrid.mockResolvedValue([]);

    await expect(service.retrieve('年假', 5)).resolves.toEqual([]);
    expect(reranker.rerank).not.toHaveBeenCalled();
  });
});
