import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmbeddingService } from '../pipeline/embedding.service.js';
import { VectorIndexService } from '../pipeline/vector-index.service.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import { RerankerService } from './reranker.service.js';

/**
 * kh_chunk 混合检索：
 * 向量召回 + 关键词召回 → RRF 粗融合 → reranker 精排。
 */
@Injectable()
export class HybridRetrievalService {
  private readonly logger = new Logger(HybridRetrievalService.name);
  private readonly hybridTopK: number;
  private readonly rrfC: number;

  constructor(
    config: ConfigService,
    private readonly embedding: EmbeddingService,
    private readonly vectorIndex: VectorIndexService,
    private readonly reranker: RerankerService,
  ) {
    this.hybridTopK = Number(config.get('RAG_HYBRID_TOP_K', 20));
    this.rrfC = Number(config.get('RAG_RRF_C', 60));
  }

  async retrieve(query: string, topK = 5): Promise<ChunkHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const queryVector = await this.embedQuery(trimmed);
    const fused = await this.vectorIndex.searchHybrid({
      query: trimmed,
      queryVector,
      hybridTopK: this.hybridTopK,
      rrfC: this.rrfC,
    });

    if (!fused.length) {
      this.logger.log(`混合检索无结果：queryLength=${trimmed.length}`);
      return [];
    }

    const reranked = await this.reranker.rerank(trimmed, fused, topK);
    if (reranked?.length) {
      return reranked.slice(0, topK);
    }

    return fused.slice(0, topK);
  }

  private async embedQuery(query: string): Promise<number[] | null> {
    try {
      return await this.embedding.embed(query);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`查询向量化失败，仅走关键词：${message}`);
      return null;
    }
  }
}
