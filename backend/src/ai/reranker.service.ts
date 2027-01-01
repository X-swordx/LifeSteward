import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Signer } from '@volcengine/openapi';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

interface RankedDocument {
  index: number;
  relevance_score: number;
}

interface DashScopeRerankResponse {
  output?: { results?: RankedDocument[] };
  results?: RankedDocument[];
}

interface VikingRerankResponse {
  code: number;
  data?: { scores?: number[] };
}

const VIKING_BATCH_SIZE = 200;
const VIKING_ENDPOINT =
  'https://api-knowledgebase.mlp.cn-beijing.volces.com/api/knowledge/service/rerank';

/** 对混合检索候选块打分。返回 null 时，上层沿用 RRF 顺序。 */
@Injectable()
export class RerankerService {
  private readonly logger = new Logger(RerankerService.name);
  private readonly provider: string;
  private readonly enabled: boolean;
  private readonly apiKey?: string;
  private readonly vikingCredentials?: {
    accessKeyId: string;
    secretKey: string;
    sessionToken?: string;
  };
  private readonly model: string;
  private readonly endpoint: string;

  constructor(config: ConfigService) {
    this.enabled = config.get<string>('RAG_RERANK_ENABLED', 'true') !== 'false';
    this.provider =
      config.get<string>('RAG_RERANK_PROVIDER')?.trim().toLowerCase() ||
      'dashscope';
    if (this.provider === 'vikingdb') {
      const accessKeyId = config.get<string>('VIKING_ACCESS_KEY_ID')?.trim();
      const secretKey = config.get<string>('VIKING_SECRET_ACCESS_KEY')?.trim();
      const sessionToken = config.get<string>('VIKING_SESSION_TOKEN')?.trim();
      if (accessKeyId && secretKey) {
        this.vikingCredentials = { accessKeyId, secretKey, sessionToken };
      } else if (!accessKeyId && !secretKey && !sessionToken) {
        this.apiKey = config.get<string>('VIKING_API_KEY')?.trim();
      }
      this.model =
        config.get<string>('VIKING_RERANK_MODEL')?.trim() ||
        'base-multilingual-rerank';
      this.endpoint = VIKING_ENDPOINT;
      return;
    }
    if (this.provider !== 'dashscope') {
      throw new Error('RAG_RERANK_PROVIDER 只支持 dashscope / vikingdb');
    }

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
    return this.enabled && Boolean(this.vikingCredentials || this.apiKey);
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

    try {
      const signal = AbortSignal.timeout(30_000);
      const limit = Math.min(topN, candidates.length);
      const results =
        this.provider === 'vikingdb'
          ? await this.rankViking(query, candidates, signal)
          : await this.rankDashScope(query, candidates, limit, signal);
      const reranked = results
        .filter(
          (item) =>
            Number.isInteger(item.index) &&
            item.index >= 0 &&
            item.index < candidates.length &&
            Number.isFinite(item.relevance_score),
        )
        .map((item) => ({
          ...candidates[item.index],
          score: item.relevance_score,
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, Math.max(0, limit));

      if (!reranked.length) return null;

      this.logger.log(
        `Rerank 完成：model=${this.model}, in=${candidates.length}, out=${reranked.length}`,
      );
      return reranked;
    } catch (error) {
      const reason = error instanceof Error ? error.name : 'Error';
      this.logger.warn(`Rerank 异常，降级为 RRF：${this.provider} ${reason}`);
      return null;
    }
  }

  private async request(body: object, signal: AbortSignal): Promise<unknown> {
    // 签名和发送共用同一份 JSON 字节，每批请求独立签名。
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.vikingCredentials) {
      const url = new URL(this.endpoint);
      headers.Host = url.host;
      const signer = new Signer(
        {
          method: 'POST',
          region: 'cn-north-1',
          pathname: url.pathname,
          headers,
          body: payload,
        },
        'air',
      );
      signer.addAuthorization(this.vikingCredentials);
    } else {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      this.logger.warn(`Rerank 调用失败：status=${response.status}`);
      return null;
    }
    return response.json();
  }

  private async rankDashScope(
    query: string,
    candidates: ChunkHit[],
    limit: number,
    signal: AbortSignal,
  ): Promise<RankedDocument[]> {
    const documents = candidates.map((hit) => this.toDocument(hit));
    const body = (await this.request(
      {
        model: this.model,
        input: { query, documents },
        parameters: { return_documents: false, top_n: limit },
      },
      signal,
    )) as DashScopeRerankResponse | null;
    return body?.output?.results ?? body?.results ?? [];
  }

  private async rankViking(
    query: string,
    candidates: ChunkHit[],
    signal: AbortSignal,
  ): Promise<RankedDocument[]> {
    const results: RankedDocument[] = [];
    for (let start = 0; start < candidates.length; start += VIKING_BATCH_SIZE) {
      const batch = candidates.slice(start, start + VIKING_BATCH_SIZE);
      const datas = batch.map((hit) => ({
        query,
        title: hit.documentTitle,
        content: this.toDocument(hit, false),
      }));
      const body = (await this.request(
        { rerank_model: this.model, datas },
        signal,
      )) as VikingRerankResponse | null;
      const scores = body?.data?.scores;
      // VikingDB 只返回按输入顺序排列的分数。任一批不完整时整次回退。
      if (
        body?.code !== 0 ||
        !Array.isArray(scores) ||
        scores.length !== batch.length ||
        !scores.every(Number.isFinite)
      ) {
        return [];
      }
      scores.forEach((score, i) => {
        results.push({ index: start + i, relevance_score: score });
      });
    }
    return results;
  }

  private toDocument(hit: ChunkHit, includeTitle = true): string {
    const title = includeTitle ? `${hit.documentTitle}\n` : '';
    const heading = hit.heading ? `${hit.heading}\n` : '';
    const text = `${title}${heading}${hit.content}`.trim();
    return text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
  }
}
