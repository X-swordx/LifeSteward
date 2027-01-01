import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { VectorIndexService } from './vector-index.service.js';
import type { ChunkHit } from './types/pipeline.types.js';

function createConfig(): ConfigService {
  return {
    get: (key: string, fallback: unknown) => fallback,
  } as unknown as ConfigService;
}

interface EsMock {
  search: ReturnType<typeof vi.fn>;
  indices?: { putMapping: ReturnType<typeof vi.fn> };
  updateByQuery?: ReturnType<typeof vi.fn>;
}

function createService(options?: { ikEnabled?: boolean; es?: EsMock }) {
  const service = new VectorIndexService(createConfig());
  const internals = service as unknown as {
    es: EsMock | null;
    ikEnabled: boolean;
  };
  internals.es = options?.es ?? { search: vi.fn() };
  internals.ikEnabled = options?.ikEnabled ?? false;
  return { service, es: internals.es };
}

function esResponse(
  hits: Array<{ id: string; score: number; source?: Record<string, unknown> }>,
) {
  return {
    hits: {
      hits: hits.map((hit) => ({
        _id: hit.id,
        _score: hit.score,
        _source: hit.source ?? {},
      })),
    },
  };
}

describe('VectorIndexService 检索方法', () => {
  it('keywordSearch：无 IK 时不传 analyzer，fields 权重正确，_source 只含 5 字段', async () => {
    const search = vi.fn().mockResolvedValue(
      esResponse([
        {
          id: 'es-1',
          score: 3.5,
          source: {
            chunk_id: 'chunk-1',
            document_id: 'doc-1',
            document_title: '员工手册',
            content: '年假制度',
            heading: '假期',
          },
        },
      ]),
    );
    const { service } = createService({ es: { search } });

    const hits = await service.keywordSearch('年假');

    const args = search.mock.calls[0][0] as {
      query: { multi_match: Record<string, unknown> };
      _source: string[];
    };
    expect(args.query.multi_match.query).toBe('年假');
    expect(args.query.multi_match.fields).toEqual([
      'document_title^2',
      'content',
    ]);
    expect(args.query.multi_match).not.toHaveProperty('analyzer');
    expect(args._source).toEqual([
      'chunk_id',
      'document_id',
      'document_title',
      'content',
      'heading',
    ]);
    expect(hits).toEqual([
      {
        chunkId: 'chunk-1',
        documentId: 'doc-1',
        documentTitle: '员工手册',
        content: '年假制度',
        heading: '假期',
        score: 3.5,
      },
    ]);
  });

  it('keywordSearch：有 IK 时带 analyzer=ik_smart', async () => {
    const search = vi.fn().mockResolvedValue(esResponse([]));
    const { service } = createService({ ikEnabled: true, es: { search } });

    await service.keywordSearch('年假');

    const args = search.mock.calls[0][0] as {
      query: { multi_match: Record<string, unknown> };
    };
    expect(args.query.multi_match.analyzer).toBe('ik_smart');
  });

  it('keywordSearch：缺 chunk_id 时回退 _id，缺 heading 为 null', async () => {
    const search = vi
      .fn()
      .mockResolvedValue(esResponse([{ id: 'es-fallback', score: 1 }]));
    const { service } = createService({ es: { search } });

    const hits = await service.keywordSearch('x');

    expect(hits[0].chunkId).toBe('es-fallback');
    expect(hits[0].heading).toBeNull();
  });

  it('keywordSearch：ES 抛错返回 []', async () => {
    const search = vi.fn().mockRejectedValue(new Error('boom'));
    const { service } = createService({ es: { search } });

    await expect(service.keywordSearch('年假')).resolves.toEqual([]);
  });

  it('keywordSearch：空白 query 返回 [] 且不查 ES', async () => {
    const search = vi.fn();
    const { service } = createService({ es: { search } });

    await expect(service.keywordSearch('   ')).resolves.toEqual([]);
    expect(search).not.toHaveBeenCalled();
  });

  it('knnSearch：knn 字段与 num_candidates 正确，topK clamp 到 50', async () => {
    const search = vi.fn().mockResolvedValue(esResponse([]));
    const { service } = createService({ es: { search } });

    await service.knnSearch([0.1, 0.2], 999);

    const args = search.mock.calls[0][0] as {
      size: number;
      knn: {
        field: string;
        query_vector: number[];
        k: number;
        num_candidates: number;
      };
    };
    expect(args.size).toBe(50);
    expect(args.knn.field).toBe('embedding');
    expect(args.knn.query_vector).toEqual([0.1, 0.2]);
    expect(args.knn.k).toBe(50);
    expect(args.knn.num_candidates).toBeGreaterThanOrEqual(50 * 10);
  });

  it('searchHybrid：两路并行按 chunkId 合并，分数为两路 RRF 之和且保留原始分', async () => {
    const search = vi
      .fn()
      // keywordSearch
      .mockResolvedValueOnce(
        esResponse([
          { id: 'a', score: 10, source: { chunk_id: 'c1', content: 'A' } },
          { id: 'b', score: 8, source: { chunk_id: 'c2', content: 'B' } },
        ]),
      )
      // knnSearch
      .mockResolvedValueOnce(
        esResponse([
          { id: 'a', score: 0.9, source: { chunk_id: 'c1', content: 'A' } },
          { id: 'c', score: 0.8, source: { chunk_id: 'c3', content: 'C' } },
        ]),
      );
    const { service } = createService({ es: { search } });

    const hits = await service.searchHybrid({
      query: 'q',
      queryVector: [0.1],
      hybridTopK: 10,
      rrfC: 60,
    });

    const c1 = hits.find((hit) => hit.chunkId === 'c1');
    const c2 = hits.find((hit) => hit.chunkId === 'c2');
    const c3 = hits.find((hit) => hit.chunkId === 'c3');
    expect(hits).toHaveLength(3);
    expect(c1?.score).toBeCloseTo(1 / 61 + 1 / 61);
    expect(c1?.bm25Score).toBe(10);
    expect(c1?.vectorScore).toBe(0.9);
    expect(c2?.score).toBeCloseTo(1 / 62);
    expect(c2?.bm25Score).toBe(8);
    expect(c3?.score).toBeCloseTo(1 / 62);
    // c3 向量原始分 0.8 排第二
    expect(c3?.vectorScore).toBe(0.8);
    expect(hits[0].chunkId).toBe('c1');
  });

  it('searchHybrid：queryVector=null 时只走关键词', async () => {
    const search = vi.fn().mockResolvedValueOnce(
      esResponse([
        { id: 'a', score: 5, source: { chunk_id: 'c1', content: 'A' } },
      ]),
    );
    const { service } = createService({ es: { search } });

    const hits = await service.searchHybrid({
      query: 'q',
      queryVector: null,
    });

    expect(search).toHaveBeenCalledTimes(1);
    expect(hits).toHaveLength(1);
    expect(hits[0].score).toBeCloseTo(1 / 61);
  });

  it('searchHybrid：不修改传入的 mock 命中数组顺序（rrfFuse 排序副本）', async () => {
    const keywordHits: ChunkHit[] = [
      {
        chunkId: 'low',
        documentId: '',
        documentTitle: '',
        content: '',
        heading: null,
        score: 1,
      },
      {
        chunkId: 'high',
        documentId: '',
        documentTitle: '',
        content: '',
        heading: null,
        score: 9,
      },
    ];
    const { service } = createService();
    vi.spyOn(service, 'keywordSearch').mockResolvedValue(keywordHits);
    vi.spyOn(service, 'knnSearch').mockResolvedValue([]);
    const originalOrder = keywordHits.map((hit) => hit.chunkId);

    const fused = await service.searchHybrid({ query: 'q' });

    expect(keywordHits.map((hit) => hit.chunkId)).toEqual(originalOrder);
    expect(fused[0].chunkId).toBe('high');
    expect(fused[1].chunkId).toBe('low');
  });
});

describe('VectorIndexService 块级 ACL', () => {
  it('keywordSearch：普通用户 scope 把可见性放进 bool.filter', async () => {
    const search = vi.fn().mockResolvedValue(esResponse([]));
    const { service } = createService({ es: { search } });
    const scope = {
      unrestricted: false,
      userId: 'user-1',
      teamIds: ['team-1'],
    };

    await service.keywordSearch('年假', 5, scope);

    const args = search.mock.calls[0][0] as {
      query: {
        bool: {
          must: Array<{ multi_match: Record<string, unknown> }>;
          filter: Array<Record<string, unknown>>;
        };
      };
    };
    expect(args.query.bool.must[0].multi_match).toEqual({
      query: '年假',
      fields: ['document_title^2', 'content'],
    });
    expect(args.query.bool.filter[0]).toEqual({
      bool: {
        should: [
          { term: { is_public: true } },
          { term: { author_id: 'user-1' } },
          { terms: { team_id: ['team-1'] } },
        ],
        minimum_should_match: 1,
      },
    });
  });

  it('keywordSearch：无团队 scope 不含 terms；unrestricted 不包 bool', async () => {
    const search = vi.fn().mockResolvedValue(esResponse([]));
    const { service } = createService({ es: { search } });

    await service.keywordSearch('年假', 5, {
      unrestricted: false,
      userId: 'user-1',
      teamIds: [],
    });
    const noTeam = search.mock.calls[0][0] as {
      query: {
        bool: {
          filter: Array<{ bool: { should: unknown[] } }>;
        };
      };
    };
    expect(noTeam.query.bool.filter[0].bool.should).toEqual([
      { term: { is_public: true } },
      { term: { author_id: 'user-1' } },
    ]);

    await service.keywordSearch('年假', 5, {
      unrestricted: true,
      userId: 'admin-1',
      teamIds: [],
    });
    const unrestricted = search.mock.calls[1][0] as {
      query: Record<string, unknown>;
    };
    expect(unrestricted.query).not.toHaveProperty('bool');
    expect(unrestricted.query).toHaveProperty('multi_match');
  });

  it('knnSearch：普通用户加 knn.filter，unrestricted 不加', async () => {
    const search = vi.fn().mockResolvedValue(esResponse([]));
    const { service } = createService({ es: { search } });

    await service.knnSearch([0.1], 5, {
      unrestricted: false,
      userId: 'user-1',
      teamIds: ['team-1'],
    });
    const filtered = search.mock.calls[0][0] as {
      knn: { filter?: Record<string, unknown> };
    };
    expect(filtered.knn.filter).toEqual({
      bool: {
        should: [
          { term: { is_public: true } },
          { term: { author_id: 'user-1' } },
          { terms: { team_id: ['team-1'] } },
        ],
        minimum_should_match: 1,
      },
    });

    await service.knnSearch([0.1], 5, {
      unrestricted: true,
      userId: 'admin-1',
      teamIds: [],
    });
    const unrestricted = search.mock.calls[1][0] as {
      knn: Record<string, unknown>;
    };
    expect(unrestricted.knn).not.toHaveProperty('filter');
  });

  it('searchHybrid：同一个 scope 透传给关键词与向量两路', async () => {
    const { service } = createService();
    const keywordSpy = vi
      .spyOn(service, 'keywordSearch')
      .mockResolvedValue([]);
    const knnSpy = vi.spyOn(service, 'knnSearch').mockResolvedValue([]);
    const scope = {
      unrestricted: false,
      userId: 'user-1',
      teamIds: ['team-1'],
    };

    await service.searchHybrid({
      query: 'q',
      queryVector: [0.1],
      hybridTopK: 10,
      scope,
    });

    expect(keywordSpy).toHaveBeenCalledWith('q', 10, scope);
    expect(knnSpy).toHaveBeenCalledWith([0.1], 10, scope);
  });

  it('updateMetadata：按 document_id 更新 document_title / category_id', async () => {
    const updateByQuery = vi.fn().mockResolvedValue({ updated: 3 });
    const { service } = createService({
      es: { search: vi.fn(), updateByQuery },
    });

    await service.updateMetadata('doc-1', {
      title: '新标题',
      categoryId: 'cat-1',
    });

    expect(updateByQuery).toHaveBeenCalledWith({
      index: 'kh_chunk',
      refresh: true,
      query: { term: { document_id: 'doc-1' } },
      script: {
        source:
          'ctx._source.document_title = params.document_title; ' +
          'ctx._source.category_id = params.category_id;',
        params: {
          document_title: '新标题',
          category_id: 'cat-1',
        },
      },
    });
  });

  it('updateMetadata：失败只 warn 不抛出；ES 不可用直接跳过', async () => {
    const updateByQuery = vi.fn().mockRejectedValue(new Error('es down'));
    const { service } = createService({
      es: { search: vi.fn(), updateByQuery },
    });

    await expect(
      service.updateMetadata('doc-1', { title: 't', categoryId: null }),
    ).resolves.toBeUndefined();

    (service as unknown as { es: unknown }).es = null;
    await service.updateMetadata('doc-1', { title: 't', categoryId: null });
    expect(updateByQuery).toHaveBeenCalledTimes(1);
  });

  it('ensureVisibilityMapping：putMapping 补 is_public / author_id / team_id', async () => {
    const putMapping = vi.fn().mockResolvedValue(undefined);
    const { service } = createService({
      es: { search: vi.fn(), indices: { putMapping } },
    });

    await (
      service as unknown as { ensureVisibilityMapping: () => Promise<void> }
    ).ensureVisibilityMapping();

    expect(putMapping).toHaveBeenCalledWith({
      index: 'kh_chunk',
      properties: {
        is_public: { type: 'boolean' },
        author_id: { type: 'keyword' },
        team_id: { type: 'keyword' },
      },
    });
  });

  it('ensureVisibilityMapping：putMapping 失败只 warn 不抛出', async () => {
    const putMapping = vi.fn().mockRejectedValue(new Error('es down'));
    const { service } = createService({
      es: { search: vi.fn(), indices: { putMapping } },
    });

    await expect(
      (
        service as unknown as { ensureVisibilityMapping: () => Promise<void> }
      ).ensureVisibilityMapping(),
    ).resolves.toBeUndefined();
  });
});
