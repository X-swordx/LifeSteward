import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import neo4j, {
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
import {
  neo4jAccessParams,
  neo4jDocumentAccessWhere,
  type DocumentAccessScope,
} from '../document/document-access.js';

export type GraphChatHit = {
  query: string;
  entities: Array<{
    name: string;
    type: string | null;
    description: string | null;
  }>;
  relations: Array<{ source: string; relation: string; target: string }>;
  documents: Array<{ documentId: string; title: string }>;
};

/** 图谱命中转成给模型看的纯文本；没有实体也没有关系时返回空串 */
export function formatGraphContext(hit: GraphChatHit): string {
  if (!hit.entities.length && !hit.relations.length) return '';
  const lines: string[] = [];
  if (hit.relations.length) {
    lines.push('关系：');
    for (const rel of hit.relations) {
      lines.push(`- ${rel.source} → ${rel.target}（${rel.relation}）`);
    }
  } else {
    lines.push(`实体：${hit.entities.map((entity) => entity.name).join('、')}`);
  }
  if (hit.documents.length) {
    const titles = hit.documents.map((doc) => doc.title).filter(Boolean);
    if (titles.length) lines.push(`来源文档：${titles.join('；')}`);
  }
  return lines.join('\n');
}

export function formatGraphSystemText(hit: GraphChatHit): string {
  const body = formatGraphContext(hit);
  if (!body) return '';
  return (
    `【本轮知识图谱】\n${body}\n\n` +
    '以上只说明实体之间的关系，不能当制度原文；制度/流程以知识库检索资料为准。'
  );
}

/** 合并两次图谱命中（按实体名 / 关系三元组 / documentId 去重） */
export function mergeGraphHits(
  base: GraphChatHit,
  extra: GraphChatHit,
): GraphChatHit {
  const entityMap = new Map<string, GraphChatHit['entities'][number]>();
  for (const entity of [...base.entities, ...extra.entities]) {
    if (!entityMap.has(entity.name)) entityMap.set(entity.name, entity);
  }
  const relationMap = new Map<string, GraphChatHit['relations'][number]>();
  for (const rel of [...base.relations, ...extra.relations]) {
    const key = `${rel.source}\t${rel.relation}\t${rel.target}`;
    if (!relationMap.has(key)) relationMap.set(key, rel);
  }
  const documentMap = new Map<string, GraphChatHit['documents'][number]>();
  for (const doc of [...base.documents, ...extra.documents]) {
    if (!documentMap.has(doc.documentId)) documentMap.set(doc.documentId, doc);
  }
  const queryParts = [...new Set(
    `${base.query}/${extra.query}`
      .split('/')
      .map((part) => part.trim())
      .filter(Boolean),
  )];
  return {
    query: queryParts.join(' / '),
    entities: [...entityMap.values()],
    relations: [...relationMap.values()],
    documents: [...documentMap.values()],
  };
}

function splitGraphKeywords(keyword: string | string[]): string[] {
  const seen = new Set<string>();
  const kws: string[] = [];
  const parts = Array.isArray(keyword) ? keyword : [keyword];
  for (const part of parts) {
    for (const raw of String(part).split(/[\s/]+/)) {
      const kw = raw.trim();
      if (!kw) continue;
      const key = kw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kws.push(kw);
    }
  }
  return kws;
}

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
            d.tags = $tags,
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
          tags: doc.tags ?? '',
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
        isPublic: doc.isPublic ?? false,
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

  /** 已发布文档改可见性：只更新文档节点，不重跑抽实体 */
  async updateVisibility(
    documentId: string,
    vis: { isPublic: boolean; teamId: string | null; authorId: string | null },
  ): Promise<void> {
    if (!this.driver) {
      this.logger.warn(
        `跳过图谱可见性更新（Neo4j 不可用）：documentId=${documentId}`,
      );
      return;
    }
    const session = this.driver.session();
    try {
      await session.run(
        `
        MATCH (d:KnowledgeDocument {id: $id})
        SET d.isPublic = $isPublic, d.teamId = $teamId, d.authorId = $authorId,
            d.updatedAt = $now
        `,
        {
          id: documentId,
          isPublic: vis.isPublic,
          teamId: vis.teamId,
          authorId: vis.authorId,
          now: new Date().toISOString(),
        },
      );
      this.logger.log(`图谱可见性已更新：documentId=${documentId}`);
    } catch (error) {
      this.logger.warn(
        `图谱可见性更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
      );
    } finally {
      await session.close();
    }
  }

  /** 已发布文档改标题 / 摘要 / 分类 / 标签：只更新文档节点，不重跑抽实体 */
  async updateMetadata(
    documentId: string,
    meta: {
      title: string;
      summary: string | null;
      categoryId: string | null;
      tags: string;
      updatedAt?: string | null;
    },
  ): Promise<void> {
    if (!this.driver) {
      this.logger.warn(
        `跳过图谱元数据更新（Neo4j 不可用）：documentId=${documentId}`,
      );
      return;
    }
    const session = this.driver.session();
    try {
      await session.run(
        `
        MATCH (d:KnowledgeDocument {id: $id})
        SET d.title = $title, d.summary = $summary, d.categoryId = $categoryId,
            d.tags = $tags, d.updatedAt = $updatedAt
        `,
        {
          id: documentId,
          title: meta.title,
          summary: meta.summary ?? '',
          categoryId: meta.categoryId ?? null,
          tags: meta.tags ?? '',
          updatedAt: meta.updatedAt ?? new Date().toISOString(),
        },
      );
      this.logger.log(`图谱元数据已更新：documentId=${documentId}`);
    } catch (error) {
      this.logger.warn(
        `图谱元数据更新失败：documentId=${documentId}, ${this.errorMessage(error)}`,
      );
    } finally {
      await session.close();
    }
  }

  /**
   * 查询实体节点（可按 type 过滤）。
   * 实体只要被任意一篇当前用户可见的文档提到就可见；Neo4j 不可用返回 []。
   */
  async listNodes(
    type?: string,
    limit = 200,
    scope?: DocumentAccessScope,
  ): Promise<
    Array<{
      id: string;
      name: string;
      type: string | null;
      description: string | null;
    }>
  > {
    if (!this.driver) {
      this.logger.warn('跳过图谱节点查询（Neo4j 不可用）');
      return [];
    }
    const cap = Math.min(Math.max(limit, 1), 500);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (e:KnowledgeEntity)
        WHERE ($type IS NULL OR $type = '' OR e.type = $type)
          AND (
            $unrestricted OR EXISTS {
              MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
              WHERE ${neo4jDocumentAccessWhere('d')}
            }
          )
        RETURN DISTINCT e.name AS id, e.name AS name, e.type AS type,
               e.description AS description
        LIMIT $limit
        `,
        {
          type: type ?? null,
          limit: neo4j.int(cap),
          ...neo4jAccessParams(scope),
        },
      );
      return result.records.map((record) => ({
        id: record.get('id') as string,
        name: record.get('name') as string,
        type: (record.get('type') as string) ?? null,
        description: (record.get('description') as string) ?? null,
      }));
    } catch (error) {
      this.logger.warn(`图谱节点查询失败：${this.errorMessage(error)}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /**
   * 查询实体间 RELATED_TO 边。
   * 边的两端都必须对当前用户可见，避免从边推断出隐藏实体；不可用返回 []。
   */
  async listEdges(
    limit = 500,
    scope?: DocumentAccessScope,
  ): Promise<
    Array<{
      source: string;
      target: string;
      relation: string;
      weight: number;
    }>
  > {
    if (!this.driver) {
      this.logger.warn('跳过图谱边查询（Neo4j 不可用）');
      return [];
    }
    const cap = Math.min(Math.max(limit, 1), 1000);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
        WHERE $unrestricted OR (
          EXISTS {
            MATCH (d1:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(a)
            WHERE ${neo4jDocumentAccessWhere('d1')}
          }
          AND EXISTS {
            MATCH (d2:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(b)
            WHERE ${neo4jDocumentAccessWhere('d2')}
          }
        )
        RETURN a.name AS source, b.name AS target,
               r.relation AS relation, r.weight AS weight
        LIMIT $limit
        `,
        { limit: neo4j.int(cap), ...neo4jAccessParams(scope) },
      );
      return result.records.map((record) => ({
        source: record.get('source') as string,
        target: record.get('target') as string,
        relation: (record.get('relation') as string) ?? 'RELATED_TO',
        weight: this.toNumber(record.get('weight'), 0.5),
      }));
    } catch (error) {
      this.logger.warn(`图谱边查询失败：${this.errorMessage(error)}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /**
   * 图谱关键词检索：匹配实体名/描述、文档标题/摘要、块标题/正文。
   * 节点级 ACL：文档节点看自身，chunk 看所属文档，实体看提及它的文档。
   * 不可用或关键词为空时返回 []。
   */
  async searchGraph(
    keyword: string,
    limit = 50,
    scope?: DocumentAccessScope,
  ): Promise<
    Array<{
      id: string;
      name: string;
      label: string | null;
      type: string | null;
      title: string | null;
      description: string | null;
      heading: string | null;
      documentId: string | null;
      summary: string | null;
      snippet: string | null;
    }>
  > {
    if (!this.driver) {
      this.logger.warn('跳过图谱检索（Neo4j 不可用）');
      return [];
    }
    const kw = keyword.trim();
    if (!kw) return [];

    const cap = Math.min(Math.max(limit, 1), 200);
    const session = this.driver.session();
    try {
      const result = await session.run(
        `
        MATCH (n)
        WHERE (
             toLower(coalesce(n.name, '')) CONTAINS toLower($kw)
          OR toLower(coalesce(n.title, '')) CONTAINS toLower($kw)
          OR toLower(coalesce(n.heading, '')) CONTAINS toLower($kw)
          OR toLower(coalesce(n.description, '')) CONTAINS toLower($kw)
          OR toLower(coalesce(n.summary, '')) CONTAINS toLower($kw)
          OR toLower(coalesce(n.content, '')) CONTAINS toLower($kw)
        )
        AND (
          $unrestricted
          OR (n:KnowledgeDocument AND ${neo4jDocumentAccessWhere('n')})
          OR (n:DocumentChunk AND EXISTS {
            MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(n)
            WHERE ${neo4jDocumentAccessWhere('d')}
          })
          OR (n:KnowledgeEntity AND EXISTS {
            MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(n)
            WHERE ${neo4jDocumentAccessWhere('d')}
          })
        )
        RETURN labels(n)[0] AS label,
               coalesce(n.name, n.title, n.heading, n.id, n.chunkId) AS name,
               coalesce(n.id, n.chunkId, n.name) AS id,
               n.type AS type,
               n.title AS title,
               n.description AS description,
               n.heading AS heading,
               n.documentId AS documentId,
               n.summary AS summary,
               CASE
                 WHEN n.content IS NULL THEN null
                 ELSE substring(n.content, 0, 160)
               END AS snippet
        ORDER BY label, name
        LIMIT $limit
        `,
        { kw, limit: neo4j.int(cap), ...neo4jAccessParams(scope) },
      );
      return result.records.map((record) => ({
        id: record.get('id') as string,
        name: record.get('name') as string,
        label: (record.get('label') as string) ?? null,
        type: (record.get('type') as string) ?? null,
        title: (record.get('title') as string) ?? null,
        description: (record.get('description') as string) ?? null,
        heading: (record.get('heading') as string) ?? null,
        documentId: (record.get('documentId') as string) ?? null,
        summary: (record.get('summary') as string) ?? null,
        snippet: (record.get('snippet') as string) ?? null,
      }));
    } catch (error) {
      this.logger.warn(`图谱检索失败：${this.errorMessage(error)}`);
      return [];
    } finally {
      await session.close();
    }
  }

  /**
   * 对话用图谱检索：按短实体名匹配实体（相等 / 前后缀 / 别名），
   * 再查实体之间的关系与来源文档；全部按 scope 做文档级 ACL。
   * Neo4j 不可用 / 无关键词 / 查询异常都返回空结果，不阻断问答。
   */
  async retrieveForChat(
    keyword: string | string[],
    limit = 8,
    scope?: DocumentAccessScope,
  ): Promise<GraphChatHit> {
    const kws = splitGraphKeywords(keyword);
    const empty: GraphChatHit = {
      query: kws.join(' / '),
      entities: [],
      relations: [],
      documents: [],
    };
    if (!this.driver) {
      this.logger.warn('跳过图谱对话检索（Neo4j 不可用）');
      return empty;
    }
    if (!kws.length) return empty;

    const cap = Math.min(Math.max(limit, 1), 20);
    const vis = neo4jAccessParams(scope);
    const session = this.driver.session();
    try {
      const entityResult = await session.run(
        `
        MATCH (e:KnowledgeEntity)
        WHERE any(kw IN $kws WHERE
          toLower(e.name) = toLower(kw)
          OR toLower(replace(replace(e.name, '《', ''), '》', '')) STARTS WITH toLower(kw)
          OR toLower(e.name) ENDS WITH toLower(kw)
          OR any(a IN coalesce(e.aliases, []) WHERE
            toLower(toString(a)) = toLower(kw)
            OR toLower(toString(a)) STARTS WITH toLower(kw)
            OR toLower(toString(a)) ENDS WITH toLower(kw)
          )
        )
        AND (
          $unrestricted OR EXISTS {
            MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
            WHERE ${neo4jDocumentAccessWhere('d')}
          }
        )
        RETURN e.name AS name, e.type AS type, e.description AS description
        ORDER BY
          CASE
            WHEN any(kw IN $kws WHERE toLower(e.name) = toLower(kw)) THEN 0
            WHEN any(kw IN $kws WHERE toLower(e.name) STARTS WITH toLower(kw)
              OR toLower(e.name) ENDS WITH toLower(kw)) THEN 1
            ELSE 2
          END,
          size(e.name)
        LIMIT $limit
        `,
        { kws, limit: neo4j.int(cap), ...vis },
      );
      const entities = entityResult.records.map((record) => ({
        name: record.get('name') as string,
        type: (record.get('type') as string | null) ?? null,
        description:
          (record.get('description') as string | null) ?? null,
      }));
      if (!entities.length) {
        this.logger.log(`图谱对话检索无实体：kws=${kws.join('/')}`);
        return empty;
      }

      const names = entities.map((entity) => entity.name);
      const relationResult = await session.run(
        `
        MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
        WHERE a.name IN $names AND b.name IN $names
        RETURN a.name AS source,
               CASE WHEN r.relation IS NULL OR r.relation = 'RELATED_TO'
                    THEN '关联' ELSE r.relation END AS relation,
               b.name AS target
        `,
        { names },
      );
      const relationSeen = new Set<string>();
      const relations: GraphChatHit['relations'] = [];
      for (const record of relationResult.records) {
        const source = record.get('source') as string;
        const relation =
          (record.get('relation') as string | null) || '关联';
        const target = record.get('target') as string;
        const key = `${source}\t${relation}\t${target}`;
        if (relationSeen.has(key)) continue;
        relationSeen.add(key);
        relations.push({ source, relation, target });
      }

      const documentResult = await session.run(
        `
        MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e:KnowledgeEntity)
        WHERE e.name IN $names
          AND ($unrestricted OR ${neo4jDocumentAccessWhere('d')})
        RETURN DISTINCT d.id AS documentId, d.title AS title
        LIMIT 8
        `,
        { names, ...vis },
      );
      const documents = documentResult.records.map((record) => ({
        documentId: record.get('documentId') as string,
        title: (record.get('title') as string | null) ?? '',
      }));

      this.logger.log(
        `图谱对话检索：kws=${kws.join('/')} entities=${entities.length} rels=${relations.length}`,
      );
      return { query: kws.join(' / '), entities, relations, documents };
    } catch (error) {
      this.logger.warn(`图谱对话检索失败：${this.errorMessage(error)}`);
      return empty;
    } finally {
      await session.close();
    }
  }

  /**
   * 全景图：文档 + 被提及实体 + 标签，不含 chunk（块太碎，不适合画布）。
   * 文档→实体 为「提及」，实体→实体 为 RELATED_TO 上的 relation，文档→标签 为「标注」。
   *
   * 统计 / 最近节点 / 文档查询全部按 scope 做 ACL 过滤；Neo4j 不可用返回空结构。
   */
  async getOverview(
    params: {
      keyword?: string;
      entityType?: string;
      from?: string;
      to?: string;
      docLimit?: number;
    },
    scope?: DocumentAccessScope,
  ) {
    type OverviewNode = {
      id: string;
      name: string;
      kind: 'document' | 'entity' | 'tag';
      type?: string | null;
      documentId?: string | null;
      updatedAt?: string | null;
      description?: string | null;
    };
    type OverviewEdge = {
      source: string;
      target: string;
      relation: string;
      kind: 'mentions' | 'related' | 'tagged';
    };

    const empty = {
      nodes: [] as OverviewNode[],
      edges: [] as OverviewEdge[],
      stats: {
        nodeCount: 0,
        edgeCount: 0,
        documentCount: 0,
        entityCount: 0,
        tagCount: 0,
        mentionCount: 0,
        relatedCount: 0,
        entityTypes: [] as Array<{ type: string; count: number }>,
      },
      topEntities: [] as Array<{
        name: string;
        type: string | null;
        degree: number;
      }>,
      recentNodes: [] as Array<{
        id: string;
        name: string;
        kind: string;
        updatedAt: string | null;
      }>,
      entityTypes: [] as string[],
    };

    if (!this.driver) {
      this.logger.warn('跳过图谱全景（Neo4j 不可用）');
      return empty;
    }

    const kw = params.keyword?.trim() ?? '';
    const entityType = params.entityType?.trim() || null;
    const from = this.normalizeDateBound(params.from?.trim() || null, 'from');
    const to = this.normalizeDateBound(params.to?.trim() || null, 'to');
    const docLimit = Math.min(Math.max(params.docLimit ?? 24, 1), 80);
    const session = this.driver.session();
    const access = neo4jAccessParams(scope);

    try {
      // 按实体 type 分组计数（只统计当前用户可见实体），供前端筛选
      const typeRows = await session.run(
        `
        MATCH (e:KnowledgeEntity)
        WHERE e.type IS NOT NULL AND e.type <> ''
          AND ($unrestricted OR EXISTS {
            MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
            WHERE ${neo4jDocumentAccessWhere('d')}
          })
        RETURN e.type AS type, count(*) AS count
        ORDER BY count DESC
        `,
        access,
      );
      const entityTypes = typeRows.records.map((record) => ({
        type: record.get('type') as string,
        count: this.toNumber(record.get('count'), 0),
      }));

      // 主查询：按标题/摘要/标签 + 时间 + ACL 筛文档，LIMIT 后挂 MENTIONS 实体
      const docRows = await session.run(
        `
        MATCH (d:KnowledgeDocument)
        WHERE ${neo4jDocumentAccessWhere('d')}
          AND ($kw = '' OR toLower(coalesce(d.title, '')) CONTAINS toLower($kw)
               OR toLower(coalesce(d.summary, '')) CONTAINS toLower($kw)
               OR toLower(coalesce(d.tags, '')) CONTAINS toLower($kw))
          AND ($from IS NULL OR d.updatedAt >= $from)
          AND ($to IS NULL OR d.updatedAt <= $to)
        WITH d ORDER BY d.updatedAt DESC LIMIT $docLimit
        OPTIONAL MATCH (d)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e:KnowledgeEntity)
        WHERE $entityType IS NULL OR e.type = $entityType
        RETURN d.id AS docId, d.title AS docTitle, d.summary AS summary,
               d.tags AS tags, d.updatedAt AS updatedAt,
               collect(DISTINCT CASE WHEN e IS NULL THEN NULL ELSE {
                 name: e.name, type: e.type, description: e.description
               } END) AS entities
        `,
        {
          kw,
          entityType,
          from,
          to,
          docLimit: neo4j.int(docLimit),
          ...access,
        },
      );

      const docRecords = [...docRows.records];

      // 关键词命中实体但标题/摘要/标签未命中时，把提及该实体的文档补进来
      if (kw) {
        const extra = await session.run(
          `
          MATCH (e:KnowledgeEntity)<-[:MENTIONS]-(:DocumentChunk)<-[:HAS_CHUNK]-(d:KnowledgeDocument)
          WHERE (toLower(coalesce(e.name, '')) CONTAINS toLower($kw)
             OR toLower(coalesce(e.description, '')) CONTAINS toLower($kw))
          WITH DISTINCT d
          WHERE ${neo4jDocumentAccessWhere('d')}
            AND ($from IS NULL OR d.updatedAt >= $from)
            AND ($to IS NULL OR d.updatedAt <= $to)
          OPTIONAL MATCH (d)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e2:KnowledgeEntity)
          WHERE $entityType IS NULL OR e2.type = $entityType
          RETURN d.id AS docId, d.title AS docTitle, d.summary AS summary,
                 d.tags AS tags, d.updatedAt AS updatedAt,
                 collect(DISTINCT CASE WHEN e2 IS NULL THEN NULL ELSE {
                   name: e2.name, type: e2.type, description: e2.description
                 } END) AS entities
          LIMIT $docLimit
          `,
          {
            kw,
            entityType,
            from,
            to,
            docLimit: neo4j.int(docLimit),
            ...access,
          },
        );
        const seen = new Set(
          docRecords.map((record) => record.get('docId') as string),
        );
        for (const record of extra.records) {
          const id = record.get('docId') as string;
          if (!seen.has(id)) {
            docRecords.push(record);
            seen.add(id);
          }
        }
      }

      const nodeMap = new Map<string, OverviewNode>();
      const edgeMap = new Map<string, OverviewEdge>();
      const entityNames = new Set<string>();

      const addEdge = (
        source: string,
        target: string,
        relation: string,
        kind: 'mentions' | 'related' | 'tagged',
      ) => {
        const key = `${kind}|${source}|${target}|${relation}`;
        if (!edgeMap.has(key)) {
          edgeMap.set(key, { source, target, relation, kind });
        }
      };

      const splitTags = (raw: unknown) => {
        const text =
          typeof raw === 'string'
            ? raw
            : typeof raw === 'number' || typeof raw === 'boolean'
              ? String(raw)
              : '';
        return text
          .split(/[,，]/)
          .map((tag) => tag.trim())
          .filter(Boolean);
      };

      for (const record of docRecords) {
        const docId = record.get('docId') as string;
        const docNodeId = `doc:${docId}`;
        nodeMap.set(docNodeId, {
          id: docNodeId,
          name: (record.get('docTitle') as string | null) ?? '',
          kind: 'document',
          type: 'DOCUMENT',
          documentId: docId,
          updatedAt: (record.get('updatedAt') as string | null) ?? null,
          description: (record.get('summary') as string | null) ?? null,
        });

        for (const tag of splitTags(record.get('tags'))) {
          const tagId = `tag:${tag}`;
          nodeMap.set(tagId, {
            id: tagId,
            name: tag,
            kind: 'tag',
            type: 'TAG',
          });
          addEdge(docNodeId, tagId, '标注', 'tagged');
        }

        const entities = record.get('entities') as Array<{
          name?: string;
          type?: string;
          description?: string;
        } | null>;
        for (const entity of entities ?? []) {
          if (!entity?.name) continue;
          const entityId = `entity:${entity.name}`;
          entityNames.add(entity.name);
          nodeMap.set(entityId, {
            id: entityId,
            name: entity.name,
            kind: 'entity',
            type: entity.type ?? 'CONCEPT',
            description: entity.description ?? null,
          });
          addEdge(docNodeId, entityId, '提及', 'mentions');
        }
      }

      if (entityNames.size > 0) {
        // 只取当前画布上实体之间的 RELATED_TO，避免拉全库关系；
        // entityNames 只来自可见文档，两端都在 names 里即满足 ACL
        const relatedRows = await session.run(
          `
          MATCH (a:KnowledgeEntity)-[r:RELATED_TO]->(b:KnowledgeEntity)
          WHERE a.name IN $names AND b.name IN $names
          RETURN a.name AS source, b.name AS target,
                 r.relation AS relation, r.weight AS weight
          LIMIT 400
          `,
          { names: [...entityNames] },
        );
        for (const record of relatedRows.records) {
          const source = `entity:${record.get('source') as string}`;
          const target = `entity:${record.get('target') as string}`;
          const relation = (record.get('relation') as string | null) || '关联';
          addEdge(source, target, relation, 'related');
        }
      }

      const nodes = [...nodeMap.values()];
      const edges = [...edgeMap.values()];
      const documentNodes = nodes.filter((node) => node.kind === 'document');
      const entityNodes = nodes.filter((node) => node.kind === 'entity');
      const tagCount = nodes.filter((node) => node.kind === 'tag').length;
      const mentionEdges = edges.filter((edge) => edge.kind === 'mentions');
      const relatedEdges = edges.filter((edge) => edge.kind === 'related');

      // 统计、类型分布、热门实体、最近节点都基于当前过滤后的图计算，
      // 避免筛选后统计数字仍显示全库数据。
      const typeCounts = new Map<string, number>();
      for (const entityNode of entityNodes) {
        const type = entityNode.type ?? 'CONCEPT';
        typeCounts.set(type, (typeCounts.get(type) ?? 0) + 1);
      }
      const statsEntityTypes = [...typeCounts.entries()]
        .map(([type, count]) => ({ type, count }))
        .sort(
          (a, b) =>
            b.count - a.count ||
            (a.type < b.type ? -1 : a.type > b.type ? 1 : 0),
        );

      const degreeByName = new Map<string, number>();
      for (const edge of mentionEdges) {
        if (!edge.target.startsWith('entity:')) continue;
        const name = edge.target.slice('entity:'.length);
        degreeByName.set(name, (degreeByName.get(name) ?? 0) + 1);
      }
      const topEntities = [...degreeByName.entries()]
        .map(([name, degree]) => ({
          name,
          type: nodeMap.get(`entity:${name}`)?.type ?? null,
          degree,
        }))
        .sort(
          (a, b) =>
            b.degree - a.degree ||
            (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        )
        .slice(0, 5);

      const recentNodes = [...documentNodes]
        .sort((a, b) =>
          (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
        )
        .slice(0, 8)
        .map((node) => ({
          id: node.id,
          name: node.name,
          kind: 'document',
          updatedAt: node.updatedAt ?? null,
        }));

      return {
        nodes,
        edges,
        stats: {
          nodeCount: nodes.length,
          edgeCount: edges.length,
          documentCount: documentNodes.length,
          entityCount: entityNodes.length,
          tagCount,
          mentionCount: mentionEdges.length,
          relatedCount: relatedEdges.length,
          entityTypes: statsEntityTypes,
        },
        topEntities,
        recentNodes,
        entityTypes: entityTypes.map((item) => item.type),
      };
    } catch (error) {
      this.logger.warn(`图谱全景查询失败：${this.errorMessage(error)}`);
      return empty;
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

  /**
   * 日期边界归一化：
   * - date-only（YYYY-MM-DD）按 UTC 自然日补齐，to 取当天 23:59:59.999，保证包含当天；
   * - 带时间的 ISO 统一转 UTC ISO 字符串；
   * - 非法值保留原串，交由查询做字符串比较。
   */
  private normalizeDateBound(
    value: string | null,
    bound: 'from' | 'to',
  ): string | null {
    if (!value) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const suffix =
        bound === 'from' ? 'T00:00:00.000Z' : 'T23:59:59.999Z';
      const iso = `${value}${suffix}`;
      return Number.isNaN(new Date(iso).getTime()) ? value : iso;
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return parsed.toISOString();
  }

  /** Neo4j 数值可能是 Integer / Float / null，统一转 number */
  private toNumber(value: unknown, fallback: number): number {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : fallback;
    }
    if (neo4j.isInt(value)) {
      return value.toNumber();
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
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
