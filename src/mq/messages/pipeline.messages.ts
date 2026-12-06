export type ReindexType = 'BY_DOC_IDS';

/**
 * 重建 RAG 索引的消息体。
 *
 * 只放文档 ID，不放正文：消息越轻越好，正文由消费侧按需从 Mongo 查询。
 */
export interface ReindexMessage {
  /** crypto.randomUUID()，用于排查一次投递 */
  taskId: string;
  type: ReindexType;
  documentIds?: string[];
}
