import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import {
  buildDegradedDraft,
  buildIntakePrompt,
  INTAKE_SOURCE_CHAR_BUDGET,
  INTAKE_SYSTEM_PROMPT,
  IntakeDraftService,
  normalizeIntakeDraft,
} from './intake-draft.service.js';

function createService(config: Record<string, string | undefined>) {
  const configService = {
    get: vi.fn((key: string, fallback?: unknown) =>
      config[key] !== undefined ? config[key] : fallback,
    ),
  };
  return new IntakeDraftService(configService as unknown as ConfigService);
}

function llmResponse(content: unknown) {
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { content } }],
    }),
    text: async () => '',
  } as Response;
}

function jsonDraft(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    title: '差旅报销规定',
    summary: '出差报销说明',
    content: '# 差旅报销规定\n\n出差结束后 7 个工作日内提交。',
    tags: ['#报销', '差旅', '报销'],
    ...overrides,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IntakeDraftService 提示词与降级草稿', () => {
  it('提示词包含来源分隔与不得编造约束', () => {
    const prompt = buildIntakePrompt({
      text: '请帮我整理报销要求',
      files: [{ name: '报销单.pdf', content: '# 报销单\n金额 100 元' }],
    });

    expect(INTAKE_SYSTEM_PROMPT).toContain('不得编造');
    expect(prompt.content).toContain('<source type="text">');
    expect(prompt.content).toContain('<source type="file" name="报销单.pdf">');
    expect(prompt.content).toContain('金额 100 元');
    expect(prompt.truncated).toBe(false);
  });

  it('来源超出预算时截断并标记 truncated', () => {
    const prompt = buildIntakePrompt({
      text: 'a'.repeat(INTAKE_SOURCE_CHAR_BUDGET + 100),
      files: [],
    });

    expect(prompt.truncated).toBe(true);
    expect(prompt.content.length).toBeLessThan(INTAKE_SOURCE_CHAR_BUDGET + 100);
  });

  it('降级草稿取用户首行标题、拼接正文、不伪造标签', () => {
    const draft = buildDegradedDraft({
      text: '  第一行标题\n第二行说明  ',
      files: [{ name: '附件.pdf', content: '附件正文' }],
    });

    expect(draft.title).toBe('第一行标题');
    expect(draft.content).toContain('第一行标题');
    expect(draft.content).toContain('## 附件.pdf');
    expect(draft.content).toContain('附件正文');
    expect(draft.tags).toEqual([]);
  });

  it('降级草稿无文字时用首个文件名作标题', () => {
    const draft = buildDegradedDraft({
      text: '',
      files: [{ name: '会议纪要.docx', content: '会议内容' }],
    });

    expect(draft.title).toBe('会议纪要');
    expect(draft.summary.length).toBeLessThanOrEqual(120);
  });

  it('规范化模型输出：截断标题/摘要、清洗标签', () => {
    const draft = normalizeIntakeDraft({
      title: ` ${'标'.repeat(210)} `,
      summary: '摘'.repeat(520),
      content: ' 正文 ',
      tags: ['#a', 'a', '', 'b'.repeat(30)],
    });

    expect(draft.title.length).toBe(200);
    expect(draft.summary.length).toBe(500);
    expect(draft.content).toBe('正文');
    expect(draft.tags).toEqual(['a', 'b'.repeat(20)]);
  });

  it('空来源不调用 LLM，直接返回降级草稿', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const service = createService({ LLM_API_KEY: 'key' });

    const result = await service.generate({ text: '   ', files: [] });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.aiError).toBeTruthy();
    expect(result.draft.content).toBe('');
  });
});

describe('IntakeDraftService 模型调用', () => {
  it('正常返回合法 JSON 时解析为草稿', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(llmResponse(jsonDraft()));
    const service = createService({
      LLM_API_KEY: 'key',
      LLM_BASE_URL: 'https://llm.example.com/v1',
      LLM_MODEL: 'test-model',
    });

    const result = await service.generate({
      text: '出差结束后 7 天内报销',
      files: [],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(result.aiError).toBeUndefined();
    expect(result.draft.title).toBe('差旅报销规定');
    expect(result.draft.tags).toEqual(['报销', '差旅']);
    const body = JSON.parse(
      (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
    ) as Record<string, unknown>;
    expect(body.response_format).toEqual({ type: 'json_object' });
  });

  it('非法 JSON 重试一次后成功', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(llmResponse('不是 JSON'))
      .mockResolvedValueOnce(llmResponse(jsonDraft()));
    const service = createService({ LLM_API_KEY: 'key' });

    const result = await service.generate({
      text: '报销要求',
      files: [],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.aiError).toBeUndefined();
    expect(result.draft.title).toBe('差旅报销规定');
  });

  it('两次输出都不合法时返回原文降级草稿', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(llmResponse(jsonDraft({ title: '' })));
    const service = createService({ LLM_API_KEY: 'key' });

    const result = await service.generate({
      text: '我手写的说明\n包含 7 天期限',
      files: [{ name: 'a.txt', content: '附件内容' }],
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.aiError).toContain('AI 整理失败');
    expect(result.draft.title).toBe('我手写的说明');
    expect(result.draft.content).toContain('附件内容');
    expect(result.draft.tags).toEqual([]);
  });

  it('未配置 API Key 时返回降级草稿且不发请求', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const service = createService({ LLM_API_KEY: '', OPENAI_API_KEY: '' });

    const result = await service.generate({
      text: '只有文字',
      files: [],
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.aiError).toContain('AI 服务未配置');
    expect(result.draft.content).toBe('只有文字');
  });

  it('模型接口非 2xx 时降级并带上可读原因', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'service unavailable',
    } as Response);
    const service = createService({ LLM_API_KEY: 'key' });

    const result = await service.generate({ text: '说明', files: [] });

    expect(result.aiError).toContain('503');
    expect(result.draft.content).toBe('说明');
  });
});

describe('IntakeDraftService 链接来源与核心观点', () => {
  it('提示词包含链接来源标签与平台/标题/类型信息', () => {
    const prompt = buildIntakePrompt({
      text: '',
      files: [],
      links: [
        {
          platformLabel: 'B站',
          title: '一小时搞懂 RAG',
          author: '知识UP主',
          durationSeconds: 3600,
          url: 'https://www.bilibili.com/video/BV1xx411c7mD',
          contentKind: 'video',
          transcriptSource: 'subtitle',
          content: '# 一小时搞懂 RAG\n\n第一句字幕',
        },
      ],
    });

    expect(prompt.content).toContain('type="link"');
    expect(prompt.content).toContain('platform="B站"');
    expect(prompt.content).toContain('name="一小时搞懂 RAG"');
    expect(prompt.content).toContain('kind="video"');
    expect(prompt.content).toContain('第一句字幕');
    expect(prompt.truncated).toBe(false);
  });

  it('规范化模型输出的 corePoints：去重、截断、最多 5 条', () => {
    const points = Array.from({ length: 7 }, (_, index) => ` 观点${index + 1} `);
    const draft = normalizeIntakeDraft({
      title: '视频速览',
      summary: '摘要',
      content: '正文',
      tags: [],
      corePoints: [...points, '观点1', ''],
    });

    expect(draft.corePoints).toEqual([
      '观点1',
      '观点2',
      '观点3',
      '观点4',
      '观点5',
    ]);
  });

  it('模型未给出 corePoints 时从正文核心观点小节提取', () => {
    const draft = normalizeIntakeDraft({
      title: '视频速览',
      summary: '摘要',
      content:
        '## 核心观点\n\n- 第一点\n- 第二点\n\n## 详情\n\n详细内容',
      tags: [],
    });

    expect(draft.corePoints).toEqual(['第一点', '第二点']);
  });

  it('降级草稿在仅链接来源时使用链接标题与内容生成速览', () => {
    const draft = buildDegradedDraft({
      text: 'https://www.bilibili.com/video/BV1xx411c7mD',
      files: [],
      links: [
        {
          platformLabel: 'B站',
          title: '一小时搞懂 RAG',
          url: 'https://www.bilibili.com/video/BV1xx411c7mD',
          contentKind: 'video',
          content:
            '# 一小时搞懂 RAG\n\n第一句字幕讲清楚了检索增强生成的基本流程。第二句字幕强调了评估的重要性。',
        },
      ],
    });

    expect(draft.title).toBe('一小时搞懂 RAG');
    expect(draft.content).toContain('## 一小时搞懂 RAG');
    expect(draft.corePoints && draft.corePoints.length).toBeGreaterThan(0);
    expect(draft.tags).toEqual([]);
  });
});
