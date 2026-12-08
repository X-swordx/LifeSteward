export type ReindexType = 'BY_DOC_IDS' | 'DELETE_BY_DOC_IDS';

/**
 * RAG 索引消息体。
 *
 * 只放文档 ID，不放正文：消息越轻越好，正文由消费侧按需从 Mongo 查询。
 * DELETE_BY_DOC_IDS 用于文档软删后的向量块清理，消费侧不能再回查 PG。
 */
export interface ReindexMessage {
  /** crypto.randomUUID()，用于排查一次投递 */
  taskId: string;
  type: ReindexType;
  documentIds?: string[];
}

export type SearchIndexType = 'INDEX' | 'DELETE';

/**
 * 文档级搜索索引消息体。
 *
 * INDEX 携带文档快照（正文只截前 1000 字），消费侧无需回查 PG / Mongo；
 * DELETE 只带 documentId，按 ES _id 删除。
 */
export interface SearchIndexMessage {
  taskId: string;
  type: SearchIndexType;
  documentId: string;
  /** INDEX 时携带；DELETE 时可省略 */
  document?: Record<string, unknown>;
}

export type KgBuildType =
  | 'BUILD_ALL'
  | 'BUILD_BY_DOC_IDS'
  | 'DELETE_BY_DOC_IDS';

/**
 * KG 建图 / 删图消息体。
 *
 * - BUILD_ALL：消费侧从 PG 加载全部已发布文档（手工重建整图）；
 * - BUILD_BY_DOC_IDS：发布后按 ID 建图；
 * - DELETE_BY_DOC_IDS：软删 / 下架后按 ID 删图。
 */
export interface KgBuildMessage {
  taskId: string;
  type: KgBuildType;
  documentIds?: string[];
}
