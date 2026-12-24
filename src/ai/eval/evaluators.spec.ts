import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AGENT_EVALUATORS,
  completeness,
  falseHit,
  groundedness,
  hitAt5,
  intentMatch,
  precisionAt5,
  refusalQuality,
  rewriteLoop,
  toEvaluator,
  toolPolicy,
} from './evaluators.js';
import type { ChatEvalSnapshot, GoldenExpected } from './eval.types.js';

function output(
  overrides: Partial<ChatEvalSnapshot> = {},
): ChatEvalSnapshot {
  return {
    question: '问题',
    answer: '回答',
    intent: 'kb',
    allowRetrieve: true,
    allowGraph: true,
    allowWeb: false,
    graphQueries: [],
    retrieveCount: 1,
    rewritten: false,
    graphUsed: false,
    webUsed: false,
    rawHits: [],
    gradedHits: [],
    webSnippet: '',
    ...overrides,
  };
}

function hit(title: string) {
  return {
    documentId: `doc-${title}`,
    documentTitle: title,
    heading: null,
    score: 0.9,
    excerpt: `摘录-${title}`,
  };
}

function judgeResponse(payload: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: vi.fn().mockResolvedValue({
      choices: [{ message: { content: JSON.stringify(payload) } }],
    }),
    text: vi.fn().mockResolvedValue('judge-error'),
  } as unknown as Response;
}

const JUDGE_KEYS = [
  'OPENAI_API_KEY',
  'LLM_API_KEY',
  'DASHSCOPE_API_KEY',
  'OPENAI_BASE_URL',
  'LLM_BASE_URL',
  'MODEL_NAME',
  'LLM_MODEL',
  'EVAL_JUDGE_MODEL',
];

describe('evaluators', () => {
  beforeEach(() => {
    for (const key of JUDGE_KEYS) delete process.env[key];
  });

  afterEach(() => {
    for (const key of JUDGE_KEYS) delete process.env[key];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('确定性评测器', () => {
    it('intentMatch：匹配 / 不匹配 / 无期望', async () => {
      await expect(
        intentMatch({
          input: { question: '你好' },
          output: output({ intent: 'chitchat' }),
          expectedOutput: { intent: 'chitchat' },
        }),
      ).resolves.toMatchObject({ name: 'intent_match', value: 1 });
      await expect(
        intentMatch({
          input: { question: '你好' },
          output: output({ intent: 'web' }),
          expectedOutput: { intent: 'chitchat' },
        }),
      ).resolves.toMatchObject({
        name: 'intent_match',
        value: 0,
        comment: '期望 chitchat，实际 web',
      });
      const missing = await intentMatch({
        input: { question: '你好' },
        output: output(),
        expectedOutput: undefined,
      });
      expect(missing.value).toBeNull();
    });

    it('toolPolicy：约束全部满足 / 违规逐条记录', async () => {
      const pass = await toolPolicy({
        input: { question: 'q' },
        output: output({
          retrieveCount: 1,
          graphUsed: false,
          webUsed: false,
        }),
        expectedOutput: {
          intent: 'kb',
          requireRetrieve: true,
          forbidGraph: true,
          forbidWeb: true,
        },
      });
      expect(pass.value).toBe(1);

      const fail = await toolPolicy({
        input: { question: 'q' },
        output: output({
          retrieveCount: 1,
          graphUsed: true,
          webUsed: true,
        }),
        expectedOutput: {
          intent: 'chitchat',
          forbidRetrieve: true,
          forbidGraph: true,
          forbidWeb: true,
          requireWeb: true,
        },
      });
      expect(fail.value).toBe(0);
      expect(fail.comment).toContain('禁止检索');
      expect(fail.comment).toContain('禁止图谱');
      expect(fail.comment).toContain('禁止联网');

      const noWeb = await toolPolicy({
        input: { question: 'q' },
        output: output({ webUsed: false }),
        expectedOutput: { intent: 'web', requireWeb: true },
      });
      expect(noWeb.value).toBe(0);
      expect(noWeb.comment).toContain('应联网但未联网');

      const noRetrieve = await toolPolicy({
        input: { question: 'q' },
        output: output({ retrieveCount: 0 }),
        expectedOutput: { intent: 'kb', requireRetrieve: true },
      });
      expect(noRetrieve.value).toBe(0);
      expect(noRetrieve.comment).toContain('应检索但未检索');

      const missing = await toolPolicy({
        input: { question: 'q' },
        output: output(),
        expectedOutput: undefined,
      });
      expect(missing.value).toBeNull();
    });

    it('rewriteLoop：只对 expectRewrite 生效', async () => {
      const skipped = await rewriteLoop({
        input: { question: 'q' },
        output: output(),
        expectedOutput: { intent: 'kb' },
      });
      expect(skipped.value).toBeNull();

      const ok = await rewriteLoop({
        input: { question: 'q' },
        output: output({
          rewritten: true,
          retryQuery: '新词',
          retrieveEval: {
            ok: true,
            reason: 'retried_ok',
            text: '',
            retried: true,
            query: '旧词',
            retryQuery: '新词',
          },
        }),
        expectedOutput: { intent: 'kb', expectRewrite: true },
      });
      expect(ok.value).toBe(1);

      const same = await rewriteLoop({
        input: { question: 'q' },
        output: output({
          rewritten: true,
          retryQuery: '旧词',
          retrieveEval: {
            ok: true,
            reason: 'retried_ok',
            text: '',
            retried: true,
            query: '旧词',
            retryQuery: '旧词',
          },
        }),
        expectedOutput: { intent: 'kb', expectRewrite: true },
      });
      expect(same.value).toBe(0);
    });

    it('hitAt5 / precisionAt5：标题双向 includes', async () => {
      const expected: GoldenExpected = {
        intent: 'kb',
        relevantDocTitles: ['差旅'],
      };
      const withLongTitle = output({
        rawHits: [hit('差旅报销制度'), hit('其他文档')],
      });
      await expect(
        hitAt5({
          input: { question: 'q' },
          output: withLongTitle,
          expectedOutput: expected,
        }),
      ).resolves.toMatchObject({ name: 'hit_at_5', value: 1 });
      await expect(
        precisionAt5({
          input: { question: 'q' },
          output: withLongTitle,
          expectedOutput: expected,
        }),
      ).resolves.toMatchObject({
        name: 'precision_at_5',
        value: 0.5,
        comment: '相关 1/2',
      });

      // 金标比标题更长，也视为匹配（gold.includes(title)）
      const shortTitle = output({ rawHits: [hit('差旅')] });
      await expect(
        hitAt5({
          input: { question: 'q' },
          output: shortTitle,
          expectedOutput: {
            intent: 'kb',
            relevantDocTitles: ['差旅报销制度'],
          },
        }),
      ).resolves.toMatchObject({ value: 1 });

      const miss = await hitAt5({
        input: { question: 'q' },
        output: output({ rawHits: [hit('无关')] }),
        expectedOutput: expected,
      });
      expect(miss.value).toBe(0);
      expect(miss.comment).toContain('Top5=无关');

      const emptyTop = await precisionAt5({
        input: { question: 'q' },
        output: output({ rawHits: [] }),
        expectedOutput: expected,
      });
      expect(emptyTop).toMatchObject({
        value: 0,
        comment: '无召回',
      });

      const noGold = await hitAt5({
        input: { question: 'q' },
        output: output(),
        expectedOutput: { intent: 'kb' },
      });
      expect(noGold.value).toBeNull();
    });

    it('falseHit：仅空金标检查 gradedHits', async () => {
      const leaked = await falseHit({
        input: { question: 'q' },
        output: output({ gradedHits: [hit('差旅报销')] }),
        expectedOutput: { intent: 'kb', relevantDocTitles: [] },
      });
      expect(leaked.value).toBe(0);
      expect(leaked.comment).toContain('差旅报销');

      const clean = await falseHit({
        input: { question: 'q' },
        output: output({ gradedHits: [] }),
        expectedOutput: { intent: 'kb', relevantDocTitles: [] },
      });
      expect(clean.value).toBe(1);

      const nonEmptyGold = await falseHit({
        input: { question: 'q' },
        output: output({ gradedHits: [hit('差旅报销')] }),
        expectedOutput: { intent: 'kb', relevantDocTitles: ['差旅'] },
      });
      expect(nonEmptyGold.value).toBeNull();

      const noGold = await falseHit({
        input: { question: 'q' },
        output: output(),
        expectedOutput: { intent: 'kb' },
      });
      expect(noGold.value).toBeNull();
    });
  });

  describe('judge 评测器', () => {
    it('无 Key 时全部返回 null 分数', async () => {
      const args = {
        input: { question: 'q' },
        output: output(),
        expectedOutput: {
          intent: 'kb' as const,
          expectRefusal: true,
          keyPoints: ['张敏'],
          judgeGroundedness: true,
        },
      };
      const refusal = await refusalQuality(args);
      expect(refusal).toMatchObject({
        value: null,
        comment: '未配置评测模型',
      });
      const comp = await completeness(args);
      expect(comp).toMatchObject({
        value: null,
        comment: '未配置评测模型',
      });
      const ground = await groundedness(args);
      expect(ground).toMatchObject({
        value: null,
        comment: '未配置评测模型',
      });
    });

    it('refusalQuality：成功 / HTTP 失败 / 非法 JSON', async () => {
      process.env.OPENAI_API_KEY = 'test-key';
      process.env.OPENAI_BASE_URL = 'https://judge.example/v1';
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          judgeResponse({
            refused: true,
            fabricated: false,
            comment: '明确拒答',
          }),
        ),
      );
      const ok = await refusalQuality({
        input: { question: '年会' },
        output: output(),
        expectedOutput: { intent: 'kb', expectRefusal: true },
      });
      expect(ok).toMatchObject({
        name: 'refusal_quality',
        value: 1,
        comment: '已拒答：明确拒答',
      });

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(judgeResponse({}, false, 500)),
      );
      const httpFail = await refusalQuality({
        input: { question: '年会' },
        output: output(),
        expectedOutput: { intent: 'kb', expectRefusal: true },
      });
      expect(httpFail.value).toBeNull();
      expect(httpFail.comment).toContain('judge 失败');

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: vi.fn().mockResolvedValue({
            choices: [{ message: { content: '不是 JSON' } }],
          }),
          text: vi.fn().mockResolvedValue(''),
        }),
      );
      const badJson = await refusalQuality({
        input: { question: '年会' },
        output: output(),
        expectedOutput: { intent: 'kb', expectRefusal: true },
      });
      expect(badJson.value).toBeNull();
      expect(badJson.comment).toContain('不是合法 JSON');

      const skipped = await refusalQuality({
        input: { question: '年会' },
        output: output(),
        expectedOutput: { intent: 'kb' },
      });
      expect(skipped.value).toBeNull();
    });

    it('completeness：覆盖比例 / 禁用事实 / 过滤非金标条目', async () => {
      process.env.OPENAI_API_KEY = 'test-key';
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          judgeResponse({
            covered: ['张敏', '额外编造'],
            missing: ['加签', '另一个编造'],
            forbiddenHit: [],
            comment: '覆盖一半',
          }),
        ),
      );
      const partial = await completeness({
        input: { question: '差旅' },
        output: output(),
        expectedOutput: {
          intent: 'kb',
          keyPoints: ['张敏', '加签'],
          mustNotContain: ['王芳'],
        },
      });
      expect(partial.value).toBe(0.5);
      expect(partial.comment).toContain('缺 加签');
      expect(partial.comment).not.toContain('编造');

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          judgeResponse({
            covered: [],
            missing: [],
            forbiddenHit: ['王芳'],
            comment: '张冠李戴',
          }),
        ),
      );
      const forbidden = await completeness({
        input: { question: '发布' },
        output: output(),
        expectedOutput: {
          intent: 'kb',
          keyPoints: ['李明'],
          mustNotContain: ['王芳'],
        },
      });
      expect(forbidden.value).toBe(0);
      expect(forbidden.comment).toContain('误含：王芳');

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          judgeResponse({
            covered: [],
            missing: [],
            forbiddenHit: [],
            comment: '无禁用',
          }),
        ),
      );
      const onlyForbidden = await completeness({
        input: { question: '发布' },
        output: output(),
        expectedOutput: {
          intent: 'kb',
          mustNotContain: ['王芳'],
        },
      });
      expect(onlyForbidden.value).toBe(1);

      const skipped = await completeness({
        input: { question: 'q' },
        output: output(),
        expectedOutput: { intent: 'kb' },
      });
      expect(skipped.value).toBeNull();
    });

    it('groundedness：supported=1 / mixed=0.5 / fabricated=0 / 可关闭', async () => {
      process.env.OPENAI_API_KEY = 'test-key';
      const cases: Array<['supported' | 'mixed' | 'fabricated', number]> = [
        ['supported', 1],
        ['mixed', 0.5],
        ['fabricated', 0],
      ];
      for (const [verdict, value] of cases) {
        vi.stubGlobal(
          'fetch',
          vi
            .fn()
            .mockResolvedValue(
              judgeResponse({ verdict, comment: `judge-${verdict}` }),
            ),
        );
        const score = await groundedness({
          input: { question: 'q' },
          output: output(),
          expectedOutput: { intent: 'kb', judgeGroundedness: true },
        });
        expect(score.value).toBe(value);
        expect(score.comment).toContain(`judge-${verdict}`);
      }

      const skipped = await groundedness({
        input: { question: 'q' },
        output: output(),
        expectedOutput: { intent: 'kb', judgeGroundedness: false },
      });
      expect(skipped.value).toBeNull();
    });
  });

  describe('AGENT_EVALUATORS', () => {
    it('null 分数不写入实验，toEvaluator 返回空数组', async () => {
      const evaluator = toEvaluator(async () => ({
        name: 'skip_me',
        value: null,
      }));
      await expect(
        evaluator({
          input: { question: 'q' },
          output: output(),
          expectedOutput: { intent: 'kb' },
        }),
      ).resolves.toEqual([]);

      const keep = toEvaluator(async () => ({
        name: 'keep_me',
        value: 1,
        comment: 'ok',
      }));
      await expect(
        keep({
          input: { question: 'q' },
          output: output(),
          expectedOutput: { intent: 'kb' },
        }),
      ).resolves.toEqual([{ name: 'keep_me', value: 1, comment: 'ok' }]);
    });

    it('9 个评测器齐备，按金标跳过无对应期望的指标', async () => {
      expect(AGENT_EVALUATORS).toHaveLength(9);
      const scores = (
        await Promise.all(
          AGENT_EVALUATORS.map((fn) =>
            fn({
              input: { question: '你好' },
              output: output({
                intent: 'chitchat',
                allowRetrieve: false,
                allowGraph: false,
                allowWeb: false,
                retrieveCount: 0,
              }),
              expectedOutput: {
                intent: 'chitchat',
                forbidRetrieve: true,
                forbidGraph: true,
                forbidWeb: true,
                judgeGroundedness: false,
              },
            }),
          ),
        )
      ).flat();
      expect(scores.map((s) => s.name).sort()).toEqual([
        'intent_match',
        'tool_policy',
      ]);
      expect(scores.every((s) => s.value != null)).toBe(true);
    });
  });
});
