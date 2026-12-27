import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type EmbeddingProvider = 'mock' | 'openai';

/** 中文按单字，英文/数字按连续串；标点和空白不产生 token */
const TOKEN_REGEX = /[A-Za-z0-9_]+|[一-鿿]/g;

export function tokenize(text: string): string[] {
  return text.toLowerCase().match(TOKEN_REGEX) ?? [];
}

/**
 * 确定性 mock embedding：token 哈希到固定维度后 L2 归一化。
 *
 * 没有语义：相同文本向量相同，共享 token 的文本余弦 > 0。
 * 只用于验证「分块 → 向量 → ES → kNN」工程链路。
 */
export function mockEmbed(text: string, dimension: number): number[] {
  if (!Number.isInteger(dimension) || dimension <= 0) {
    throw new Error(`Embedding 维度必须是正整数，当前值：${dimension}`);
  }

  const vector = new Float64Array(dimension);
  for (const token of tokenize(text)) {
    const hash = createHash('sha256').update(token).digest();
    const index = hash.readUInt32BE(0) % dimension;
    const sign = (hash[4] & 1) === 0 ? 1 : -1;
    vector[index] += sign;
  }

  let norm = 0;
  for (const value of vector) {
    norm += value * value;
  }
  if (norm === 0) {
    vector[0] = 1;
    norm = 1;
  }

  const length = Math.sqrt(norm);
  for (let index = 0; index < dimension; index++) {
    vector[index] /= length;
  }

  return Array.from(vector);
}

class EmbeddingHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'EmbeddingHttpError';
  }
}

/**
 * 文本向量化：mock（默认，零成本、确定性）/ openai（任意 OpenAI 兼容接口）。
 *
 * 所有返回向量都必须等于 EMBEDDING_DIMENSION，否则 ES bulk 会整批失败。
 */
@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly provider: EmbeddingProvider;
  private readonly dimension: number;
  private readonly batchSize: number;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;

  constructor(config: ConfigService) {
    const provider = config
      .get<string>('EMBEDDING_PROVIDER', 'mock')
      .trim()
      .toLowerCase();
    if (provider !== 'mock' && provider !== 'openai') {
      throw new Error(
        `EMBEDDING_PROVIDER 只支持 mock / openai，当前值：${provider}`,
      );
    }
    this.provider = provider;

    this.dimension = Number(
      config.get<string>('EMBEDDING_DIMENSION', '1024'),
    );
    if (!Number.isInteger(this.dimension) || this.dimension <= 0) {
      throw new Error(
        `EMBEDDING_DIMENSION 必须是正整数，当前值：${this.dimension}`,
      );
    }

    this.batchSize = Number(
      config.get<string>('EMBEDDING_BATCH_SIZE', '10'),
    );
    if (!Number.isInteger(this.batchSize) || this.batchSize <= 0) {
      throw new Error(
        `EMBEDDING_BATCH_SIZE 必须是正整数，当前值：${this.batchSize}`,
      );
    }

    this.baseUrl = config.get<string>(
      'EMBEDDING_BASE_URL',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    this.model = config.get<string>(
      'EMBEDDING_MODEL',
      'text-embedding-v3',
    );
    this.apiKey = config.get<string>('EMBEDDING_API_KEY', '').trim();

    if (this.provider === 'openai' && !this.apiKey) {
      throw new Error(
        'EMBEDDING_PROVIDER=openai 时必须配置 EMBEDDING_API_KEY',
      );
    }

    this.logger.log(
      `Embedding provider=${this.provider} dimension=${this.dimension} batchSize=${this.batchSize}`,
    );
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text]);
    return vector;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }

    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      const batch = texts.slice(start, start + this.batchSize);
      const batchVectors =
        this.provider === 'mock'
          ? batch.map((text) => mockEmbed(text, this.dimension))
          : await this.requestOpenAiEmbeddings(batch);

      for (const vector of batchVectors) {
        this.assertDimension(vector);
      }
      vectors.push(...batchVectors);
    }

    return vectors;
  }

  private assertDimension(vector: unknown): void {
    if (!Array.isArray(vector) || vector.length !== this.dimension) {
      const actual = Array.isArray(vector) ? vector.length : '非数组';
      throw new Error(
        `Embedding 维度不匹配：期望 ${this.dimension}，实际 ${actual}`,
      );
    }
  }

  private async requestOpenAiEmbeddings(
    batch: string[],
  ): Promise<number[][]> {
    try {
      return await this.requestOnce(batch);
    } catch (error) {
      if (error instanceof EmbeddingHttpError && this.isRetryable(error)) {
        this.logger.warn(
          `Embedding 请求返回 ${error.status}，500ms 后重试一次`,
        );
        await new Promise((resolve) => setTimeout(resolve, 500));
        return this.requestOnce(batch);
      }
      throw error;
    }
  }

  private async requestOnce(batch: string[]): Promise<number[][]> {
    const response = await fetch(
      `${this.baseUrl.replace(/\/+$/, '')}/embeddings`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: batch,
          dimensions: this.dimension,
          encoding_format: 'float',
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );

    if (!response.ok) {
      const body = (await response.text()).slice(0, 200);
      throw new EmbeddingHttpError(
        response.status,
        `Embedding 请求失败: status=${response.status} body=${body}`,
      );
    }

    const data = (await response.json()) as {
      data?: Array<{ embedding?: unknown }>;
    };
    if (!Array.isArray(data.data) || data.data.length !== batch.length) {
      throw new Error(
        `Embedding 返回条数与请求不一致：请求 ${batch.length}，返回 ${data.data?.length ?? '未知'}`,
      );
    }

    return data.data.map((item, index) => {
      if (!Array.isArray(item.embedding)) {
        throw new Error(`Embedding 返回第 ${index} 条缺少 embedding 数组`);
      }
      return item.embedding as number[];
    });
  }

  private isRetryable(error: EmbeddingHttpError): boolean {
    return error.status === 429 || error.status >= 500;
  }
}
