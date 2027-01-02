import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatLongMemoryService } from './chat-long-memory.service.js';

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
    text: vi.fn().mockResolvedValue(JSON.stringify(body)),
  } as unknown as Response;
}

const fullConfig = {
  MEM0_API_KEY: 'mem0-key',
  MEM0_HOST: 'https://mem0.example/',
  MEM0_TOP_K: '4',
  OPENAI_API_KEY: 'llm-key',
  OPENAI_BASE_URL: 'https://llm.example/v1',
  MODEL_NAME: 'llm-model',
  AI_CHAT_TIMEOUT_MS: '12345',
};

describe('ChatLongMemoryService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('未配置 MEM0_API_KEY：enabled=false，search 空，rememberTurn/clearSession 不请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(createConfig());

    expect(service.enabled).toBe(false);
    await expect(service.search('u-1', 's-1', 'q')).resolves.toEqual({
      user: [],
      session: [],
    });
    await expect(
      service.rememberTurn('u-1', 's-1', 'q', 'a'),
    ).resolves.toBeUndefined();
    await expect(service.clearSession('u-1', 's-1')).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('search 并发查用户层与会话层并解析 {results} 与数组两种响应', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as {
        query: string;
        filters: Record<string, unknown>;
        top_k: number;
      };
      expect(body.query).toBe('差旅标准');
      expect(body.top_k).toBe(4);
      if (url.endsWith('/v3/memories/search/')) {
        if (
          (body.filters as { user_id?: string }).user_id === 'u-1' &&
          !body.filters.AND
        ) {
          return jsonResponse({
            results: [
              { memory: '用户常驻成都' },
              { memory: '' },
              { other: '忽略' },
            ],
          });
        }
        return jsonResponse({
          results: [{ memory: '本轮只看住宿上限' }],
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(createConfig(fullConfig));

    await expect(service.search('u-1', 's-1', '差旅标准')).resolves.toEqual({
      user: ['用户常驻成都'],
      session: ['本轮只看住宿上限'],
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [userCall, sessionCall] = fetchMock.mock.calls as Array<
      [string, RequestInit]
    >;
    expect(userCall[0]).toBe('https://mem0.example/v3/memories/search/');
    expect(userCall[1].method).toBe('POST');
    expect((userCall[1].headers as Record<string, string>).authorization).toBe(
      'Token mem0-key',
    );
    expect(
      JSON.parse(userCall[1].body as string).filters,
    ).toEqual({ user_id: 'u-1' });
    expect(sessionCall[0]).toBe('https://mem0.example/v3/memories/search/');
    expect(JSON.parse(sessionCall[1].body as string).filters).toEqual({
      AND: [{ user_id: 'u-1' }, { run_id: 's-1' }],
    });
  });

  it('search 无 sessionId 只查用户层；数组响应也支持', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse([{ memory: '偏好' }, { nope: 1 }]));
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(
      createConfig({ ...fullConfig, MEM0_TOP_K: '0' }),
    );

    await expect(service.search('u-1', undefined, 'q')).resolves.toEqual({
      user: ['偏好'],
      session: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string).top_k).toBe(
      5,
    );
  });

  it('search 异常返回空结果', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    const service = new ChatLongMemoryService(createConfig(fullConfig));

    await expect(service.search('u-1', 's-1', 'q')).resolves.toEqual({
      user: [],
      session: [],
    });
  });

  it('buildSystemMessage 按层拼接并带 footer；无记忆返回 null', () => {
    const service = new ChatLongMemoryService(createConfig(fullConfig));
    expect(service.buildSystemMessage({ user: [], session: [] })).toBeNull();
    const message = service.buildSystemMessage({
      user: ['常驻成都', '负责后端'],
      session: ['只看住宿上限'],
    });
    expect(message).toBe(
      [
        '【用户长期记忆】',
        '- 常驻成都',
        '- 负责后端',
        '',
        '【当前会话记忆】',
        '- 只看住宿上限',
        '',
        '以上仅作背景，涉及用户保存的资料时以本轮检索资料为准，不要用记忆替代原文。',
      ].join('\n'),
    );
    expect(
      service.buildSystemMessage({ user: ['常驻成都'], session: [] }),
    ).toContain('【用户长期记忆】');
    expect(
      service.buildSystemMessage({ user: ['常驻成都'], session: [] }),
    ).not.toContain('【当前会话记忆】');
  });

  it('rememberTurn 分类后分别写用户层与会话层，且只发送用户问题', async () => {
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      if (url === 'https://llm.example/v1/chat/completions') {
        const body = JSON.parse(init.body as string) as {
          messages: Array<{ content: string }>;
        };
        expect(body.messages[1].content).toContain('用户：我是成都研发中心后端');
        expect(body.messages[1].content).toContain('助手（仅供判断，不要当作用户事实）：好的');
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  write_user: true,
                  write_session: false,
                  reason: '用户介绍身份',
                }),
              },
            },
          ],
        });
      }
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(createConfig(fullConfig));

    await service.rememberTurn(
      'u-1',
      's-1',
      '我是成都研发中心后端',
      '好的',
    );

    const addCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/v3/memories/add/'),
    );
    expect(addCalls).toHaveLength(1);
    const [url, init] = addCalls[0] as [string, RequestInit];
    expect(url).toBe('https://mem0.example/v3/memories/add/');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe(
      'Token mem0-key',
    );
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.messages).toEqual([
      { role: 'user', content: '我是成都研发中心后端' },
    ]);
    expect(body.user_id).toBe('u-1');
    expect(body.run_id).toBeUndefined();
    expect(body.infer).toBe(true);
    expect(String(body.custom_instructions)).toContain('抽取记忆');
  });

  it('rememberTurn 同时写两层时 include run_id；都 false 不写', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === 'https://llm.example/v1/chat/completions') {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  write_user: false,
                  write_session: true,
                  reason: '会话背景',
                }),
              },
            },
          ],
        });
      }
      return jsonResponse({ ok: true });
    });
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(createConfig(fullConfig));

    await service.rememberTurn('u-1', 's-1', '这次只看住宿上限', '好');

    const addCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/v3/memories/add/'),
    );
    expect(addCalls).toHaveLength(1);
    expect(JSON.parse(addCalls[0][1].body as string).run_id).toBe('s-1');

    fetchMock.mockClear();
    fetchMock.mockImplementation(async (url: string) => {
      if (url === 'https://llm.example/v1/chat/completions') {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  write_user: false,
                  write_session: false,
                  reason: '普通问答',
                }),
              },
            },
          ],
        });
      }
      return jsonResponse({ ok: true });
    });
    await service.rememberTurn('u-1', 's-1', '普通问答', '回答');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rememberTurn 缺 LLM key / 分类失败 / 写入失败都不抛出', async () => {
    const noLlm = new ChatLongMemoryService(
      createConfig({ MEM0_API_KEY: 'mem0-key' }),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      noLlm.rememberTurn('u-1', 's-1', 'q', 'a'),
    ).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    const service = new ChatLongMemoryService(createConfig(fullConfig));
    await expect(
      service.rememberTurn('u-1', 's-1', 'q', 'a'),
    ).resolves.toBeUndefined();

    const fetchMock2 = vi.fn(async (url: string) => {
      if (url === 'https://llm.example/v1/chat/completions') {
        return jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  write_user: true,
                  write_session: false,
                  reason: 'r',
                }),
              },
            },
          ],
        });
      }
      return jsonResponse('err', false, 500);
    });
    vi.stubGlobal('fetch', fetchMock2);
    await expect(
      service.rememberTurn('u-1', 's-1', 'q', 'a'),
    ).resolves.toBeUndefined();
  });

  it('clearSession 发送带编码参数的 DELETE，异常吞掉', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatLongMemoryService(createConfig(fullConfig));

    await service.clearSession('u 1', 's/1');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://mem0.example/v1/memories/?user_id=u+1&run_id=s%2F1',
    );
    expect(init.method).toBe('DELETE');
    expect(init.body).toBeUndefined();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(
      service.clearSession('u-1', 's-1'),
    ).resolves.toBeUndefined();
  });
});
