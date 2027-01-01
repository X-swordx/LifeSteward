import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import {
  GraphBuildService,
  formatGraphContext,
  formatGraphSystemText,
  mergeGraphHits,
  type GraphChatHit,
} from './graph-build.service.js';
import type { ChunkingService } from './chunking.service.js';
import type { ExtractionService } from './extraction.service.js';
import type { DocumentAccessScope } from '../document/document-access.js';

function createService(overrides?: {
  chunking?: ChunkingService;
  extraction?: ExtractionService;
}) {
  const config = {
    get: vi.fn((key: string, fallback: string) =>
      key === 'NEO4J_ENABLED' ? 'false' : fallback,
    ),
  };
  // 未调用 onModuleInit → driver 为 null，覆盖「Neo4j 不可用」分支
  const service = new GraphBuildService(
    config as unknown as ConfigService,
    overrides?.chunking ?? ({} as ChunkingService),
    overrides?.extraction ?? ({} as ExtractionService),
  );
  return { service };
}

type FakeRecord = { get: (key: string) => unknown };

function record(values: Record<string, unknown>): FakeRecord {
  return { get: (key: string) => values[key] };
}

function injectDriver(
  service: GraphBuildService,
  run: ReturnType<typeof vi.fn>,
) {
  const session = {
    run,
    close: vi.fn().mockResolvedValue(undefined),
  };
  const driver = { session: () => session };
  (service as unknown as { driver: unknown }).driver = driver;
  return { session };
}

function emptyOverview() {
  return {
    nodes: [],
    edges: [],
    stats: {
      nodeCount: 0,
      edgeCount: 0,
      documentCount: 0,
      entityCount: 0,
      tagCount: 0,
      mentionCount: 0,
      relatedCount: 0,
      entityTypes: [],
    },
    topEntities: [],
    recentNodes: [],
    entityTypes: [],
  };
}

function overviewRun(
  handlers: Partial<
    Record<'stats' | 'types' | 'top' | 'recent' | 'main' | 'extra' | 'related', FakeRecord[]>
  >,
) {
  return vi.fn((query: string) => {
    if (query.includes('AS documentCount')) {
      return Promise.resolve({ records: handlers.stats ?? [] });
    }
    if (query.includes('RETURN e.type AS type, count(*) AS count')) {
      return Promise.resolve({ records: handlers.types ?? [] });
    }
    if (query.includes('LIMIT 5')) {
      return Promise.resolve({ records: handlers.top ?? [] });
    }
    if (query.includes('LIMIT 8')) {
      return Promise.resolve({ records: handlers.recent ?? [] });
    }
    if (query.includes('WITH DISTINCT d')) {
      return Promise.resolve({ records: handlers.extra ?? [] });
    }
    if (query.includes('AS docId')) {
      return Promise.resolve({ records: handlers.main ?? [] });
    }
    if (query.includes('a.name IN $names')) {
      return Promise.resolve({ records: handlers.related ?? [] });
    }
    return Promise.resolve({ records: [] });
  });
}

function mainCall(run: ReturnType<typeof vi.fn>) {
  const found = run.mock.calls.find(([query]) =>
    (query as string).includes('AS docId'),
  );
  if (!found) throw new Error('main query not called');
  return found[1] as Record<string, unknown>;
}

const scope: DocumentAccessScope = {
  unrestricted: false,
  userId: 'user-1',
  teamIds: ['team-1'],
};

describe('GraphBuildService 读接口（Neo4j 不可用）', () => {
  it('listNodes 返回 []', async () => {
    const { service } = createService();
    await expect(service.listNodes(undefined, 200, scope)).resolves.toEqual([]);
  });

  it('listEdges 返回 []', async () => {
    const { service } = createService();
    await expect(service.listEdges(500, scope)).resolves.toEqual([]);
  });

  it('searchGraph 返回 []', async () => {
    const { service } = createService();
    await expect(service.searchGraph('年假', 50, scope)).resolves.toEqual([]);
  });

  it('getOverview 返回完整空结构', async () => {
    const { service } = createService();
    await expect(service.getOverview({}, scope)).resolves.toEqual(
      emptyOverview(),
    );
  });

  it('updateVisibility 只告警，不抛错', async () => {
    const { service } = createService();
    await expect(
      service.updateVisibility('doc-1', {
        isPublic: true,
        teamId: null,
        authorId: 'user-1',
      }),
    ).resolves.toBeUndefined();
  });

  it('updateMetadata 只告警，不抛错', async () => {
    const { service } = createService();
    await expect(
      service.updateMetadata('doc-1', {
        title: '新标题',
        summary: '新摘要',
        categoryId: 'cat-1',
        tags: 'a,b',
        updatedAt: '2026-12-27T00:00:00.000Z',
      }),
    ).resolves.toBeUndefined();
  });

  it('updateMetadata 写入文档节点元数据字段', async () => {
    const run = vi.fn().mockResolvedValue({ records: [] });
    const { service } = createService();
    injectDriver(service, run);

    await service.updateMetadata('doc-1', {
      title: '新标题',
      summary: '新摘要',
      categoryId: 'cat-1',
      tags: 'a,b',
      updatedAt: '2026-12-27T00:00:00.000Z',
    });

    expect(run.mock.calls[0]![0]).toContain('SET d.title = $title');
    expect(run.mock.calls[0]![1]).toEqual({
      id: 'doc-1',
      title: '新标题',
      summary: '新摘要',
      categoryId: 'cat-1',
      tags: 'a,b',
      updatedAt: '2026-12-27T00:00:00.000Z',
    });
  });
});

describe('GraphBuildService.buildForDocument（tags 写入）', () => {
  it('MERGE 文档节点写入 tags', async () => {
    const chunk = vi.fn().mockReturnValue([]);
    const { service } = createService({
      chunking: { chunk } as unknown as ChunkingService,
    });
    const run = vi.fn().mockResolvedValue({ records: [] });
    injectDriver(service, run);

    const result = await service.buildForDocument({
      id: 'doc-1',
      title: '入职指南',
      content: '# 入职\n正文',
      status: 1,
      tags: '入职, 流程',
    });

    expect(result).toBe(0);
    const mergeCall = run.mock.calls.find(([query]) =>
      (query as string).includes('d.tags = $tags'),
    );
    expect(mergeCall).toBeDefined();
    expect((mergeCall![1] as Record<string, unknown>).tags).toBe('入职, 流程');
  });

  it('tags 为空时写入空串', async () => {
    const chunk = vi.fn().mockReturnValue([]);
    const { service } = createService({
      chunking: { chunk } as unknown as ChunkingService,
    });
    const run = vi.fn().mockResolvedValue({ records: [] });
    injectDriver(service, run);

    await service.buildForDocument({
      id: 'doc-2',
      title: '无标签文档',
      content: '# 正文',
      status: 1,
    });

    const mergeCall = run.mock.calls.find(([query]) =>
      (query as string).includes('d.tags = $tags'),
    );
    expect((mergeCall![1] as Record<string, unknown>).tags).toBe('');
  });
});

describe('GraphBuildService.retrieveForChat 与格式化辅助', () => {
  const emptyHit: GraphChatHit = {
    query: '',
    entities: [],
    relations: [],
    documents: [],
  };

  it('Neo4j 不可用时返回空结果', async () => {
    const { service } = createService();
    await expect(
      service.retrieveForChat(['发票 报销'], 8, scope),
    ).resolves.toEqual({
      query: '发票 / 报销',
      entities: [],
      relations: [],
      documents: [],
    });
  });

  it('formatGraphContext / formatGraphSystemText 覆盖空、实体、关系与文档', () => {
    expect(formatGraphContext(emptyHit)).toBe('');
    expect(formatGraphSystemText(emptyHit)).toBe('');

    const entitiesOnly: GraphChatHit = {
      query: '发票',
      entities: [
        { name: '发票', type: 'DOC', description: null },
        { name: '报销', type: null, description: null },
      ],
      relations: [],
      documents: [{ documentId: 'd1', title: '' }],
    };
    expect(formatGraphContext(entitiesOnly)).toBe('实体：发票、报销');
    expect(formatGraphSystemText(entitiesOnly)).toContain('【本轮知识图谱】');
    expect(formatGraphSystemText(entitiesOnly)).toContain('不能当制度原文');

    const withRelations: GraphChatHit = {
      query: '发票 / 报销',
      entities: [{ name: '发票', type: 'DOC', description: '报销凭证' }],
      relations: [{ source: '差旅', relation: '关联', target: '报销' }],
      documents: [
        { documentId: 'd1', title: '差旅报销制度' },
        { documentId: 'd2', title: '' },
      ],
    };
    expect(formatGraphContext(withRelations)).toBe(
      '关系：\n- 差旅 → 报销（关联）\n来源文档：差旅报销制度',
    );
    expect(formatGraphSystemText(withRelations)).toBe(
      '【本轮知识图谱】\n关系：\n- 差旅 → 报销（关联）\n来源文档：差旅报销制度\n\n' +
        '以上只说明实体之间的关系，不能当制度原文；制度/流程以知识库检索资料为准。',
    );
  });

  it('mergeGraphHits 按实体 / 关系 / 文档去重并合并 query', () => {
    const base: GraphChatHit = {
      query: '发票 / 报销',
      entities: [{ name: '发票', type: 'DOC', description: '旧描述' }],
      relations: [{ source: '差旅', relation: '关联', target: '报销' }],
      documents: [{ documentId: 'd1', title: '制度A' }],
    };
    const extra: GraphChatHit = {
      query: '报销 / 差旅',
      entities: [
        { name: '发票', type: 'DOC', description: '新描述' },
        { name: '报销', type: null, description: null },
      ],
      relations: [
        { source: '差旅', relation: '关联', target: '报销' },
        { source: '报销', relation: '需要', target: '发票' },
      ],
      documents: [
        { documentId: 'd1', title: '制度A改名' },
        { documentId: 'd2', title: '制度B' },
      ],
    };

    expect(mergeGraphHits(base, extra)).toEqual({
      query: '发票 / 报销 / 差旅',
      entities: [
        { name: '发票', type: 'DOC', description: '旧描述' },
        { name: '报销', type: null, description: null },
      ],
      relations: [
        { source: '差旅', relation: '关联', target: '报销' },
        { source: '报销', relation: '需要', target: '发票' },
      ],
      documents: [
        { documentId: 'd1', title: '制度A' },
        { documentId: 'd2', title: '制度B' },
      ],
    });
  });

  it('空关键词不创建 session、不执行查询', async () => {
    const run = vi.fn().mockResolvedValue({ records: [] });
    const { service } = createService();
    const { session } = injectDriver(service, run);

    await expect(service.retrieveForChat('  /  ')).resolves.toEqual(emptyHit);
    expect(run).not.toHaveBeenCalled();
    expect(session.close).not.toHaveBeenCalled();
  });

  it('按短词匹配实体、查关系与来源文档并按 ACL 传参', async () => {
    const run = vi.fn((query: string) => {
      if (query.includes('RETURN e.name AS name, e.type AS type')) {
        return Promise.resolve({
          records: [
            record({
              name: '发票',
              type: 'DOCUMENT_TYPE',
              description: '报销凭证',
            }),
            record({ name: '报销', type: null, description: null }),
          ],
        });
      }
      if (query.includes('RETURN a.name AS source')) {
        return Promise.resolve({
          records: [
            record({ source: '差旅', relation: '关联', target: '报销' }),
            record({ source: '差旅', relation: '关联', target: '报销' }),
            record({ source: '发票', relation: null, target: '报销' }),
          ],
        });
      }
      if (query.includes('RETURN DISTINCT d.id AS documentId')) {
        return Promise.resolve({
          records: [
            record({ documentId: 'doc-1', title: '差旅报销制度' }),
            record({ documentId: 'doc-2', title: null }),
          ],
        });
      }
      return Promise.resolve({ records: [] });
    });
    const { service } = createService();
    const { session } = injectDriver(service, run);

    const result = await service.retrieveForChat(
      ['发票 / 报销', '差旅  报销'],
      8,
      scope,
    );

    expect(result).toEqual({
      query: '发票 / 报销 / 差旅',
      entities: [
        { name: '发票', type: 'DOCUMENT_TYPE', description: '报销凭证' },
        { name: '报销', type: null, description: null },
      ],
      relations: [
        { source: '差旅', relation: '关联', target: '报销' },
        { source: '发票', relation: '关联', target: '报销' },
      ],
      documents: [
        { documentId: 'doc-1', title: '差旅报销制度' },
        { documentId: 'doc-2', title: '' },
      ],
    });

    expect(run).toHaveBeenCalledTimes(3);
    const entityCall = run.mock.calls[0] as [string, Record<string, unknown>];
    expect(entityCall[0]).toContain('MATCH (e:KnowledgeEntity)');
    expect(entityCall[0]).toContain('STARTS WITH');
    expect(entityCall[0]).toContain("replace(replace(e.name, '《', ''), '》', '')");
    expect(entityCall[0]).toContain('coalesce(e.aliases, [])');
    expect(entityCall[0]).not.toContain('CONTAINS');
    expect(entityCall[0]).toContain('d.authorId = $accessUserId');
    expect(entityCall[0]).toContain('d.teamId IN $accessTeamIds');
    expect(entityCall[1]).toMatchObject({
      kws: ['发票', '报销', '差旅'],
      unrestricted: false,
      accessUserId: 'user-1',
      accessTeamIds: ['team-1'],
    });
    expect(
      (entityCall[1].limit as { toNumber: () => number }).toNumber(),
    ).toBe(8);

    const relationCall = run.mock.calls[1] as [string, Record<string, unknown>];
    expect(relationCall[0]).toContain('CASE WHEN r.relation');
    expect(relationCall[1]).toEqual({ names: ['发票', '报销'] });

    const docCall = run.mock.calls[2] as [string, Record<string, unknown>];
    expect(docCall[0]).toContain('RETURN DISTINCT d.id AS documentId');
    expect(docCall[1]).toMatchObject({
      names: ['发票', '报销'],
      unrestricted: false,
      accessUserId: 'user-1',
      accessTeamIds: ['team-1'],
    });
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('无实体命中时只跑实体查询并返回空结果', async () => {
    const run = vi.fn().mockResolvedValue({ records: [] });
    const { service } = createService();
    const { session } = injectDriver(service, run);

    await expect(
      service.retrieveForChat('不存在实体', 8, scope),
    ).resolves.toEqual({
      query: '不存在实体',
      entities: [],
      relations: [],
      documents: [],
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('limit clamp 到 1–20', async () => {
    const run = vi.fn().mockResolvedValue({ records: [] });
    const { service } = createService();
    injectDriver(service, run);

    await service.retrieveForChat('发票', 0, scope);
    expect(
      (
        run.mock.calls[0][1] as { limit: { toNumber: () => number } }
      ).limit.toNumber(),
    ).toBe(1);

    run.mockClear();
    await service.retrieveForChat('发票', 99, scope);
    expect(
      (
        run.mock.calls[0][1] as { limit: { toNumber: () => number } }
      ).limit.toNumber(),
    ).toBe(20);
  });

  it('查询异常时返回空结果并关闭 session', async () => {
    const run = vi.fn().mockRejectedValue(new Error('neo4j down'));
    const { service } = createService();
    const { session } = injectDriver(service, run);

    await expect(
      service.retrieveForChat('发票', 8, scope),
    ).resolves.toEqual({
      query: '发票',
      entities: [],
      relations: [],
      documents: [],
    });
    expect(session.close).toHaveBeenCalledTimes(1);
  });
});

describe('GraphBuildService.getOverview（假 driver）', () => {
  it('按 ACL 传参并装配 document / entity / tag 节点与三类边', async () => {
    const run = overviewRun({
      stats: [
        record({
          documentCount: 2,
          entityCount: 2,
          relatedCount: 1,
          mentionCount: 3,
        }),
      ],
      types: [
        record({ type: 'POLICY', count: 2 }),
        record({ type: 'PERSON', count: 1 }),
      ],
      top: [record({ name: '李明', type: 'PERSON', degree: 3 })],
      recent: [
        record({
          id: 'doc-1',
          name: '入职指南',
          updatedAt: '2026-12-18T00:00:00.000Z',
        }),
      ],
      main: [
        record({
          docId: 'doc-1',
          docTitle: '入职指南',
          summary: '摘要',
          tags: '入职，流程',
          updatedAt: '2026-12-18T00:00:00.000Z',
          entities: [
            { name: '李明', type: 'PERSON', description: '导师' },
            { name: '', type: 'X' },
            null,
            { name: '制度', type: null, description: null },
          ],
        }),
      ],
      related: [
        record({
          source: '李明',
          target: '制度',
          relation: '负责',
          weight: 0.9,
        }),
      ],
    });
    const { service } = createService();
    const { session } = injectDriver(service, run);

    const result = await service.getOverview({ entityType: 'PERSON' }, scope);

    expect(result.nodes.map((node) => node.id).sort()).toEqual(
      ['doc:doc-1', 'entity:李明', 'entity:制度', 'tag:入职', 'tag:流程'].sort(),
    );
    const byId = new Map(result.nodes.map((node) => [node.id, node]));
    expect(byId.get('doc:doc-1')).toMatchObject({
      name: '入职指南',
      kind: 'document',
      type: 'DOCUMENT',
      documentId: 'doc-1',
      updatedAt: '2026-12-18T00:00:00.000Z',
      description: '摘要',
    });
    expect(byId.get('entity:李明')).toMatchObject({
      kind: 'entity',
      type: 'PERSON',
      description: '导师',
    });
    expect(byId.get('entity:制度')).toMatchObject({
      kind: 'entity',
      type: 'CONCEPT',
      description: null,
    });
    expect(byId.get('tag:入职')).toMatchObject({ kind: 'tag', type: 'TAG' });

    expect(result.edges).toHaveLength(5);
    expect(result.edges.filter((edge) => edge.kind === 'tagged')).toHaveLength(
      2,
    );
    expect(result.edges.filter((edge) => edge.kind === 'mentions')).toHaveLength(
      2,
    );
    expect(result.edges).toContainEqual({
      source: 'entity:李明',
      target: 'entity:制度',
      relation: '负责',
      kind: 'related',
    });

    expect(result.stats).toEqual({
      nodeCount: 5,
      edgeCount: 5,
      documentCount: 1,
      entityCount: 2,
      tagCount: 2,
      mentionCount: 2,
      relatedCount: 1,
      entityTypes: [
        { type: 'CONCEPT', count: 1 },
        { type: 'PERSON', count: 1 },
      ],
    });
    // 下拉候选来自全库可见类型查询，不受当前 entityType 过滤影响
    expect(result.entityTypes).toEqual(['POLICY', 'PERSON']);
    expect(result.topEntities).toEqual([
      { name: '制度', type: 'CONCEPT', degree: 1 },
      { name: '李明', type: 'PERSON', degree: 1 },
    ]);
    expect(result.recentNodes).toEqual([
      {
        id: 'doc:doc-1',
        name: '入职指南',
        kind: 'document',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ]);

    // 类型查询 / 主查询都带 ACL 参数
    for (const call of run.mock.calls.slice(0, 2)) {
      expect(call[1]).toMatchObject({
        unrestricted: false,
        accessUserId: 'user-1',
        accessTeamIds: ['team-1'],
      });
    }
    const params = mainCall(run);
    expect(params).toMatchObject({
      kw: '',
      entityType: 'PERSON',
      from: null,
      to: null,
    });
    expect(
      (params.docLimit as { toNumber: () => number }).toNumber(),
    ).toBe(24);
    const relatedCall = run.mock.calls.find(([query]) =>
      (query as string).includes('a.name IN $names'),
    );
    expect(
      [...((relatedCall![1] as { names: string[] }).names)].sort(),
    ).toEqual(['制度', '李明']);
    // 类型 / 主查询 / RELATED_TO；无 keyword 不补查
    expect(run).toHaveBeenCalledTimes(3);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('docLimit 越界时 clamp 到 1–80，from/to 去空白', async () => {
    const run = overviewRun({});
    const { service } = createService();
    injectDriver(service, run);

    await service.getOverview({ docLimit: 999 }, scope);
    expect(
      (mainCall(run).docLimit as { toNumber: () => number }).toNumber(),
    ).toBe(80);

    run.mockClear();
    await service.getOverview(
      { docLimit: 0, from: ' 2026-01-01 ', to: ' 2026-12-31 ' },
      scope,
    );
    const params = mainCall(run);
    expect(
      (params.docLimit as { toNumber: () => number }).toNumber(),
    ).toBe(1);
    expect(params.from).toBe('2026-01-01T00:00:00.000Z');
    expect(params.to).toBe('2026-12-31T23:59:59.999Z');
  });

  it('keyword 补查命中实体的文档并按 docId 去重', async () => {
    const run = overviewRun({
      main: [
        record({
          docId: 'doc-1',
          docTitle: 'A',
          summary: null,
          tags: null,
          updatedAt: null,
          entities: [],
        }),
      ],
      extra: [
        record({
          docId: 'doc-1',
          docTitle: 'A',
          summary: null,
          tags: null,
          updatedAt: null,
          entities: [],
        }),
        record({
          docId: 'doc-2',
          docTitle: 'B',
          summary: null,
          tags: null,
          updatedAt: null,
          entities: [],
        }),
      ],
    });
    const { service } = createService();
    injectDriver(service, run);

    const result = await service.getOverview(
      { keyword: ' 李明 ', from: '2026-01-01', to: '2026-12-31' },
      scope,
    );

    expect(result.nodes.map((node) => node.id)).toEqual([
      'doc:doc-1',
      'doc:doc-2',
    ]);
    expect(result.edges).toEqual([]);
    const extraCall = run.mock.calls.find(([query]) =>
      (query as string).includes('WITH DISTINCT d'),
    );
    expect(extraCall).toBeDefined();
    expect(extraCall![1]).toMatchObject({
      kw: '李明',
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-12-31T23:59:59.999Z',
      unrestricted: false,
      accessUserId: 'user-1',
      accessTeamIds: ['team-1'],
    });
    // 没有实体，不查 RELATED_TO
    expect(
      run.mock.calls.some(([query]) =>
        (query as string).includes('a.name IN $names'),
      ),
    ).toBe(false);
  });

  it('共享实体只建一个节点、重复关系边去重且缺省 relation=关联', async () => {
    const run = overviewRun({
      main: [
        record({
          docId: 'doc-1',
          docTitle: 'A',
          summary: null,
          tags: '',
          updatedAt: null,
          entities: [
            { name: '李明', type: 'PERSON', description: '导师' },
            { name: '制度', type: 'POLICY', description: '' },
          ],
        }),
        record({
          docId: 'doc-2',
          docTitle: 'B',
          summary: null,
          tags: '',
          updatedAt: null,
          entities: [{ name: '李明', type: 'PERSON', description: '导师' }],
        }),
      ],
      related: [
        record({ source: '李明', target: '制度', relation: null, weight: 0.5 }),
        record({ source: '李明', target: '制度', relation: null, weight: 0.5 }),
      ],
    });
    const { service } = createService();
    injectDriver(service, run);

    const result = await service.getOverview({}, scope);

    expect(result.nodes.map((node) => node.id).sort()).toEqual(
      ['doc:doc-1', 'doc:doc-2', 'entity:李明', 'entity:制度'].sort(),
    );
    const relatedEdges = result.edges.filter(
      (edge) => edge.kind === 'related',
    );
    expect(relatedEdges).toEqual([
      {
        source: 'entity:李明',
        target: 'entity:制度',
        relation: '关联',
        kind: 'related',
      },
    ]);
    expect(result.edges.filter((edge) => edge.kind === 'mentions')).toHaveLength(
      3,
    );
    expect(result.stats).toMatchObject({
      nodeCount: 4,
      edgeCount: 4,
      tagCount: 0,
    });
  });

  it('空白 keyword / entityType / from / to 归一化为空值且不补查', async () => {
    const run = overviewRun({});
    const { service } = createService();
    injectDriver(service, run);

    const result = await service.getOverview(
      { keyword: '   ', entityType: '   ', from: '  ', to: '  ' },
      scope,
    );

    expect(result.nodes).toEqual([]);
    const params = mainCall(run);
    expect(params).toMatchObject({
      kw: '',
      entityType: null,
      from: null,
      to: null,
    });
    expect(
      run.mock.calls.some(([query]) =>
        (query as string).includes('WITH DISTINCT d'),
      ),
    ).toBe(false);
  });

  it('topEntities / recentNodes 由当前过滤结果推导，空值字段有安全缺省', async () => {
    const run = overviewRun({
      main: [
        record({
          docId: 'd1',
          docTitle: null,
          summary: null,
          tags: null,
          updatedAt: null,
          entities: [{ name: 'X', type: null, description: null }],
        }),
      ],
    });
    const { service } = createService();
    injectDriver(service, run);

    const result = await service.getOverview({}, scope);

    expect(result.topEntities).toEqual([
      { name: 'X', type: 'CONCEPT', degree: 1 },
    ]);
    expect(result.recentNodes).toEqual([
      { id: 'doc:d1', name: '', kind: 'document', updatedAt: null },
    ]);
  });

  it('中途查询失败返回空全景结构并关闭 session', async () => {
    const run = vi.fn((query: string) => {
      if (query.includes('AS documentCount')) {
        return Promise.resolve({
          records: [
            record({
              documentCount: 1,
              entityCount: 1,
              relatedCount: 0,
              mentionCount: 1,
            }),
          ],
        });
      }
      if (query.includes('AS docId')) {
        return Promise.resolve({
          records: [
            record({
              docId: 'doc-1',
              docTitle: 'A',
              summary: null,
              tags: '',
              updatedAt: null,
              entities: [{ name: '李明', type: 'PERSON', description: '' }],
            }),
          ],
        });
      }
      if (query.includes('a.name IN $names')) {
        return Promise.reject(new Error('related failed'));
      }
      return Promise.resolve({ records: [] });
    });
    const { service } = createService();
    const { session } = injectDriver(service, run);

    await expect(service.getOverview({}, scope)).resolves.toEqual(
      emptyOverview(),
    );
    expect(session.close).toHaveBeenCalledTimes(1);
  });
});
