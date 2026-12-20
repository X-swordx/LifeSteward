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
import type { ChatQueryRewriteService } from './chat-query-rewrite.service.js';
import type { WorkingMessage } from './chat-memory.util.js';
import type { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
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
    rewrite: vi.fn(async (question: string) => ({
      query: question,
      needRetrieve: true,
    })),
  };
  const service = new AiChatService(
    createConfig(configValues),
    retrieval as unknown as HybridRetrievalService,
    sessions as unknown as ChatSessionService,
    shortMemory as unknown as ChatShortMemoryService,
    longMemory as unknown as ChatLongMemoryService,
    queryRewrite as unknown as ChatQueryRewriteService,
  );
  return {
    service,
    retrieval,
    sessions,
    shortMemory,
    longMemory,
    queryRewrite,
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
    const { service, retrieval, sessions } = createService({
      OPENAI_API_KEY: 'key',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.chat('   ')).resolves.toEqual({
      sessionId: null,
      answer: '请输入问题。',
      sources: [],
    });
    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sessions.appendTurn).not.toHaveBeenCalled();
  });

  it('检索无结果时返回固定话术，即使没配 Key 也不 503', async () => {
    const { service, sessions } = createService({}, []);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(service.chat('年假')).resolves.toEqual({
      sessionId: null,
      answer: '知识库里没有相关内容。',
      sources: [],
    });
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
    const { service, sessions } = createService({}, []);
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

  it('Redis 命中历史：改写后检索，历史进入 LLM messages 并写短记忆', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '出差五千谁加签' },
      { role: 'assistant', content: '总监 [1]' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('找总监加签 [1]'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, sessions, shortMemory, longMemory, queryRewrite } =
      createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.rewrite.mockResolvedValue({
      query: '出差五千找谁加签',
      needRetrieve: true,
    });
    const currentUser = user();

    const result = await service.chat('那这个找谁？', 5, currentUser, 'session-old');

    expect(shortMemory.tryLoad).toHaveBeenCalledWith('u-1', 'session-old');
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(queryRewrite.rewrite).toHaveBeenCalledWith('那这个找谁？', history);
    expect(retrieval.retrieve).toHaveBeenCalledWith(
      '出差五千找谁加签',
      5,
      currentUser,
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

  it('改写 needRetrieve=false：跳过检索，以纯用户问题调 LLM 并正常落记忆', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '之前的问题' },
      { role: 'assistant', content: '之前的回答' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('不客气'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, retrieval, sessions, shortMemory, longMemory, queryRewrite } =
      createService({ OPENAI_API_KEY: 'key' });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    shortMemory.tryLoad.mockResolvedValue(history);
    queryRewrite.rewrite.mockResolvedValue({
      query: '好的谢谢',
      needRetrieve: false,
    });

    const result = await service.chat('好的谢谢', 5, user(), 'session-old');

    expect(retrieval.retrieve).not.toHaveBeenCalled();
    expect(longMemory.search).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '好的谢谢',
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as { messages: Array<{ role: string; content: string }> };
    expect(body.messages.at(-1)?.content).toBe('用户问题：好的谢谢');
    expect(body.messages.at(-1)?.content).not.toContain('没有召回');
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

  it('长期记忆命中：在 system 后插入记忆块，再放历史与 user', async () => {
    const history: WorkingMessage[] = [
      { role: 'user', content: '我是成都研发后端' },
    ];
    const fetchMock = vi
      .fn()
      .mockResolvedValue(llmResponse('答案 [1]'));
    vi.stubGlobal('fetch', fetchMock);
    const { service, sessions, shortMemory, longMemory } = createService({
      OPENAI_API_KEY: 'key',
    });
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });
    shortMemory.tryLoad.mockResolvedValue(history);
    longMemory.search.mockResolvedValue({
      user: ['用户是成都研发后端'],
      session: [],
    });
    longMemory.buildSystemMessage.mockReturnValue('【用户长期记忆】\n- 用户是成都研发后端');

    await service.chat('问题', 5, user(), 'session-old');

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

  it('无命中固定话术分支：已登录时写短记忆与 rememberTurn', async () => {
    const { service, sessions, shortMemory, longMemory } = createService(
      {},
      [],
    );
    sessions.appendTurn.mockResolvedValue({ id: 'session-old' });

    await service.chat('年假', 5, user(), 'session-old');

    expect(shortMemory.appendTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      [],
      '年假',
      '知识库里没有相关内容。',
    );
    expect(longMemory.rememberTurn).toHaveBeenCalledWith(
      'u-1',
      'session-old',
      '年假',
      '知识库里没有相关内容。',
    );
  });

  it('无 user：不读历史、不查长期记忆、不写短记忆', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(llmResponse('答案 [1]')));
    const { service, sessions, shortMemory, longMemory, queryRewrite } =
      createService({ OPENAI_API_KEY: 'key' });

    await service.chat('问题');

    expect(shortMemory.tryLoad).not.toHaveBeenCalled();
    expect(sessions.listRecentMessages).not.toHaveBeenCalled();
    expect(longMemory.search).not.toHaveBeenCalled();
    expect(shortMemory.appendTurn).not.toHaveBeenCalled();
    expect(queryRewrite.rewrite).toHaveBeenCalledWith('问题', []);
    expect(longMemory.rememberTurn).not.toHaveBeenCalled();
  });
});
