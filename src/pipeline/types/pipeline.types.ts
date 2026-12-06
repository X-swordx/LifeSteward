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
  docStatus?: number | null;
  /** ISO-8601 字符串（ES date 字段不接受 Date#toString()） */
  publishTime?: string | null;
  /** 由 EmbeddingService 回填 */
  embedding?: number[];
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
  publishTime?: Date | string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
}
