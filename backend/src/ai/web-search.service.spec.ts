import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSearchService } from './web-search.service.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue(body),
    text: vi.fn().mockResolvedValue('error-body'),
  } as unknown as Response;
}

describe('WebSearchService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('未配置 BOCHA_API_KEY 时返回提示且不请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new WebSearchService(createConfig());

    await expect(service.search('最新政策')).resolves.toEqual({
      query: '最新政策',
      items: [],
      error: '未配置 BOCHA_API_KEY，无法联网搜索',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('请求 URL / Header / body 正确，支持 BOCHA_BASE_URL 与 count clamp', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200, data: { webPages: { value: [] } } }));
    vi.stubGlobal('fetch', fetchMock);
    const service = new WebSearchService(
      createConfig({
        BOCHA_API_KEY: 'secret-key',
        BOCHA_BASE_URL: 'http://127.0.0.1:4012/',
      }),
    );

    await service.search('最新政策', 20);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4012/v1/web-search');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer secret-key');
    expect(headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(init.body as string) as {
      query: string;
      freshness: string;
      summary: boolean;
      count: number;
    };
    expect(body).toEqual({
      query: '最新政策',
      freshness: 'noLimit',
      summary: true,
      count: 10,
    });

    fetchMock.mockResolvedValueOnce(
      jsonResponse({ code: 200, data: { webPages: { value: [] } } }),
    );
    await service.search('下限', 0);
    const body2 = JSON.parse(
      (fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string,
    ) as { count: number };
    expect(body2.count).toBe(1);
  });

  it('默认使用官方 Bocha 域名与默认 count=5', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200, data: { webPages: { value: [] } } }));
    vi.stubGlobal('fetch', fetchMock);
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    await service.search('问题');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.bochaai.com/v1/web-search');
    const body = JSON.parse(init.body as string) as { count: number };
    expect(body.count).toBe(5);
  });

  it('成功解析 items，过滤缺 url/name，summary 优先于 snippet 并 trim', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          code: 200,
          data: {
            webPages: {
              value: [
                {
                  name: ' 测试网页 ',
                  url: 'https://example.com/a',
                  summary: '  摘要文本  ',
                  snippet: '旧摘要',
                  siteName: '示例站',
                },
                {
                  name: '用 snippet',
                  url: 'https://example.com/b',
                  snippet: '  片段  ',
                },
                { name: '缺 url' },
                { url: 'https://example.com/c' },
              ],
            },
          },
        }),
      ),
    );
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    await expect(service.search('问题')).resolves.toEqual({
      query: '问题',
      items: [
        {
          title: ' 测试网页 ',
          url: 'https://example.com/a',
          snippet: '摘要文本',
          siteName: '示例站',
        },
        {
          title: '用 snippet',
          url: 'https://example.com/b',
          snippet: '片段',
          siteName: undefined,
        },
      ],
    });
  });

  it('非 2xx 返回搜索失败并截断响应文本到 120 字', async () => {
    const longBody = 'x'.repeat(300);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: vi.fn().mockResolvedValue(longBody),
        json: vi.fn(),
      } as unknown as Response),
    );
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    const result = await service.search('问题');

    expect(result.items).toEqual([]);
    expect(result.error).toBe(`搜索失败（429）${'x'.repeat(120)}`);
  });

  it('业务 code 非 200 返回 msg；缺 data 返回默认异常', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ code: 500, msg: '配额不足' }))
        .mockResolvedValueOnce(jsonResponse({ code: 200 })),
    );
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    await expect(service.search('问题')).resolves.toEqual({
      query: '问题',
      items: [],
      error: '配额不足',
    });
    await expect(service.search('问题')).resolves.toEqual({
      query: '问题',
      items: [],
      error: '搜索接口返回异常',
    });
  });

  it('fetch reject 返回 error 不抛异常', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    await expect(service.search('问题')).resolves.toEqual({
      query: '问题',
      items: [],
      error: 'timeout',
    });
  });

  it('响应 JSON 解析失败返回格式错误', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockRejectedValue(new Error('bad json')),
      } as unknown as Response),
    );
    const service = new WebSearchService(
      createConfig({ BOCHA_API_KEY: 'key' }),
    );

    await expect(service.search('问题')).resolves.toEqual({
      query: '问题',
      items: [],
      error: '搜索接口返回格式错误',
    });
  });
});
