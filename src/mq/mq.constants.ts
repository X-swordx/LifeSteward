/** RAG 重建索引交换机：生产者只投递到这里 */
export const RAG_REINDEX_EXCHANGE = 'rag.reindex.exchange';
/** 文档级搜索索引交换机 */
export const SEARCH_INDEX_EXCHANGE = 'search.index.exchange';

/** 消费者真正读取的队列；kh. 前缀避免和本机其他项目撞名 */
export const RAG_REINDEX_QUEUE = 'kh.rag.reindex.queue';
export const SEARCH_INDEX_QUEUE = 'kh.search.index.queue';

/** RAG：按文档 ID 重建 / 删除 */
export const RAG_RK_BY_IDS = 'rag.reindex.by_ids';
export const RAG_RK_DELETE = 'rag.reindex.delete';

/** Search：写入 / 删除文档快照 */
export const SEARCH_RK_INDEX = 'search.index.document';
export const SEARCH_RK_DELETE = 'search.index.delete';
