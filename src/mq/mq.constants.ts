/** RAG 重建索引交换机：生产者只投递到这里 */
export const RAG_REINDEX_EXCHANGE = 'rag.reindex.exchange';

/** 消费者真正读取的队列；kh. 前缀避免和本机其他项目撞名 */
export const RAG_REINDEX_QUEUE = 'kh.rag.reindex.queue';

/** 按文档 ID 重建索引的路由键 */
export const RAG_RK_BY_IDS = 'rag.reindex.by_ids';
