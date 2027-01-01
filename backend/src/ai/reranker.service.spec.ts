import { createHash } from 'node:crypto';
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

  describe('VikingDB', () => {
    const settings = {
      RAG_RERANK_PROVIDER: 'vikingdb',
      VIKING_API_KEY: 'viking-test-key',
      RAG_RERANK_MODEL: 'qwen3-rerank',
      RERANK_BASE_URL: 'https://other-provider.invalid',
    };

    it('缺少 VikingDB 凭据时跳过请求', async () => {
      const request = vi.fn();
      vi.stubGlobal('fetch', request);
      const service = new RerankerService(
        createConfig({
          ...settings,
          VIKING_API_KEY: ' ',
          OPENAI_API_KEY: 'other',
          LLM_API_KEY: 'other',
          DASHSCOPE_API_KEY: 'other',
          RERANK_API_KEY: 'other',
        }),
      );
      expect(service.isEnabled()).toBe(false);
      await expect(
        service.rerank('问题', [candidate('a')], 1),
      ).resolves.toBeNull();
      expect(request).not.toHaveBeenCalled();
    });

    it.each([
      { VIKING_ACCESS_KEY_ID: 'dummy-access' },
      { VIKING_SECRET_ACCESS_KEY: 'dummy-secret' },
      { VIKING_SESSION_TOKEN: 'dummy-session' },
    ])('签名凭据不完整时跳过重排，避免误用已存的 API Key', async (partial) => {
      const request = vi.fn();
      vi.stubGlobal('fetch', request);
      const service = new RerankerService(
        createConfig({ ...settings, ...partial }),
      );
      expect(service.isEnabled()).toBe(false);
      await expect(
        service.rerank('问题', [candidate('a')], 1),
      ).resolves.toBeNull();
      expect(request).not.toHaveBeenCalled();
    });

    it.each(['', 'dummy-session'])(
      '优先使用火山签名，绑定实际发送的中文正文和临时令牌 %s',
      async (token) => {
        const request = vi
          .fn()
          .mockResolvedValue(
            jsonResponse({ code: 0, data: { scores: [0.9] } }),
          );
        vi.stubGlobal('fetch', request);
        const service = new RerankerService(
          createConfig({
            ...settings,
            VIKING_ACCESS_KEY_ID: 'dummy-access',
            VIKING_SECRET_ACCESS_KEY: 'dummy-secret',
            VIKING_SESSION_TOKEN: token,
          }),
        );
        const hits = await service.rerank(
          '年假',
          [candidate('a', '年假申请')],
          1,
        );
        expect(hits?.[0].score).toBe(0.9);
        const [url, init] = request.mock.calls[0] as [string, RequestInit];
        const headers = init.headers as Record<string, string>;
        expect(headers.Host).toBe(new URL(url).host);
        expect(headers['X-Date']).toMatch(/^\d{8}T\d{6}Z$/);
        expect(headers['X-Content-Sha256']).toBe(
          createHash('sha256')
            .update(init.body as string)
            .digest('hex'),
        );
        expect(headers['X-Security-Token']).toBe(token || undefined);
        expect(headers.Authorization).toMatch(
          /^HMAC-SHA256 Credential=dummy-access\/\d{8}\/cn-north-1\/air\/request, SignedHeaders=host;x-content-sha256;x-date(;x-security-token)?, Signature=[0-9a-f]{64}$/,
        );
        expect(headers.Authorization.includes('x-security-token')).toBe(
          Boolean(token),
        );
        expect(JSON.stringify(init)).not.toContain('dummy-secret');
        expect(JSON.stringify(init)).not.toContain('viking-test-key');
      },
    );

    it('单独发送标题，按输入位置映射分数，降序后截取 topN', async () => {
      const request = vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ code: 0, data: { scores: [0.12, 0.84, 0.93] } }),
        );
      vi.stubGlobal('fetch', request);
      const service = new RerankerService(createConfig(settings));
      const hits = [candidate('a'), candidate('b'), candidate('c')];
      hits[0].heading = '假期';
      const result = await service.rerank('年假', hits, 2);
      const [url, init] = request.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(
        'https://api-knowledgebase.mlp.cn-beijing.volces.com/api/knowledge/service/rerank',
      );
      expect(init.headers).toMatchObject({
        Authorization: 'Bearer viking-test-key',
        'Content-Type': 'application/json',
      });
      expect(init.redirect).toBe('error');
      expect(JSON.parse(init.body as string)).toEqual({
        rerank_model: 'base-multilingual-rerank',
        datas: [
          { query: '年假', title: '员工手册', content: '假期\ncontent-a' },
          { query: '年假', title: '员工手册', content: 'content-b' },
          { query: '年假', title: '员工手册', content: 'content-c' },
        ],
      });
      expect(result).toEqual([
        { ...hits[2], score: 0.93 },
        { ...hits[1], score: 0.84 },
      ]);
      expect(hits[2].score).toBe(0.5);
    });

    it('超过 200 条时分批打分，跨批次全局排序', async () => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ code: 0, data: { scores: Array(200).fill(0.5) } }),
        )
        .mockResolvedValueOnce(
          jsonResponse({ code: 0, data: { scores: [0.9] } }),
        );
      vi.stubGlobal('fetch', request);
      const service = new RerankerService(
        createConfig({
          ...settings,
          VIKING_RERANK_MODEL: 'doubao-seed-rerank',
        }),
      );
      const hits = Array.from({ length: 201 }, (_, i) => candidate(String(i)));
      const result = await service.rerank('问题', hits, 1);
      expect(result).toEqual([{ ...hits[200], score: 0.9 }]);
      const bodies = request.mock.calls.map(([, init]) =>
        JSON.parse(init.body),
      );
      expect(bodies.map((body) => body.datas.length)).toEqual([200, 1]);
      expect(bodies[1].rerank_model).toBe('doubao-seed-rerank');
    });

    it.each([
      { code: 1000001, data: { scores: [0.3, 0.8] } },
      { code: 0, data: { scores: [0.7] } },
      { code: 0, data: { scores: [0.7, null] } },
      { code: 0, data: { scores: ['0.1', 0.9] } },
      { code: 0, data: {} },
    ])('错误或不完整的响应回退到 RRF：%j', async (body) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(body)));
      const service = new RerankerService(createConfig(settings));
      await expect(
        service.rerank('问题', [candidate('a'), candidate('b')], 2),
      ).resolves.toBeNull();
    });

    it('后续批次失败时丢弃已打分的部分结果', async () => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ code: 0, data: { scores: Array(200).fill(0.5) } }),
        )
        .mockResolvedValueOnce(jsonResponse({}, false, 429));
      vi.stubGlobal('fetch', request);
      const service = new RerankerService(createConfig(settings));
      const hits = Array.from({ length: 201 }, (_, i) => candidate(String(i)));
      await expect(service.rerank('问题', hits, 3)).resolves.toBeNull();
    });
  });
});
