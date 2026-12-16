/** 一个待写入 ES kh_chunk 的文本块 */
export interface DocumentChunk {
  /** sha256(documentId:chunkIndex)，重新发布时覆盖同一个 ES _id */
  chunkId: string;
  documentId: string;
  documentTitle: string;
  /** 实际送去嵌入/检索的文本（带标题前缀） */
  content: string;
  /** 所属 Markdown 标题文本；文档开头没有标题时为 null */
  heading?: string | null;
  chunkIndex: number;
  totalChunks: number;
  categoryId?: string | null;
  authorId?: string | null;
  teamId?: string | null;
  /** 文档是否公开；搜索 / 向量 ACL 过滤用 */
  isPublic?: boolean;
  docStatus?: number | null;
  /** ISO-8601 字符串（ES date 字段不接受 Date#toString()） */
  publishTime?: string | null;
  /** 由 EmbeddingService 回填 */
  embedding?: number[];
}

/** kh_chunk 检索命中（关键词 / 向量 / RRF 融合后共用） */
export interface ChunkHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  content: string;
  heading: string | null;
  /** 当前阶段得分：原始检索分、RRF 分或 rerank 分 */
  score: number;
  /** 关键词路原始 BM25 分（仅被关键词召回时有值） */
  bm25Score?: number;
  /** 向量路原始 cosine 分（仅被向量召回时有值） */
  vectorScore?: number;
}

/** 图谱实体（如「财务部」「差旅报销制度」） */
export interface ExtractedEntity {
  name: string;
  /** PERSON / ORGANIZATION / CONCEPT 等，见 kg-extraction.schema.ts */
  type: string;
  description?: string;
  aliases?: string[];
}

/** 实体间关系：source -[RELATED_TO {relation}]-> target */
export interface ExtractedRelation {
  source: string;
  target: string;
  relation: string;
  weight?: number;
}

/** 单个 chunk 的抽取结果 */
export interface ExtractionResult {
  /** 由 GraphBuildService 回填，用于建 MENTIONS 边 */
  chunkId?: string;
  entities: ExtractedEntity[];
  relations: ExtractedRelation[];
}

/** 从 PG 元数据 + Mongo 正文拼出的管线输入 */
export interface PipelineDocument {
  id: string;
  title: string;
  content: string;
  summary?: string | null;
  categoryId?: string | null;
  authorId?: string | null;
  teamId?: string | null;
  status: number;
  tags?: string | null;
  isPublic?: boolean;
  viewCount?: number;
  likeCount?: number;
  commentCount?: number;
  publishTime?: Date | string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}
