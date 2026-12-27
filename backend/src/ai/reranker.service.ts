import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

interface DashScopeRerankResponse {
  output?: {
    results?: Array<{
      index: number;
      relevance_score: number;
    }>;
  };
  results?: Array<{
    index: number;
    relevance_score: number;
  }>;
  message?: string;
  code?: string;
}

/**
 * 文本 reranker（DashScope text-rerank）。
 *
 * 对 RRF 粗排后的候选块打相关性分。未配置、调用失败或返回空时返回 null，
 * 由上层降级为 RRF 顺序。
 */
@Injectable()
export class RerankerService {
  private readonly logger = new Logger(RerankerService.name);
  private readonly enabled: boolean;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;

  constructor(config: ConfigService) {
    this.enabled =
      config.get<string>('RAG_RERANK_ENABLED', 'true') !== 'false';
    this.apiKey =
      config.get<string>('RERANK_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      undefined;
    this.model = config.get<string>('RAG_RERANK_MODEL', 'qwen3-rerank');
    const host = config.get<string>(
      'RERANK_BASE_URL',
      'https://dashscope.aliyuncs.com',
    );
    this.endpoint = `${host.replace(/\/+$/, '')}/api/v1/services/rerank/text-rerank/text-rerank`;
  }

  isEnabled(): boolean {
    return this.enabled && Boolean(this.apiKey);
  }

  /**
   * 按 query 与候选块相关性重排，返回 topN。
   * 未启用 / 无 Key / 请求失败 / 空结果都返回 null。
   */
  async rerank(
    query: string,
    candidates: ChunkHit[],
    topN: number,
  ): Promise<ChunkHit[] | null> {
    if (!candidates.length) return [];
    if (!this.isEnabled()) {
      this.logger.warn('Reranker 未启用或未配置 Key，跳过重排');
      return null;
    }

    const documents = candidates.map((hit) => this.toDocument(hit));
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          input: { query, documents },
          parameters: {
            return_documents: false,
            top_n: Math.min(topN, candidates.length),
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });

      const body = (await response.json()) as DashScopeRerankResponse;
      if (!response.ok) {
        this.logger.warn(
          `Rerank 调用失败：status=${response.status}, code=${body.code ?? ''}, message=${body.message ?? ''}`,
        );
        return null;
      }

      const results = body.output?.results ?? body.results ?? [];
      if (!results.length) {
        this.logger.warn('Rerank 返回空结果，降级为 RRF');
        return null;
      }

      const reranked = results
        .filter((item) => item.index >= 0 && item.index < candidates.length)
        .map((item) => ({
          ...candidates[item.index],
          score: item.relevance_score,
        }))
        .sort((a, b) => b.score - a.score);

      this.logger.log(
        `Rerank 完成：model=${this.model}, in=${candidates.length}, out=${reranked.length}`,
      );
      return reranked;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Rerank 异常，降级为 RRF：${message}`);
      return null;
    }
  }

  private toDocument(hit: ChunkHit): string {
    const heading = hit.heading ? `${hit.heading}\n` : '';
    const text = `${hit.documentTitle}\n${heading}${hit.content}`.trim();
    return text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
  }
}
