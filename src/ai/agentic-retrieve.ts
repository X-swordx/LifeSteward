import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import type { HybridRetrievalService } from './hybrid-retrieval.service.js';
import type {
  ChatQueryRewriteService,
  HitGrade,
} from './chat-query-rewrite.service.js';

export type RetrieveEvalReason =
  | 'ok'
  | 'retried_ok'
  | 'empty'
  | 'retried_empty'
  | 'irrelevant'
  | 'retried_irrelevant'
  | 'error';

export type RetrieveEval = {
  ok: boolean;
  reason: RetrieveEvalReason;
  text: string;
  retried: boolean;
  query: string;
  retryQuery?: string;
};

export type GradedRetrieve = {
  rawHits: ChunkHit[];
  hits: ChunkHit[];
  grade: HitGrade;
  eval: RetrieveEval;
  usedQuery: string;
};

type RetrievalLike = Pick<HybridRetrievalService, 'retrieve'>;
type RewriteLike = Pick<
  ChatQueryRewriteService,
  'gradeHits' | 'rewriteAfterRetrieve'
>;

const EMPTY_GRADE: HitGrade = {
  ok: false,
  reason: 'empty',
  text: '未检索到资料',
};

export async function retrieveAndGrade(opts: {
  question: string;
  query: string;
  topK: number;
  user?: AuthUser;
  retrieval: RetrievalLike;
  rewrite: RewriteLike;
  retried?: boolean;
  previousQuery?: string;
}): Promise<GradedRetrieve> {
  const usedQuery = opts.query.trim() || opts.question;
  const retried = Boolean(opts.retried);
  const displayQuery = retried ? opts.previousQuery || usedQuery : usedQuery;
  const retryQuery = retried ? usedQuery : undefined;
  try {
    const rawHits = await opts.retrieval.retrieve(
      usedQuery,
      opts.topK,
      opts.user,
    );
    const grade = await opts.rewrite.gradeHits(opts.question, rawHits);
    return {
      rawHits,
      hits: grade.ok ? rawHits : [],
      grade,
      eval: toEval(grade, displayQuery, retried, retryQuery),
      usedQuery,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      rawHits: [],
      hits: [],
      grade: { ...EMPTY_GRADE, text: `检索失败：${detail}` },
      eval: {
        ok: false,
        reason: 'error',
        text: retried ? '改写后再次检索失败' : '检索失败',
        retried,
        query: displayQuery,
        ...(retryQuery ? { retryQuery } : {}),
      },
      usedQuery,
    };
  }
}

export async function retrieveUntilRelevant(opts: {
  question: string;
  query: string;
  topK: number;
  user?: AuthUser;
  retrieval: RetrievalLike;
  rewrite: RewriteLike;
  onEval?: (evalResult: RetrieveEval) => void;
  onRewrite?: (query: string) => void;
}): Promise<{
  hits: ChunkHit[];
  eval: RetrieveEval;
  usedQuery: string;
}> {
  const first = await retrieveAndGrade({
    question: opts.question,
    query: opts.query,
    topK: opts.topK,
    user: opts.user,
    retrieval: opts.retrieval,
    rewrite: opts.rewrite,
  });
  opts.onEval?.(first.eval);
  if (first.eval.ok || first.eval.reason === 'error') {
    return {
      hits: first.hits,
      eval: first.eval,
      usedQuery: first.usedQuery,
    };
  }

  const retryQuery = await opts.rewrite.rewriteAfterRetrieve(
    opts.question,
    first.usedQuery,
    first.grade,
    first.rawHits,
  );
  if (!retryQuery) {
    return { hits: [], eval: first.eval, usedQuery: first.usedQuery };
  }
  opts.onRewrite?.(retryQuery);
  const second = await retrieveAndGrade({
    question: opts.question,
    query: retryQuery,
    topK: opts.topK,
    user: opts.user,
    retrieval: opts.retrieval,
    rewrite: opts.rewrite,
    retried: true,
    previousQuery: first.usedQuery,
  });
  opts.onEval?.(second.eval);
  return {
    hits: second.hits,
    eval: second.eval,
    usedQuery: second.usedQuery,
  };
}

function toEval(
  grade: HitGrade,
  query: string,
  retried: boolean,
  retryQuery?: string,
): RetrieveEval {
  const extra = retryQuery ? { retryQuery } : {};
  if (grade.reason === 'relevant') {
    return {
      ok: true,
      reason: retried ? 'retried_ok' : 'ok',
      text: retried ? `已改写再查，${grade.text}` : grade.text,
      retried,
      query,
      ...extra,
    };
  }
  if (grade.reason === 'empty') {
    return {
      ok: false,
      reason: retried ? 'retried_empty' : 'empty',
      text: retried ? '改写后仍无结果' : grade.text,
      retried,
      query,
      ...extra,
    };
  }
  return {
    ok: false,
    reason: retried ? 'retried_irrelevant' : 'irrelevant',
    text: retried ? `改写后仍不切题：${grade.text}` : grade.text,
    retried,
    query,
    ...extra,
  };
}
