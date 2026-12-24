import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';

type IngestionEventType =
  | 'trace-create'
  | 'trace-update'
  | 'span-create'
  | 'span-update'
  | 'score-create';

type IngestionEvent = {
  id: string;
  type: IngestionEventType;
  timestamp: string;
  body: Record<string, unknown>;
};

type TraceContext = {
  traceId: string;
  name: string;
  userId?: string;
  sessionId?: string;
  tags: string[];
  parentObservationId?: string;
};

export type TraceAttrs = {
  name?: string;
  userId?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  input?: unknown;
};

const logger = new Logger('Langfuse');
const storage = new AsyncLocalStorage<TraceContext>();

let started = false;
let queue: IngestionEvent[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> = Promise.resolve();

function getConfig(): {
  publicKey: string;
  secretKey: string;
  baseUrl: string;
} | null {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return null;
  const baseUrl = (
    process.env.LANGFUSE_BASE_URL?.trim() || 'https://cloud.langfuse.com'
  ).replace(/\/+$/, '');
  return { publicKey, secretKey, baseUrl };
}

/** 配了公私钥才上报；评测脚本同样依赖这组变量。 */
export function isLangfuseEnabled(): boolean {
  return getConfig() !== null;
}

export function startLangfuseTracing(): void {
  const config = getConfig();
  if (started || !config) return;
  started = true;
  logger.log(`Langfuse tracing 已启动 baseUrl=${config.baseUrl}`);
}

export async function flushLangfuseTracing(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  const config = getConfig();
  if (!config) return flushing;
  flushing = flushing.then(async () => {
    while (queue.length) {
      const batch = queue.splice(0, queue.length);
      try {
        const response = await fetch(`${config.baseUrl}/api/public/ingestion`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Basic ${Buffer.from(
              `${config.publicKey}:${config.secretKey}`,
            ).toString('base64')}`,
          },
          body: JSON.stringify({ batch }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 200);
          logger.warn(
            `Langfuse 上报失败：status=${response.status} body=${detail}`,
          );
        } else {
          await response.text().catch(() => '');
        }
      } catch (error) {
        logger.warn(
          `Langfuse 上报异常：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });
  return flushing;
}

export async function shutdownLangfuseTracing(): Promise<void> {
  await flushLangfuseTracing();
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  started = false;
}

function enqueue(
  type: IngestionEventType,
  body: Record<string, unknown>,
): void {
  if (!started || !getConfig()) return;
  queue.push({
    id: randomUUID(),
    type,
    timestamp: new Date().toISOString(),
    body,
  });
  if (queue.length >= 50) {
    void flushLangfuseTracing();
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = undefined;
      void flushLangfuseTracing();
    }, 500);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

function mergeFields(
  current: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...current, ...update };
  if (
    current.metadata &&
    typeof current.metadata === 'object' &&
    update.metadata &&
    typeof update.metadata === 'object'
  ) {
    merged.metadata = {
      ...(current.metadata as Record<string, unknown>),
      ...(update.metadata as Record<string, unknown>),
    };
  }
  return merged;
}

async function observe<T>(
  ctx: TraceContext,
  name: string,
  run: (update: (fields: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  const id = randomUUID();
  const startTime = new Date().toISOString();
  enqueue('span-create', {
    id,
    traceId: ctx.traceId,
    name,
    startTime,
    ...(ctx.parentObservationId
      ? { parentObservationId: ctx.parentObservationId }
      : {}),
  });
  let fields: Record<string, unknown> = {};
  const child: TraceContext = { ...ctx, parentObservationId: id };
  try {
    const result = await storage.run(child, () =>
      run((update) => {
        fields = mergeFields(fields, update);
      }),
    );
    enqueue('span-update', {
      id,
      traceId: ctx.traceId,
      endTime: new Date().toISOString(),
      ...fields,
    });
    return result;
  } catch (error) {
    enqueue('span-update', {
      id,
      traceId: ctx.traceId,
      endTime: new Date().toISOString(),
      ...fields,
      level: 'ERROR',
      statusMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function withObservation<T>(
  name: string,
  run: (update: (fields: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) return run(() => undefined);
  let ctx = storage.getStore();
  if (!ctx) {
    const traceId = randomUUID();
    enqueue('trace-create', {
      id: traceId,
      name,
      timestamp: new Date().toISOString(),
    });
    ctx = { traceId, name, tags: [] };
  }
  return observe(ctx, name, run);
}

export async function withTraceAttrs<T>(
  attrs: TraceAttrs,
  run: () => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) return run();
  const current = storage.getStore();
  if (!current) {
    const traceId = randomUUID();
    const name = attrs.name || attrs.tags?.[0] || 'trace';
    const ctx: TraceContext = {
      traceId,
      name,
      userId: attrs.userId,
      sessionId: attrs.sessionId,
      tags: [...(attrs.tags ?? [])],
    };
    enqueue('trace-create', {
      id: traceId,
      name,
      timestamp: new Date().toISOString(),
      ...(attrs.userId ? { userId: attrs.userId } : {}),
      ...(attrs.sessionId ? { sessionId: attrs.sessionId } : {}),
      ...(attrs.tags?.length ? { tags: attrs.tags } : {}),
      ...(attrs.metadata ? { metadata: attrs.metadata } : {}),
      ...(attrs.input !== undefined ? { input: attrs.input } : {}),
    });
    return storage.run(ctx, run);
  }
  const tags = [...new Set([...current.tags, ...(attrs.tags ?? [])])];
  const next: TraceContext = {
    ...current,
    name: attrs.name || current.name,
    userId: attrs.userId || current.userId,
    sessionId: attrs.sessionId || current.sessionId,
    tags,
  };
  enqueue('trace-update', {
    id: current.traceId,
    ...(attrs.userId ? { userId: attrs.userId } : {}),
    ...(attrs.sessionId ? { sessionId: attrs.sessionId } : {}),
    ...(attrs.tags?.length ? { tags } : {}),
    ...(attrs.metadata ? { metadata: attrs.metadata } : {}),
    ...(attrs.input !== undefined ? { input: attrs.input } : {}),
  });
  return storage.run(next, run);
}

export function updateCurrentTrace(fields: Record<string, unknown>): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  enqueue('trace-update', { id: ctx.traceId, ...fields });
}

export function recordLangfuseScore(score: {
  name: string;
  value: number;
  comment?: string;
}): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  enqueue('score-create', {
    id: randomUUID(),
    traceId: ctx.traceId,
    name: score.name,
    value: score.value,
    ...(score.comment ? { comment: score.comment } : {}),
    timestamp: new Date().toISOString(),
  });
}

export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}
