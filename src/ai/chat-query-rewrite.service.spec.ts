import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChatQueryRewriteService,
  type HitGrade,
} from './chat-query-rewrite.service.js';
import type { WorkingMessage } from './chat-memory.util.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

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

function hit(overrides: Partial<ChunkHit> = {}): ChunkHit {
  return {
    chunkId: 'c-1',
    documentId: 'doc-1',
    documentTitle: '差旅报销制度',
    content: '出差前需提交申请。',
    heading: '报销流程',
    score: 0.876,
    ...overrides,
  };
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

  describe('classify', () => {
    it('无 LLM Key：回退 kb 且不调 LLM', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(createConfig());

      await expect(
        service.classify('那这个找谁？', history),
      ).resolves.toEqual({
        intent: 'kb',
        label: '知识库',
        query: '那这个找谁？',
        graphQueries: [],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('有 Key 无历史也调用 LLM，请求体正确', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        completion(
          JSON.stringify({
            intent: 'kb',
            standalone_query: '出差五千找谁加签',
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

      await expect(service.classify('那这个找谁？', [])).resolves.toEqual({
        intent: 'kb',
        label: '知识库',
        query: '出差五千找谁加签',
        graphQueries: [],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      });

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
      expect(body.messages[0].content).toContain('意图与检索改写器');
      expect(body.messages[0].content).toContain('graph_queries');
      expect(body.messages[1].content).toBe('当前问题：那这个找谁？');
    });

    it('有历史时 user 内容带压缩后的对话', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        completion(
          JSON.stringify({
            intent: 'kb',
            standalone_query: '出差五千找谁加签',
          }),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await service.classify('那这个找谁？', history);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.messages[1].content).toContain(
        '用户：出差预估费用超过五千谁还要加签？',
      );
      expect(body.messages[1].content).toContain('助手：需要总监加签 [1]。');
      expect(body.messages[1].content).toContain('当前问题：那这个找谁？');
    });

    it.each([
      ['chitchat', '闲聊', false, false],
      ['profile', '个人偏好', false, false],
      ['kb', '知识库', true, false],
      ['web', '联网搜索', false, true],
      ['kb_then_web', '知识库，不足则联网', true, true],
    ] as const)(
      '意图 %s 映射为正确开关',
      async (intent, label, allowRetrieve, allowWeb) => {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue(
            completion(
              JSON.stringify({ intent, standalone_query: '独立查询' }),
            ),
          ),
        );
        const service = new ChatQueryRewriteService(
          createConfig({ OPENAI_API_KEY: 'key' }),
        );

        await expect(service.classify('原问题', [])).resolves.toEqual({
          intent,
          label,
          query: '独立查询',
          graphQueries: [],
          allowRetrieve,
          allowGraph: allowRetrieve,
          allowWeb,
        });
      },
    );

    it('kb / kb_then_web 解析 graph_queries 并 trim / 过滤空串', async () => {
      for (const intent of ['kb', 'kb_then_web'] as const) {
        vi.stubGlobal(
          'fetch',
          vi.fn().mockResolvedValue(
            completion(
              JSON.stringify({
                intent,
                standalone_query: '发票如何报销',
                graph_queries: [' 发票 ', '', '报销', '差旅'],
              }),
            ),
          ),
        );
        const service = new ChatQueryRewriteService(
          createConfig({ OPENAI_API_KEY: 'key' }),
        );

        await expect(service.classify('发票如何报销', [])).resolves.toMatchObject(
          {
            intent,
            query: '发票如何报销',
            graphQueries: ['发票', '报销', '差旅'],
            allowRetrieve: true,
            allowGraph: true,
          },
        );
      }
    });

    it('非 kb 意图即使模型返回 graph_queries 也清空', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(
            JSON.stringify({
              intent: 'web',
              standalone_query: '今日汇率',
              graph_queries: ['发票', '报销'],
            }),
          ),
        ),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.classify('汇率多少', [])).resolves.toMatchObject({
        intent: 'web',
        graphQueries: [],
        allowRetrieve: false,
        allowGraph: false,
        allowWeb: true,
      });
    });

    it('graph_queries 类型非法时整体回退 kb', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(
            JSON.stringify({
              intent: 'kb',
              standalone_query: '发票如何报销',
              graph_queries: '发票',
            }),
          ),
        ),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.classify('发票如何报销', [])).resolves.toEqual({
        intent: 'kb',
        label: '知识库',
        query: '发票如何报销',
        graphQueries: [],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      });
    });

    it('standalone_query 空白回退原问题，代码围栏 JSON 可解析', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(
            '```json\n{"intent":"chitchat","standalone_query":"  "}\n```',
          ),
        ),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.classify('原问题', history)).resolves.toEqual({
        intent: 'chitchat',
        label: '闲聊',
        query: '原问题',
        graphQueries: [],
        allowRetrieve: false,
        allowGraph: false,
        allowWeb: false,
      });
    });

    it('非 2xx / 网络异常 / 非 JSON / 非法字段都回退 kb', async () => {
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );
      const fallback = {
        intent: 'kb',
        label: '知识库',
        query: '原问题',
        graphQueries: [],
        allowRetrieve: true,
        allowGraph: true,
        allowWeb: false,
      };

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(completion('err', false, 500)),
      );
      await expect(service.classify('原问题', history)).resolves.toEqual(
        fallback,
      );

      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
      await expect(service.classify('原问题', history)).resolves.toEqual(
        fallback,
      );

      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(completion('not-json')));
      await expect(service.classify('原问题', history)).resolves.toEqual(
        fallback,
      );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(JSON.stringify({ intent: 'other', standalone_query: 'q' })),
        ),
      );
      await expect(service.classify('原问题', history)).resolves.toEqual(
        fallback,
      );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(JSON.stringify({ intent: 'kb', standalone_query: 123 })),
        ),
      );
      await expect(service.classify('原问题', history)).resolves.toEqual(
        fallback,
      );
    });
  });

  describe('rewrite（兼容方法）', () => {
    it('映射 classify 结果为 query / needRetrieve', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(
            JSON.stringify({
              intent: 'web',
              standalone_query: '今日汇率',
            }),
          ),
        ),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.rewrite('汇率多少', history)).resolves.toEqual({
        query: '今日汇率',
        needRetrieve: false,
      });
    });
  });

  describe('gradeHits', () => {
    it('空命中直接返回 empty，不调 LLM', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.gradeHits('问题', [])).resolves.toEqual({
        ok: false,
        reason: 'empty',
        text: '未检索到资料',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('无 LLM Key：有召回直接放行', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(createConfig());

      await expect(service.gradeHits('问题', [hit()])).resolves.toEqual({
        ok: true,
        reason: 'relevant',
        text: '有召回（未配置评估模型）',
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('切题：请求体带命中摘要，返回 relevant', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        completion(JSON.stringify({ relevant: true, reason: '同一制度' })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.gradeHits('差旅怎么报销', [hit()])).resolves.toEqual({
        ok: true,
        reason: 'relevant',
        text: '同一制度',
      });

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        temperature: number;
        response_format: { type: string };
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.temperature).toBe(0);
      expect(body.response_format).toEqual({ type: 'json_object' });
      expect(body.messages[0].content).toContain('检索评估员');
      expect(body.messages[1].content).toContain('用户问题：差旅怎么报销');
      expect(body.messages[1].content).toContain(
        '1. 差旅报销制度 / 报销流程（分=0.88）',
      );
      expect(body.messages[1].content).toContain('出差前需提交申请。');
    });

    it('不切题 / 理由空白兜底', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(JSON.stringify({ relevant: false, reason: '  ' })),
        ),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.gradeHits('问题', [hit()])).resolves.toEqual({
        ok: false,
        reason: 'irrelevant',
        text: '资料不切题',
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          completion(JSON.stringify({ relevant: true, reason: '' })),
        ),
      );
      await expect(service.gradeHits('问题', [hit()])).resolves.toEqual({
        ok: true,
        reason: 'relevant',
        text: '资料切题',
      });
    });

    it('非有限 score 显示为 -；超过 5 条只摘要前 5 条', async () => {
      const hits = Array.from({ length: 6 }, (_, i) =>
        hit({ documentTitle: `文档${i + 1}`, score: i === 0 ? NaN : i }),
      );
      const fetchMock = vi.fn().mockResolvedValue(
        completion(JSON.stringify({ relevant: true, reason: 'ok' })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await service.gradeHits('问题', hits);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        messages: Array<{ content: string }>;
      };
      expect(body.messages[1].content).toContain('文档1 / 报销流程（分=-）');
      expect(body.messages[1].content).toContain('5. 文档5');
      expect(body.messages[1].content).not.toContain('6. 文档6');
    });

    it('评估失败按有召回放行', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new Error('boom')),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(service.gradeHits('问题', [hit()])).resolves.toEqual({
        ok: true,
        reason: 'relevant',
        text: '评估失败，按有召回处理',
      });
    });
  });

  describe('rewriteAfterRetrieve', () => {
    const grade: HitGrade = {
      ok: false,
      reason: 'irrelevant',
      text: '资料不切题',
    };

    it('无 LLM Key：回退原问题', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(createConfig());

      await expect(
        service.rewriteAfterRetrieve('加班餐补怎么报', '加班餐补', grade, []),
      ).resolves.toBe('加班餐补怎么报');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('成功：请求体带上不足原因和上次命中，返回新 query', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        completion(JSON.stringify({ query: '加班餐费补贴申请流程' })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(
        service.rewriteAfterRetrieve(
          '加班餐补怎么报',
          '加班餐补',
          grade,
          [hit(), hit({ documentTitle: '文档2' }), hit({ documentTitle: '文档3' }), hit({ documentTitle: '文档4' })],
        ),
      ).resolves.toBe('加班餐费补贴申请流程');

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.messages[0].content).toContain('检索改写器');
      expect(body.messages[1].content).toContain('用户问题：加班餐补怎么报');
      expect(body.messages[1].content).toContain('上次检索词：加班餐补');
      expect(body.messages[1].content).toContain('不足原因：资料不切题');
      expect(body.messages[1].content).toContain('上次命中（不切题）');
      expect(body.messages[1].content).toContain('3. 文档3');
      expect(body.messages[1].content).not.toContain('4. 文档4');
    });

    it('无命中时提示上次无命中', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        completion(JSON.stringify({ query: '新检索词' })),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await service.rewriteAfterRetrieve('问题', '旧词', grade, []);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        messages: Array<{ content: string }>;
      };
      expect(body.messages[1].content).toContain('上次无命中。');
      expect(body.messages[1].content).not.toContain('上次命中（不切题）');
    });

    it('返回与上次相同或空白时回退原问题', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(completion(JSON.stringify({ query: '旧词' }))),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );
      await expect(
        service.rewriteAfterRetrieve('问题', '旧词', grade, []),
      ).resolves.toBe('问题');

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(completion(JSON.stringify({ query: '   ' }))),
      );
      await expect(
        service.rewriteAfterRetrieve('问题', '旧词', grade, []),
      ).resolves.toBe('问题');
    });

    it('原问题与上次相同且改写失败时返回空串', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new Error('boom')),
      );
      const service = new ChatQueryRewriteService(
        createConfig({ OPENAI_API_KEY: 'key' }),
      );

      await expect(
        service.rewriteAfterRetrieve(' 加班餐补 ', '加班餐补', grade, []),
      ).resolves.toBe('');
    });
  });

  it('gradeHits / 改写摘要保留完整多行正文且 prompt 改为正文（v20）', async () => {
    const longContent = `  ${'甲'.repeat(200)}\n第二行 TAIL_MARKER_V20\n第三行  `;
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        completion(JSON.stringify({ relevant: true, reason: 'ok' })),
      );
    vi.stubGlobal('fetch', fetchMock);
    const service = new ChatQueryRewriteService(
      createConfig({ OPENAI_API_KEY: 'key' }),
    );

    await service.gradeHits('问题', [hit({ content: longContent })]);
    await service.rewriteAfterRetrieve(
      '问题',
      '旧词',
      { ok: false, reason: 'irrelevant', text: '不切题' },
      [hit({ content: longContent })],
    );

    for (const call of fetchMock.mock.calls) {
      const [, init] = call as [string, RequestInit];
      const body = JSON.parse(init.body as string) as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(body.messages[1].content).toContain(
        `${'甲'.repeat(200)}\n第二行 TAIL_MARKER_V20\n第三行`,
      );
      expect(body.messages[1].content).not.toContain('甲甲甲...');
    }
    const [, gradeInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const gradeBody = JSON.parse(gradeInit.body as string) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(gradeBody.messages[0].content).toContain(
      '只根据给定标题和正文判断',
    );
  });
});
