import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client } from '@elastic/elasticsearch';
import type { estypes } from '@elastic/elasticsearch';
import {
  ES_DOC_VISIBILITY_FIELDS,
  esVisibilityFilter,
  type DocumentAccessScope,
} from '../document/document-access.js';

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

  /** ES 插件检测结果；缺失 IK 时索引/查询都用 standard analyzer */
  private ikEnabled = false;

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
      await this.ensureVisibilityMapping();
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

  /**
   * 已发布文档改公开 / 所属团队：只更新可见性字段。
   * 文档可能尚未进入索引（草稿 / 未发布）→ 404 只 warn，下一次发布会重建。
   */
  async updateVisibility(
    documentId: string,
    vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
  ): Promise<void> {
    if (!this.es) return;
    try {
      await this.es.update({
        index: ES_DOCUMENT_INDEX,
        id: documentId,
        doc: {
          isPublic: vis.isPublic,
          teamId: vis.teamId,
          authorId: vis.authorId,
        },
        refresh: true,
      });
      this.logger.log(`搜索索引可见性已更新：documentId=${documentId}`);
    } catch (error) {
      this.logger.warn(
        `搜索索引可见性更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
      );
    }
  }

  /**
   * 已发布文档改标题 / 摘要 / 分类 / 标签：只更新元数据字段，不重算索引。
   * 文档可能尚未进入索引（草稿 / 未发布）→ 404 只 warn，下一次发布会重建。
   */
  async updateMetadata(
    documentId: string,
    meta: {
      title: string;
      summary: string | null;
      categoryId: string | null;
      tags: string | null;
      updatedAt?: string | null;
    },
  ): Promise<void> {
    if (!this.es) return;
    const doc: Record<string, unknown> = {
      title: meta.title,
      summary: meta.summary,
      categoryId: meta.categoryId,
      tags: meta.tags,
    };
    if (meta.updatedAt) doc.updatedAt = meta.updatedAt;
    try {
      await this.es.update({
        index: ES_DOCUMENT_INDEX,
        id: documentId,
        doc,
        refresh: true,
      });
      this.logger.log(`搜索索引元数据已更新：documentId=${documentId}`);
    } catch (error) {
      this.logger.warn(
        `搜索索引元数据更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
      );
    }
  }

  /**
   * 关键词检索 kh_document。
   *
   * 相关性（multi_match）放 must，可见性（ACL）放 filter：
   * 权限条件不参与打分，也不会因为 filter 而改变 BM25 排序。
   * multi_match 使用 operator=and，避免中文常见词按 OR 语义宽泛命中。
   * ES 不可用或查询失败时返回空分页，不抛 500。
   */
  async searchDocuments(params: {
    keyword: string;
    page?: number;
    pageSize?: number;
    categoryId?: string;
    authorId?: string;
    scope?: DocumentAccessScope;
  }): Promise<{
    items: unknown[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const page = params.page ?? 1;
    const pageSize = Math.min(params.pageSize ?? 10, 50);
    const from = (page - 1) * pageSize;

    if (!this.es) {
      this.logger.warn('跳过搜索查询（ES 不可用）');
      return { items: [], total: 0, page, pageSize };
    }

    const filters: estypes.QueryDslQueryContainer[] = [];
    const vis = params.scope
      ? esVisibilityFilter(params.scope, ES_DOC_VISIBILITY_FIELDS)
      : null;
    if (vis) filters.push(vis as estypes.QueryDslQueryContainer);
    if (params.categoryId) {
      filters.push({ term: { categoryId: params.categoryId } });
    }
    if (params.authorId) {
      filters.push({ term: { authorId: params.authorId } });
    }

    // title^3 / summary^2：标题、摘要命中比正文权重大
    const multiMatch = {
      multi_match: {
        query: params.keyword.trim(),
        fields: ['title^3', 'summary^2', 'content'],
        operator: 'and',
        ...(this.ikEnabled ? { analyzer: 'ik_smart' } : {}),
      },
    } as estypes.QueryDslQueryContainer;

    const query = {
      bool: {
        must: [multiMatch],
        ...(filters.length ? { filter: filters } : {}),
      },
    } as estypes.QueryDslQueryContainer;

    try {
      const response = await this.es.search({
        index: ES_DOCUMENT_INDEX,
        from,
        size: pageSize,
        query,
        // 列表不回传全文，仍用 content 做匹配与高亮
        _source: { excludes: ['content'] },
        // 命中片段打 <em>，给前端做摘要；标题整段不高亮切片
        highlight: {
          fields: {
            title: { number_of_fragments: 0 },
            content: { fragment_size: 160, number_of_fragments: 3 },
            summary: { fragment_size: 120, number_of_fragments: 1 },
          },
        },
      });

      const totalRaw = response.hits.total;
      const total =
        typeof totalRaw === 'number' ? totalRaw : (totalRaw?.value ?? 0);

      const items = (response.hits.hits ?? []).map((hit) => {
        const src = (hit._source ?? {}) as Record<string, unknown>;
        const highlight = hit.highlight ?? {};
        return {
          id: typeof src.id === 'string' ? src.id : String(hit._id ?? ''),
          title: src.title ?? '',
          summary: src.summary ?? null,
          categoryId: src.categoryId ?? null,
          tags: src.tags ?? null,
          authorId: src.authorId ?? null,
          teamId: src.teamId ?? null,
          isPublic: src.isPublic ?? null,
          status: src.status ?? null,
          publishTime: src.publishTime ?? null,
          score: hit._score ?? 0,
          highlight: {
            title: highlight.title ?? [],
            summary: highlight.summary ?? [],
            content: highlight.content ?? [],
          },
        };
      });

      return { items, total, page, pageSize };
    } catch (error) {
      // 搜索是读接口：基础设施故障时「搜不到」比整页 500 更友好
      this.logger.warn(`搜索查询失败：${this.errorMessage(error)}`);
      return { items: [], total: 0, page, pageSize };
    }
  }

  /** 已有索引补可见性字段（旧 mapping 没有 isPublic / teamId / authorId） */
  private async ensureVisibilityMapping(): Promise<void> {
    if (!this.es) return;
    try {
      await this.es.indices.putMapping({
        index: ES_DOCUMENT_INDEX,
        properties: {
          isPublic: { type: 'boolean' },
          teamId: { type: 'keyword' },
          authorId: { type: 'keyword' },
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`kh_document 可见性 mapping 更新失败：${message}`);
    }
  }

  /**
   * 索引不存在则创建 mapping；已有索引不自动迁移。
   *
   * 唯一例外：IK 插件已装但索引仍是旧 mapping（title 不是 ik_max_word），
   * 此时删库重建。删库后需重新发布文档才会重新写入，日志必须说清楚。
   */
  private async ensureIndex(): Promise<void> {
    if (!this.es) {
      return;
    }

    this.ikEnabled = await this.detectIk();
    const exists = await this.es.indices.exists({
      index: ES_DOCUMENT_INDEX,
    });
    if (exists) {
      const mapping = await this.es.indices.getMapping({
        index: ES_DOCUMENT_INDEX,
      });
      const title = (mapping[ES_DOCUMENT_INDEX]?.mappings?.properties
        ?.title ?? null) as { analyzer?: string } | null;
      // 插件已装但索引还是旧 mapping → 删库重建（需重新发布文档）
      if (this.ikEnabled && title?.analyzer !== 'ik_max_word') {
        this.logger.warn(
          `索引 ${ES_DOCUMENT_INDEX} 未使用 IK，将删除重建（请重新发布文档）`,
        );
        await this.es.indices.delete({ index: ES_DOCUMENT_INDEX });
      } else {
        return;
      }
    }

    const textField: estypes.MappingProperty = this.ikEnabled
      ? {
          type: 'text',
          analyzer: 'ik_max_word',
          search_analyzer: 'ik_smart',
        }
      : { type: 'text' };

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
          title: textField,
          summary: textField,
          content: textField,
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

    this.logger.log(
      `ES 文档索引已创建：${ES_DOCUMENT_INDEX}（IK=${this.ikEnabled}）`,
    );
  }

  /** 探测 IK 插件；插件缺失或节点信息不可读时回退 standard analyzer */
  private async detectIk(): Promise<boolean> {
    try {
      const info = await this.es!.nodes.info({ metric: 'plugins' });
      return Object.values(info.nodes ?? {}).some((node) => {
        const plugins = (node as { plugins?: Array<{ name?: string }> })
          .plugins;
        return (
          plugins?.some((p) => p.name?.includes('analysis-ik')) ?? false
        );
      });
    } catch {
      return false;
    }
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
