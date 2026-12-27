import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RerankerService } from './reranker.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

function createConfig(values: Record<string, string>): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function candidate(chunkId: string, content = `content-${chunkId}`): ChunkHit {
  return {
    chunkId,
    documentId: `doc-${chunkId}`,
    documentTitle: '员工手册',
    content,
    heading: null,
    score: 0.5,
  };
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

describe('RerankerService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('无 Key 时 isEnabled=false，rerank 返回 null', async () => {
    const service = new RerankerService(createConfig({}));
    expect(service.isEnabled()).toBe(false);
    await expect(
      service.rerank('问题', [candidate('a')], 5),
    ).resolves.toBeNull();
  });

  it('RAG_RERANK_ENABLED=false 时有 Key 也不启用', async () => {
    const service = new RerankerService(
      createConfig({
        RAG_RERANK_ENABLED: 'false',
        RERANK_API_KEY: 'key',
      }),
    );
    expect(service.isEnabled()).toBe(false);
    await expect(
      service.rerank('问题', [candidate('a')], 5),
    ).resolves.toBeNull();
  });

  it('请求 URL/Header/body 正确，文档截断到 2000 字', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        output: { results: [{ index: 0, relevance_score: 0.9 }] },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = new RerankerService(
      createConfig({
        RERANK_API_KEY: 'secret',
        RERANK_BASE_URL: 'https://stub.example/',
        RAG_RERANK_MODEL: 'qwen3-rerank',
      }),
    );

    await service.rerank('问题', [candidate('a', 'x'.repeat(3000))], 3);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://stub.example/api/v1/services/rerank/text-rerank/text-rerank',
    );
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret',
    );
    const body = JSON.parse(init.body as string) as {
      model: string;
      input: { query: string; documents: string[] };
      parameters: { top_n: number };
    };
    expect(body.model).toBe('qwen3-rerank');
    expect(body.input.query).toBe('问题');
    expect(body.input.documents).toHaveLength(1);
    expect(body.input.documents[0].length).toBeLessThanOrEqual(2003);
    expect(body.input.documents[0].endsWith('...')).toBe(true);
    expect(body.parameters.top_n).toBe(1);
  });

  it('成功时按 index 回填原候选、score 替换为 relevance_score、过滤越界并降序', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          output: {
            results: [
              { index: 1, relevance_score: 0.95 },
              { index: 0, relevance_score: 0.2 },
              { index: 99, relevance_score: 0.99 },
            ],
          },
        }),
      ),
    );
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );
    const candidates = [candidate('a'), candidate('b')];

    const result = await service.rerank('问题', candidates, 5);

    expect(result?.map((hit) => hit.chunkId)).toEqual(['b', 'a']);
    expect(result?.[0].score).toBe(0.95);
    expect(result?.[1].score).toBe(0.2);
    expect(result?.[0].documentId).toBe('doc-b');
  });

  it('兼容顶层 results 返回体并正常回填重排', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          results: [
            { index: 0, relevance_score: 0.55 },
            { index: 1, relevance_score: 0.95 },
          ],
        }),
      ),
    );
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );

    const result = await service.rerank(
      '问题',
      [candidate('a'), candidate('b')],
      5,
    );

    expect(result?.map((hit) => hit.chunkId)).toEqual(['b', 'a']);
    expect(result?.[0].score).toBe(0.95);
  });

  it('非 2xx 返回 null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ message: 'bad' }, false, 400)),
    );
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );

    await expect(
      service.rerank('问题', [candidate('a')], 5),
    ).resolves.toBeNull();
  });

  it('results 为空返回 null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ output: { results: [] } })),
    );
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );

    await expect(
      service.rerank('问题', [candidate('a')], 5),
    ).resolves.toBeNull();
  });

  it('fetch reject 返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );

    await expect(
      service.rerank('问题', [candidate('a')], 5),
    ).resolves.toBeNull();
  });

  it('candidates 为空直接返回 [] 且不请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new RerankerService(
      createConfig({ RERANK_API_KEY: 'key' }),
    );

    await expect(service.rerank('问题', [], 5)).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
