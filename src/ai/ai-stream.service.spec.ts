import {
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiStreamService } from './ai-stream.service.js';
import type { ChatSessionService } from './chat-session.service.js';
import type { ChatShortMemoryService } from './chat-short-memory.service.js';
import type { ChatLongMemoryService } from './chat-long-memory.service.js';
import type { ChatQueryRewriteService } from './chat-query-rewrite.service.js';
import type { WorkingMessage } from './chat-memory.util.js';
import type { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type { WebSearchService } from './web-search.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChatStreamDto } from './dto/chat-stream.dto.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function hit(chunkId: string): ChunkHit {
  return {
    chunkId,
    documentId: `doc-${chunkId}`,
    documentTitle: `文档-${chunkId}`,
    content: `正文-${chunkId}`,
    heading: null,
    score: 0.8,
  };
}

function user(): AuthUser {
  return {
    userId: 'u-1',
    username: 'user',
    roles: [],
    permissions: ['search'],
    teamIds: [],
  };
}

function createDeps(opts?: {
  config?: Record<string, string>;
  hits?: ChunkHit[];
}) {
  const values = opts?.config ?? {
    OPENAI_API_KEY: 'key',
    OPENAI_BASE_URL: 'https://llm.example/v1',
    MODEL_NAME: 'stub-model',
  };
  const retrieval = {
    retrieve: vi.fn().mockResolvedValue(opts?.hits ?? [hit('a'), hit('b')]),
  };
  const sessions = {
    touchTitle: vi.fn().mockResolvedValue({ id: 's-old' }),
    create: vi.fn().mockResolvedValue({ id: 's-new' }),
    appendTurn: vi.fn().mockResolvedValue({ id: 's-new' }),
    listRecentMessages: vi.fn().mockResolvedValue([]),
  };
  const webSearch = {
    search: vi.fn().mockResolvedValue({
      query: '最新政策',
      items: [
        {
          title: '网页',
          url: 'https://example.com/a',
          snippet: '摘要',
        },
      ],
    }),
  };
  const shortMemory = {
    windowSize: 20,
    tryLoad: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue(undefined),
    appendTurn: vi.fn().mockResolvedValue(undefined),
  };
  const longMemory = {
    search: vi.fn().mockResolvedValue({ user: [], session: [] }),
    buildSystemMessage: vi.fn().mockReturnValue(null),
    rememberTurn: vi.fn().mockResolvedValue(undefined),
  };
  const queryRewrite = {
    rewrite: vi.fn(async (question: string) => ({
      query: question,
      needRetrieve: true,
    })),
  };
  const service = new AiStreamService(
    createConfig(values),
    retrieval as unknown as HybridRetrievalService,
    sessions as unknown as ChatSessionService,
    webSearch as unknown as WebSearchService,
    shortMemory as unknown as ChatShortMemoryService,
    longMemory as unknown as ChatLongMemoryService,
    queryRewrite as unknown as ChatQueryRewriteService,
  );
  return {
    service,
    retrieval,
    sessions,
    webSearch,
    shortMemory,
    longMemory,
    queryRewrite,
  };
}

function createRes() {
  const chunks: string[] = [];
  const headers: Record<string, string> = {};
  const state = { statusCode: 0, writableEnded: false };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    flushHeaders: vi.fn(),
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
    end() {
      state.writableEnded = true;
    },
    get writableEnded() {
      return state.writableEnded;
    },
  };
  return {
    res: res as unknown as Response,
    chunks,
    headers,
    state,
  };
}

function sseEvents(chunks: string[]) {
  const raw = chunks.join('');
  const events: Array<Record<string, unknown> | '[DONE]'> = [];
  for (const block of raw.split('\n\n')) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    expect(trimmed.startsWith('data: ')).toBe(true);
    const payload = trimmed.slice(6);
    events.push(
      payload === '[DONE]'
        ? '[DONE]'
        : (JSON.parse(payload) as Record<string, unknown>),
    );
  }
  return {
    raw,
    events,
    types: events.map((event) =>
      event === '[DONE]' ? '[DONE]' : String(event.type),
    ),
  };
}

function chunk(delta: unknown): string {
  return `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
}

function upstreamResponse(parts: string[]): Response {
  const encoder = new TextEncoder();
  return {
    ok: true,
    status: 200,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    }),
    text: vi.fn().mockResolvedValue(''),
  } as unknown as Response;
}

function textStream(...deltas: unknown[]): Response {
  return upstreamResponse([...deltas.map((d) => chunk(d)), 'data: [DONE]\n\n']);
}

function dto(
  messages: ChatStreamDto['messages'],
  extra: Partial<ChatStreamDto> = {},
): ChatStreamDto {
  return { messages, ...extra };
}

describe('AiStreamService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('空白问题输出提示，不建会话 / 不检索 / 不调 LLM（且先于 Key 检查）', async () => {
    const { service, retrieval, sessions } = createDeps({ config: {} });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks, headers, state } = createRes();

    await service.streamChat(dto([]), user(), res);

    const { types, events } = sseEvents(chunks);
    expect(types).toEqual([
      'start',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    expect(events[2]).toEqual({
      type: 'text-delta',
      id: 'empty',
      delta: '请输入问题。',
    });
    expect(state.statusCode).toBe(200);
    expect(headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
    expect(sessions.touchTitle).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('只有 assistant / 非 text parts 的 user 也按空白问题处理', async () => {
    const { service, sessions } = createDeps();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([
        { role: 'assistant', parts: [{ type: 'text', text: '历史回答' }] },
        { role: 'user', parts: [{ type: 'image', text: '不是文本' }] },
      ]),
      user(),
      res,
    );

    const { types } = sseEvents(chunks);
    expect(types).toContain('text-delta');
    expect(sessions.create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('取最后一条 user 消息并拼接 text parts，忽略前文与其它类型', async () => {
    const { service, retrieval, sessions } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(textStream({ content: '回答 [1]。' })),
    );
    const { res } = createRes();

    await service.streamChat(
      dto([
        { role: 'user', parts: [{ type: 'text', text: '旧问题' }] },
        { role: 'assistant', parts: [{ type: 'text', text: '旧回答' }] },
        {
          role: 'user',
          parts: [
            { type: 'text', text: ' 新' },
            { type: 'image' },
            { type: 'text', text: '问题  ' },
          ],
        },
      ]),
      user(),
      res,
    );

    expect(retrieval.retrieve).toHaveBeenCalledWith('新问题', 5, user());
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '新问题',
      '回答 [1]。',
      [expect.objectContaining({ index: 1, documentId: 'doc-a' })],
    );
  });

  it('非空问题且没配 LLM Key：抛 503，不建会话、不检索、不写 SSE', async () => {
    const { service, retrieval, sessions } = createDeps({ config: {} });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks, state } = createRes();

    await expect(
      service.streamChat(
        dto([{ role: 'user', parts: [{ type: 'text', text: '年假' }] }]),
        user(),
        res,
      ),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(chunks).toEqual([]);
    expect(state.statusCode).toBe(0);
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
    expect(sessions.touchTitle).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('新会话：标题来自问题（空白折叠、>30 截断）并发送检索来源事件', async () => {
    const { service, sessions, retrieval } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(textStream({ content: '回答 [1]。' })),
    );
    const { res, chunks } = createRes();
    const question = `  ${'字'.repeat(31)}  `;

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: question }] }], {
        topK: 3,
      }),
      user(),
      res,
    );

    expect(sessions.create).toHaveBeenCalledWith('u-1', {
      title: `${'字'.repeat(30)}…`,
    });
    expect(retrieval.retrieve).toHaveBeenCalledWith(
      '字'.repeat(31),
      3,
      user(),
    );
    const { events, types } = sseEvents(chunks);
    expect(events[1]).toEqual({
      type: 'data-session',
      data: { sessionId: 's-new' },
    });
    expect(events[2]).toEqual({
      type: 'data-status',
      data: { stage: 'retrieve', text: '正在检索知识库…' },
    });
    expect(types).toContain('data-retrieve');
    expect(types).toContain('data-sources');
    expect(types.filter((t) => t === 'source-document')).toHaveLength(2);
    const retrieveEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-retrieve',
    ) as { data: { query: string; items: unknown[] } };
    expect(retrieveEvent.data.query).toBe('字'.repeat(31));
    expect(retrieveEvent.data.items[0]).toEqual({
      index: 1,
      documentId: 'doc-a',
      documentTitle: '文档-a',
      heading: null,
    });
  });

  it('已有 sessionId 调用 touchTitle；404 原样抛出且不写 SSE 头', async () => {
    const { service, sessions } = createDeps();
    sessions.touchTitle.mockRejectedValue(new NotFoundException('会话不存在'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks, headers, state } = createRes();

    await expect(
      service.streamChat(
        dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }], {
          sessionId: 's-other',
        }),
        user(),
        res,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(sessions.touchTitle).toHaveBeenCalledWith('u-1', 's-other', '问题');
    expect(sessions.create).not.toHaveBeenCalled();
    expect(chunks).toEqual([]);
    expect(headers).toEqual({});
    expect(state.statusCode).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('正常流：思考 / 正文分片、事件顺序、上游 body 与引用落库正确', async () => {
    const { service, sessions } = createDeps();
    const raw = [
      chunk({ reasoning_content: '先看' }),
      chunk({ reasoning_content: '资料' }),
      chunk({ content: '根据资料，' }),
      chunk({ content: '答案 [2]。' }),
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        upstreamResponse([raw.slice(0, 11), raw.slice(11, 37), raw.slice(37)]),
      ),
    );
    const { res, chunks, headers, state } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '年假几天' }] }]),
      user(),
      res,
    );

    const { types, events } = sseEvents(chunks);
    expect(types).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-retrieve',
      'data-sources',
      'source-document',
      'source-document',
      'reasoning-start',
      'reasoning-delta',
      'reasoning-delta',
      'reasoning-end',
      'text-start',
      'text-delta',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    expect(headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(headers['cache-control']).toBe('no-cache, no-transform');
    expect(headers['x-accel-buffering']).toBe('no');
    expect(state.statusCode).toBe(200);

    const reasoningDeltas = events
      .filter((e) => e !== '[DONE]' && e.type === 'reasoning-delta')
      .map((e) => (e as { delta: string }).delta);
    expect(reasoningDeltas).toEqual(['先看', '资料']);
    const textDeltas = events
      .filter((e) => e !== '[DONE]' && e.type === 'text-delta')
      .map((e) => (e as { delta: string }).delta);
    expect(textDeltas).toEqual(['根据资料，', '答案 [2]。']);

    const fetchMock = vi.mocked(fetch);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example/v1/chat/completions');
    const body = JSON.parse(init.body as string) as {
      model: string;
      stream: boolean;
      enable_thinking?: boolean;
      tool_choice: string;
      tools: Array<{ function: { name: string } }>;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('stub-model');
    expect(body.stream).toBe(true);
    expect(body.enable_thinking).toBe(true);
    expect(body.tool_choice).toBe('auto');
    expect(body.tools[0].function.name).toBe('web_search');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[1].content).toContain('[2] 文档-b');
    expect(body.messages[1].content).toContain('用户问题：年假几天');

    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '年假几天',
      '根据资料，答案 [2]。',
      [expect.objectContaining({ index: 2, documentId: 'doc-b' })],
    );
  });

  it('回答无引用或只引用越界编号时落库 sources 为空数组', async () => {
    const { service, sessions } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(textStream({ content: '没有标注来源。' }))
        .mockResolvedValueOnce(textStream({ content: '越界 [9]。' })),
    );

    const first = createRes();
    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题一' }] }]),
      user(),
      first.res,
    );
    const second = createRes();
    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题二' }] }]),
      user(),
      second.res,
    );

    expect(sessions.appendTurn).toHaveBeenNthCalledWith(
      1,
      'u-1',
      's-new',
      '问题一',
      '没有标注来源。',
      [],
    );
    expect(sessions.appendTurn).toHaveBeenNthCalledWith(
      2,
      'u-1',
      's-new',
      '问题二',
      '越界 [9]。',
      [],
    );
  });

  it('检索抛错时降级为空结果，prompt 提示无召回并继续回答', async () => {
    const { service, retrieval, sessions } = createDeps();
    retrieval.retrieve.mockRejectedValue(new Error('es down'));
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '联网回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '年假' }] }]),
      user(),
      res,
    );

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ content: string }> };
    expect(body.messages[1].content).toBe(
      '知识库没有召回到相关内容。\n\n用户问题：年假',
    );
    const { events, types } = sseEvents(chunks);
    const sourcesEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-sources',
    ) as { data: unknown[] };
    expect(sourcesEvent.data).toEqual([]);
    expect(types.filter((t) => t === 'source-document')).toHaveLength(0);
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '年假',
      '联网回答 [1]。',
      [],
    );
  });

  it('上游非 2xx：发 error + finish + [DONE]，不落库', async () => {
    const { service, sessions } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: vi.fn().mockResolvedValue('upstream error'),
      } as unknown as Response),
    );
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    const { types, events } = sseEvents(chunks);
    expect(types.slice(-3)).toEqual(['error', 'finish', '[DONE]']);
    const errorEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'error',
    ) as { errorText: string };
    expect(errorEvent.errorText).toContain('status=500');
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('fetch 异常：发 error 事件并结束流，不落库', async () => {
    const { service, sessions } = createDeps();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network')));
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    const { events, types } = sseEvents(chunks);
    expect(types.slice(-3)).toEqual(['error', 'finish', '[DONE]']);
    const errorEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'error',
    ) as { errorText: string };
    expect(errorEvent.errorText).toBe('LLM 服务暂不可用，请稍后重试');
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('工具循环：分片 tool_calls 累积、执行 web_search、回填 tool 消息并落库', async () => {
    const { service, sessions, webSearch } = createDeps();
    const toolRes = upstreamResponse([
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            function: { name: 'web_', arguments: '{"query":"最' },
          },
        ],
      }),
      chunk({
        tool_calls: [
          {
            index: 0,
            function: { name: 'search', arguments: '新政策","count":2}' },
          },
        ],
      }),
      'data: [DONE]\n\n',
    ]);
    const finalRes = textStream({ content: '联网结果：网页 [1]。' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolRes)
      .mockResolvedValueOnce(finalRes);
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '联网查最新政策' }] }]),
      user(),
      res,
    );

    expect(webSearch.search).toHaveBeenCalledWith('最新政策', 2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const { types, events } = sseEvents(chunks);
    expect(types.slice(-9)).toEqual([
      'tool-input-start',
      'tool-input-delta',
      'tool-input-available',
      'tool-output-available',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    const inputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-input-available',
    ) as { toolName: string; input: unknown };
    expect(inputEvent.toolName).toBe('web_search');
    expect(inputEvent.input).toEqual({ query: '最新政策', count: 2 });
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: { items: Array<{ title: string }> } };
    expect(outputEvent.output.items[0].title).toBe('网页');

    const secondBody = JSON.parse(
      (fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string,
    ) as {
      messages: Array<{
        role: string;
        content?: string | null;
        tool_calls?: Array<{
          id: string;
          function: { name: string; arguments: string };
        }>;
        tool_call_id?: string;
      }>;
    };
    expect(secondBody.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(secondBody.messages[2].tool_calls?.[0].id).toBe('call_1');
    expect(secondBody.messages[2].tool_calls?.[0].function.name).toBe(
      'web_search',
    );
    expect(secondBody.messages[3].tool_call_id).toBe('call_1');
    const toolPayload = JSON.parse(
      secondBody.messages[3].content as string,
    ) as { items: Array<{ title: string }> };
    expect(toolPayload.items[0].title).toBe('网页');

    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '联网查最新政策',
      '联网结果：网页 [1]。',
      [expect.objectContaining({ index: 1 })],
    );
  });

  it('工具循环最多调用 4 次模型，超出后直接结束', async () => {
    const { service, sessions, webSearch } = createDeps();
    const toolStream = () =>
      upstreamResponse([
        chunk({
          tool_calls: [
            {
              index: 0,
              id: 'call_loop',
              function: { name: 'web_search', arguments: '{"query":"循环"}' },
            },
          ],
        }),
        'data: [DONE]\n\n',
      ]);
    const fetchMock = vi.fn(() => Promise.resolve(toolStream()));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '一直循环' }] }]),
      user(),
      res,
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(webSearch.search).toHaveBeenCalledTimes(4);
    const { types } = sseEvents(chunks);
    expect(types.slice(-2)).toEqual(['finish', '[DONE]']);
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '一直循环',
      '未能生成回答。',
      [],
    );
  });

  it('工具参数非法 JSON、未知工具、web_search 抛错都降级为 error 输出', async () => {
    const { service, sessions, webSearch } = createDeps();
    const toolRes = (id: string, name: string, args: string) =>
      upstreamResponse([
        chunk({
          tool_calls: [
            { index: 0, id, function: { name, arguments: args } },
          ],
        }),
        'data: [DONE]\n\n',
      ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolRes('call_bad', 'web_search', 'not-json'))
      .mockResolvedValueOnce(textStream({ content: '第一次 [1]' }))
      .mockResolvedValueOnce(toolRes('call_unknown', 'other_tool', '{}'))
      .mockResolvedValueOnce(textStream({ content: '第二次 [1]' }))
      .mockResolvedValueOnce(
        toolRes('call_throw', 'web_search', '{"query":"会失败"}'),
      )
      .mockResolvedValueOnce(textStream({ content: '第三次 [1]' }));
    vi.stubGlobal('fetch', fetchMock);
    webSearch.search.mockRejectedValueOnce(new Error('bocha down'));

    const outputs: unknown[] = [];
    for (const question of ['非法参数', '未知工具', '搜索抛错']) {
      const { res, chunks } = createRes();
      await service.streamChat(
        dto([{ role: 'user', parts: [{ type: 'text', text: question }] }]),
        user(),
        res,
      );
      const { events } = sseEvents(chunks);
      const outputEvent = events.find(
        (e) => e !== '[DONE]' && e.type === 'tool-output-available',
      ) as { output: unknown };
      outputs.push(outputEvent.output);
    }

    expect(outputs[0]).toEqual({
      query: '',
      items: [],
      error: '工具参数不是合法 JSON',
    });
    expect(outputs[1]).toEqual({ error: '未知工具：other_tool' });
    expect(outputs[2]).toEqual({
      query: '会失败',
      items: [],
      error: 'bocha down',
    });
    expect(webSearch.search).toHaveBeenCalledTimes(1);
    expect(sessions.appendTurn).toHaveBeenCalledTimes(3);
  });

  it('LLM_ENABLE_THINKING=false 时请求体不带 enable_thinking', async () => {
    const { service } = createDeps({
      config: {
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://llm.example/v1',
        LLM_ENABLE_THINKING: 'false',
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as Record<string, unknown>;
    expect('enable_thinking' in body).toBe(false);
  });

  it('落库抛错时仍正常发送 finish / [DONE]', async () => {
    const { service, sessions } = createDeps();
    sessions.appendTurn.mockRejectedValue(new Error('db down'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(textStream({ content: '回答 [1]。' })),
    );
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    const { types } = sseEvents(chunks);
    expect(types).not.toContain('error');
    expect(types.slice(-2)).toEqual(['finish', '[DONE]']);
  });

  it('有历史：先发 rewrite 状态再发 retrieve 状态，改写 query 用于检索与 data-retrieve', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '出差五千谁加签' },
      { role: 'assistant', content: '总监 [1]' },
    ];
    const { service, retrieval, sessions, shortMemory, longMemory, queryRewrite } =
      createDeps();
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.rewrite.mockResolvedValue({
      query: '出差五千找谁加签',
      needRetrieve: true,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '找总监 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();
    const currentUser = user();

    await service.streamChat(
      dto(
        [{ role: 'user', parts: [{ type: 'text', text: '那这个找谁？' }] }],
        { sessionId: 's-old', topK: 3 },
      ),
      currentUser,
      res,
    );

    expect(shortMemory.tryLoad).toHaveBeenCalledWith('u-1', 's-old');
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(queryRewrite.rewrite).toHaveBeenCalledWith('那这个找谁？', history);
    expect(retrieval.retrieve).toHaveBeenCalledWith(
      '出差五千找谁加签',
      3,
      currentUser,
    );
    expect(longMemory.search).toHaveBeenCalledWith(
      'u-1',
      's-old',
      '出差五千找谁加签',
    );

    const { types, events } = sseEvents(chunks);
    expect(types.slice(0, 6)).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-status',
      'data-retrieve',
      'data-sources',
    ]);
    const statuses = events
      .filter((e) => e !== '[DONE]' && e.type === 'data-status')
      .map((e) => (e as { data: { stage: string } }).data.stage);
    expect(statuses).toEqual(['rewrite', 'retrieve']);
    const retrieveEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-retrieve',
    ) as { data: { query: string } };
    expect(retrieveEvent.data.query).toBe('出差五千找谁加签');

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(body.messages[1].content).toBe('出差五千谁加签');
    expect(body.messages[2].content).toBe('总监 [1]');
    expect(body.messages[3].content).toContain('用户问题：那这个找谁？');

    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-old',
      history,
      '那这个找谁？',
      '找总监 [1]。',
    );
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      's-old',
      '那这个找谁？',
      '找总监 [1]。',
    );
  });

  it('Redis miss：从数据库回填短记忆并带入上下文', async () => {
    const { service, sessions, shortMemory } = createDeps();
    sessions.listRecentMessages.mockResolvedValue([
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '新回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(
      dto(
        [{ role: 'user', parts: [{ type: 'text', text: '新问题' }] }],
        { sessionId: 's-old' },
      ),
      user(),
      res,
    );

    expect(sessions.listRecentMessages).toHaveBeenCalledWith('u-1', 's-old', 20);
    expect(shortMemory.save).toHaveBeenCalledWith('u-1', 's-old', [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ]);
    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-old',
      [
        { role: 'user', content: '旧问题' },
        { role: 'assistant', content: '旧回答' },
      ],
      '新问题',
      '新回答 [1]。',
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
  });

  it('改写 needRetrieve=false：无 retrieve 状态、不检索、prompt 无无召回提示', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前的回答' },
    ];
    const { service, retrieval, shortMemory, queryRewrite } = createDeps();
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.rewrite.mockResolvedValue({
      query: '好的谢谢',
      needRetrieve: false,
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '不客气。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto(
        [{ role: 'user', parts: [{ type: 'text', text: '好的谢谢' }] }],
        { sessionId: 's-old' },
      ),
      user(),
      res,
    );

    expect(retrieval.retrieve).not.toHaveBeenCalled();
    const { types, events } = sseEvents(chunks);
    expect(types).toContain('data-status');
    expect(
      events
        .filter((e) => e !== '[DONE]' && e.type === 'data-status')
        .map((e) => (e as { data: { stage: string } }).data.stage),
    ).toEqual(['rewrite']);
    const retrieveEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-retrieve',
    ) as { data: { query: string; items: unknown[] } };
    expect(retrieveEvent.data).toEqual({ query: '好的谢谢', items: [] });
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.at(-1)?.content).toBe('用户问题：好的谢谢');
    expect(body.messages.at(-1)?.content).not.toContain('没有召回');
  });

  it('长期记忆命中：LLM messages 顺序为 system → 记忆块 → 历史 → user', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '我是成都研发后端' },
    ];
    const { service, shortMemory, longMemory } = createDeps();
    shortMemory.tryLoad.mockResolvedValue(history);
    longMemory.search.mockResolvedValue({
      user: ['用户是成都研发后端'],
      session: ['本轮看差旅'],
    });
    longMemory.buildSystemMessage.mockReturnValue('记忆块');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(textStream({ content: '回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(
      dto(
        [{ role: 'user', parts: [{ type: 'text', text: '问题' }] }],
        { sessionId: 's-old' },
      ),
      user(),
      res,
    );

    expect(longMemory.buildSystemMessage).toHaveBeenCalledWith({
      user: ['用户是成都研发后端'],
      session: ['本轮看差旅'],
    });
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'system',
      'user',
      'user',
    ]);
    expect(body.messages[1].content).toBe('记忆块');
    expect(body.messages[2].content).toBe('我是成都研发后端');
  });

  it('落库失败：短记忆不写、rememberTurn 仍触发、SSE 正常结束', async () => {
    const { service, sessions, shortMemory, longMemory } = createDeps();
    sessions.appendTurn.mockRejectedValue(new Error('db down'));
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(textStream({ content: '回答 [1]。' })),
    );
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '问题',
      '回答 [1]。',
    );
    const { types } = sseEvents(chunks);
    expect(types.slice(-2)).toEqual(['finish', '[DONE]']);
  });

  it('上游失败：不写短记忆与长期记忆', async () => {
    const { service, shortMemory, longMemory } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: vi.fn().mockResolvedValue('upstream error'),
      } as unknown as Response),
    );
    const { res } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }]),
      user(),
      res,
    );

    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(longMemory.rememberTurn).not.toHaveBeenCalled();
  });
});
