import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../app.module.js';
import { RoleCode } from '../../common/constants/roles.js';
import type { AuthUser } from '../../auth/auth-user.interface.js';
import { AiStreamService } from '../ai-stream.service.js';
import {
  flushLangfuseTracing,
  isLangfuseEnabled,
  recordLangfuseScore,
  shutdownLangfuseTracing,
  startLangfuseTracing,
  updateCurrentTrace,
  withTraceAttrs,
} from '../../observability/langfuse.js';
import { GOLDEN_DATASET } from './golden-dataset.js';
import { AGENT_EVALUATORS, type EvalScore } from './evaluators.js';
import type { ChatEvalSnapshot, GoldenItem } from './eval.types.js';

const logger = new Logger('EvalExperiment');

type ExperimentResult = {
  item: GoldenItem;
  output: ChatEvalSnapshot;
  scores: EvalScore[];
};

function evalUser(): AuthUser {
  return {
    userId: process.env.EVAL_USER_ID?.trim() || 'eval-admin',
    username: 'eval',
    roles: [RoleCode.ADMIN],
    permissions: [],
    teamIds: [],
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from({ length: items.length }) as R[];
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatScoreValue(value: number | null): string {
  return value == null ? 'skip' : value.toFixed(2);
}

export function formatResults(results: ExperimentResult[]): string {
  const lines: string[] = [];
  const totals = new Map<string, { sum: number; n: number }>();
  for (const { item, output, scores } of results) {
    const answer = output.answer.replace(/\s+/g, ' ').trim();
    lines.push(
      `[${item.metadata.id}] intent=${output.intent} answer=${answer.slice(0, 80)}`,
    );
    for (const score of scores) {
      const comment = score.comment ? `  ${score.comment}` : '';
      lines.push(
        `  ${score.name}=${formatScoreValue(score.value)}${comment}`,
      );
      if (score.value != null) {
        const entry = totals.get(score.name) ?? { sum: 0, n: 0 };
        entry.sum += score.value;
        entry.n += 1;
        totals.set(score.name, entry);
      }
    }
  }
  if (!results.length) {
    lines.push('（没有匹配的金标题目）');
  }
  if (totals.size) {
    lines.push('');
    lines.push('汇总：');
    for (const [name, { sum, n }] of totals) {
      lines.push(`${name} avg=${(sum / n).toFixed(2)} n=${n}`);
    }
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  startLangfuseTracing();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  try {
    const stream = app.get(AiStreamService);
    const filter = process.env.EVAL_FILTER?.trim();
    const data = filter
      ? GOLDEN_DATASET.filter(
          (item) =>
            item.metadata.id === filter || item.metadata.suite === filter,
        )
      : GOLDEN_DATASET;
    const user = evalUser();
    const enabled = isLangfuseEnabled();
    if (!enabled) logger.warn('未配置 LANGFUSE_*，只在终端打印分数');
    const model = process.env.MODEL_NAME || process.env.LLM_MODEL || '';
    const rawConcurrency = Number(process.env.EVAL_CONCURRENCY ?? 2);
    const concurrency =
      Number.isFinite(rawConcurrency) && rawConcurrency > 0
        ? Math.trunc(rawConcurrency)
        : 2;

    const task = async (item: GoldenItem): Promise<ChatEvalSnapshot> => {
      logger.log(`评测：${item.metadata.id} ${item.input.question}`);
      return stream.runForEval(item.input.question, 5, user);
    };

    const results = await mapWithConcurrency(
      data,
      concurrency,
      async (item) => {
        const run = async (): Promise<ExperimentResult> => {
          if (enabled) updateCurrentTrace({ input: item.input });
          const output = await task(item);
          if (enabled) {
            updateCurrentTrace({
              output,
              metadata: { expectedOutput: item.expectedOutput },
            });
          }
          const scores = (
            await Promise.all(
              AGENT_EVALUATORS.map((fn) =>
                fn({
                  input: item.input,
                  output,
                  expectedOutput: item.expectedOutput,
                }),
              ),
            )
          ).flat();
          if (enabled) {
            for (const score of scores) {
              if (score.value == null) continue;
              recordLangfuseScore({
                name: score.name,
                value: score.value,
                ...(score.comment ? { comment: score.comment } : {}),
              });
            }
          }
          return { item, output, scores };
        };
        if (!enabled) return run();
        return withTraceAttrs(
          {
            name: 'agentic-rag',
            userId: user.userId,
            sessionId: item.metadata.id,
            tags: ['eval', 'agentic-rag', item.metadata.suite],
            metadata: {
              itemId: item.metadata.id,
              suite: item.metadata.suite,
              model,
            },
          },
          run,
        );
      },
    );

    console.log(formatResults(results));
  } finally {
    await flushLangfuseTracing();
    await shutdownLangfuseTracing();
    await app.close();
  }
}

main().catch((error: unknown) => {
  logger.error(
    `评测运行失败：${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});
