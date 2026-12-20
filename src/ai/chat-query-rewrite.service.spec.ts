import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatQueryRewriteService } from './chat-query-rewrite.service.js';
import type { WorkingMessage } from './chat-memory.util.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function completion(content: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue({
      choices: [{ message: { content } }],
    }),
    text: vi.fn().mockResolvedValue('error-body'),
  } as unknown as Response;
}

const history: WorkingMessage[] = [
  { role: 'user', content: '出差预估费用超过五千谁还要加签？' },
  { role: 'assistant', content: '需要总监加签 [1]。' },
];

describe('ChatQueryRewriteService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('无历史：返回原问题且不调 LLM', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatQueryRewriteService(
      createConfig({ OPENAI_API_KEY: 'key' }),
    );

    await expect(service.rewrite('那这个找谁？', [])).resolves.toEqual({
      query: '那这个找谁？',
      needRetrieve: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('无 LLM Key：返回原问题且不调 LLM', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatQueryRewriteService(createConfig());

    await expect(
      service.rewrite('那这个找谁？', history),
    ).resolves.toEqual({ query: '那这个找谁？', needRetrieve: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('有历史成功：请求体正确，返回改写 query 与 needRetrieve', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      completion(
        JSON.stringify({
          standalone_query: '出差五千找谁加签',
          need_retrieve: true,
        }),
      ),
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatQueryRewriteService(
      createConfig({
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://llm.example/v1/',
        MODEL_NAME: 'qwen-test',
        AI_QUERY_REWRITE_TIMEOUT_MS: '5000',
      }),
    );

    await expect(
      service.rewrite('那这个找谁？', history),
    ).resolves.toEqual({ query: '出差五千找谁加签', needRetrieve: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example/v1/chat/completions');
    const body = JSON.parse(init.body as string) as {
      model: string;
      temperature: number;
      response_format: { type: string };
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('qwen-test');
    expect(body.temperature).toBe(0);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('检索改写器');
    expect(body.messages[1].content).toContain(
      '用户：出差预估费用超过五千谁还要加签？',
    );
    expect(body.messages[1].content).toContain('助手：需要总监加签 [1]。');
    expect(body.messages[1].content).toContain('当前问题：那这个找谁？');
  });

  it('need_retrieve=false 时原样返回', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        completion(
          JSON.stringify({
            standalone_query: '好的谢谢',
            need_retrieve: false,
          }),
        ),
      ),
    );
    const service = new ChatQueryRewriteService(
      createConfig({ OPENAI_API_KEY: 'key' }),
    );

    await expect(service.rewrite('好的谢谢', history)).resolves.toEqual({
      query: '好的谢谢',
      needRetrieve: false,
    });
  });

  it('standalone_query 空白或代码围栏可处理', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        completion(
          '```json\n{"standalone_query":"  ","need_retrieve":false}\n```',
        ),
      ),
    );
    const service = new ChatQueryRewriteService(
      createConfig({ OPENAI_API_KEY: 'key' }),
    );

    await expect(service.rewrite('原问题', history)).resolves.toEqual({
      query: '原问题',
      needRetrieve: false,
    });
  });

  it('非 2xx / 网络异常 / 非 JSON / 字段类型错误都回退原问题', async () => {
    const service = new ChatQueryRewriteService(
      createConfig({ OPENAI_API_KEY: 'key' }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(completion('err', false, 500)),
    );
    await expect(service.rewrite('原问题', history)).resolves.toEqual({
      query: '原问题',
      needRetrieve: true,
    });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    await expect(service.rewrite('原问题', history)).resolves.toEqual({
      query: '原问题',
      needRetrieve: true,
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion('not-json')));
    await expect(service.rewrite('原问题', history)).resolves.toEqual({
      query: '原问题',
      needRetrieve: true,
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          completion(
            JSON.stringify({ standalone_query: 'q', need_retrieve: 'yes' }),
          ),
        ),
    );
    await expect(service.rewrite('原问题', history)).resolves.toEqual({
      query: '原问题',
      needRetrieve: true,
    });
  });
});
