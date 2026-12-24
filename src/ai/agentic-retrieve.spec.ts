import { describe, expect, it, vi } from 'vitest';
import {
  retrieveAndGrade,
  retrieveUntilRelevant,
  type RetrieveEval,
} from './agentic-retrieve.js';
import type { HitGrade } from './chat-query-rewrite.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import type { AuthUser } from '../auth/auth-user.interface.js';

function hit(id = 'doc-1'): ChunkHit {
  return {
    chunkId: `c-${id}`,
    documentId: id,
    documentTitle: `文档-${id}`,
    content: '正文内容',
    heading: null,
    score: 0.8,
  };
}

const user = { userId: 'u-1' } as AuthUser;

function setup(options: {
  hits?: ChunkHit[] | Error;
  grades?: HitGrade[];
  rewrite?: string;
} = {}) {
  const retrieve = vi.fn(async () => {
    if (options.hits instanceof Error) throw options.hits;
    return options.hits ?? [hit()];
  });
  const grades = options.grades ?? [
    { ok: true, reason: 'relevant' as const, text: '资料切题' },
  ];
  const gradeHits = vi
    .fn()
    .mockImplementation(async (_question: string) => {
      const index = gradeHits.mock.calls.length - 1;
      return grades[Math.min(index, grades.length - 1)];
    });
  const rewriteAfterRetrieve = vi
    .fn()
    .mockResolvedValue(options.rewrite ?? '改写后的检索词');
  const retrieval = { retrieve } as never;
  const rewrite = { gradeHits, rewriteAfterRetrieve } as never;
  return { retrieve, gradeHits, rewriteAfterRetrieve, retrieval, rewrite };
}

describe('retrieveAndGrade', () => {
  it('首轮切题：传递 query / topK / user，hits 为 rawHits', async () => {
    const deps = setup();
    const raw = hit();
    deps.retrieve.mockResolvedValue([raw]);

    const result = await retrieveAndGrade({
      question: '原问题',
      query: '  检索词  ',
      topK: 5,
      user,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });

    expect(deps.retrieve).toHaveBeenCalledWith('检索词', 5, user);
    expect(deps.gradeHits).toHaveBeenCalledWith('原问题', [raw]);
    expect(result).toMatchObject({
      rawHits: [raw],
      hits: [raw],
      usedQuery: '检索词',
      grade: { ok: true, reason: 'relevant' },
      eval: {
        ok: true,
        reason: 'ok',
        text: '资料切题',
        retried: false,
        query: '检索词',
      },
    });
    expect('retryQuery' in result.eval).toBe(false);
  });

  it('空 query 回退 question', async () => {
    const deps = setup();
    const result = await retrieveAndGrade({
      question: '原问题',
      query: '   ',
      topK: 3,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(deps.retrieve).toHaveBeenCalledWith('原问题', 3, undefined);
    expect(result.usedQuery).toBe('原问题');
  });

  it('不切题：hits 为空但保留 rawHits', async () => {
    const raw = hit();
    const deps = setup({
      hits: [raw],
      grades: [
        { ok: false, reason: 'irrelevant', text: '资料不切题' },
      ],
    });
    const result = await retrieveAndGrade({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.rawHits).toEqual([raw]);
    expect(result.hits).toEqual([]);
    expect(result.eval).toMatchObject({
      ok: false,
      reason: 'irrelevant',
      text: '资料不切题',
      retried: false,
      query: '词',
    });
  });

  it('再查切题：eval.query 为首轮、retryQuery 为新词', async () => {
    const raw = hit();
    const deps = setup({
      hits: [raw],
      grades: [
        { ok: true, reason: 'relevant', text: '资料切题' },
      ],
    });
    const result = await retrieveAndGrade({
      question: '问题',
      query: '新词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
      retried: true,
      previousQuery: '旧词',
    });
    expect(result.eval).toEqual({
      ok: true,
      reason: 'retried_ok',
      text: '已改写再查，资料切题',
      retried: true,
      query: '旧词',
      retryQuery: '新词',
    });
    expect(result.hits).toEqual([raw]);
  });

  it('检索失败返回 error，不调用评估', async () => {
    const deps = setup({ hits: new Error('es down') });
    const result = await retrieveAndGrade({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(deps.gradeHits).not.toHaveBeenCalled();
    expect(result.rawHits).toEqual([]);
    expect(result.hits).toEqual([]);
    expect(result.grade).toEqual({
      ok: false,
      reason: 'empty',
      text: '检索失败：es down',
    });
    expect(result.eval).toEqual({
      ok: false,
      reason: 'error',
      text: '检索失败',
      retried: false,
      query: '词',
    });
  });
});

describe('retrieveUntilRelevant', () => {
  it('首轮切题即停，不调改写', async () => {
    const deps = setup();
    const evals: RetrieveEval[] = [];
    const onRewrite = vi.fn();

    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      user,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
      onEval: (e) => evals.push(e),
      onRewrite,
    });

    expect(deps.retrieve).toHaveBeenCalledTimes(1);
    expect(deps.rewriteAfterRetrieve).not.toHaveBeenCalled();
    expect(onRewrite).not.toHaveBeenCalled();
    expect(evals.map((e) => e.reason)).toEqual(['ok']);
    expect(result.eval.reason).toBe('ok');
  });

  it('首轮 error 直接停，不调改写', async () => {
    const deps = setup({ hits: new Error('boom') });
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(deps.rewriteAfterRetrieve).not.toHaveBeenCalled();
    expect(result.eval.reason).toBe('error');
    expect(result.hits).toEqual([]);
  });

  it('首轮不切题 → 改写 → 第二次切题', async () => {
    const first = hit('doc-1');
    const second = hit('doc-2');
    const deps = setup({
      grades: [
        { ok: false, reason: 'irrelevant', text: '资料不切题' },
        { ok: true, reason: 'relevant', text: '资料切题' },
      ],
    });
    deps.retrieve
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second]);
    deps.rewriteAfterRetrieve.mockResolvedValue('新词');
    const evals: RetrieveEval[] = [];
    const rewrites: string[] = [];

    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '旧词',
      topK: 5,
      user,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
      onEval: (e) => evals.push(e),
      onRewrite: (q) => rewrites.push(q),
    });

    expect(deps.rewriteAfterRetrieve).toHaveBeenCalledWith(
      '问题',
      '旧词',
      { ok: false, reason: 'irrelevant', text: '资料不切题' },
      [first],
    );
    expect(rewrites).toEqual(['新词']);
    expect(deps.retrieve).toHaveBeenNthCalledWith(1, '旧词', 5, user);
    expect(deps.retrieve).toHaveBeenNthCalledWith(2, '新词', 5, user);
    expect(evals.map((e) => e.reason)).toEqual(['irrelevant', 'retried_ok']);
    expect(result).toMatchObject({
      hits: [second],
      usedQuery: '新词',
      eval: {
        ok: true,
        reason: 'retried_ok',
        text: '已改写再查，资料切题',
        retried: true,
        query: '旧词',
        retryQuery: '新词',
      },
    });
  });

  it('第二次仍空 / 仍不切题', async () => {
    const deps = setup({
      hits: [],
      grades: [
        { ok: false, reason: 'empty', text: '未检索到资料' },
        { ok: false, reason: 'empty', text: '未检索到资料' },
      ],
    });
    deps.rewriteAfterRetrieve.mockResolvedValue('新词');
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '旧词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.eval).toMatchObject({
      ok: false,
      reason: 'retried_empty',
      text: '改写后仍无结果',
      query: '旧词',
      retryQuery: '新词',
    });

    const deps2 = setup({
      grades: [
        { ok: false, reason: 'irrelevant', text: '资料不切题' },
        { ok: false, reason: 'irrelevant', text: '还是不对' },
      ],
    });
    deps2.rewriteAfterRetrieve.mockResolvedValue('新词');
    const result2 = await retrieveUntilRelevant({
      question: '问题',
      query: '旧词',
      topK: 5,
      retrieval: deps2.retrieval,
      rewrite: deps2.rewrite,
    });
    expect(result2.eval).toMatchObject({
      ok: false,
      reason: 'retried_irrelevant',
      text: '改写后仍不切题：还是不对',
    });
  });

  it('改写返回空串：不二查，返回首轮 eval 且 hits 为空', async () => {
    const deps = setup({
      grades: [
        { ok: false, reason: 'empty', text: '未检索到资料' },
      ],
    });
    deps.rewriteAfterRetrieve.mockResolvedValue('');
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(deps.retrieve).toHaveBeenCalledTimes(1);
    expect(result.hits).toEqual([]);
    expect(result.eval.reason).toBe('empty');
  });

  it('第二次检索失败：error 文案为改写后再次检索失败', async () => {
    const deps = setup({
      grades: [
        { ok: false, reason: 'empty', text: '未检索到资料' },
      ],
    });
    deps.retrieve
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('timeout'));
    deps.rewriteAfterRetrieve.mockResolvedValue('新词');

    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '旧词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.eval).toEqual({
      ok: false,
      reason: 'error',
      text: '改写后再次检索失败',
      retried: true,
      query: '旧词',
      retryQuery: '新词',
    });
  });

  it('首轮切题返回 rawHits 与 retrieveCount=1', async () => {
    const raw = hit();
    const deps = setup({ hits: [raw] });
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.rawHits).toEqual([raw]);
    expect(result.retrieveCount).toBe(1);
  });

  it('首轮 error 返回 rawHits=[] 与 retrieveCount=1', async () => {
    const deps = setup({ hits: new Error('boom') });
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.rawHits).toEqual([]);
    expect(result.retrieveCount).toBe(1);
  });

  it('改写为空时保留首轮 rawHits、retrieveCount=1', async () => {
    const raw = hit();
    const deps = setup({
      hits: [raw],
      grades: [{ ok: false, reason: 'irrelevant', text: '不切题' }],
    });
    deps.rewriteAfterRetrieve.mockResolvedValue('');
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.hits).toEqual([]);
    expect(result.rawHits).toEqual([raw]);
    expect(result.retrieveCount).toBe(1);
  });

  it('两轮完成返回第二次 rawHits 与 retrieveCount=2', async () => {
    const first = hit('doc-1');
    const second = hit('doc-2');
    const deps = setup({
      grades: [
        { ok: false, reason: 'irrelevant', text: '不切题' },
        { ok: true, reason: 'relevant', text: '切题' },
      ],
    });
    deps.retrieve
      .mockResolvedValueOnce([first])
      .mockResolvedValueOnce([second]);
    deps.rewriteAfterRetrieve.mockResolvedValue('新词');
    const result = await retrieveUntilRelevant({
      question: '问题',
      query: '旧词',
      topK: 5,
      retrieval: deps.retrieval,
      rewrite: deps.rewrite,
    });
    expect(result.rawHits).toEqual([second]);
    expect(result.retrieveCount).toBe(2);
  });
});
