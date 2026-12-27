import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { EmbeddingService, mockEmbed } from './embedding.service.js';

const DIMENSION = 256;

function createConfig(values: Record<string, string>): ConfigService {
  return {
    get: (key: string, fallback: unknown) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

function createMockService(): EmbeddingService {
  return new EmbeddingService(
    createConfig({
      EMBEDDING_PROVIDER: 'mock',
      EMBEDDING_DIMENSION: String(DIMENSION),
      EMBEDDING_BATCH_SIZE: '10',
    }),
  );
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

describe('EmbeddingService', () => {
  it('mock：相同文本向量相同', () => {
    expect(mockEmbed('年假制度', DIMENSION)).toEqual(
      mockEmbed('年假制度', DIMENSION),
    );
  });

  it('mock：长度 = dimension 且 L2 范数约等于 1', () => {
    const vector = mockEmbed('员工手册 年假制度', DIMENSION);

    expect(vector).toHaveLength(DIMENSION);
    const norm = Math.sqrt(
      vector.reduce((sum, value) => sum + value * value, 0),
    );
    expect(Math.abs(norm - 1)).toBeLessThan(1e-9);
  });

  it('mock：共享 token 的两段文本余弦 > 0', () => {
    const a = mockEmbed('年假制度 员工福利', DIMENSION);
    const b = mockEmbed('年假制度 报销流程', DIMENSION);

    expect(cosine(a, b)).toBeGreaterThan(0.05);
  });

  it('mock：完全不同 token 的两段文本余弦接近 0', () => {
    const a = mockEmbed('alpha beta gamma delta', DIMENSION);
    const b = mockEmbed('epsilon zeta eta theta', DIMENSION);

    expect(Math.abs(cosine(a, b))).toBeLessThan(0.2);
  });

  it('embedBatch([]) 返回 []', async () => {
    const service = createMockService();

    await expect(service.embedBatch([])).resolves.toEqual([]);
  });

  it('provider=openai 且没有 API Key 时构造抛错', () => {
    expect(
      () =>
        new EmbeddingService(
          createConfig({
            EMBEDDING_PROVIDER: 'openai',
            EMBEDDING_DIMENSION: String(DIMENSION),
            EMBEDDING_API_KEY: '',
          }),
        ),
    ).toThrow(/EMBEDDING_API_KEY/);
  });
});
