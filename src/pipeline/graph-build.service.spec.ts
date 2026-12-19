import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { GraphBuildService } from './graph-build.service.js';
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
      documentCount: 2,
      entityCount: 2,
      tagCount: 2,
      mentionCount: 3,
      relatedCount: 1,
      entityTypes: [
        { type: 'POLICY', count: 2 },
        { type: 'PERSON', count: 1 },
      ],
    });
    expect(result.entityTypes).toEqual(['POLICY', 'PERSON']);
    expect(result.topEntities).toEqual([
      { name: '李明', type: 'PERSON', degree: 3 },
    ]);
    expect(result.recentNodes).toEqual([
      {
        id: 'doc:doc-1',
        name: '入职指南',
        kind: 'document',
        updatedAt: '2026-12-18T00:00:00.000Z',
      },
    ]);

    // 统计 / 类型 / top / recent / 主查询都带 ACL 参数
    for (const call of run.mock.calls.slice(0, 5)) {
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
    // 无 keyword 不补查
    expect(run).toHaveBeenCalledTimes(6);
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
    expect(params.from).toBe('2026-01-01');
    expect(params.to).toBe('2026-12-31');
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
      from: '2026-01-01',
      to: '2026-12-31',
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

  it('topEntities / recentNodes 空值字段有安全缺省', async () => {
    const run = overviewRun({
      top: [record({ name: 'X', type: null, degree: 1 })],
      recent: [record({ id: 'd1', name: null, updatedAt: null })],
    });
    const { service } = createService();
    injectDriver(service, run);

    const result = await service.getOverview({}, scope);

    expect(result.topEntities).toEqual([{ name: 'X', type: null, degree: 1 }]);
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
