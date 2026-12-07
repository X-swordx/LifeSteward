import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from '@elastic/elasticsearch';

const ES_DOCUMENT_INDEX = 'kh_document';

/**
 * 文档级全文搜索索引（kh_document）。
 *
 * 设计原则：
 * - 一条文档一条记录，_id = document.id，重复发布是覆盖而不是新增
 * - 与 kh_chunk 独立：这里存整篇文档快照，给关键词搜索用
 * - ES 故障不阻止应用启动：初始化失败就 warn，写索引直接跳过
 * - 删除 404 视为成功：文档从未发布 / 重复删除时索引本来就不存在
 */
@Injectable()
export class SearchIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SearchIndexService.name);

  private readonly enabled: boolean;
  private readonly node: string;

  private es: Client | null = null;

  constructor(config: ConfigService) {
    this.enabled =
      config.get<string>('ELASTICSEARCH_ENABLED', 'true') !== 'false';
    this.node = config.get<string>(
      'ELASTICSEARCH_NODE',
      'http://localhost:9200',
    );
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn(
        'ELASTICSEARCH_ENABLED=false，搜索索引未启用，写入会被跳过',
      );
      return;
    }

    try {
      this.es = new Client({ node: this.node });
      const health = await this.es.cluster.health();
      this.logger.log(
        `SearchIndex Elasticsearch 已连接：status=${health.status}`,
      );

      await this.ensureIndex();
    } catch (error) {
      const message = this.errorMessage(error);
      this.logger.warn(`ES 不可用，搜索索引写入将跳过：${message}`);
      // 刚创建的 client 也关掉，避免留下半初始化状态
      await this.es?.close().catch(() => undefined);
      this.es = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.es?.close().catch((error: unknown) => {
      this.logger.warn(
        `关闭 SearchIndex ES 客户端失败：${this.errorMessage(error)}`,
      );
    });
    this.es = null;
  }

  /**
   * Upsert 一篇文档的搜索记录。
   *
   * _id 固定为 document.id，ES 的 index API 天然覆盖，不会产生第二条记录。
   */
  async indexDocument(doc: Record<string, unknown>): Promise<void> {
    if (!this.es) {
      this.logger.warn(
        `跳过搜索索引写入（ES 不可用）：documentId=${String(doc.id)}`,
      );
      return;
    }

    const id = String(doc.id);
    await this.es.index({
      index: ES_DOCUMENT_INDEX,
      id,
      document: {
        ...doc,
        indexedAt: new Date().toISOString(),
      },
      refresh: true,
    });

    this.logger.log(`搜索索引已写入 ES：documentId=${id}`);
  }

  /** 删除文档搜索记录；索引里本来没有（404）也算成功 */
  async deleteDocument(documentId: string): Promise<void> {
    if (!this.es) {
      this.logger.warn(
        `跳过搜索索引删除（ES 不可用）：documentId=${documentId}`,
      );
      return;
    }

    try {
      await this.es.delete({
        index: ES_DOCUMENT_INDEX,
        id: documentId,
        refresh: true,
      });
      this.logger.log(`搜索索引已删除：documentId=${documentId}`);
    } catch (error) {
      if (this.isNotFound(error)) {
        this.logger.log(
          `搜索索引不存在，视为已删除：documentId=${documentId}`,
        );
        return;
      }
      this.logger.error(
        `搜索索引删除失败：documentId=${documentId}，${this.errorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /** 索引不存在则创建 mapping；已有索引不做自动迁移 */
  private async ensureIndex(): Promise<void> {
    if (!this.es) {
      return;
    }

    const exists = await this.es.indices.exists({
      index: ES_DOCUMENT_INDEX,
    });
    if (exists) {
      return;
    }

    await this.es.indices.create({
      index: ES_DOCUMENT_INDEX,
      settings: {
        number_of_shards: 1,
        number_of_replicas: 0,
        refresh_interval: '5s',
      },
      mappings: {
        properties: {
          id: { type: 'keyword' },
          title: { type: 'text' },
          summary: { type: 'text' },
          content: { type: 'text' },
          tags: { type: 'keyword' },
          status: { type: 'integer' },
          categoryId: { type: 'keyword' },
          authorId: { type: 'keyword' },
          teamId: { type: 'keyword' },
          isPublic: { type: 'boolean' },
          publishTime: { type: 'date' },
          createdAt: { type: 'date' },
          updatedAt: { type: 'date' },
          indexedAt: { type: 'date' },
        },
      },
    });

    this.logger.log(`ES 文档索引已创建：${ES_DOCUMENT_INDEX}`);
  }

  private isNotFound(error: unknown): boolean {
    const typed = error as {
      meta?: { statusCode?: number };
      statusCode?: number;
    };
    return typed.meta?.statusCode === 404 || typed.statusCode === 404;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
