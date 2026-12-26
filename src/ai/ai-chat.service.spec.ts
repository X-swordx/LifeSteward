import {
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiChatService } from './ai-chat.service.js';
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
import type { WebSearchService } from './web-search.service.js';
import { accessFromUser } from '../document/document-access.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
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

function emptyGraphHit(query = ''): GraphChatHit {
  return { query, entities: [], relations: [], documents: [] };
}

function createService(
  configValues: Record<string, string>,
  hits: ChunkHit[] = [hit('a'), hit('b')],
) {
  const retrieval = { retrieve: vi.fn().mockResolvedValue(hits) };
  const sessions = {
    appendTurn: vi.fn().mockResolvedValue({ id: 'session-new' }),
    listRecentMessages: vi.fn().mockResolvedValue([]),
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
  const webSearch = {
    search: vi.fn().mockResolvedValue({ query: 'q', items: [] }),
  };
  const graph = {
    retrieveForChat: vi.fn().mockResolvedValue(emptyGraphHit()),
  };
  const service = new AiChatService(
    createConfig(configValues),
    retrieval as unknown as HybridRetrievalService,
    sessions as unknown as ChatSessionService,
    shortMemory as unknown as ChatShortMemoryService,
    longMemory as unknown as ChatLongMemoryService,
    queryRewrite as unknown as ChatQueryRewriteService,
    webSearch as unknown as WebSearchService,
    graph as unknown as GraphBuildService,
  );
  return {
    service,
    retrieval,
    sessions,
    shortMemory,
    longMemory,
    queryRewrite,
    webSearch,
    graph,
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

function llmResponse(content: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue({
      choices: [{ message: { content } }],
    }),
    text: vi.fn().mockResolvedValue('error-body'),
  } as unknown as Response;
}

describe('AiChatService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('空白问题直接返回提示，不调检索与 LLM', async () => {
    const { service, retrieval, sessions, queryRewrite, webSearch } =
      createService({ OPENAI_API_KEY: 'key' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.chat('   ')).resolves.toEqual({
      sessionId: null,
      answer: '请输入问题。',
      sources: [],
    });
    expect(queryRewrite.classify).not.toHaveBeenCalled();
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('kb 检索无结果时返回固定话术，即使没配 Key 也不 503', async () => {
    const { service, sessions, webSearch } = createService({}, []);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.chat('年假')).resolves.toEqual({
      sessionId: null,
      answer: '知识库里没有相关内容。',
      sources: [],
    });
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('有检索结果但没 Key 抛 ServiceUnavailableException', async () => {
    const { service, sessions } = createService({});

    await expect(service.chat('年假')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('有 Key 时请求模型与 messages 正确，返回 answer 并过滤引用来源', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('年假 5 天 [2]。'));
    vi.stubGlobal('fetch', fetchMock);
    const { service } = createService({
      OPENAI_API_KEY: 'key',
      OPENAI_BASE_URL: 'https://llm.example/v1/',
      MODEL_NAME: 'qwen-test',
    });

    const result = await service.chat('年假几天', 3);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://llm.example/v1/chat/completions');
    const body = JSON.parse(init.body as string) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('qwen-test');
    expect(body.messages[0].role).toBe('system');
    expect(body.messages[0].content).toContain('知识库资料为准');
    expect(body.messages[0].content).toContain('标注对应编号');
    expect(body.messages[1].content).toContain('知识库资料：');
    expect(body.messages[1].content).toContain('[1] 文档-a');
    expect(body.messages[1].content).toContain('[2] 文档-b');
    expect(body.messages[1].content).toContain('用户问题：年假几天');
    expect(result.sessionId).toBeNull();
    expect(result.answer).toBe('年假 5 天 [2]。');
    expect(result.sources).toHaveLength(1);
    expect(result.sources[0].index).toBe(2);
    expect(result.sources[0].documentId).toBe('doc-b');
  });

  it('引用 [2][1][2] 去重升序，越界 [9] 被忽略', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('依据 [2][1][2][9]。')),
    );
    const { service } = createService({ OPENAI_API_KEY: 'key' });

    const result = await service.chat('问题');

    expect(result.sources.map((source) => source.index)).toEqual([1, 2]);
  });

  it('无引用标记时返回全部 hits 摘录，长正文截断 200 字带 ...', async () => {
    const longContent = '字'.repeat(260);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('没有标注来源的回答')),
    );
    const { service } = createService({ OPENAI_API_KEY: 'key' }, [
      hit('a', longContent),
      hit('b', '短正文'),
    ]);

    const result = await service.chat('问题');

    expect(result.sources).toHaveLength(2);
    expect(result.sources[0].excerpt).toBe(`${'字'.repeat(200)}...`);
    expect(result.sources[1].excerpt).toBe('短正文');
  });

  it('LLM 非 2xx 抛 ServiceUnavailableException', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('err', false, 500)),
    );
    const { service } = createService({ OPENAI_API_KEY: 'key' });

    await expect(service.chat('问题')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('fetch reject 抛 ServiceUnavailableException', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    const { service } = createService({ OPENAI_API_KEY: 'key' });

    await expect(service.chat('问题')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('content 为分段数组时拼接文本', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        llmResponse([{ type: 'text', text: '答案 [1]' }]),
      ),
    );
    const { service } = createService({ OPENAI_API_KEY: 'key' });

    const result = await service.chat('问题');

    expect(result.answer).toBe('答案 [1]');
    expect(result.sources.map((source) => source.index)).toEqual([1]);
  });

  it('空白问题带 user 与 sessionId：沿用 sessionId 且不落库', async () => {
    const { service, retrieval, sessions } = createService({
      OPENAI_API_KEY: 'key',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      service.chat('  \n  ', 5, user(), 'session-old'),
    ).resolves.toEqual({
      sessionId: 'session-old',
      answer: '请输入问题。',
      sources: [],
    });
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('检索无结果且已登录：落库固定回答并返回新 sessionId', async () => {
    const { service, sessions, shortMemory, longMemory } = createService(
      {},
      [],
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await service.chat('  年假  ', 5, user(), 'session-old');

    expect(result).toEqual({
      sessionId: 'session-new',
      answer: '知识库里没有相关内容。',
      sources: [],
    });
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '年假',
      '知识库里没有相关内容。',
      [],
    );
    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-new',
      [],
      '年假',
      '知识库里没有相关内容。',
    );
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      'session-new',
      '年假',
      '知识库里没有相关内容。',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('检索无结果且无 user：不落库', async () => {
    const { service, sessions } = createService({}, []);

    await expect(service.chat('年假')).resolves.toEqual({
      sessionId: null,
      answer: '知识库里没有相关内容。',
      sources: [],
    });
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('有结果但没 Key 且已登录：抛 503 且不落库', async () => {
    const { service, sessions } = createService({});

    await expect(service.chat('年假', 5, user())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('LLM 失败且已登录：抛 503 且不落库', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('err', false, 500)),
    );
    const { service, sessions } = createService({ OPENAI_API_KEY: 'key' });

    await expect(service.chat('问题', 5, user())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('成功回答且已登录：落库引用来源并返回新 sessionId', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('年假 5 天 [2]。')),
    );
    const { service, sessions } = createService({
      OPENAI_API_KEY: 'key',
    });

    const result = await service.chat('  年假几天  ', 5, user());

    expect(result.sessionId).toBe('session-new');
    expect(result.answer).toBe('年假 5 天 [2]。');
    expect(result.sources).toHaveLength(1);
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      undefined,
      '年假几天',
      '年假 5 天 [2]。',
      result.sources,
    );
  });

  it('成功回答且已有 sessionId：沿用 appendTurn 返回的会话 id', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('答案 [1]')),
    );
    const { service, sessions } = createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });

    const result = await service.chat('问题', 5, user(), 'session-old');

    expect(result.sessionId).toBe('session-old');
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '问题',
      '答案 [1]',
      result.sources,
    );
  });

  it('chat(..., user)：retrieve 收到当前用户作为第三个参数', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('答案 [1]')),
    );
    const { service, retrieval } = createService({ OPENAI_API_KEY: 'key' });
    const currentUser = user();

    await service.chat('问题', 5, currentUser);

    expect(retrieval.retrieve).toHaveBeenCalledWith('问题', 5, currentUser);
  });

  it('成功回答但无 user：不落库且 sessionId 为 null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('答案 [1]')),
    );
    const { service, sessions } = createService({ OPENAI_API_KEY: 'key' });

    const result = await service.chat('问题');

    expect(result.sessionId).toBeNull();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('Redis 命中历史：意图路由后检索，历史进入 LLM messages 并写短记忆', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '出差五千谁加签' },
      { role: 'assistant', content: '总监 [1]' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('找总监加签 [1]'));
    vi.stubGlobal('fetch', fetchMock);
    const {
      service,
      retrieval,
      sessions,
      shortMemory,
      longMemory,
      queryRewrite,
    } = createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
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
    const currentUser = user();

    const result = await service.chat(
      '那这个找谁？',
      5,
      currentUser,
      'session-old',
    );

    expect(shortMemory.tryLoad).toHaveBeenCalledWith('u-1', 'session-old');
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(queryRewrite.classify).toHaveBeenCalledWith('那这个找谁？', history);
    expect(retrieval.retrieve).toHaveBeenCalledWith(
      '出差五千找谁加签',
      5,
      currentUser,
    );
    expect(queryRewrite.gradeHits).toHaveBeenCalledWith(
      '那这个找谁？',
      [hit('a'), hit('b')],
    );
    expect(longMemory.search).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '出差五千找谁加签',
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
    expect(body.messages[1].content).toBe('出差五千谁加签');
    expect(body.messages[2].content).toBe('总监 [1]');
    expect(body.messages[3].content).toContain('用户问题：那这个找谁？');
    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      history,
      '那这个找谁？',
      '找总监加签 [1]',
    );
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '那这个找谁？',
      '找总监加签 [1]',
    );
    expect(result.answer).toBe('找总监加签 [1]');
  });

  it('Redis miss：从数据库读最近消息、回填短记忆并带入上下文', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('答案 [1]')),
    );
    const { service, sessions, shortMemory } = createService({
      OPENAI_API_KEY: 'key',
    });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    sessions.listRecentMessages.mockResolvedValue([
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ]);

    await service.chat('新问题', 5, user(), 'session-old');

    expect(sessions.listRecentMessages).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      20,
    );
    expect(shortMemory.save).toHaveBeenCalledWith('u-1', 'session-old', [
      { role: 'user', content: '旧问题' },
      { role: 'assistant', content: '旧回答' },
    ]);
    const body = JSON.parse(
      (vi.mocked(fetch).mock.calls[0] as [string, RequestInit])[1]
        .body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
  });

  it('需要的会话不属于当前用户：listRecentMessages 404 原样抛出且不检索不调 LLM', async () => {
    const { service, retrieval, sessions, shortMemory } = createService({
      OPENAI_API_KEY: 'key',
    });
    sessions.listRecentMessages.mockRejectedValue(
      new NotFoundException('会话不存在'),
    );
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      service.chat('问题', 5, user(), 'session-other'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
  });

  it('chitchat：跳过检索与联网，纯用户问题调 LLM 并正常落记忆', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前的回答' },
    ];
    const fetchMock = vi.fn().mockResolvedValue(llmResponse('不客气'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, sessions, shortMemory, longMemory, queryRewrite, webSearch } =
      createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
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

    const result = await service.chat('好的谢谢', 5, user(), 'session-old');

    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(longMemory.search).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '好的谢谢',
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0].content).toContain('可回应寒暄或个人偏好');
    expect(body.messages.at(-1)?.content).toBe('用户问题：好的谢谢');
    expect(result.answer).toBe('不客气');
    expect(result.sources).toEqual([]);
    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      history,
      '好的谢谢',
      '不客气',
    );
  });

  it('profile：不检索不联网，system 提示可回应偏好', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(llmResponse('好的，以后简短回答。')),
    );
    const { service, retrieval, queryRewrite, webSearch } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'profile',
      label: '个人偏好',
      query: '以后回答短一点',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: false,
    });

    const result = await service.chat('以后回答短一点');

    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(result.answer).toBe('好的，以后简短回答。');
  });

  it('web 意图：不检索，联网结果进入 userTurn 且 sources 为空', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('今日汇率为 7.1（示例网）'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, queryRewrite, webSearch } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'web',
      label: '联网搜索',
      query: '今日人民币兑美元汇率',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: true,
    });
    webSearch.search.mockResolvedValue({
      query: '今日人民币兑美元汇率',
      items: [
        {
          title: '汇率行情',
          url: 'https://example.com/rate',
          snippet: '中间价 7.1',
        },
      ],
    });

    const result = await service.chat('今日汇率多少');

    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(webSearch.search).toHaveBeenCalledWith('今日人民币兑美元汇率');
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0].content).toContain('联网结果只作公开信息补充');
    expect(body.messages[0].content).not.toContain('标注对应编号');
    expect(body.messages.at(-1)?.content).toBe(
      '联网结果：\n1. 汇率行情\nhttps://example.com/rate\n中间价 7.1\n\n用户问题：今日汇率多少',
    );
    expect(result.sources).toEqual([]);
  });

  it('kb 首轮不切题 → 改写再查切题：最终用第二次命中', async () => {
    const first = hit('a');
    const second = hit('b', '加班餐补按餐费发票报销。');
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('按发票报销 [1]。'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, queryRewrite, sessions } = createService({
      OPENAI_API_KEY: 'key',
    });
    retrieval.retrieve
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second]);
    const grades: HitGrade[] = [
      { ok: false, reason: 'irrelevant', text: '资料不切题' },
      { ok: true, reason: 'relevant', text: '资料切题' },
    ];
    queryRewrite.gradeHits.mockImplementation(async () => grades.shift() as HitGrade);
    queryRewrite.classify.mockResolvedValue(kbPlan('加班餐补怎么报'));
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('加班餐费补贴申请流程');

    const result = await service.chat(
      '加班餐补怎么报',
      5,
      user(),
      'session-old',
    );

    expect(retrieval.retrieve).toHaveBeenNthCalledWith(
      1,
      '加班餐补怎么报',
      5,
      expect.objectContaining({ userId: 'u-1' }),
    );
    expect(retrieval.retrieve).toHaveBeenNthCalledWith(
      2,
      '加班餐费补贴申请流程',
      5,
      expect.objectContaining({ userId: 'u-1' }),
    );
    expect(queryRewrite.rewriteAfterRetrieve).toHaveBeenCalledWith(
      '加班餐补怎么报',
      '加班餐补怎么报',
      { ok: false, reason: 'irrelevant', text: '资料不切题' },
      [first],
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.at(-1)?.content).toContain('[1] 文档-b');
    expect(body.messages.at(-1)?.content).not.toContain('文档-a');
    expect(result.sources.map((source) => source.documentId)).toEqual(['doc-b']);
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '加班餐补怎么报',
      '按发票报销 [1]。',
      result.sources,
    );
  });

  it('kb 两次仍不足：固定话术且不联网、不调 LLM，仍落记忆', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, queryRewrite, webSearch, sessions, shortMemory, longMemory } =
      createService({ OPENAI_API_KEY: 'key' });
    retrieval.retrieve.mockResolvedValue([hit('a')]);
    queryRewrite.gradeHits.mockResolvedValue({
      ok: false,
      reason: 'irrelevant',
      text: '资料不切题',
    });
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('加班餐补申请');

    const result = await service.chat(
      '加班餐补怎么报',
      5,
      user(),
      'session-old',
    );

    expect(retrieval.retrieve).toHaveBeenCalledTimes(2);
    expect(webSearch.search).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toEqual({
      sessionId: 'session-new',
      answer: '知识库里没有相关内容。',
      sources: [],
    });
    expect(sessions.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '加班餐补怎么报',
      '知识库里没有相关内容。',
      [],
    );
    expect(shortMemory.appendTurn).toHaveBeenCalled();
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      'session-new',
      '加班餐补怎么报',
      '知识库里没有相关内容。',
    );
  });

  it('kb_then_web：库不足时联网，结果进入 userTurn 且不用固定话术', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('公开信息显示 7.1 [示例]'));
    vi.stubGlobal('fetch', fetchMock);
    const {
      service,
      retrieval,
      queryRewrite,
      webSearch,
      sessions,
    } = createService({ OPENAI_API_KEY: 'key' }, []);
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb_then_web',
      label: '知识库，不足则联网',
      query: '今日汇率制度',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: true,
    });
    webSearch.search.mockResolvedValue({
      query: '今日汇率制度',
      items: [
        { title: '公开行情', url: 'https://example.com/a', snippet: '7.1' },
      ],
    });

    const result = await service.chat('今日汇率制度', 5, user(), 'session-old');

    expect(retrieval.retrieve).toHaveBeenCalledTimes(1);
    expect(webSearch.search).toHaveBeenCalledWith('今日汇率制度');
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages[0].content).toContain('知识库没有切题资料，不要编造内部制度');
    expect(body.messages[0].content).toContain('联网结果只作公开信息补充');
    expect(body.messages.at(-1)?.content).toBe(
      '联网结果：\n1. 公开行情\nhttps://example.com/a\n7.1\n\n用户问题：今日汇率制度',
    );
    expect(result.answer).toBe('公开信息显示 7.1 [示例]');
    expect(result.sources).toEqual([]);
    expect(sessions.appendTurn).toHaveBeenCalled();
  });

  it('kb_then_web：库切题时不联网', async () => {
    const fetchMock = vi.fn().mockResolvedValue(llmResponse('答案 [1]'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, queryRewrite, webSearch } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb_then_web',
      label: '知识库，不足则联网',
      query: '年假',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: true,
    });

    await service.chat('年假');

    expect(webSearch.search).not.toHaveBeenCalled();
  });

  it('联网无结果或报错时仍调 LLM，userTurn 带对应文案', async () => {
    const fetchMock = vi.fn().mockResolvedValue(llmResponse('不知道'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, queryRewrite, webSearch } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'web',
      label: '联网搜索',
      query: '今日天气',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: true,
    });
    webSearch.search.mockResolvedValue({
      query: '今日天气',
      items: [],
      error: '未配置 BOCHA_API_KEY，无法联网搜索',
    });

    await service.chat('今日天气');

    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.at(-1)?.content).toBe(
      '联网结果：\n未配置 BOCHA_API_KEY，无法联网搜索\n\n用户问题：今日天气',
    );
  });

  it('web 意图且没 Key：抛 503 且不落库', async () => {
    const { service, sessions, webSearch, retrieval, queryRewrite } =
      createService({});
    queryRewrite.classify.mockResolvedValue({
      intent: 'web',
      label: '联网搜索',
      query: '今日汇率',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: true,
    });

    await expect(service.chat('今日汇率')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(webSearch.search).toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('长期记忆命中：在 system 后插入记忆块，再放历史与 user', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '我是成都研发后端' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('答案 [1]'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, sessions, shortMemory, longMemory, queryRewrite } =
      createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    shortMemory.tryLoad.mockResolvedValue(history);
    longMemory.search.mockResolvedValue({
      user: ['用户是成都研发后端'],
      session: [],
    });
    longMemory.buildSystemMessage.mockReturnValue(
      '【用户长期记忆】\n- 用户是成都研发后端',
    );
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '年假几天',
      graphQueries: [],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });

    await service.chat('问题', 5, user(), 'session-old');

    expect(queryRewrite.classify).toHaveBeenCalledWith('问题', history);
    expect(longMemory.buildSystemMessage).toHaveBeenCalledWith({
      user: ['用户是成都研发后端'],
      session: [],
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
    expect(body.messages[1].content).toContain('【用户长期记忆】');
    expect(body.messages[2].content).toBe('我是成都研发后端');
  });

  it('无 user：不读历史、不查长期记忆、不写短记忆；classify 收到空历史', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, sessions, shortMemory, longMemory, queryRewrite } =
      createService({ OPENAI_API_KEY: 'key' });

    await service.chat('问题');

    expect(shortMemory.tryLoad).not.toHaveBeenCalled();
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(longMemory.search).not.toHaveBeenCalled();
    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(queryRewrite.classify).toHaveBeenCalledWith('问题', []);
    expect(longMemory.rememberTurn).not.toHaveBeenCalled();
  });

  it('kb 图谱：与知识库并行检索，图谱进入独立 system 且不参与 sources', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '之前的问题' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('发票是报销凭证 [1]。'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, sessions, shortMemory, longMemory, queryRewrite, graph } =
      createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    shortMemory.tryLoad.mockResolvedValue(history);
    longMemory.search.mockResolvedValue({
      user: ['用户是研发'],
      session: [],
    });
    longMemory.buildSystemMessage.mockReturnValue(
      '【用户长期记忆】\n- 用户是研发',
    );
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票', '报销'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    graph.retrieveForChat.mockResolvedValue({
      query: '发票 / 报销',
      entities: [
        { name: '发票', type: 'DOCUMENT', description: '报销凭证' },
        { name: '报销', type: null, description: null },
      ],
      relations: [{ source: '差旅', relation: '关联', target: '报销' }],
      documents: [{ documentId: 'doc-graph', title: '差旅报销制度' }],
    });
    const currentUser = user();

    const result = await service.chat(
      '发票如何报销',
      5,
      currentUser,
      'session-old',
    );

    expect(graph.retrieveForChat).toHaveBeenCalledWith(
      ['发票', '报销'],
      8,
      accessFromUser(currentUser),
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual([
      'system',
      'system',
      'system',
      'user',
      'user',
    ]);
    expect(body.messages[1].content).toContain('【用户长期记忆】');
    expect(body.messages[2].content).toContain('【本轮知识图谱】');
    expect(body.messages[2].content).toContain('关系：\n- 差旅 → 报销（关联）');
    expect(body.messages[2].content).toContain('来源文档：差旅报销制度');
    expect(body.messages[3].content).toBe('之前的问题');
    expect(body.messages[4].content).toContain('[1] 文档-a');
    expect(body.messages[4].content).not.toContain('差旅报销制度');
    expect(result.answer).toBe('发票是报销凭证 [1]。');
    expect(result.sources.map((source) => source.documentId)).toEqual([
      'doc-a',
    ]);
  });

  it('kb 图谱：知识库内容不足但图谱有实体时不用固定话术，图谱 system 交给模型', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('图谱显示发票与报销相关。'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, queryRewrite, graph } = createService(
      { OPENAI_API_KEY: 'key' },
      [],
    );
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    graph.retrieveForChat.mockResolvedValue({
      query: '发票',
      entities: [
        { name: '发票', type: 'DOCUMENT', description: '报销凭证' },
      ],
      relations: [],
      documents: [],
    });

    const result = await service.chat('发票如何报销', 5, user());

    expect(result.answer).toBe('图谱显示发票与报销相关。');
    expect(result.answer).not.toBe('知识库里没有相关内容。');
    expect(result.sources).toEqual([]);
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.map((m) => m.role)).toEqual(['system', 'system', 'user']);
    expect(body.messages[1].content).toContain('实体：发票');
  });

  it('kb 图谱：图谱无实体无关系时仍返回固定话术', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { service, queryRewrite, graph, sessions } = createService(
      {},
      [],
    );
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    graph.retrieveForChat.mockResolvedValue({
      query: '发票',
      entities: [],
      relations: [],
      documents: [],
    });

    const result = await service.chat('发票如何报销', 5, user(), 'session-old');

    expect(graph.retrieveForChat).toHaveBeenCalledTimes(1);
    expect(result.answer).toBe('知识库里没有相关内容。');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessions.appendTurn).toHaveBeenCalled();
  });

  it('kb 图谱：无 user 时即使 plan 带图谱词也不查图谱', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, queryRewrite, graph } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });

    await service.chat('发票如何报销');

    expect(graph.retrieveForChat).not.toHaveBeenCalled();
  });

  it('kb 图谱：有实体但无 Key 时抛 503 而不是固定话术', async () => {
    const { service, queryRewrite, graph, sessions } = createService({}, []);
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    graph.retrieveForChat.mockResolvedValue({
      query: '发票',
      entities: [
        { name: '发票', type: 'DOCUMENT', description: '报销凭证' },
      ],
      relations: [],
      documents: [],
    });

    await expect(service.chat('发票如何报销', 5, user())).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('kb 图谱：知识库检索与图谱检索并行发起', async () => {
    let resolveRetrieve!: (rows: ChunkHit[]) => void;
    let resolveGraph!: (hit: GraphChatHit) => void;
    const retrievePromise = new Promise<ChunkHit[]>((resolve) => {
      resolveRetrieve = resolve;
    });
    const graphPromise = new Promise<GraphChatHit>((resolve) => {
      resolveGraph = resolve;
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, retrieval, queryRewrite, graph } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'kb',
      label: '知识库',
      query: '发票如何报销',
      graphQueries: ['发票', '报销'],
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
    });
    retrieval.retrieve.mockReturnValue(retrievePromise);
    graph.retrieveForChat.mockReturnValue(graphPromise);

    const pending = service.chat('发票如何报销', 5, user());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(retrieval.retrieve).toHaveBeenCalledTimes(1);
    expect(graph.retrieveForChat).toHaveBeenCalledTimes(1);

    resolveRetrieve([hit('a')]);
    resolveGraph(emptyGraphHit('发票 / 报销'));
    await expect(pending).resolves.toMatchObject({ answer: '答案 [1]' });
  });

  it('非 kb 意图 allowGraph=false 时不查图谱', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('不客气')));
    const { service, queryRewrite, graph } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'chitchat',
      label: '闲聊',
      query: '谢谢',
      graphQueries: ['发票'],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: false,
    });

    await service.chat('谢谢', 5, user());

    expect(graph.retrieveForChat).not.toHaveBeenCalled();
  });

  it('默认返回不含 eval；includeEval 返回完整知识库快照', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service } = createService({ OPENAI_API_KEY: 'key' });

    const plain = await service.chat('年假怎么请', 5, user());
    expect('eval' in plain).toBe(false);

    const withEval = await service.chat('年假怎么请', 5, user(), undefined, {
      includeEval: true,
    });
    expect(withEval.eval).toMatchObject({
      question: '年假怎么请',
      answer: '答案 [1]',
      intent: 'kb',
      allowRetrieve: true,
      allowGraph: true,
      allowWeb: false,
      graphQueries: [],
      retrieveCount: 1,
      rewritten: false,
      graphUsed: false,
      webUsed: false,
      webSnippet: '',
    });
    expect(withEval.eval?.rawHits).toHaveLength(2);
    expect(withEval.eval?.gradedHits).toHaveLength(2);
    expect(withEval.eval?.rawHits[0]).toMatchObject({
      documentId: 'doc-a',
      documentTitle: '文档-a',
      excerpt: '正文-a',
    });
    expect(withEval.eval?.retrieveEval).toMatchObject({
      ok: true,
      reason: 'ok',
      query: '年假怎么请',
    });
  });

  it('persist=false 不写会话 / 短期记忆 / 长期记忆，仍返回快照', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, sessions, shortMemory, longMemory, retrieval } =
      createService({ OPENAI_API_KEY: 'key' });

    const result = await service.chat('年假怎么请', 5, user(), undefined, {
      persist: false,
      includeEval: true,
    });

    expect(retrieval.retrieve).toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(longMemory.rememberTurn).not.toHaveBeenCalled();
    expect(result.sessionId).toBeNull();
    expect(result.eval?.intent).toBe('kb');
  });

  it('固定话术 + includeEval：快照使用固定答案且无命中', async () => {
    const { service, sessions } = createService({}, []);

    const result = await service.chat('年会', 5, user(), 's-1', {
      persist: false,
      includeEval: true,
    });

    expect(sessions.appendTurn).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      sessionId: 's-1',
      answer: '知识库里没有相关内容。',
      sources: [],
    });
    expect(result.eval).toMatchObject({
      question: '年会',
      answer: '知识库里没有相关内容。',
      intent: 'kb',
      retrieveCount: 1,
      rawHits: [],
      gradedHits: [],
      webUsed: false,
    });
  });

  it('改写再查快照：retrieveCount=2、rewritten、retryQuery', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, queryRewrite, retrieval } = createService(
      { OPENAI_API_KEY: 'key' },
      [hit('b')],
    );
    queryRewrite.gradeHits
      .mockResolvedValueOnce({ ok: false, reason: 'irrelevant', text: '不切题' })
      .mockResolvedValueOnce({ ok: true, reason: 'relevant', text: '切题' });
    queryRewrite.rewriteAfterRetrieve.mockResolvedValue('新检索词');
    retrieval.retrieve
      .mockResolvedValueOnce([hit('a')])
      .mockResolvedValueOnce([hit('b')]);

    const result = await service.chat('加班餐补', 5, user(), undefined, {
      persist: false,
      includeEval: true,
    });

    expect(result.eval).toMatchObject({
      retrieveCount: 2,
      rewritten: true,
      retryQuery: '新检索词',
      retrieveEval: {
        ok: true,
        reason: 'retried_ok',
        retried: true,
        query: '加班餐补',
        retryQuery: '新检索词',
      },
    });
    expect(result.eval?.rawHits.map((h) => h.documentTitle)).toEqual(['文档-b']);
    expect(result.eval?.gradedHits.map((h) => h.documentTitle)).toEqual([
      '文档-b',
    ]);
  });

  it('web 意图快照：webUsed=true 且拼接 webSnippet', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('汇率 7.1')));
    const { service, queryRewrite, webSearch } = createService({
      OPENAI_API_KEY: 'key',
    });
    queryRewrite.classify.mockResolvedValue({
      intent: 'web',
      label: '联网搜索',
      query: '今天汇率',
      graphQueries: [],
      allowRetrieve: false,
      allowGraph: false,
      allowWeb: true,
    });
    webSearch.search.mockResolvedValue({
      query: '今天汇率',
      items: [
        { title: '汇率行情', url: 'https://example.com/rate', snippet: '7.1' },
      ],
    });

    const result = await service.chat('今天汇率', 5, user(), undefined, {
      persist: false,
      includeEval: true,
    });

    expect(result.eval).toMatchObject({
      allowRetrieve: false,
      allowWeb: true,
      webUsed: true,
      retrieveCount: 0,
      webSnippet: '汇率行情\nhttps://example.com/rate\n7.1',
    });
  });

  it('buildContext 不截断长正文（v20）', () => {
    const { service } = createService({});
    const longContent = `${'甲'.repeat(900)}\nTAIL_MARKER_V20`;
    const buildContext = (
      service as unknown as {
        buildContext: (hits: ChunkHit[]) => string;
      }
    ).buildContext.bind(service);

    const context = buildContext([
      { ...hit('x'), heading: '长章节', content: longContent },
    ]);

    expect(context).toBe(`[1] 文档-x / 长章节\n${longContent}`);
    expect(context).not.toContain('...');
  });
});
