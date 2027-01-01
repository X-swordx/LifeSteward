import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { SearchIndexService } from './search-index.service.js';
import type { DocumentAccessScope } from '../document/document-access.js';

function createService() {
  const config = {
    get: vi.fn((_key: string, fallback: string) => fallback),
  };
  const service = new SearchIndexService(config as unknown as ConfigService);
  const es = {
    search: vi.fn(),
    update: vi.fn(async () => undefined),
    indices: {
      putMapping: vi.fn(async () => undefined),
    },
  };
  // 绕过 onModuleInit，直接注入 ES client
  (service as unknown as { es: unknown }).es = es;
  return { service, es };
}

function makeScope(
  overrides: Partial<DocumentAccessScope> = {},
): DocumentAccessScope {
  return {
    unrestricted: false,
    userId: 'user-1',
    teamIds: [],
    ...overrides,
  };
}

describe('SearchIndexService.searchDocuments', () => {
  it('相关性放 must、可见性放 filter，并带高亮 / 分页 / 排除正文', async () => {
    const { service, es } = createService();
    es.search.mockResolvedValue({
      hits: {
        total: { value: 1 },
        hits: [
          {
            _id: 'doc-1',
            _score: 1.5,
            _source: {
              id: 'doc-1',
              title: '年假制度',
              teamId: 'team-1',
              isPublic: false,
            },
            highlight: { content: ['<em>年假</em>说明'] },
          },
        ],
      },
    });

    const result = await service.searchDocuments({
      keyword: '年假',
      page: 2,
      pageSize: 5,
      scope: makeScope({ teamIds: ['team-1'] }),
    });

    const arg = es.search.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.from).toBe(5);
    expect(arg.size).toBe(5);
    expect(arg._source).toEqual({ excludes: ['content'] });
    expect(arg.highlight).toEqual({
      fields: {
        title: { number_of_fragments: 0 },
        content: { fragment_size: 160, number_of_fragments: 3 },
        summary: { fragment_size: 120, number_of_fragments: 1 },
      },
    });

    const query = arg.query as {
      bool: {
        must: Array<Record<string, unknown>>;
        filter?: Array<Record<string, unknown>>;
      };
    };
    expect(query.bool.must[0]).toEqual({
      multi_match: {
        query: '年假',
        fields: ['title^3', 'summary^2', 'content'],
        operator: 'and',
      },
    });
    expect(query.bool.filter?.[0]).toEqual({
      bool: {
        should: [
          { term: { isPublic: true } },
          { term: { authorId: 'user-1' } },
          { terms: { teamId: ['team-1'] } },
        ],
        minimum_should_match: 1,
      },
    });

    expect(result).toMatchObject({ total: 1, page: 2, pageSize: 5 });
    expect(result.items[0]).toMatchObject({
      id: 'doc-1',
      title: '年假制度',
      score: 1.5,
      highlight: { content: ['<em>年假</em>说明'] },
    });
  });

  it('unrestricted 不加可见性 filter；pageSize 上限 50', async () => {
    const { service, es } = createService();
    es.search.mockResolvedValue({ hits: { total: 0, hits: [] } });

    await service.searchDocuments({
      keyword: '制度',
      pageSize: 999,
      scope: makeScope({ unrestricted: true }),
    });

    const arg = es.search.mock.calls[0]![0] as {
      size: number;
      query: { bool: { filter?: unknown } };
    };
    expect(arg.size).toBe(50);
    expect(arg.query.bool.filter).toBeUndefined();
  });

  it('不传 scope 也不加可见性 filter', async () => {
    const { service, es } = createService();
    es.search.mockResolvedValue({ hits: { total: 0, hits: [] } });

    await service.searchDocuments({ keyword: '制度' });

    const arg = es.search.mock.calls[0]![0] as {
      query: { bool: { filter?: unknown } };
    };
    expect(arg.query.bool.filter).toBeUndefined();
  });

  it('ES 不可用 → 返回空分页，不抛错', async () => {
    const { service } = createService();
    (service as unknown as { es: unknown }).es = null;

    await expect(
      service.searchDocuments({ keyword: '年假', scope: makeScope() }),
    ).resolves.toEqual({ items: [], total: 0, page: 1, pageSize: 10 });
  });

  it('ES 查询失败 → 返回空分页，不抛错', async () => {
    const { service, es } = createService();
    es.search.mockRejectedValue(new Error('es down'));

    await expect(
      service.searchDocuments({ keyword: '年假' }),
    ).resolves.toEqual({ items: [], total: 0, page: 1, pageSize: 10 });
  });
});

describe('SearchIndexService.updateVisibility', () => {
  it('只更新 isPublic / teamId / authorId 三个字段', async () => {
    const { service, es } = createService();

    await service.updateVisibility('doc-1', {
      isPublic: true,
      teamId: 'team-1',
      authorId: 'user-1',
    });

    expect(es.update).toHaveBeenCalledWith({
      index: 'kh_document',
      id: 'doc-1',
      doc: {
        isPublic: true,
        teamId: 'team-1',
        authorId: 'user-1',
      },
      refresh: true,
    });
  });

  it('文档不在索引（404）只 warn，不抛错', async () => {
    const { service, es } = createService();
    es.update.mockRejectedValueOnce(
      Object.assign(new Error('not found'), {
        meta: { statusCode: 404 },
      }),
    );

    await expect(
      service.updateVisibility('doc-1', {
        isPublic: true,
        teamId: null,
        authorId: 'user-1',
      }),
    ).resolves.toBeUndefined();
  });

  it('ES 不可用直接跳过', async () => {
    const { service, es } = createService();
    (service as unknown as { es: unknown }).es = null;

    await service.updateVisibility('doc-1', {
      isPublic: true,
      teamId: null,
      authorId: null,
    });
    expect(es.update).not.toHaveBeenCalled();
  });
});

describe('SearchIndexService.updateMetadata', () => {
  it('只更新标题 / 摘要 / 分类 / 标签 / 更新时间', async () => {
    const { service, es } = createService();

    await service.updateMetadata('doc-1', {
      title: '新标题',
      summary: '新摘要',
      categoryId: 'cat-1',
      tags: 'a,b',
      updatedAt: '2026-12-27T00:00:00.000Z',
    });

    expect(es.update).toHaveBeenCalledWith({
      index: 'kh_document',
      id: 'doc-1',
      doc: {
        title: '新标题',
        summary: '新摘要',
        categoryId: 'cat-1',
        tags: 'a,b',
        updatedAt: '2026-12-27T00:00:00.000Z',
      },
      refresh: true,
    });
  });

  it('未传 updatedAt 时不覆盖索引里的更新时间', async () => {
    const { service, es } = createService();

    await service.updateMetadata('doc-1', {
      title: '新标题',
      summary: null,
      categoryId: null,
      tags: null,
    });

    expect(es.update.mock.calls[0]![0]).not.toHaveProperty('doc.updatedAt');
  });

  it('文档不在索引（404）只 warn，不抛错；ES 不可用直接跳过', async () => {
    const { service, es } = createService();
    es.update.mockRejectedValueOnce(
      Object.assign(new Error('not found'), {
        meta: { statusCode: 404 },
      }),
    );

    await expect(
      service.updateMetadata('doc-1', {
        title: 't',
        summary: null,
        categoryId: null,
        tags: null,
      }),
    ).resolves.toBeUndefined();

    (service as unknown as { es: unknown }).es = null;
    await service.updateMetadata('doc-1', {
      title: 't',
      summary: null,
      categoryId: null,
      tags: null,
    });
    expect(es.update).toHaveBeenCalledTimes(1);
  });
});

describe('SearchIndexService.ensureVisibilityMapping', () => {
  it('putMapping 补 isPublic / teamId / authorId 三字段', async () => {
    const { service, es } = createService();

    await (
      service as unknown as { ensureVisibilityMapping: () => Promise<void> }
    ).ensureVisibilityMapping();

    expect(es.indices.putMapping).toHaveBeenCalledWith({
      index: 'kh_document',
      properties: {
        isPublic: { type: 'boolean' },
        teamId: { type: 'keyword' },
        authorId: { type: 'keyword' },
      },
    });
  });

  it('putMapping 失败只 warn，不抛错', async () => {
    const { service, es } = createService();
    es.indices.putMapping.mockRejectedValueOnce(new Error('es down'));

    await expect(
      (
        service as unknown as { ensureVisibilityMapping: () => Promise<void> }
      ).ensureVisibilityMapping(),
    ).resolves.toBeUndefined();
  });
});
