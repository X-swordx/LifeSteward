import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  currentTraceId,
  flushLangfuseTracing,
  isLangfuseEnabled,
  recordLangfuseScore,
  shutdownLangfuseTracing,
  startLangfuseTracing,
  updateCurrentTrace,
  withObservation,
  withTraceAttrs,
} from './langfuse.js';

type BatchEvent = {
  id: string;
  type: string;
  timestamp: string;
  body: Record<string, unknown>;
};

function okResponse() {
  return {
    ok: true,
    status: 200,
    text: vi.fn().mockResolvedValue(''),
  } as unknown as Response;
}

function sentBatch(fetchMock: ReturnType<typeof vi.fn>, callIndex = 0) {
  const [url, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  const body = JSON.parse(init.body as string) as { batch: BatchEvent[] };
  return { url, init, batch: body.batch };
}

const LANGFUSE_KEYS = [
  'LANGFUSE_PUBLIC_KEY',
  'LANGFUSE_SECRET_KEY',
  'LANGFUSE_BASE_URL',
];

describe('langfuse observability', () => {
  beforeEach(() => {
    for (const key of LANGFUSE_KEYS) delete process.env[key];
  });

  afterEach(async () => {
    await flushLangfuseTracing();
    await shutdownLangfuseTracing();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const key of LANGFUSE_KEYS) delete process.env[key];
  });

  it('未配置公私钥时全部 no-op，不发请求', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(isLangfuseEnabled()).toBe(false);
    startLangfuseTracing();
    const value = await withObservation('span', async (update) => {
      update({ input: { a: 1 } });
      return 'ok';
    });
    const outer = await withTraceAttrs(
      { name: 'trace', userId: 'u-1', tags: ['ai'] },
      async () => {
        updateCurrentTrace({ metadata: { x: 1 } });
        recordLangfuseScore({ name: 'score', value: 1 });
        return currentTraceId() ?? null;
      },
    );
    await flushLangfuseTracing();
    await shutdownLangfuseTracing();

    expect(value).toBe('ok');
    expect(outer).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('启用后按顺序上报 trace / span / update / score，带 Basic Auth', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-test';
    process.env.LANGFUSE_SECRET_KEY = 'sk-test';
    process.env.LANGFUSE_BASE_URL = 'http://langfuse.test/';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);

    expect(isLangfuseEnabled()).toBe(true);
    startLangfuseTracing();
    let outerSpanId = '';
    let innerSpanId = '';

    await withTraceAttrs(
      {
        name: 'chat',
        userId: 'u-1',
        sessionId: 's-1',
        tags: ['ai', 'rag'],
        metadata: { a: 1 },
        input: { question: 'hi' },
      },
      async () => {
        updateCurrentTrace({ sessionId: 's-2', metadata: { b: 2 } });
        await withObservation('outer', async (updateOuter) => {
          updateOuter({ input: { x: 1 }, metadata: { m: 1 } });
          await withObservation('inner', async (updateInner) => {
            updateInner({ metadata: { n: 2 }, output: { ok: true } });
          });
          updateOuter({ metadata: { m2: 2 } });
        });
        recordLangfuseScore({
          name: 'intent_match',
          value: 1,
          comment: '命中',
        });
      },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    await flushLangfuseTracing();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const { url, init, batch } = sentBatch(fetchMock);
    expect(url).toBe('http://langfuse.test/api/public/ingestion');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['content-type']).toBe(
      'application/json',
    );
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('pk-test:sk-test').toString('base64')}`,
    );
    expect(batch.map((e) => e.type)).toEqual([
      'trace-create',
      'trace-update',
      'span-create',
      'span-create',
      'span-update',
      'span-update',
      'score-create',
    ]);

    const traceId = batch[0].body.id as string;
    expect(batch[0].body).toMatchObject({
      name: 'chat',
      userId: 'u-1',
      sessionId: 's-1',
      tags: ['ai', 'rag'],
      metadata: { a: 1 },
      input: { question: 'hi' },
    });
    expect(batch[1].body).toMatchObject({
      id: traceId,
      sessionId: 's-2',
      metadata: { b: 2 },
    });

    outerSpanId = batch[2].body.id as string;
    innerSpanId = batch[3].body.id as string;
    expect(batch[2].body).toMatchObject({
      traceId,
      name: 'outer',
    });
    expect(batch[3].body.parentObservationId).toBe(outerSpanId);
    expect(batch[3].body).toMatchObject({ traceId, name: 'inner' });

    expect(batch[4].body).toMatchObject({
      id: innerSpanId,
      traceId,
      output: { ok: true },
      metadata: { n: 2 },
    });
    expect(batch[5].body).toMatchObject({
      id: outerSpanId,
      traceId,
      input: { x: 1 },
      metadata: { m: 1, m2: 2 },
    });
    expect(typeof batch[5].body.endTime).toBe('string');

    expect(batch[6].body).toMatchObject({
      traceId,
      name: 'intent_match',
      value: 1,
      comment: '命中',
    });
    expect(typeof batch[6].body.timestamp).toBe('string');
  });

  it('无外层 trace 时 withObservation 隐式创建 trace', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    startLangfuseTracing();

    const value = await withObservation('solo', async (update) => {
      update({ output: { n: 1 } });
      return 'done';
    });
    await flushLangfuseTracing();

    expect(value).toBe('done');
    const { url, batch } = sentBatch(fetchMock);
    expect(url).toBe('https://cloud.langfuse.com/api/public/ingestion');
    expect(batch.map((e) => e.type)).toEqual([
      'trace-create',
      'span-create',
      'span-update',
    ]);
    expect(batch[0].body).toMatchObject({ name: 'solo' });
    expect(batch[1].body).toMatchObject({
      traceId: batch[0].body.id,
      name: 'solo',
    });
    expect(batch[2].body).toMatchObject({
      id: batch[1].body.id,
      output: { n: 1 },
    });
  });

  it('活动 trace 内再次 withTraceAttrs：合并 tags 并沿用同一 trace', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    startLangfuseTracing();

    let innerTraceId: string | undefined;
    await withTraceAttrs({ name: 'root', userId: 'u-1', tags: ['ai'] }, () =>
      withTraceAttrs(
        {
          userId: 'u-2',
          tags: ['ai', 'eval'],
          metadata: { suite: 'kb' },
          input: { q: 1 },
        },
        async () => {
          innerTraceId = currentTraceId();
        },
      ),
    );
    await flushLangfuseTracing();

    const { batch } = sentBatch(fetchMock);
    expect(batch.map((e) => e.type)).toEqual(['trace-create', 'trace-update']);
    expect(innerTraceId).toBe(batch[0].body.id);
    expect(batch[1].body).toMatchObject({
      id: batch[0].body.id,
      userId: 'u-2',
      tags: ['ai', 'eval'],
      metadata: { suite: 'kb' },
      input: { q: 1 },
    });
  });

  it('span 异常：标记 ERROR 并原样抛出', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    startLangfuseTracing();

    await expect(
      withObservation('failing', async (update) => {
        update({ input: { q: 'x' } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await flushLangfuseTracing();

    const { batch } = sentBatch(fetchMock);
    expect(batch.map((e) => e.type)).toEqual([
      'trace-create',
      'span-create',
      'span-update',
    ]);
    expect(batch[2].body).toMatchObject({
      input: { q: 'x' },
      level: 'ERROR',
      statusMessage: 'boom',
    });
    expect(typeof batch[2].body.endTime).toBe('string');
  });

  it('上报非 2xx / 网络异常不抛出', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const nonOk = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: vi.fn().mockResolvedValue('bad'),
    });
    vi.stubGlobal('fetch', nonOk);
    startLangfuseTracing();

    await withObservation('span', async (update) => {
      update({ output: 1 });
    });
    await expect(flushLangfuseTracing()).resolves.toBeUndefined();
    expect(nonOk).toHaveBeenCalledTimes(1);

    const networkError = vi.fn().mockRejectedValue(new Error('down'));
    vi.stubGlobal('fetch', networkError);
    await withObservation('span2', async (update) => {
      update({ output: 2 });
    });
    await expect(flushLangfuseTracing()).resolves.toBeUndefined();
    expect(networkError).toHaveBeenCalledTimes(1);
  });

  it('shutdown 刷新队列并清理定时器，之后不再入队', async () => {
    vi.useFakeTimers();
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    startLangfuseTracing();

    await withObservation('span', async (update) => {
      update({ output: 1 });
    });
    await shutdownLangfuseTracing();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await withObservation('after-shutdown', async (update) => {
      update({ output: 2 });
    });
    await flushLangfuseTracing();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('score 在无活动 trace 时为 no-op', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk';
    process.env.LANGFUSE_SECRET_KEY = 'sk';
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    vi.stubGlobal('fetch', fetchMock);
    startLangfuseTracing();

    recordLangfuseScore({ name: 'orphan', value: 1 });
    updateCurrentTrace({ metadata: { x: 1 } });
    await flushLangfuseTracing();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
