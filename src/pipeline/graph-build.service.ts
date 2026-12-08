import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  auth,
  driver,
  type Driver,
  type Session,
} from 'neo4j-driver';
import { ChunkingService } from './chunking.service.js';
import { ExtractionService } from './extraction.service.js';
import type {
  DocumentChunk,
  ExtractionResult,
  PipelineDocument,
} from './types/pipeline.types.js';

/**
 * KG 知识图谱构建。
 *
 * 图模型：
 * (KnowledgeDocument)-[:HAS_CHUNK]->(DocumentChunk)
 *   -[:MENTIONS]->(KnowledgeEntity)
 * (KnowledgeEntity)-[:RELATED_TO {relation}]->(KnowledgeEntity)
 *
 * 建图顺序：删旧图 → MERGE 文档 → 分块 → 逐块抽实体关系 → 写 Neo4j。
 * Neo4j 不可用时只 warn / 跳过，不阻断发布消费者。
 */
@Injectable()
export class GraphBuildService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GraphBuildService.name);
  private readonly enabled: boolean;
  private driver: Driver | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly chunking: ChunkingService,
    private readonly extraction: ExtractionService,
  ) {
    this.enabled = config.get<string>('NEO4J_ENABLED', 'true') !== 'false';
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn('Neo4j 已禁用（NEO4J_ENABLED=false），KG 写入将跳过');
      return;
    }

    const uri = this.config.get<string>(
      'NEO4J_URI',
      'bolt://localhost:7687',
    );
    const user = this.config.get<string>('NEO4J_USER', 'neo4j');
    const password = this.config.get<string>(
      'NEO4J_PASSWORD',
      '12345678',
    );

    try {
      this.driver = driver(uri, auth.basic(user, password), {
        connectionTimeout: 10_000,
      });
      await this.driver.verifyConnectivity();
      this.logger.log(`Neo4j 已连接：${uri}`);
    } catch (error) {
      this.logger.warn(`Neo4j 不可用，KG 写入将跳过：${this.errorMessage(error)}`);
      await this.driver?.close().catch(() => undefined);
      this.driver = null;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.driver?.close().catch((error: unknown) => {
      this.logger.warn(`关闭 Neo4j driver 失败：${this.errorMessage(error)}`);
    });
    this.driver = null;
  }

  /**
   * 为单篇文档全量重建图谱。
   *
   * 空正文不能直接 return：文档可能曾经有图，正文清空后重新发布时
   * 必须先把旧图删掉，否则会残留旧实体和关系。
   *
   * @returns 写入的实体条目数（同一实体跨 chunk 会重复计数）
   */
  async buildForDocument(doc: PipelineDocument): Promise<number> {
    if (!this.driver) {
      this.logger.warn(`跳过 KG 构建（Neo4j 不可用）：documentId=${doc.id}`);
      return 0;
    }

    if (!doc.content?.trim()) {
      this.logger.warn(`文档正文为空，删除旧图后跳过：documentId=${doc.id}`);
      await this.deleteForDocument(doc.id);
      return 0;
    }

    // 先删后建：MERGE 只能防节点重复，不能防旧关系叠加。
    await this.deleteForDocument(doc.id);

    const session = this.driver.session();
    const now = new Date().toISOString();
    const createdAt = this.toIsoDate(doc.createdAt) ?? now;

    try {
      await session.run(
        `
        MERGE (d:KnowledgeDocument {id: $id})
        SET d.title = $title,
            d.summary = $summary,
            d.categoryId = $categoryId,
            d.teamId = $teamId,
            d.authorId = $authorId,
            d.status = $status,
            d.isPublic = $isPublic,
            d.updatedAt = $now,
            d.createdAt = coalesce(d.createdAt, $createdAt)
        `,
        {
          id: doc.id,
          title: doc.title,
          summary: doc.summary ?? '',
          categoryId: doc.categoryId ?? null,
          teamId: doc.teamId ?? null,
          authorId: doc.authorId ?? null,
          status: doc.status,
          isPublic: doc.isPublic ?? false,
          now,
          createdAt,
        },
      );

      const chunks = this.chunking.chunk({
        documentId: doc.id,
        documentTitle: doc.title,
        content: doc.content,
        categoryId: doc.categoryId,
        authorId: doc.authorId,
        teamId: doc.teamId,
        docStatus: doc.status,
        publishTime: this.toIsoDate(doc.publishTime),
      });

      if (chunks.length === 0) {
        this.logger.warn(`分块结果为空，KG 只保留文档节点：documentId=${doc.id}`);
        return 0;
      }

      let entityEntries = 0;
      for (const chunk of chunks) {
        await this.writeChunk(session, doc, chunk, now);

        let extracted: ExtractionResult;
        try {
          extracted = await this.extraction.extract(
            chunk.content,
            chunk.heading,
            doc.title,
          );
        } catch (error) {
          this.logger.error(
            `KG 抽取失败，跳过该块：documentId=${doc.id}, chunk=${chunk.chunkIndex}, ${this.errorMessage(error)}`,
          );
          extracted = { entities: [], relations: [] };
        }

        extracted.chunkId = chunk.chunkId;
        entityEntries += await this.writeExtraction(session, extracted);
      }

      if (entityEntries === 0) {
        this.logger.warn(
          `KG 未抽取到实体：documentId=${doc.id}, chunks=${chunks.length}`,
        );
      }

      this.logger.log(
        `KG 图谱构建完成：documentId=${doc.id}, chunks=${chunks.length}, entityEntries=${entityEntries}`,
      );
      return entityEntries;
    } finally {
      await session.close();
    }
  }

  /** 批量建图：单篇失败只记日志，继续下一篇 */
  async buildBatch(docs: PipelineDocument[]): Promise<void> {
    for (const doc of docs) {
      try {
        await this.buildForDocument(doc);
      } catch (error) {
        this.logger.error(
          `KG 构建失败：documentId=${doc.id}, ${this.errorMessage(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
      }
    }
  }

  /**
   * 删除文档节点及其 chunk，再清理没有任何 MENTIONS 的孤儿实体。
   * 其他文档仍引用的实体不会被删。
   */
  async deleteForDocument(documentId: string): Promise<void> {
    if (!this.driver) {
      this.logger.warn(
        `跳过 KG 删除（Neo4j 不可用）：documentId=${documentId}`,
      );
      return;
    }

    const session = this.driver.session();
    try {
      await session.run(
        `
        MATCH (d:KnowledgeDocument {id: $id})
        OPTIONAL MATCH (d)-[:HAS_CHUNK]->(c:DocumentChunk)
        DETACH DELETE c, d
        `,
        { id: documentId },
      );

      await session.run(
        `
        MATCH (e:KnowledgeEntity)
        WHERE NOT (e)<-[:MENTIONS]-()
        DETACH DELETE e
        `,
      );

      this.logger.log(`KG 图谱已删除：documentId=${documentId}`);
    } finally {
      await session.close();
    }
  }

  private async writeChunk(
    session: Session,
    doc: PipelineDocument,
    chunk: DocumentChunk,
    now: string,
  ): Promise<void> {
    await session.run(
      `
      MERGE (c:DocumentChunk {chunkId: $chunkId})
      SET c.documentId = $documentId,
          c.content = $content,
          c.heading = $heading,
          c.chunkIndex = $chunkIndex,
          c.totalChunks = $totalChunks,
          c.updatedAt = $now
      WITH c
      MATCH (d:KnowledgeDocument {id: $documentId})
      MERGE (d)-[r:HAS_CHUNK]->(c)
      SET r.chunkIndex = $chunkIndex
      `,
      {
        chunkId: chunk.chunkId,
        documentId: doc.id,
        content: chunk.content,
        heading: chunk.heading ?? null,
        chunkIndex: chunk.chunkIndex,
        totalChunks: chunk.totalChunks,
        now,
      },
    );
  }

  /**
   * 实体 / MENTIONS / RELATED_TO 写入。
   *
   * 用 UNWIND 批量写入，避免每个实体一次网络往返；所有边类型统一为
   * RELATED_TO，具体语义放在边属性 relation。
   */
  private async writeExtraction(
    session: Session,
    result: ExtractionResult,
  ): Promise<number> {
    if (result.entities.length === 0) {
      return 0;
    }

    const now = new Date().toISOString();

    await session.run(
      `
      UNWIND $entities AS e
      MERGE (n:KnowledgeEntity {name: e.name})
      ON CREATE SET n.type = e.type, n.description = e.description,
                    n.aliases = e.aliases, n.createdAt = $now,
                    n.updatedAt = $now
      ON MATCH SET n.type = coalesce(e.type, n.type),
                   n.description = CASE WHEN e.description <> ''
                                        THEN e.description
                                        ELSE n.description END,
                   n.aliases = CASE WHEN size(e.aliases) > 0
                                    THEN e.aliases ELSE n.aliases END,
                   n.updatedAt = $now
      WITH n
      MATCH (c:DocumentChunk {chunkId: $chunkId})
      MERGE (c)-[:MENTIONS]->(n)
      `,
      {
        entities: result.entities.map((entity) => ({
          name: entity.name,
          type: entity.type,
          description: entity.description ?? '',
          aliases: entity.aliases ?? [],
        })),
        chunkId: result.chunkId ?? '',
        now,
      },
    );

    if (result.relations.length > 0) {
      await session.run(
        `
        UNWIND $relations AS rel
        MATCH (a:KnowledgeEntity {name: rel.source})
        MATCH (b:KnowledgeEntity {name: rel.target})
        MERGE (a)-[r:RELATED_TO]->(b)
        ON CREATE SET r.relation = rel.relation, r.weight = rel.weight,
                      r.createdAt = $now
        ON MATCH SET r.relation = rel.relation,
                     r.weight = coalesce(rel.weight, r.weight),
                     r.updatedAt = $now
        `,
        {
          relations: result.relations.map((relation) => ({
            source: relation.source,
            target: relation.target,
            relation: relation.relation,
            weight: relation.weight ?? 0.5,
          })),
          now,
        },
      );
    }

    return result.entities.length;
  }

  /** ES / Neo4j 时间属性统一用 ISO-8601；非法日期返回 null */
  private toIsoDate(
    value: Date | string | null | undefined,
  ): string | null {
    if (value == null) {
      return null;
    }
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return null;
    }
    return date.toISOString();
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
