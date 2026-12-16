import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from '@elastic/elasticsearch';
import type { estypes } from '@elastic/elasticsearch';
import type { DocumentChunk } from './types/pipeline.types.js';

/**
 * ES 向量索引（kh_chunk）。
 *
 * 设计原则：
 * - ES 故障不阻止应用启动：初始化失败就 warn，写索引直接跳过
 * - bulk 的 HTTP 200 不代表全部成功，必须检查 response.errors 并抛错
 * - 重新发布先按 document_id 删旧块，再写新块，消费幂等
 */
@Injectable()
export class VectorIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VectorIndexService.name);

  private readonly enabled: boolean;
  private readonly node: string;
  private readonly index: string;
  private readonly dimension: number;

  private es: Client | null = null;

  constructor(config: ConfigService) {
    this.enabled =
      config.get<string>('ELASTICSEARCH_ENABLED', 'true') !== 'false';
    this.node = config.get<string>(
      'ELASTICSEARCH_NODE',
      'http://localhost:9200',
    );
    this.index = config.get<string>(
      'ELASTICSEARCH_CHUNK_INDEX',
      'kh_chunk',
    );
    this.dimension = Number(
      config.get<string>('EMBEDDING_DIMENSION', '1024'),
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn(
        'ELASTICSEARCH_ENABLED=false，向量索引未启用，写入会被跳过',
      );
      return;
    }

    try {
      this.es = new Client({ node: this.node });
      const health = await this.es.cluster.health();
      this.logger.log(`Elasticsearch 已连接：status=${health.status}`);

      await this.createIndexIfNotExists();
      // 旧索引没有 is_public；显式补 mapping，避免动态映射猜错类型
      await this.ensureVisibilityMapping();
      this.logger.log(
        `Elasticsearch 向量索引已就绪：index=${this.index} dims=${this.dimension}`,
      );
    } catch (error) {
      const message = this.errorMessage(error);
      this.logger.warn(`ES 不可用，向量写入将跳过：${message}`);
      // 刚创建的 client 也关掉，避免留下半初始化状态
      await this.es?.close().catch(() => undefined);
      this.es = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.es?.close().catch((error: unknown) => {
      this.logger.warn(`关闭 Elasticsearch 客户端失败：${this.errorMessage(error)}`);
    });
    this.es = null;
  }

  /** 按 document_id 删除旧块；索引不存在视为正常（第一次发布） */
  async deleteByDocId(documentId: string): Promise<void> {
    if (!this.es) {
      this.logger.warn(
        `ES 不可用，跳过删除旧块：documentId=${documentId}`,
      );
      return;
    }

    try {
      await this.es.deleteByQuery({
        index: this.index,
        query: { term: { document_id: documentId } },
        refresh: true,
      });
    } catch (error) {
      if (this.isIndexNotFound(error)) {
        return;
      }
      // 删除失败只记录：发布链路不应因为清理旧块失败而中断。
      // 但必须暴露出来，避免「旧块没删掉」悄悄导致重复召回。
      this.logger.error(
        `删除旧向量块失败：documentId=${documentId}，${this.errorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /** 批量写入块；部分失败时抛错，让消费者 nack */
  async indexChunks(chunks: DocumentChunk[]): Promise<void> {
    if (chunks.length === 0) {
      return;
    }
    if (!this.es) {
      this.logger.warn(
        `ES 不可用，跳过向量索引写入：chunks=${chunks.length}`,
      );
      return;
    }

    await this.createIndexIfNotExists();

    const operations = chunks.flatMap((chunk) => [
      { index: { _index: this.index, _id: chunk.chunkId } },
      {
        chunk_id: chunk.chunkId,
        document_id: chunk.documentId,
        document_title: chunk.documentTitle,
        content: chunk.content,
        heading: chunk.heading ?? null,
        chunk_index: chunk.chunkIndex,
        total_chunks: chunk.totalChunks,
        category_id: chunk.categoryId ?? null,
        author_id: chunk.authorId ?? null,
        team_id: chunk.teamId ?? null,
        is_public: chunk.isPublic ?? false,
        doc_status: chunk.docStatus ?? null,
        publish_time: chunk.publishTime ?? null,
        indexed_at: new Date().toISOString(),
        ...(chunk.embedding?.length ? { embedding: chunk.embedding } : {}),
      },
    ]);

    const response = await this.es.bulk({ refresh: true, operations });

    if (response.errors) {
      const failures = response.items
        .filter((item) => item.index?.error)
        .slice(0, 5)
        .map(
          (item) =>
            `${item.index?._id ?? '?'}: ${
              item.index?.error?.reason ??
              item.index?.error?.type ??
              'unknown'
            }`,
        );
      const message = `ES bulk 部分失败：${failures.join(' | ')}`;
      this.logger.error(message);
      throw new Error(message);
    }

    this.logger.debug(
      `ES 向量块写入完成：documentId=${chunks[0]?.documentId ?? '?'}, chunks=${chunks.length}`,
    );
  }

  private async createIndexIfNotExists(): Promise<void> {
    if (!this.es) {
      return;
    }

    const exists = await this.es.indices.exists({ index: this.index });
    if (exists) {
      return;
    }

    await this.es.indices.create({
      index: this.index,
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        refresh_interval: '5s',
      },
      mappings: {
        properties: {
          chunk_id: { type: 'keyword' },
          document_id: { type: 'keyword' },
          document_title: {
            type: 'text',
            fields: { keyword: { type: 'keyword' } },
          },
          content: { type: 'text' },
          heading: { type: 'keyword' },
          chunk_index: { type: 'integer' },
          total_chunks: { type: 'integer' },
          category_id: { type: 'keyword' },
          author_id: { type: 'keyword' },
          team_id: { type: 'keyword' },
          is_public: { type: 'boolean' },
          doc_status: { type: 'integer' },
          publish_time: { type: 'date' },
          indexed_at: { type: 'date' },
          embedding: {
            type: 'dense_vector',
            dims: this.dimension,
            index: true,
            similarity: 'cosine',
          },
        },
      },
    });

    this.logger.log(`ES 索引已创建：${this.index}`);
  }

  /** 已有索引补可见性字段（旧 mapping 没有 is_public） */
  private async ensureVisibilityMapping(): Promise<void> {
    if (!this.es) {
      return;
    }
    try {
      const properties: Record<string, estypes.MappingProperty> = {
        is_public: { type: 'boolean' },
      };
      await this.es.indices.putMapping({
        index: this.index,
        properties,
      });
    } catch (error) {
      this.logger.warn(
        `kh_chunk 可见性 mapping 更新失败：${this.errorMessage(error)}`,
      );
    }
  }

  /**
   * 已发布文档改公开 / 所属团队：批量更新该文档全部 chunk 的可见性字段。
   * 只改元数据，不重算 embedding。
   */
  async updateVisibility(
    documentId: string,
    vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
  ): Promise<void> {
    if (!this.es) {
      return;
    }
    try {
      const result = await this.es.updateByQuery({
        index: this.index,
        refresh: true,
        query: { term: { document_id: documentId } },
        script: {
          source:
            'ctx._source.is_public = params.is_public; ' +
            'ctx._source.team_id = params.team_id; ' +
            'ctx._source.author_id = params.author_id;',
          params: {
            is_public: vis.isPublic,
            team_id: vis.teamId,
            author_id: vis.authorId,
          },
        },
      });
      this.logger.log(
        `向量块可见性已更新：documentId=${documentId}, updated=${result.updated ?? 0}`,
      );
    } catch (error) {
      this.logger.warn(
        `向量块可见性更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
      );
    }
  }

  private isIndexNotFound(error: unknown): boolean {
    const typed = error as {
      meta?: { statusCode?: number };
      body?: { error?: { type?: string } };
    };
    return (
      typed.meta?.statusCode === 404 ||
      typed.body?.error?.type === 'index_not_found_exception'
    );
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
