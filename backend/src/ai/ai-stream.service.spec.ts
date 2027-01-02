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
import type {
  ChatQueryRewriteService,
  ChatRoutePlan,
  HitGrade,
} from './chat-query-rewrite.service.js';
import type { WorkingMessage } from './chat-memory.util.js';
import type { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { accessFromUser } from '../document/document-access.js';
import type { ChatStreamDto } from './dto/chat-stream.dto.js';
import type {
  GraphBuildService,
  GraphChatHit,
} from '../pipeline/graph-build.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

function createConfig(values: Record<string, string> = {}): ConfigService {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function hit(chunkId: string, content = `正文-${chunkId}`): ChunkHit {
  return {
    chunkId,
    documentId: `doc-${chunkId}`,
    documentTitle: `文档-${chunkId}`,
    content,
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

function kbPlan(question: string): ChatRoutePlan {
  return {
    intent: 'kb',
    label: '知识库',
    query: question,
    graphQueries: [],
    allowRetrieve: true,
    allowGraph: true,
    allowWeb: false,
  };
}

function webPlan(question: string): ChatRoutePlan {
  return {
    intent: 'web',
    label: '联网搜索',
    query: question,
    graphQueries: [],
    allowRetrieve: false,
    allowGraph: false,
    allowWeb: true,
  };
}

function emptyGraphHit(query = ''): GraphChatHit {
  return { query, entities: [], relations: [], documents: [] };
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
  const graph = {
    retrieveForChat: vi.fn().mockResolvedValue(emptyGraphHit()),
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
    classify: vi.fn(async (question: string) => kbPlan(question)),
    gradeHits: vi.fn(async (_question: string, rows: ChunkHit[]) =>
      rows.length
        ? { ok: true, reason: 'relevant', text: '资料切题' }
        : { ok: false, reason: 'empty', text: '未检索到资料' },
    ),
    rewriteAfterRetrieve: vi.fn(
      async (question: string, previousQuery: string) => {
        const next = question.replace(/\s+/g, ' ').trim();
        const prev = previousQuery.replace(/\s+/g, ' ').trim();
        return next === prev ? '' : next;
      },
    ),
    rewrite: vi.fn(),
  };
  const service = new AiStreamService(
    createConfig(values),
    retrieval as unknown as HybridRetrievalService,
    sessions as unknown as ChatSessionService,
    shortMemory as unknown as ChatShortMemoryService,
    longMemory as unknown as ChatLongMemoryService,
    queryRewrite as unknown as ChatQueryRewriteService,
    graph as unknown as GraphBuildService,
  );
  return {
    service,
    retrieval,
    sessions,
    webSearch,
    shortMemory,
    longMemory,
    queryRewrite,
    graph,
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

function toolStream(
  ...calls: Array<{ id: string; name: string; arguments: string }>
): Response {
  return upstreamResponse([
    chunk({
      tool_calls: calls.map((call, index) => ({
        index,
        id: call.id,
        function: { name: call.name, arguments: call.arguments },
      })),
    }),
    'data: [DONE]\n\n',
  ]);
}

function dto(
  messages: ChatStreamDto['messages'],
  extra: Partial<ChatStreamDto> = {},
): ChatStreamDto {
  return { messages, ...extra };
}

function ask(text: string): ChatStreamDto {
  return dto([{ role: 'user', parts: [{ type: 'text', text }] }]);
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, index = 0) {
  return JSON.parse(
    (fetchMock.mock.calls[index] as [string, RequestInit])[1]
      .body as string,
  ) as {
    model?: string;
    stream?: boolean;
    enable_thinking?: boolean;
    tool_choice?: string;
    parallel_tool_calls?: boolean;
    tools?: Array<{ function: { name: string } }>;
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
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(textStream({ content: '回答。' })),
      );
    vi.stubGlobal('fetch', fetchMock);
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

    expect(retrieval.retrieve).toHaveBeenCalledWith(
      '新问题',
      5,
      expect.any(Object),
    );
    const body = requestBody(fetchMock);
    expect(body.messages.at(-1)?.content).toBe('新问题');
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '新问题',
      '回答。',
      [],
    );
  });

  it('非空问题且没配 LLM Key：抛 503，不建会话、不检索、不写 SSE', async () => {
    const { service, retrieval, sessions } = createDeps({ config: {} });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks, state } = createRes();

    await expect(
      service.streamChat(ask('年假'), user(), res),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(chunks).toEqual([]);
    expect(state.statusCode).toBe(0);
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
    expect(sessions.touchTitle).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('新会话：标题来自问题（空白折叠、>30 截断），开头发意图事件', async () => {
    const { service, sessions } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(textStream({ content: '回答。' })),
    );
    const { res, chunks } = createRes();
    const question = `  ${'字'.repeat(31)}  `;

    await service.streamChat(ask(question), user(), res);

    expect(sessions.create).toHaveBeenCalledWith('u-1', {
      title: `${'字'.repeat(30)}…`,
    });
    const { events, types } = sseEvents(chunks);
    expect(types.slice(0, 4)).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
    ]);
    expect(events[1]).toEqual({
      type: 'data-session',
      data: { sessionId: 's-new' },
    });
    expect(events[2]).toEqual({
      type: 'data-status',
      data: { stage: 'intent', text: '正在识别意图…' },
    });
    expect(events[3]).toEqual({
      type: 'data-intent',
      data: {
        intent: 'kb',
        label: '知识库',
        query: '字'.repeat(31),
        graphQueries: [],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      },
    });
    expect(types).not.toContain('data-retrieve');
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

  it('正常流：模型未先调工具时自动补检索，再流式输出思考 / 正文', async () => {
    const { service, retrieval, sessions } = createDeps();
    const raw = [
      chunk({ reasoning_content: '先看' }),
      chunk({ reasoning_content: '资料' }),
      chunk({ content: '根据资料，' }),
      chunk({ content: '答案。' }),
      'data: [DONE]\n\n',
    ].join('');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(textStream({ content: '未检索的回答。' }))
      .mockResolvedValue(
        upstreamResponse([raw.slice(0, 11), raw.slice(11, 37), raw.slice(37)]),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks, headers, state } = createRes();

    await service.streamChat(ask('年假几天'), user(), res);

    const { types, events } = sseEvents(chunks);
    expect(types).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
      'data-eval',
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
    expect(retrieval.retrieve).toHaveBeenCalledTimes(1);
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
    expect(textDeltas).toEqual(['根据资料，', '答案。']);

    const body = requestBody(fetchMock);
    expect(body.model).toBe('stub-model');
    expect(body.stream).toBe(true);
    expect(body.enable_thinking).toBe(true);
    expect(body.tool_choice).toBe('auto');
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('Agentic RAG');
    expect(body.messages[0].content).toContain('本轮意图：知识库');
    expect(body.messages[0].content).toContain(
      '知识库建议检索词「年假几天」',
    );
    expect(body.messages[0].content).toContain(
      '图谱建议检索词「从问题抽出的短实体名」',
    );
    expect(body.messages[0].content).toContain(
      '并行调用 retrieve_knowledge 和 retrieve_graph',
    );
    expect(body.messages[1].content).toBe('年假几天');
    const secondBody = requestBody(fetchMock, 1);
    expect(secondBody.messages.at(-1)?.content).toContain(
      '系统已自动检索个人文档库',
    );
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '年假几天',
      '根据资料，答案。',
      [],
    );
  });

  it('回答无引用或只引用越界编号时落库 sources 为空数组', async () => {
    const { service, sessions } = createDeps();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(textStream({ content: '预检索回答一。' }))
        .mockResolvedValueOnce(textStream({ content: '没有标注来源。' }))
        .mockResolvedValueOnce(textStream({ content: '预检索回答二。' }))
        .mockResolvedValueOnce(textStream({ content: '越界 [9]。' })),
    );

    const first = createRes();
    await service.streamChat(ask('问题一'), user(), first.res);
    const second = createRes();
    await service.streamChat(ask('问题二'), user(), second.res);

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

    await service.streamChat(ask('问题'), user(), res);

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

    await service.streamChat(ask('问题'), user(), res);

    const { events, types } = sseEvents(chunks);
    expect(types.slice(-3)).toEqual(['error', 'finish', '[DONE]']);
    const errorEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'error',
    ) as { errorText: string };
    expect(errorEvent.errorText).toBe('LLM 服务暂不可用，请稍后重试');
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('kb 工具循环：retrieve_knowledge → data-eval / data-sources / source-document → 引用落库', async () => {
    const { service, retrieval, sessions, queryRewrite } = createDeps();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"年假天数","topK":3}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '年假 5 天 [2]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('年假几天'), user(), res);

    expect(retrieval.retrieve).toHaveBeenCalledWith('年假天数', 3, user());
    expect(queryRewrite.gradeHits).toHaveBeenCalledWith('年假几天', [
      hit('a'),
      hit('b'),
    ]);
    const { types, events } = sseEvents(chunks);
    expect(types).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-available',
      'data-eval',
      'data-sources',
      'source-document',
      'source-document',
      'tool-output-available',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    const evalEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-eval',
    ) as { data: Record<string, unknown> };
    expect(evalEvent.data).toEqual({
      ok: true,
      reason: 'ok',
      text: '资料切题',
      retried: false,
      query: '年假天数',
    });
    const sourcesEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-sources',
    ) as { data: Array<Record<string, unknown>> };
    expect(sourcesEvent.data).toHaveLength(2);
    expect(sourcesEvent.data[0]).toMatchObject({
      index: 1,
      documentId: 'doc-a',
      documentTitle: '文档-a',
      heading: null,
      excerpt: '正文-a',
    });
    const sourceDocs = events.filter(
      (e) => e !== '[DONE]' && e.type === 'source-document',
    ) as Array<Record<string, unknown>>;
    expect(sourceDocs[0]).toMatchObject({
      sourceId: 'doc-a',
      mediaType: 'text/markdown',
      title: '[1] 文档-a',
    });
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: Record<string, unknown> };
    expect(outputEvent.output).toMatchObject({
      query: '年假天数',
      items: [
        {
          index: 1,
          documentId: 'doc-a',
          documentTitle: '文档-a',
          heading: null,
          excerpt: '正文-a',
        },
        {
          index: 2,
          documentId: 'doc-b',
          documentTitle: '文档-b',
          heading: null,
          excerpt: '正文-b',
        },
      ],
      context: '[1] 文档-a\n正文-a\n\n[2] 文档-b\n正文-b',
      eval: {
        ok: true,
        reason: 'ok',
        text: '资料切题',
        retried: false,
        query: '年假天数',
      },
    });

    const secondBody = requestBody(fetchMock, 1);
    expect(secondBody.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(secondBody.messages[2].tool_calls?.[0].function.name).toBe(
      'retrieve_knowledge',
    );
    expect(secondBody.messages[3].tool_call_id).toBe('call_r1');
    const toolPayload = JSON.parse(
      secondBody.messages[3].content as string,
    ) as { query: string; context: string };
    expect(toolPayload.query).toBe('年假天数');
    expect(toolPayload.context).toContain('[1] 文档-a');

    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '年假几天',
      '年假 5 天 [2]。',
      [expect.objectContaining({ index: 2, documentId: 'doc-b' })],
    );
  });

  it('同一文档多个命中块共用一个引用编号，引用文档只保留一张卡片', async () => {
    const { service, retrieval } = createDeps();
    retrieval.retrieve.mockResolvedValueOnce([
      { ...hit('a1', '动作一'), documentId: 'doc-a', documentTitle: '文档-a' },
      { ...hit('a2', '动作二'), documentId: 'doc-a', documentTitle: '文档-a' },
      { ...hit('b1', '其他内容'), documentId: 'doc-b', documentTitle: '文档-b' },
    ]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"减肥动作"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '可练动作一、二 [1]，另见 [2]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('减肥动作推荐'), user(), res);

    const { events } = sseEvents(chunks);
    const sourcesEvents = events.filter(
      (e) => e !== '[DONE]' && e.type === 'data-sources',
    ) as Array<{ data: Array<{ index: number; documentId: string }> }>;
    expect(sourcesEvents).toHaveLength(1);
    expect(sourcesEvents[0].data.map((s) => s.index)).toEqual([1, 2]);
    expect(sourcesEvents[0].data.map((s) => s.documentId)).toEqual([
      'doc-a',
      'doc-b',
    ]);
    const sourceDocs = events.filter(
      (e) => e !== '[DONE]' && e.type === 'source-document',
    ) as Array<Record<string, unknown>>;
    expect(sourceDocs.map((e) => e.title)).toEqual([
      '[1] 文档-a',
      '[2] 文档-b',
    ]);
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: { items: Array<{ index: number }>; context: string } };
    expect(outputEvent.output.items.map((item) => item.index)).toEqual([1, 2]);
    expect(outputEvent.output.context).toContain('[1] 文档-a\n动作一');
    expect(outputEvent.output.context).toContain('[1] 文档-a\n动作二');
    expect(outputEvent.output.context).toContain('[2] 文档-b\n其他内容');
  });

  it('两轮检索：首轮不切题 → rewrite_query → 再查切题（retried_ok）', async () => {
    const { service, retrieval, sessions, queryRewrite } = createDeps();
    const firstHit = hit('a');
    const retryHit = hit('b', '加班餐补正文');
    retrieval.retrieve
      .mockResolvedValueOnce([firstHit])
      .mockResolvedValueOnce([retryHit]);
    const grades: HitGrade[] = [
      { ok: false, reason: 'irrelevant', text: '资料不切题' },
      { ok: true, reason: 'relevant', text: '资料切题' },
    ];
    queryRewrite.gradeHits.mockImplementation(
      async () => grades.shift() as HitGrade,
    );
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('加班餐费补贴申请');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"加班餐补"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_w1',
          name: 'rewrite_query',
          arguments: '{"focus":"报销流程"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_r2',
          name: 'retrieve_knowledge',
          arguments: '{"query":"加班餐费补贴申请"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '按餐费发票报销 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('加班餐补怎么报'), user(), res);

    expect(retrieval.retrieve).toHaveBeenNthCalledWith(
      1,
      '加班餐补',
      5,
      user(),
    );
    expect(retrieval.retrieve).toHaveBeenNthCalledWith(
      2,
      '加班餐费补贴申请',
      5,
      user(),
    );
    expect(queryRewrite.rewriteAfterRetrieve).toHaveBeenCalledWith(
      '加班餐补怎么报',
      '加班餐补',
      { ok: false, reason: 'irrelevant', text: '资料不切题' },
      [firstHit],
    );

    const { types, events } = sseEvents(chunks);
    const evalEvents = events.filter(
      (e) => e !== '[DONE]' && e.type === 'data-eval',
    ) as Array<{ data: Record<string, unknown> }>;
    expect(evalEvents.map((e) => e.data)).toEqual([
      {
        ok: false,
        reason: 'irrelevant',
        text: '资料不切题',
        retried: false,
        query: '加班餐补',
      },
      {
        ok: true,
        reason: 'retried_ok',
        text: '已改写再查，资料切题',
        retried: true,
        query: '加班餐补',
        retryQuery: '加班餐费补贴申请',
      },
    ]);
    const sourcesEvents = events.filter(
      (e) => e !== '[DONE]' && e.type === 'data-sources',
    ) as Array<{ data: unknown[] }>;
    expect(sourcesEvents.map((e) => e.data)).toEqual([[], [expect.objectContaining({ index: 1, documentId: 'doc-b' })]]);
    expect(types.filter((t) => t === 'source-document')).toHaveLength(1);
    const statuses = events
      .filter((e) => e !== '[DONE]' && e.type === 'data-status')
      .map((e) => (e as { data: { stage: string } }).data.stage);
    expect(statuses).toEqual(['intent', 'rewrite']);
    const rewriteOutput = events.find(
      (e) =>
        e !== '[DONE]' &&
        e.type === 'tool-output-available' &&
        (e as { toolCallId: string }).toolCallId === 'call_w1',
    ) as { output: Record<string, unknown> };
    expect(rewriteOutput.output).toEqual({
      query: '加班餐费补贴申请',
      previousQuery: '加班餐补',
      reason: '资料不切题',
      focus: '报销流程',
    });
    expect(types.filter((t) => t === 'tool-output-available')).toHaveLength(3);

    const thirdBody = requestBody(fetchMock, 2);
    expect(
      thirdBody.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id),
    ).toEqual(['call_r1', 'call_w1']);
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '加班餐补怎么报',
      '按餐费发票报销 [1]。',
      [expect.objectContaining({ index: 1, documentId: 'doc-b' })],
    );
  });

  it('本轮最多检索两次：第 3 次 retrieve_knowledge 直接返回上限错误', async () => {
    const { service, retrieval, queryRewrite } = createDeps();
    queryRewrite.gradeHits.mockResolvedValue({
      ok: false,
      reason: 'empty',
      text: '未检索到资料',
    });
    retrieval.retrieve.mockResolvedValue([]);
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('换词');
    const retrieveCall = (id: string, query: string) =>
      toolStream({
        id,
        name: 'retrieve_knowledge',
        arguments: JSON.stringify({ query }),
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(retrieveCall('call_1', '第一次'))
      .mockResolvedValueOnce(retrieveCall('call_2', '第二次'))
      .mockResolvedValueOnce(retrieveCall('call_3', '第三次'))
      .mockResolvedValueOnce(textStream({ content: '没有相关资料。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('问题'), user(), res);

    expect(retrieval.retrieve).toHaveBeenCalledTimes(2);
    const { events } = sseEvents(chunks);
    const outputs = events
      .filter((e) => e !== '[DONE]' && e.type === 'tool-output-available')
      .map((e) => (e as { output: Record<string, unknown> }).output);
    expect(outputs[0]).toMatchObject({ query: '第一次', insufficient: true });
    expect(outputs[1]).toMatchObject({ query: '第二次', insufficient: true });
    expect(outputs[2]).toEqual({
      query: '第三次',
      items: [],
      insufficient: true,
      error: '本轮知识库最多检索两次，没有切题资料时回复系统没有相关数据',
    });
  });

  it('两次都切题时 data-sources 累计、编号续接，source-document 只推新增', async () => {
    const { service, retrieval } = createDeps();
    retrieval.retrieve
      .mockResolvedValueOnce([hit('a'), hit('b')])
      .mockResolvedValueOnce([hit('c')]);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"第一次"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_2',
          name: 'retrieve_knowledge',
          arguments: '{"query":"第二次"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '见 [1][3]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('问题'), user(), res);

    const { events } = sseEvents(chunks);
    const sourcesEvents = events.filter(
      (e) => e !== '[DONE]' && e.type === 'data-sources',
    ) as Array<{ data: Array<{ index: number; documentId: string }> }>;
    expect(sourcesEvents).toHaveLength(2);
    expect(sourcesEvents[0].data.map((s) => s.index)).toEqual([1, 2]);
    expect(sourcesEvents[1].data.map((s) => s.index)).toEqual([1, 2, 3]);
    expect(sourcesEvents[1].data.map((s) => s.documentId)).toEqual([
      'doc-a',
      'doc-b',
      'doc-c',
    ]);
    const sourceDocs = events.filter(
      (e) => e !== '[DONE]' && e.type === 'source-document',
    ) as Array<{ title: string }>;
    expect(sourceDocs.map((e) => e.title)).toEqual([
      '[1] 文档-a',
      '[2] 文档-b',
      '[3] 文档-c',
    ]);
  });

  it('rewrite_query：未检索 / 已切题 / 改不出新词时返回 error', async () => {
    const { service, queryRewrite } = createDeps();
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'w0',
          name: 'rewrite_query',
          arguments: '{}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"年假"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'w1',
          name: 'rewrite_query',
          arguments: '{}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '年假 5 天 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('年假'), user(), res);

    expect(queryRewrite.rewriteAfterRetrieve).not.toHaveBeenCalled();
    const { events } = sseEvents(chunks);
    const outputs = events
      .filter((e) => e !== '[DONE]' && e.type === 'tool-output-available')
      .map((e) => ({
        id: (e as { toolCallId: string }).toolCallId,
        output: (e as { output: unknown }).output,
      }));
    expect(outputs).toEqual([
      { id: 'w0', output: { error: '请先调用 retrieve_knowledge' } },
      expect.objectContaining({ id: 'r1' }),
      {
        id: 'w1',
        output: { error: '当前资料已切题，无需改写', query: '年假' },
      },
    ]);
    const statuses = events
      .filter((e) => e !== '[DONE]' && e.type === 'data-status')
      .map((e) => (e as { data: { stage: string } }).data.stage);
    expect(statuses).toEqual(['intent']);
  });

  it('不切题但改写不出新检索词：rewrite_query 返回 error，且发过 rewrite 状态', async () => {
    const { service, queryRewrite, retrieval } = createDeps();
    retrieval.retrieve.mockResolvedValue([]);
    queryRewrite.gradeHits.mockResolvedValue({
      ok: false,
      reason: 'empty',
      text: '未检索到资料',
    });
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"年假"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'w1',
          name: 'rewrite_query',
          arguments: '{}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '不知道。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('年假'), user(), res);

    const { events } = sseEvents(chunks);
    const rewriteOutput = events.find(
      (e) =>
        e !== '[DONE]' &&
        e.type === 'tool-output-available' &&
        (e as { toolCallId: string }).toolCallId === 'w1',
    ) as { output: unknown };
    expect(rewriteOutput.output).toEqual({
      error: '无法改写出与上次不同的检索词',
      previousQuery: '年假',
      reason: '未检索到资料',
    });
    const statuses = events
      .filter((e) => e !== '[DONE]' && e.type === 'data-status')
      .map((e) => (e as { data: { stage: string } }).data.stage);
    expect(statuses).toEqual(['intent', 'rewrite']);
  });

  it('检索抛错：data-eval error、不写 data-sources，工具输出带 error 继续回答', async () => {
    const { service, retrieval, sessions } = createDeps();
    retrieval.retrieve.mockRejectedValue(new Error('es down'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"年假"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '检索暂时不可用。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('年假'), user(), res);

    const { events, types } = sseEvents(chunks);
    const evalEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-eval',
    ) as { data: Record<string, unknown> };
    expect(evalEvent.data).toEqual({
      ok: false,
      reason: 'error',
      text: '检索失败',
      retried: false,
      query: '年假',
    });
    expect(types).not.toContain('data-sources');
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: Record<string, unknown> };
    expect(outputEvent.output).toEqual({
      query: '年假',
      items: [],
      error: '检索失败',
      insufficient: true,
      eval: {
        ok: false,
        reason: 'error',
        text: '检索失败',
        retried: false,
        query: '年假',
      },
    });
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '年假',
      '系统没有相关数据',
      [],
    );
  });

  it('web 意图也统一按文档库检索：只挂三个工具，不调用联网', async () => {
    const { service, retrieval, sessions, webSearch, queryRewrite } =
      createDeps();
    queryRewrite.classify.mockResolvedValue(webPlan('最新政策'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"最新政策"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '资料显示新政策 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('联网查最新政策'), user(), res);

    expect(retrieval.retrieve).toHaveBeenCalled();
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = requestBody(fetchMock, 0);
    expect(firstBody.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(firstBody.messages.at(-1)?.content).toBe('联网查最新政策');
    const { events, types } = sseEvents(chunks);
    const intentEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-intent',
    ) as { data: Record<string, unknown> };
    expect(intentEvent.data).toEqual({
      intent: 'kb',
      label: '知识库',
      query: '最新政策',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    expect(types.slice(-9)).toEqual([
      'data-sources',
      'source-document',
      'source-document',
      'tool-output-available',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: { items: Array<{ documentTitle: string }> } };
    expect(outputEvent.output.items[0].documentTitle).toBe('文档-a');

    const secondBody = requestBody(fetchMock, 1);
    expect(secondBody.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(secondBody.messages[2].tool_calls?.[0].id).toBe('call_1');
    expect(secondBody.messages[2].tool_calls?.[0].function.name).toBe(
      'retrieve_knowledge',
    );
    expect(secondBody.messages[3].tool_call_id).toBe('call_1');

    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '联网查最新政策',
      '资料显示新政策 [1]。',
      [
        {
          index: 1,
          documentId: 'doc-a',
          documentTitle: '文档-a',
          heading: null,
          excerpt: '正文-a',
          score: 0.8,
        },
      ],
    );
  });

  it('kb_then_web 意图也统一只挂三个文档工具，库不足不联网', async () => {
    const { service, retrieval, webSearch, queryRewrite } = createDeps();
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb_then_web',
      label: '知识库，不足则联网',
      query: '今日汇率制度',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: true,
    });
    retrieval.retrieve.mockResolvedValue([]);
    queryRewrite.gradeHits.mockResolvedValue({
      ok: false,
      reason: 'empty',
      text: '未检索到资料',
    });
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('汇率制度 公开信息');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'r1',
          name: 'retrieve_knowledge',
          arguments: '{"query":"今日汇率制度"}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'w1',
          name: 'rewrite_query',
          arguments: '{}',
        }),
      )
      .mockResolvedValueOnce(
        toolStream({
          id: 'r2',
          name: 'retrieve_knowledge',
          arguments: '{"query":"汇率制度 公开信息"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '没有资料。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('今日汇率制度'), user(), res);

    const firstBody = requestBody(fetchMock, 0);
    expect(firstBody.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(retrieval.retrieve).toHaveBeenCalledTimes(2);
    expect(webSearch.search).not.toHaveBeenCalled();
    const { events } = sseEvents(chunks);
    const deltas = events
      .filter((e) => e !== '[DONE]' && e.type === 'text-delta')
      .map((e) => (e as { delta: string }).delta);
    expect(deltas).toEqual(['系统没有相关数据']);
  });

  it('工具循环最多调用 8 次模型，超出后直接结束', async () => {
    const { service, sessions, retrieval, webSearch } = createDeps();
    const toolStreamRes = () =>
      toolStream({
        id: 'call_loop',
        name: 'retrieve_knowledge',
        arguments: '{"query":"循环"}',
      });
    const fetchMock = vi.fn(() => Promise.resolve(toolStreamRes()));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('一直循环'), user(), res);

    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(retrieval.retrieve).toHaveBeenCalledTimes(2);
    expect(webSearch.search).not.toHaveBeenCalled();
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

  it('工具参数非法 JSON、未知工具、检索抛错都降级为 error 输出', async () => {
    const { service, sessions, retrieval } = createDeps();
    const toolRes = (id: string, name: string, args: string) =>
      toolStream({ id, name, arguments: args });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolRes('call_bad', 'retrieve_knowledge', 'not-json'))
      .mockResolvedValueOnce(textStream({ content: '第一次预检索' }))
      .mockResolvedValueOnce(textStream({ content: '第一次回答。' }))
      .mockResolvedValueOnce(toolRes('call_unknown', 'other_tool', '{}'))
      .mockResolvedValueOnce(textStream({ content: '第二次预检索' }))
      .mockResolvedValueOnce(textStream({ content: '第二次回答。' }))
      .mockResolvedValueOnce(
        toolRes('call_fail', 'retrieve_knowledge', '{"query":"会失败"}'),
      )
      .mockResolvedValueOnce(textStream({ content: '第三次回答。' }));
    vi.stubGlobal('fetch', fetchMock);
    retrieval.retrieve.mockImplementation((query: string) =>
      query === '会失败'
        ? Promise.reject(new Error('es down'))
        : Promise.resolve([hit('a'), hit('b')]),
    );

    const outputs: unknown[] = [];
    for (const question of ['非法参数', '未知工具', '检索抛错']) {
      const { res, chunks } = createRes();
      await service.streamChat(ask(question), user(), res);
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
    expect(outputs[2]).toEqual(
      expect.objectContaining({
        query: '会失败',
        items: [],
        error: '检索失败',
        insufficient: true,
      }),
    );
    expect(sessions.appendTurn).toHaveBeenCalledTimes(3);
  });

  it('chitchat 意图也统一按文档库检索：挂三个工具并产生检索事件', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前的回答' },
    ];
    const { service, retrieval, shortMemory, queryRewrite, webSearch } =
      createDeps();
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.classify.mockResolvedValue({
      intent: 'chitchat',
      label: '闲聊',
      query: '好的谢谢',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: false,
    });
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(textStream({ content: '不客气。' })));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '好的谢谢' }] }], {
        sessionId: 's-old',
      }),
      user(),
      res,
    );

    expect(retrieval.retrieve).toHaveBeenCalled();
    expect(webSearch.search).not.toHaveBeenCalled();
    const body = requestBody(fetchMock);
    expect(body.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(body.tool_choice).toBe('auto');
    expect(body.messages[0].content).toContain(
      '只能根据本轮检索到的文档资料回答',
    );
    expect(body.messages[0].content).toContain('不要使用任何联网搜索工具');
    expect(body.messages.at(-1)?.content).toBe('好的谢谢');
    const { types, events } = sseEvents(chunks);
    expect(types).toContain('data-eval');
    expect(types).toContain('data-sources');
    const intentEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-intent',
    ) as { data: Record<string, unknown> };
    expect(intentEvent.data).toEqual({
      intent: 'kb',
      label: '知识库',
      query: '好的谢谢',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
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
      .mockResolvedValue(textStream({ content: '回答。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(ask('问题'), user(), res);

    const body = requestBody(fetchMock);
    expect('enable_thinking' in body).toBe(false);
  });

  it('落库抛错时仍正常发送 finish / [DONE]', async () => {
    const { service, sessions } = createDeps();
    sessions.appendTurn.mockRejectedValue(new Error('db down'));
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(textStream({ content: '回答。' })),
        ),
    );
    const { res, chunks } = createRes();

    await service.streamChat(ask('问题'), user(), res);

    const { types } = sseEvents(chunks);
    expect(types).not.toContain('error');
    expect(types.slice(-2)).toEqual(['finish', '[DONE]']);
  });

  it('有历史：classify 带历史，建议检索词写进 system，human 保留原问题', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '出差五千谁加签' },
      { role: 'assistant', content: '总监 [1]' },
    ];
    const { service, sessions, shortMemory, longMemory, queryRewrite } =
      createDeps();
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '出差五千找谁加签',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(textStream({ content: '找总监 [1]。' })),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();
    const currentUser = user();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '那这个找谁？' }] }], {
        sessionId: 's-old',
        topK: 3,
      }),
      currentUser,
      res,
    );

    expect(shortMemory.tryLoad).toHaveBeenCalledWith('u-1', 's-old');
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(queryRewrite.classify).toHaveBeenCalledWith('那这个找谁？', history);
    expect(longMemory.search).toHaveBeenCalledWith(
      'u-1',
      's-old',
      '那这个找谁？',
    );

    const { types, events } = sseEvents(chunks);
    expect(types.slice(0, 4)).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
    ]);
    const intentEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-intent',
    ) as { data: { query: string } };
    expect(intentEvent.data.query).toBe('出差五千找谁加签');

    const body = requestBody(fetchMock);
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(body.messages[1].content).toBe('出差五千谁加签');
    expect(body.messages[2].content).toBe('总监 [1]');
    expect(body.messages[3].content).toBe('那这个找谁？');
    expect(body.messages[0].content).toContain(
      '知识库建议检索词「出差五千找谁加签」',
    );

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
      .mockImplementation(() =>
        Promise.resolve(textStream({ content: '新回答。' })),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '新问题' }] }], {
        sessionId: 's-old',
      }),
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
      '新回答。',
    );
    const body = requestBody(fetchMock);
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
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
      .mockResolvedValue(textStream({ content: '回答。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(
      dto([{ role: 'user', parts: [{ type: 'text', text: '问题' }] }], {
        sessionId: 's-old',
      }),
      user(),
      res,
    );

    expect(longMemory.buildSystemMessage).toHaveBeenCalledWith({
      user: ['用户是成都研发后端'],
      session: ['本轮看差旅'],
    });
    const body = requestBody(fetchMock);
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
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(textStream({ content: '回答 [1]。' })),
        ),
    );
    const { res, chunks } = createRes();

    await service.streamChat(ask('问题'), user(), res);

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

    await service.streamChat(ask('问题'), user(), res);

    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(longMemory.rememberTurn).not.toHaveBeenCalled();
  });

  it('kb 图谱：同轮并行调用 retrieve_knowledge 与 retrieve_graph，下发 data-graph', async () => {
    const { service, graph, queryRewrite } = createDeps();
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票', '报销'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    const graphHit: GraphChatHit = {
      query: '发票 / 报销',
      entities: [
        { name: '发票', type: 'DOCUMENT', description: '报销凭证' },
        { name: '报销', type: null, description: null },
      ],
      relations: [{ source: '差旅', relation: '关联', target: '报销' }],
      documents: [{ documentId: 'doc-g1', title: '差旅报销制度' }],
    };
    graph.retrieveForChat.mockResolvedValue(graphHit);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream(
          {
            id: 'call_r1',
            name: 'retrieve_knowledge',
            arguments: '{"query":"发票如何报销"}',
          },
          {
            id: 'call_g1',
            name: 'retrieve_graph',
            arguments: '{"query":"发票 / 报销"}',
          },
        ),
      )
      .mockResolvedValueOnce(
        textStream({ content: '发票是报销凭证 [1]。' }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();
    const currentUser = user();

    await service.streamChat(ask('发票如何报销'), currentUser, res);

    expect(graph.retrieveForChat).toHaveBeenCalledWith(
      ['发票', '报销', '发票 / 报销'],
      8,
      accessFromUser(currentUser),
    );
    const firstBody = requestBody(fetchMock, 0);
    expect(firstBody.parallel_tool_calls).toBe(true);
    expect(firstBody.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(firstBody.messages[0].content).toContain(
      '知识库建议检索词「发票如何报销」',
    );
    expect(firstBody.messages[0].content).toContain(
      '图谱建议检索词「发票 / 报销」',
    );

    const { types, events } = sseEvents(chunks);
    expect(types).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-available',
      'data-eval',
      'data-sources',
      'source-document',
      'source-document',
      'tool-output-available',
      'tool-input-start',
      'tool-input-delta',
      'tool-input-available',
      'data-graph',
      'tool-output-available',
      'text-start',
      'text-delta',
      'text-end',
      'finish',
      '[DONE]',
    ]);
    const intentEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-intent',
    ) as { data: Record<string, unknown> };
    expect(intentEvent.data).toEqual({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票', '报销'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    const graphEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-graph',
    ) as { data: GraphChatHit };
    expect(graphEvent.data).toEqual(graphHit);
    expect(types.indexOf('data-graph')).toBeLessThan(
      types.indexOf('tool-output-available', types.indexOf('data-graph')),
    );
    const graphOutput = events.find(
      (e) =>
        e !== '[DONE]' &&
        e.type === 'tool-output-available' &&
        (e as { toolCallId: string }).toolCallId === 'call_g1',
    ) as { output: Record<string, unknown> };
    expect(graphOutput.output).toEqual({
      query: '发票 / 报销',
      entities: graphHit.entities,
      relations: graphHit.relations,
      documents: graphHit.documents,
      context: '关系：\n- 差旅 → 报销（关联）\n来源文档：差旅报销制度',
      insufficient: false,
    });

    const secondBody = requestBody(fetchMock, 1);
    expect(secondBody.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
    ]);
    expect(
      secondBody.messages[2].tool_calls?.map((tc) => tc.function.name),
    ).toEqual(['retrieve_knowledge', 'retrieve_graph']);
    expect(secondBody.messages[3].tool_call_id).toBe('call_r1');
    expect(secondBody.messages[4].tool_call_id).toBe('call_g1');
  });

  it('retrieve_graph 无匹配实体：data-graph 为空、context 为空串、insufficient=true', async () => {
    const { service, graph, queryRewrite } = createDeps();
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '未知实体',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    graph.retrieveForChat.mockResolvedValue(emptyGraphHit('未知实体'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call_g1',
          name: 'retrieve_graph',
          arguments: '{"query":"未知实体"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '暂无图谱信息。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    await service.streamChat(ask('未知实体'), user(), res);

    expect(graph.retrieveForChat).toHaveBeenCalledWith(
      ['未知实体'],
      8,
      accessFromUser(user()),
    );
    const { events } = sseEvents(chunks);
    const graphEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'data-graph',
    ) as { data: GraphChatHit };
    expect(graphEvent.data).toEqual(emptyGraphHit('未知实体'));
    const outputEvent = events.find(
      (e) => e !== '[DONE]' && e.type === 'tool-output-available',
    ) as { output: Record<string, unknown> };
    expect(outputEvent.output).toEqual({
      query: '未知实体',
      entities: [],
      relations: [],
      documents: [],
      context: '',
      insufficient: true,
    });
  });

  it('web 意图也挂载 retrieve_graph，并统一检查文档库与图谱', async () => {
    const { service, graph, queryRewrite } = createDeps();
    queryRewrite.classify.mockResolvedValue(webPlan('最新政策'));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream(
          {
            id: 'call_k1',
            name: 'retrieve_knowledge',
            arguments: '{"query":"最新政策"}',
          },
          {
            id: 'call_g1',
            name: 'retrieve_graph',
            arguments: '{"query":"发票"}',
          },
        ),
      )
      .mockResolvedValueOnce(textStream({ content: '直接回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(ask('最新政策'), user(), res);

    expect(graph.retrieveForChat).toHaveBeenCalled();
    const firstBody = requestBody(fetchMock, 0);
    expect(firstBody.tools?.map((tool) => tool.function.name)).toEqual([
      'retrieve_knowledge',
      'rewrite_query',
      'retrieve_graph',
    ]);
    expect(firstBody.parallel_tool_calls).toBe(true);
  });

  it('长期记忆搜索先于 classify 发起；data-intent 在记忆返回前发出', async () => {
    const { service, longMemory, queryRewrite } = createDeps();
    let resolveSearch!: (hits: {
      user: string[];
      session: string[];
    }) => void;
    const searchPromise = new Promise<{ user: string[]; session: string[] }>(
      (resolve) => {
        resolveSearch = resolve;
      },
    );
    const order: string[] = [];
    longMemory.search.mockImplementation(() => {
      order.push('search');
      return searchPromise;
    });
    queryRewrite.classify.mockImplementation(async () => {
      order.push('classify');
      return kbPlan('问题');
    });
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(textStream({ content: '回答。' })),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res, chunks } = createRes();

    const pending = service.streamChat(ask('问题'), user(), res);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(order).toEqual(['search', 'classify']);
    expect(sseEvents(chunks).types).toEqual([
      'start',
      'data-session',
      'data-status',
      'data-intent',
    ]);
    expect(fetchMock).not.toHaveBeenCalled();

    resolveSearch({ user: [], session: [] });
    await pending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sseEvents(chunks).types.slice(-3)).toEqual([
      'text-end',
      'finish',
      '[DONE]',
    ]);
  });

  describe('runForEval', () => {
    it('无 Key 返回 baseline 快照，不调 LLM、不落库不写记忆', async () => {
      const { service, sessions, shortMemory, longMemory, queryRewrite } =
        createDeps({ config: {} });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const snapshot = await service.runForEval('你好', 5, user());

      expect(queryRewrite.classify).toHaveBeenCalledWith('你好', []);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(snapshot).toMatchObject({
        question: '你好',
        answer: '未配置 LLM Key，无法生成回答',
        intent: 'kb',
        retrieveCount: 0,
        rewritten: false,
        graphUsed: false,
        webUsed: false,
        rawHits: [],
        gradedHits: [],
        webSnippet: '',
      });
      expect(sessions.create).not.toHaveBeenCalled();
      expect(sessions.touchTitle).not.toHaveBeenCalled();
      expect(sessions.appendTurn).not.toHaveBeenCalled();
      expect(shortMemory.appendTurn).not.toHaveBeenCalled();
      expect(longMemory.rememberTurn).not.toHaveBeenCalled();
    });

    it('kb 首轮切题：快照记录 rawHits/gradedHits，且不建会话不写记忆', async () => {
      const { service, sessions, shortMemory, longMemory, graph } =
        createDeps();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          toolStream({
            id: 'call-1',
            name: 'retrieve_knowledge',
            arguments: JSON.stringify({ query: '年假' }),
          }),
        )
        .mockResolvedValueOnce(textStream({ content: '答案 [1]' }));
      vi.stubGlobal('fetch', fetchMock);

      const snapshot = await service.runForEval('年假怎么请', 5, user());

      expect(snapshot).toMatchObject({
        question: '年假怎么请',
        answer: '答案 [1]',
        intent: 'kb',
        allowRetrieve: true,
        retrieveCount: 1,
        rewritten: false,
        graphUsed: false,
        webUsed: false,
        webSnippet: '',
      });
      expect(snapshot.retrieveEval).toMatchObject({
        ok: true,
        reason: 'ok',
        query: '年假',
      });
      expect(snapshot.rawHits.map((h) => h.documentTitle)).toEqual([
        '文档-a',
        '文档-b',
      ]);
      expect(snapshot.gradedHits.map((h) => h.documentTitle)).toEqual([
        '文档-a',
        '文档-b',
      ]);
      expect(graph.retrieveForChat).not.toHaveBeenCalled();
      expect(sessions.create).not.toHaveBeenCalled();
      expect(sessions.touchTitle).not.toHaveBeenCalled();
      expect(sessions.appendTurn).not.toHaveBeenCalled();
      expect(shortMemory.appendTurn).not.toHaveBeenCalled();
      expect(longMemory.rememberTurn).not.toHaveBeenCalled();
    });

    it('改写再查：retrieveCount=2、rewritten、retryQuery 与 gradedHits 正确', async () => {
      const { service, queryRewrite, retrieval } = createDeps({
        hits: [hit('a'), hit('b')],
      });
      queryRewrite.gradeHits
        .mockResolvedValueOnce({
          ok: false,
          reason: 'irrelevant',
          text: '不切题',
        })
        .mockResolvedValueOnce({
          ok: true,
          reason: 'relevant',
          text: '切题',
        });
      queryRewrite.rewriteAfterRetrieve.mockResolvedValue('餐补 报销');
      retrieval.retrieve
        .mockResolvedValueOnce([hit('a')])
        .mockResolvedValueOnce([hit('b')]);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          toolStream({
            id: 'call-1',
            name: 'retrieve_knowledge',
            arguments: JSON.stringify({ query: '加班餐补' }),
          }),
        )
        .mockResolvedValueOnce(
          toolStream({
            id: 'call-2',
            name: 'rewrite_query',
            arguments: JSON.stringify({}),
          }),
        )
        .mockResolvedValueOnce(
          toolStream({
            id: 'call-3',
            name: 'retrieve_knowledge',
            arguments: JSON.stringify({ query: '餐补 报销' }),
          }),
        )
        .mockResolvedValueOnce(textStream({ content: '答案 [1]' }));
      vi.stubGlobal('fetch', fetchMock);

      const snapshot = await service.runForEval('加班餐补怎么报', 5, user());

      expect(snapshot.retrieveCount).toBe(2);
      expect(snapshot.rewritten).toBe(true);
      expect(snapshot.retryQuery).toBe('餐补 报销');
      expect(snapshot.retrieveEval).toMatchObject({
        ok: true,
        reason: 'retried_ok',
        retried: true,
        query: '加班餐补',
        retryQuery: '餐补 报销',
      });
      expect(snapshot.rawHits.map((h) => h.documentTitle)).toEqual(['文档-b']);
      expect(snapshot.gradedHits.map((h) => h.documentTitle)).toEqual(['文档-b']);
    });

    it('图谱工具被调用时 graphUsed=true', async () => {
      const { service, queryRewrite, graph } = createDeps();
      queryRewrite.classify.mockResolvedValue({
        intent: 'kb',
        label: '知识库',
        query: '发票如何报销',
        graphQueries: ['发票'],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          toolStream(
            {
              id: 'call-1',
              name: 'retrieve_knowledge',
              arguments: JSON.stringify({ query: '发票 报销' }),
            },
            {
              id: 'call-2',
              name: 'retrieve_graph',
              arguments: JSON.stringify({ query: '发票' }),
            },
          ),
        )
        .mockResolvedValueOnce(textStream({ content: '答案 [1]' }));
      vi.stubGlobal('fetch', fetchMock);

      const snapshot = await service.runForEval('发票如何报销', 5, user());

      expect(graph.retrieveForChat).toHaveBeenCalledWith(
        ['发票', '发票'],
        8,
        accessFromUser(user()),
      );
      expect(snapshot.graphUsed).toBe(true);
      expect(snapshot.retrieveCount).toBe(1);
    });

    it('web 意图在评测中也统一走文档库：allowWeb=false 且 webUsed=false', async () => {
      const { service, queryRewrite, webSearch } = createDeps();
      queryRewrite.classify.mockResolvedValue(webPlan('今天汇率'));
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          toolStream({
            id: 'call-1',
            name: 'retrieve_knowledge',
            arguments: JSON.stringify({ query: '今天汇率' }),
          }),
        )
        .mockResolvedValueOnce(textStream({ content: '汇率 7.1 [1]' }));
      vi.stubGlobal('fetch', fetchMock);

      const snapshot = await service.runForEval('今天汇率', 5, user());

      expect(webSearch.search).not.toHaveBeenCalled();
      expect(snapshot).toMatchObject({
        intent: 'kb',
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
        retrieveCount: 1,
        graphUsed: false,
        webUsed: false,
        webSnippet: '',
      });
    });
  });

  it('工具结果 context 不截断长正文（v20）', async () => {
    const longContent = `${'甲'.repeat(900)}\nTAIL_MARKER_V20`;
    const longHit = hit('long', longContent);
    const { service } = createDeps({ hits: [longHit] });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call-long',
          name: 'retrieve_knowledge',
          arguments: '{"query":"长文档"}',
        }),
      )
      .mockResolvedValueOnce(textStream({ content: '完整回答 [1]。' }));
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(ask('长文档讲了什么'), user(), res);

    const secondBody = requestBody(fetchMock, 1);
    const toolMessage = secondBody.messages.find((m) => m.role === 'tool');
    const payload = JSON.parse(toolMessage!.content as string) as {
      context: string;
    };
    expect(payload.context).toBe(`[1] 文档-long\n${longContent}`);
    expect(payload.context).not.toContain('...');
  });
  it('流式模型回答中的旧称呼跨分片也会归一为人生管家', async () => {
    const { service, sessions } = createDeps();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolStream({
          id: 'call-r',
          name: 'retrieve_knowledge',
          arguments: '{"query":"你是谁"}',
        }),
      )
      .mockResolvedValueOnce(
        upstreamResponse([
          chunk({ content: '我是企' }),
          chunk({ content: '业知识' }),
          chunk({ content: '库助手。' }),
          'data: [DONE]\n\n',
        ]),
      );
    vi.stubGlobal('fetch', fetchMock);
    const { res } = createRes();

    await service.streamChat(ask('你是谁'), user(), res);

    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      's-new',
      '你是谁',
      '我是人生管家。',
      [],
    );
  });
});
