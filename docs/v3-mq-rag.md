# v3 · RabbitMQ + 分块 + Embedding + ES 向量

> 目标：文档「发布」后不阻塞接口，异步走
> **RabbitMQ → 分块 → Embedding → Elasticsearch `kh_chunk`（dense_vector）**，
> 并且可以用 kNN 查到对应段落。
>
> 这是 RAG 的「数据准备」阶段：v3 只负责把正文变成可检索的向量块，
> 真正的混合检索与问答在 v11。

## 0. 先理解这条链路

```text
PUT /documents/:id/publish
        │
        ├─ 1. PG: status=1、publishTime=now      （同步，用户立刻看到）
        └─ 2. publish MQ 消息                     （异步）
                    │
                    ▼
        RabbitMQ  exchange: rag.reindex.exchange
                  queue:    kh.rag.reindex.queue
                  rk:       rag.reindex.by_ids
                    │
                    ▼
        DocumentPipelineConsumer
                    │
                    ▼
        PipelineOrchestrator
          加载 PG 元数据 + Mongo 正文
                    │
        ┌───────────┼─────────────┐
        ▼           ▼             ▼
   ChunkingService  EmbeddingService  VectorIndexService
   Markdown 分块     文本 → 向量        ES bulk / delete
        └───────────┴─────────────┘
                    │
                    ▼
        ES 索引 kh_chunk（每个 chunk 一条文档）
```

四个必须记住的工程原则：

1. **发布成功 ≠ 索引成功**。文档元数据是主数据，向量块是派生数据。
   MQ 或 ES 挂了，发布仍然要成功；之后重新发布即可重建索引。
2. **接口不做重活**。分块/嵌入/写 ES 都在消费者里做，HTTP 请求只写状态 + 投递消息。
3. **消费要幂等**。同一篇文档重新发布时，先按 `document_id` 删除旧块，
   `chunk_id = sha256(documentId:index)`，重复消费会覆盖而不是翻倍。
4. **不同失败不同处理**。消息消费失败 `nack(requeue=false)`，避免毒消息无限重试；
   ES 不可用时降级跳过写入，应用照常启动。

### 为什么 v3 用 mock embedding？

真实 Embedding 需要 API Key（DashScope / OpenAI / 其他 OpenAI 兼容服务）。
本机没有可用 Key，所以 `EmbeddingService` 提供两种 provider：

- `mock`（默认）：把文本 token 哈希到固定维度并 L2 归一化。
  确定性、零成本，足以验证「分块 → 向量 → ES → kNN」整条管道。
- `openai`：调用任意 OpenAI 兼容 `/embeddings` 接口，需要 `EMBEDDING_API_KEY`。

mock 向量 **没有语义**，相似文本只是共享 token 才会相似；
v11 做真实检索时必须换成 `openai`（或本地 embedding 模型）。

---

## 1. 交付范围与目录

```text
src/mq/
  mq.constants.ts                    # exchange / queue / routing key 常量
  messages/pipeline.messages.ts      # ReindexMessage
  rabbitmq.service.ts                # 连接、拓扑、publish、registerHandler、ack/nack
  document-pipeline.publisher.ts     # 发布后投递消息
  document-pipeline.consumer.ts      # 消费消息 → 调 orchestrator
  mq.module.ts

src/pipeline/
  types/pipeline.types.ts            # DocumentChunk / PipelineDocument
  chunking.service.ts                # Markdown 分块（自研）
  chunking.service.spec.ts
  embedding.service.ts               # mock / openai 两种 provider
  embedding.service.spec.ts
  vector-index.service.ts            # ES 索引、删除、bulk 写入
  pipeline.orchestrator.ts           # 编排：加载 → 分块 → 嵌入 → 写入
  pipeline.module.ts

src/document/
  document.controller.ts             # + PUT /documents/:id/publish
  document.service.ts                # + publish(id)
```

改动：

- `src/app.module.ts` 引入 `PipelineModule`、`MqModule`
- `package.json` 新增 4 个依赖
- `docker-compose.yml` 新增 `rabbitmq`、`es`
- `.env.example` / `.env` 新增 RABBITMQ / RAG / EMBEDDING / ELASTICSEARCH

v3 不包含：IK 中文分词、Kibana、ES 全文检索、混合检索、图谱。
IK 和全文索引留到 v4；v3 的 dense_vector 不需要分词器。

---

## 2. T1 基础设施（本次已由我完成）

### 2.1 依赖

| 包 | 版本 | 用途 |
|---|---|---|
| `@elastic/elasticsearch` | `8.19.2` | ES 官方客户端（服务端 8.17.0 兼容） |
| `amqp-connection-manager` | `5.0.1` | AMQP 连接 + 自动重连 + ConfirmChannel |
| `amqplib` | `2.4.0` | AMQP 协议实现（被 connection-manager 使用） |
| `@types/amqplib` | `0.10.8` | 类型（dev） |

没有安装 `uuid`：Node 内置 `crypto.randomUUID()` 足够。

### 2.2 docker-compose

新增两个服务：

```yaml
rabbitmq:
  image: rabbitmq:3.13-management
  container_name: knowledge_hub_rabbitmq
  ports:
    - "5672:5672"    # AMQP
    - "15672:15672"  # Management UI（guest/guest）
  healthcheck:
    test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"]

es:
  image: elasticsearch:8.17.0
  container_name: knowledge_hub_elasticsearch
  ports:
    - "9200:9200"
  environment:
    discovery.type: single-node
    xpack.security.enabled: "false"
    xpack.security.http.ssl.enabled: "false"
    xpack.security.transport.ssl.enabled: "false"
    ES_JAVA_OPTS: -Xms512m -Xmx512m
  healthcheck:
    test: ["CMD-SHELL", "curl -fsS http://127.0.0.1:9200/_cluster/health || exit 1"]
    start_period: 60s
```

**为什么 v3 不用参考实现的 IK Dockerfile？**
`kh_chunk` 这一版只用 `dense_vector`，`content` 的 `text` 字段暂时不参与检索。
IK 是为中文全文检索准备的，放到 v4 引入能少踩一次镜像构建的坑。
Kibana 也先不装，ES 用 curl 验收即可；想装时可加 `kibana:8.17.0`（版本必须与 ES 完全一致）。

**本机 Docker Hub 拉不动时的办法**（v3 实际执行）：

```bash
docker pull docker.1panel.live/library/rabbitmq:3.13-management
docker tag docker.1panel.live/library/rabbitmq:3.13-management rabbitmq:3.13-management

docker pull docker.1panel.live/library/elasticsearch:8.17.0
docker tag docker.1panel.live/library/elasticsearch:8.17.0 elasticsearch:8.17.0
```

### 2.3 环境变量

```dotenv
# RabbitMQ — 文档发布后的异步 RAG 管线
RABBITMQ_ENABLED=true
RABBITMQ_URL=amqp://guest:guest@localhost:5672

# RAG 分块（单位：字符）
RAG_CHUNK_SIZE=1024
RAG_CHUNK_OVERLAP=128

# Embedding：mock | openai
EMBEDDING_PROVIDER=mock
EMBEDDING_DIMENSION=1024
EMBEDDING_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
EMBEDDING_MODEL=text-embedding-v3
EMBEDDING_BATCH_SIZE=10
EMBEDDING_API_KEY=

# Elasticsearch
ELASTICSEARCH_ENABLED=true
ELASTICSEARCH_NODE=http://localhost:9200
ELASTICSEARCH_CHUNK_INDEX=kh_chunk
```

顺手修了 `.env` 里 `RUSTFS_PUBLIC_READ=falsse` 的拼写。
`RustfsService` 的判断是 `!== 'false'`，拼错恰好仍然启用了公开读——
这种「错着也能跑」的配置最危险，验收时要盯真实行为。

### 2.4 T1 验收

T1 已验收通过（2026-11-23）：RabbitMQ 与 Elasticsearch 均 `healthy`，
ES 版本 8.17.0、集群 `green`。

```bash
cd D:/AI-agent/knowledge-hub-learning
docker compose up -d rabbitmq es
docker compose ps

# RabbitMQ Management API
curl.exe -s -u guest:guest http://localhost:15672/api/overview

# ES 健康（single-node 的 yellow 是正常的，主分片已分配即可）
curl.exe -s "http://localhost:9200/_cluster/health?pretty"

# ES 版本必须是 8.17.0
curl.exe -s "http://localhost:9200?pretty"
```

预期：

- `knowledge_hub_rabbitmq`、`knowledge_hub_elasticsearch` 都是 `healthy`
- RabbitMQ 返回 management JSON，浏览器 `http://localhost:15672` 可登录
- ES 返回 `"status": "yellow"`（或 green），`"version.number": "8.17.0"`

---

## 3. T2 RabbitMQ 基础层

> 从这里开始由你写。先只做 MQ，不碰分块和 ES。

### 3.1 先弄懂 AMQP 的几个名词

| 名词 | 在本项目里的值 | 含义 |
|---|---|---|
| exchange | `rag.reindex.exchange` | 交换机，生产者只投给它 |
| type | `topic` | 按 routing key 模式路由 |
| routing key | `rag.reindex.by_ids` | 消息路标 |
| queue | `kh.rag.reindex.queue` | 消费者真正读的队列 |
| binding | queue ← exchange + rk | 把队列绑到交换机 |

生产者和消费者不直接认识彼此，只认识 exchange + routing key。
队列名带 `kh.` 前缀，避免和本机其他项目撞名。

### 3.2 文件：`src/mq/mq.constants.ts`

```ts
export const RAG_REINDEX_EXCHANGE = 'rag.reindex.exchange';
export const RAG_REINDEX_QUEUE = 'kh.rag.reindex.queue';
export const RAG_RK_BY_IDS = 'rag.reindex.by_ids';
```

### 3.3 文件：`src/mq/messages/pipeline.messages.ts`

```ts
export type ReindexType = 'BY_DOC_IDS';

export interface ReindexMessage {
  taskId: string;          // crypto.randomUUID()，排查一次投递
  type: ReindexType;
  documentIds?: string[];
}
```

消息体只放 ID，不放正文：消息越轻越好，正文在消费侧按需查 Mongo。

### 3.4 文件：`src/mq/rabbitmq.service.ts`

职责：

1. `onModuleInit` 连接 RabbitMQ、创建 ConfirmChannel、声明拓扑、绑定消费者
2. `publish(exchange, routingKey, payload)` 投递消息
3. `registerHandler(queue, handler)` 注册消费者
4. `onModuleDestroy` 关闭 channel / connection

实现步骤：

1. 构造函数读配置：

```ts
this.enabled = config.get('RABBITMQ_ENABLED', 'true') !== 'false';
```

2. `onModuleInit` 里 `enabled=false` 时 warn 并直接 return，保证本地可以关掉 MQ 开发。

3. 读取 `RABBITMQ_URL`（默认 `amqp://guest:guest@localhost:5672`）和
   `RABBITMQ_CONNECT_TIMEOUT_MS`（默认 15000）。

4. 用 `amqp.connect([url])` 建连接：

```ts
this.connection = amqp.connect([url]);
this.connection.on('connect', ...);
this.connection.on('disconnect', ...);
this.connection.on('connectFailed', ...);
```

日志里 **必须隐藏密码**：

```ts
private redactAmqpUrl(url: string) {
  return url.replace(/\/\/([^:/@]+):([^@]+)@/, '//$1:***@');
}
```

5. 创建 channel：

```ts
this.channel = this.connection.createChannel({
  json: true,                       // publish 时自动 JSON.stringify
  setup: async (ch: ConfirmChannel) => {
    await this.assertTopology(ch);  // 声明 exchange/queue/binding
    await this.bindConsumers(ch);   // 注册已登记的消费者
  },
});
```

6. `assertTopology`：

```ts
await ch.assertExchange(RAG_REINDEX_EXCHANGE, 'topic', { durable: true });
await ch.assertQueue(RAG_REINDEX_QUEUE, { durable: true });
await ch.bindQueue(RAG_REINDEX_QUEUE, RAG_REINDEX_EXCHANGE, RAG_RK_BY_IDS);
```

三者都 `durable: true`：RabbitMQ 重启后拓扑还在。
注意 `assertQueue` 幂等，重复声明同名同参数队列不会报错。

7. 等待连接就绪，带超时：

```ts
await Promise.race([
  this.channel.waitForConnect(),
  new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error(`RabbitMQ 连接超时（${timeoutMs}ms）`)), timeoutMs),
  ),
]);
```

失败时关闭连接并 **继续抛错**：v3 选择 fail-fast，MQ 没起来时应用不启动，
比「应用启动了但消息永远发不出去」更容易排查。
（如果你希望 MQ 故障时应用仍可用，把这里改成 warn + `this.channel = null`。）

8. `publish`：

```ts
async publish(exchange: string, routingKey: string, payload: unknown): Promise<boolean> {
  if (!this.enabled || !this.channel) {
    this.logger.warn(`跳过发消息（MQ 不可用）：exchange=${exchange}, rk=${routingKey}`);
    return false;
  }
  try {
    await this.channel.publish(exchange, routingKey, payload, {
      contentType: 'application/json',
      persistent: true,   // 消息落盘，broker 重启不丢
    });
    return true;
  } catch (error) {
    this.logger.warn(`发消息失败：...`);
    return false;         // 注意：返回 false，不抛
  }
}
```

`persistent: true` 只是让消息尽量持久化；队列本身也必须 durable。

9. `registerHandler`：把 `queue → handler` 存进 `Map`。

10. `bindConsumers`：遍历 Map，对每个队列：

```ts
await ch.consume(queue, async (msg) => {
  if (!msg) return;
  try {
    await handler(msg);
    ch.ack(msg);                       // 处理成功才 ack
  } catch (error) {
    this.logger.error(`消费失败 queue=${queue}: ${...}`);
    ch.nack(msg, false, false);        // 不重回队列，避免毒消息死循环
  }
});
```

`nack(msg, false, false)` 的三个参数是 `(message, allUpTo, requeue)`。

11. `onModuleDestroy`：先 `channel.close()` 再 `connection.close()`。

### 3.5 文件：`src/mq/mq.module.ts`

T2 阶段只注册 RabbitMqService：

```ts
@Global()
@Module({
  providers: [RabbitMqService],
  exports: [RabbitMqService],
})
export class MqModule {}
```

**为什么 `@Global()`**：T7 之后 DocumentService 也要注入
`DocumentPipelinePublisher`，而 DocumentModule 不方便反过来 import MqModule
（会形成模块图绕圈）。全局模块的 provider 在任何模块都能注入，省掉一层显式 import。

到 T7 再给这个模块补 `imports: [PipelineModule]` 以及
`DocumentPipelinePublisher`、`DocumentPipelineConsumer` 两个 provider：

```ts
@Global()
@Module({
  imports: [PipelineModule],
  providers: [RabbitMqService, DocumentPipelinePublisher, DocumentPipelineConsumer],
  exports: [RabbitMqService, DocumentPipelinePublisher],
})
export class MqModule {}
```

### 3.6 把 MqModule 挂到 AppModule

```ts
imports: [
  ConfigModule.forRoot({ isGlobal: true }),
  PipelineModule,
  MqModule,
  StorageModule,
  ...
]
```

注意顺序不是依赖顺序，Nest 会自己解析。

### 3.7 T2 自测

```bash
pnpm build
pnpm start   # 或 PORT=3100 node dist/main.js
```

日志应出现：

```text
RabbitMQ 已连接：amqp://guest:***@localhost:5672
RabbitMQ channel setup：声明拓扑并绑定消费者
RabbitMQ 拓扑已声明（RAG）
RabbitMQ channel 就绪
```

浏览器打开 `http://localhost:15672` → Queues 里能看到 `kh.rag.reindex.queue`，
Exchanges 里能看到 `rag.reindex.exchange`。消费者数量此时可能还是 0，
T5/T6 接上 consumer 后会变成 1。

---

## 4. T3 分块 ChunkingService

### 4.1 为什么要分块

- Embedding 有最大输入长度，整篇文档会被截断，后面的内容直接丢失。
- 检索粒度要细：用户问「年假几天」，召回整篇员工手册噪声太大。
- 每块带上所属标题，召回时能保留上下文。

配置单位我们用 **字符**：

```dotenv
RAG_CHUNK_SIZE=1024
RAG_CHUNK_OVERLAP=128
```

中文 1 字大约 1 token，英文 1 token 约 4 字符；用字符数更好理解。
参考实现用 token（512 token ≈ 1024 字符），本质接近。

### 4.2 文件：`src/pipeline/types/pipeline.types.ts`

```ts
export interface DocumentChunk {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  content: string;            // 实际送去嵌入/检索的文本（带标题前缀）
  heading?: string | null;
  chunkIndex: number;
  totalChunks: number;
  categoryId?: string | null;
  authorId?: string | null;
  teamId?: string | null;
  docStatus?: number | null;
  publishTime?: string | null;
  embedding?: number[];
}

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
```

### 4.3 分块算法（按这个顺序写）

文件：`src/pipeline/chunking.service.ts`。

**步骤 1：读配置并校验**

```ts
const chunkSize = Number(config.get('RAG_CHUNK_SIZE', 1024));
const chunkOverlap = Number(config.get('RAG_CHUNK_OVERLAP', 128));
```

校验：

- `chunkSize > 0`
- `chunkOverlap >= 0 && chunkOverlap < chunkSize`

不合法就抛出配置错误，别让服务带着错误参数跑。

**步骤 2：切分节（section）**

按行扫描 Markdown：

- 匹配 `^(#{1,6})\s+(.+)$` 的行是标题行。
- 遇到标题行时，把上一节 flush 出去，开始新节。
- 节里保存 `headingLine`（如 `## 年假制度`）和 `headingText`（`年假制度`）。
- 文档开头没有标题时，第一节 `headingLine = null`。

```ts
interface Section {
  headingLine: string | null;
  headingText: string | null;
  body: string;
}
```

**步骤 3：每节控制在 chunkSize 以内**

对每一节：

1. `sectionText = headingLine ? headingLine + '\n' + body : body`
2. 如果 `sectionText.trim().length <= chunkSize`，直接生成一个 chunk。
3. 否则把 `body` 按空行（`\n{2,}`）拆成段落。
4. 单个段落仍超过 `chunkSize` 时，按 `chunkSize` 硬切（保留剩余部分继续切）。
5. 贪心装箱：依次把段落加入当前块，加入后超长就 flush 当前块，开启新块。
6. **重叠**：新块开头带上上一块末尾的 `chunkOverlap` 个字符
   （尽量从空白处开始，找不到就原样截取），再接新段落。
7. 每块内容前面补标题：

```ts
const headingPrefix = headingLine ? `${headingLine}\n\n` : '';
const content = headingPrefix + packedBody;
```

标题前缀会增加总长度，允许块内容略超 `chunkSize`（最多一个标题行），
但正文 `packedBody` 必须受 `chunkSize` 约束。

**步骤 4：生成 chunk 元数据**

```ts
chunks.push({
  chunkId: createHash('sha256')
    .update(`${documentId}:${chunks.length}`)
    .digest('hex')
    .slice(0, 64),
  documentId,
  documentTitle,
  content,
  heading: headingText,
  chunkIndex: chunks.length,
  totalChunks: 0,          // 切完回填
  categoryId, authorId, teamId, docStatus, publishTime,
});
```

最后：

```ts
const total = chunks.length;
chunks.forEach((c) => { c.totalChunks = total; });
```

**边界情况**

| 输入 | 行为 |
|---|---|
| `content` 为空 / 全空白 | 返回 `[]`，warn 日志 |
| 没有 Markdown 标题 | `heading=null`，整篇按段落装箱 |
| 标题下正文很短 | 一个 chunk，内容 = 标题 + 正文 |
| 超长代码块 | 会被空行/长度切分；v3 接受，v4 可改为代码块原子化 |
| 重新发布 | chunkIndex 从 0 重新生成，chunkId 相同（文档 ID + index） |

### 4.4 单测：`chunking.service.spec.ts`

至少 6 条：

1. 空内容返回 `[]`
2. 两个标题 → 至少两个 chunk，`heading` 正确
3. 块内容带 `## 标题` 前缀
4. 长节每块正文不超过 `chunkSize`（标题前缀不计）
5. 相邻块存在重叠文本
6. `chunkIndex` 连续、`totalChunks` 回填、相同输入 chunkId 稳定

实例化方式：

```ts
const config = { get: (key: string, def: unknown) => ({ RAG_CHUNK_SIZE: 60, RAG_CHUNK_OVERLAP: 10 }[key] ?? def) };
const service = new ChunkingService(config as ConfigService);
```

---

## 5. T4 EmbeddingService

### 5.1 文件：`src/pipeline/embedding.service.ts`

对外两个方法：

```ts
embed(text: string): Promise<number[]>
embedBatch(texts: string[]): Promise<number[][]>
```

构造时读：

- `EMBEDDING_PROVIDER`：`mock`（默认）/ `openai`
- `EMBEDDING_DIMENSION`：默认 1024
- `EMBEDDING_BATCH_SIZE`：默认 10
- `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL` / `EMBEDDING_API_KEY`

`embedBatch` 空数组直接返回 `[]`；按 batchSize 分批调用 provider，再拼回结果。
每条向量都校验长度等于 `EMBEDDING_DIMENSION`，不一致直接抛错——
维度必须和 ES `dense_vector.dims` 完全一致，否则 bulk 会整批失败。

### 5.2 mock provider（教材重点）

目标：**确定性、零依赖、可单测**。

```ts
function mockEmbed(text: string, dimension: number): number[] {
  const tokens = tokenize(text);        // 中文按单字，英文/数字按连续串
  const vec = new Float64Array(dimension);

  for (const token of tokens) {
    const hash = createHash('sha256').update(token).digest();
    const index = hash.readUInt32BE(0) % dimension;
    const sign = (hash[4] & 1) === 0 ? 1 : -1;
    vec[index] += sign;
  }

  // L2 归一化；全零时把第 0 维设 1，避免零向量
  let norm = 0;
  for (const v of vec) norm += v * v;
  if (norm === 0) { vec[0] = 1; norm = 1; }
  const len = Math.sqrt(norm);
  for (let i = 0; i < dimension; i++) vec[i] /= len;

  return Array.from(vec);
}
```

tokenize 规则：

- 用正则 `/[A-Za-z0-9_]+|[\u4e00-\u9fff]/g` 提取，英文转小写。
- 标点和空白不产生 token。

能力与局限：

- 相同文本 → 相同向量；
- 共享 token 的文本余弦相似度 > 0；
- 没有语义：同义词、改写句不会相似。它只用于验证工程链路。

把这个纯函数导出（例如 `export function mockEmbed`），单测直接调用。

### 5.3 openai provider

用 Node 22 内置 `fetch`，不额外装 SDK：

```ts
const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/embeddings`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    model,
    input: batch,
    dimensions: this.dimension,
    encoding_format: 'float',
  }),
  signal: AbortSignal.timeout(30_000),
});
```

错误处理：

- 非 2xx：读取响应文本前 200 字，抛 `new Error('Embedding 请求失败: status=... body=...')`。
- 429 / 5xx：最多重试 1 次（等待 500ms），再失败抛错。
- 校验 `data.length === batch.length`，且每条 `embedding.length === dimension`。
- 启动时没有 `EMBEDDING_API_KEY` 且 provider=openai → 抛清晰错误。

DashScope 的 `text-embedding-v3` 单批最多 10 条，所以默认 `batchSize=10`。
如果换成允许更大 batch 的服务，可以调大，但不要超过 provider 限制。

### 5.4 单测：`embedding.service.spec.ts`

1. mock：同文本向量相同
2. mock：长度 = dimension，L2 范数 ≈ 1
3. mock：共享 token 的两段文本余弦 > 0
4. mock：完全不同 token 的两段文本余弦接近 0
5. `embedBatch([])` 返回 `[]`
6. provider=openai 且无 key → 构造抛错（可在 T4 写完后再补）

---

## 6. T5 VectorIndexService（ES）

### 6.1 文件：`src/pipeline/vector-index.service.ts`

实现 `OnModuleInit`、`OnModuleDestroy`。

### 6.2 初始化

1. `ELASTICSEARCH_ENABLED=false` → warn 并 return，`es = null`。
2. `new Client({ node: ELASTICSEARCH_NODE })`。
3. `await es.cluster.health()` 探活；日志打印 `status`。
4. `await createIndexIfNotExists()`。
5. 任何一步失败：warn「ES 不可用，向量写入将跳过」，`this.es = null`。
   **不要让 ES 故障阻止应用启动**。
6. `onModuleDestroy`：`await this.es?.close()`。

### 6.3 索引 mapping

索引名读 `ELASTICSEARCH_CHUNK_INDEX`，默认 `kh_chunk`。
维度读 `EMBEDDING_DIMENSION`。

```ts
await es.indices.create({
  index,
  settings: { number_of_shards: 1, number_of_replicas: 0, refresh_interval: '5s' },
  mappings: {
    properties: {
      chunk_id:       { type: 'keyword' },
      document_id:    { type: 'keyword' },
      document_title: { type: 'text', fields: { keyword: { type: 'keyword' } } },
      content:        { type: 'text' },
      heading:        { type: 'keyword' },
      chunk_index:    { type: 'integer' },
      total_chunks:   { type: 'integer' },
      category_id:    { type: 'keyword' },
      author_id:      { type: 'keyword' },
      team_id:        { type: 'keyword' },
      doc_status:     { type: 'integer' },
      publish_time:   { type: 'date' },
      indexed_at:     { type: 'date' },
      embedding: {
        type: 'dense_vector',
        dims: dimension,
        index: true,
        similarity: 'cosine',
      },
    },
  },
});
```

要点：

- `document_id` 必须是 `keyword`：雪花 ID 是字符串，用数值会丢精度。
- `dense_vector.dims` **创建后不能改**。换 embedding 维度要删索引重建。
- `similarity: cosine` 与归一化向量配合，得分范围约 0–1。
- `refresh_interval: 5s` 是生产友好的值；bulk/delete 时显式 `refresh: true`
  让验收立刻能查到，避免「写成功但搜不到」。

### 6.4 方法

```ts
async deleteByDocId(documentId: string): Promise<void>
async indexChunks(chunks: DocumentChunk[]): Promise<void>
```

**deleteByDocId**

```ts
await this.es.deleteByQuery({
  index,
  query: { term: { document_id: documentId } },
  refresh: true,
});
```

- ES 不可用 → warn 并 return。
- 捕获 `index_not_found` → 直接 return（第一次发布时索引可能还没建）。
- 其他错误 → error 日志。不要吞掉所有错误。

**indexChunks**

1. 空数组 return；ES 不可用 warn return。
2. 确保索引存在。
3. 组装 bulk operations：

```ts
const operations = chunks.flatMap((chunk) => [
  { index: { _index: index, _id: chunk.chunkId } },
  {
    chunk_id: chunk.chunkId,
    document_id: chunk.documentId,
    document_title: chunk.documentTitle,
    content: chunk.content,
    heading: chunk.heading ?? null,
    chunk_index: chunk.chunkIndex,
    total_chunks: chunk.totalChunks,
    category_id: chunk.categoryId ?? null,
    author_id: chunk.authorId ?? null,
    team_id: chunk.teamId ?? null,
    doc_status: chunk.docStatus ?? null,
    publish_time: chunk.publishTime ?? null,
    indexed_at: new Date().toISOString(),
    ...(chunk.embedding?.length ? { embedding: chunk.embedding } : {}),
  },
]);
```

4. 调用：

```ts
const response = await this.es.bulk({ refresh: true, operations });
```

5. **必须检查 `response.errors`**：ES bulk 部分失败时 HTTP 仍是 200。
   收集 `item.index?.error?.reason`，打 error 日志并抛错，
   让消费者 nack，避免「看起来成功其实只写了一半」。

### 6.5 自测

应用启动后：

```bash
curl.exe -s "http://localhost:9200/_cat/indices?v"
curl.exe -s "http://localhost:9200/kh_chunk/_mapping?pretty"
```

看到 `kh_chunk` 且 `embedding` 是 `dense_vector`、`dims: 1024` 即通过。

---

## 7. T6 PipelineOrchestrator + PipelineModule

### 7.1 文件：`src/pipeline/pipeline.orchestrator.ts`

依赖：

```ts
constructor(
  @InjectEntityManager() private readonly em: EntityManager,
  @InjectModel(DocumentContent.name) private readonly contentModel: Model<DocumentContentDocument>,
  private readonly chunking: ChunkingService,
  private readonly embedding: EmbeddingService,
  private readonly vectorIndex: VectorIndexService,
) {}
```

**handleRagReindex(type, documentIds?)**

1. `type !== 'BY_DOC_IDS'` 或 `documentIds` 为空 → warn 并 return。
2. `loadDocumentsByIds(documentIds)`。
3. 逐篇 `reindexOne(doc)`。
4. **每篇单独 try/catch**：一篇失败不能中断同批其他文档。
   error 日志带 `documentId`。

**loadDocumentsByIds(ids)**

对每个 id：

- PG：`findOne(DocumentEntity, { where: { id, deleted: false } })`，找不到就跳过。
- Mongo：`findOne({ _id: doc.contentId, deleted: false }).lean()`，正文缺失视为空串。
- 映射成 `PipelineDocument`。

**reindexOne(doc)**

1. `content.trim()` 为空 → warn + return（不要写空向量）。
2. `await vectorIndex.deleteByDocId(doc.id)` 先清旧块。
3. `chunking.chunk({...})`，传入元数据与 `publishTime` ISO 字符串。
4. 空块 return。
5. `embedding.embedBatch(chunks.map(c => c.content))`。
6. 把向量逐条写回 `chunks[i].embedding`。
7. `vectorIndex.indexChunks(chunks)`。
8. 日志：`documentId`、`chunks` 数量、耗时。

**toIsoDate**

ES `date` 字段只接受 ISO-8601；`Date#toString()` 会报错。
`Date` → `toISOString()`；字符串 → `new Date(str)` 再 `toISOString()`；非法 → null。

### 7.2 文件：`src/pipeline/pipeline.module.ts`

```ts
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
  ],
  providers: [ChunkingService, EmbeddingService, VectorIndexService, PipelineOrchestrator],
  exports: [PipelineOrchestrator, VectorIndexService],
})
export class PipelineModule {}
```

`DocumentContentSchema` 所在的 `DocumentModule` 已经注册过同一个 model；
`MongooseModule.forFeature` 可以重复注册，Nest 按 token 复用，不会报 duplicate。

### 7.3 T6 自测

此时还没有发布入口，先直接调用 orchestrator 做集成自测：
可以临时写一个 `scripts/t6-check.mjs`（或用 Nest 的测试容器）创建文档后调用
`handleRagReindex('BY_DOC_IDS', [id])`。更简单的办法是等 T7 接好 HTTP 再一起验收。

---

## 8. T7 发布接口 + Publisher + Consumer

### 8.1 文件：`src/mq/document-pipeline.publisher.ts`

```ts
@Injectable()
export class DocumentPipelinePublisher {
  constructor(private readonly rabbit: RabbitMqService) {}

  async afterPublish(document: DocumentEntity): Promise<void> {
    const message: ReindexMessage = {
      taskId: randomUUID(),          // crypto.randomUUID()
      type: 'BY_DOC_IDS',
      documentIds: [document.id],
    };
    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_BY_IDS,
      message,
    );
    this.logger.log(`RAG 重建索引${ok ? '已投递' : '投递失败'}：documentId=${document.id}`);
  }
}
```

投递失败只记录，不抛——调用方（publish）不应因为 MQ 失败而回滚状态。

### 8.2 文件：`src/mq/document-pipeline.consumer.ts`

```ts
@Injectable()
export class DocumentPipelineConsumer {
  constructor(
    private readonly rabbit: RabbitMqService,
    private readonly orchestrator: PipelineOrchestrator,
  ) {
    this.rabbit.registerHandler(RAG_REINDEX_QUEUE, (msg) => this.handleRag(msg));
  }

  private async handleRag(msg: ConsumeMessage) {
    const body = JSON.parse(msg.content.toString('utf8')) as ReindexMessage;
    this.logger.log(`[RAG] type=${body.type}, taskId=${body.taskId}, ids=${...}`);
    await this.orchestrator.handleRagReindex(body.type, body.documentIds);
  }
}
```

**注册时机很关键**：在构造函数里 `registerHandler`，
这样 handler 一定在 `RabbitMqService.onModuleInit` 的 `bindConsumers` 之前进入 Map。
Nest 会先实例化所有 provider，再调用 `onModuleInit`。

### 8.3 DocumentService：`publish(id)`

依赖注入新增：

```ts
private readonly pipelinePublisher: DocumentPipelinePublisher,
```

方法步骤：

1. 按 id + `deleted: false` 查 PG，找不到 404。
2. 只允许 `Draft` 或 `Published` 发布；其他状态（如 `PendingReview`、`Archived`）400
   「当前文档状态不允许发布」。
3. `status = Published`，`publishTime = new Date()`，`em.save(doc)`。
4. 读 Mongo 正文（`deleted: false`），拿不到就当空串。
5. `try { await publisher.afterPublish(saved) } catch { warn }`
   —— **MQ 失败不影响已发布状态**。
6. 返回 `{ ...saved, content }`。

### 8.4 DocumentController：发布路由

```ts
@Put(':id/publish')
publish(@Param('id') id: string) {
  return this.documentService.publish(id);
}
```

注意：

- 用 `Put`，不是 `Patch`：发布是幂等动作，重复发布 = 重建索引。
- 返回 200（Nest 默认），不是 201。
- 路由顺序不影响 PUT/GET 的匹配。

### 8.5 模块接线

T6 的 `PipelineModule` 先于 `MqModule` 完成；现在在 `MqModule` 里补齐
`DocumentPipelinePublisher`、`DocumentPipelineConsumer`。
`DocumentService` 注入的 `DocumentPipelinePublisher` 来自 `@Global()` 的 MqModule，
所以 DocumentModule 不用额外 import。

### 8.6 T7 自测

1. `pnpm build` 通过。
2. 启动应用，日志有 MQ channel 就绪、consumer 注册。
3. RabbitMQ UI：`kh.rag.reindex.queue` 的 Consumers = 1。
4. 创建一篇草稿 → `curl -X PUT .../publish`：

```bash
DOC_ID=...
curl.exe -s -X PUT "http://localhost:3100/documents/${DOC_ID}/publish"
```

期望 `status=1`、`publishTime` 非空；几秒后 ES 出现 chunk。

---

## 9. T8 端到端验收

### 9.1 基础设施

```bash
docker compose ps
curl.exe -s "http://localhost:9200/_cluster/health?pretty"
curl.exe -s "http://localhost:9200?pretty"
```

- RabbitMQ / ES 均 healthy
- ES `status=yellow`（单节点正常）、`version=8.17.0`

### 9.2 构建与回归

```bash
pnpm build
pnpm lint
pnpm test
```

- 原有 9 条单测 + 新增 chunking/embedding 单测全部通过
- v1 五接口、v2 六格式上传仍然可用

### 9.3 正常链路

用一篇带多级标题的中文长文档（> 3000 字，至少 5 个 `##` 标题）：

```bash
# 1. 创建草稿（或走 v2 上传接口）
curl.exe -s -X POST http://localhost:3100/documents \
  -H "content-type: application/json" \
  -d '{"title":"v3 验收文档","content":"# v3 验收文档\n\n## 第一章 ..."}'

# 2. 发布
curl.exe -s -X PUT "http://localhost:3100/documents/<id>/publish"

# 3. 等消费者完成后查 ES
curl.exe -s "http://localhost:9200/kh_chunk/_count?q=document_id:<id>"
curl.exe -s "http://localhost:9200/kh_chunk/_search?q=document_id:<id>&size=3&pretty"
```

逐项确认：

1. 发布响应 `status=1`、`publishTime` 非空，HTTP 200。
2. `_count` 等于文档实际块数；等待上限 30 秒。
3. 每条 chunk：
   - `document_id` 是字符串（雪花 ID）
   - `chunk_index` 从 0 连续到 `total_chunks - 1`
   - `content` 以对应 Markdown 标题开头
   - `embedding` 长度 1024
4. `_mapping` 里 `embedding.dims=1024`、`similarity=cosine`。
5. **幂等**：再次 `PUT publish`，等消费完成后 `_count` 不变；
   `_search` 的 `_id`（chunkId）与第一次相同。
6. **kNN 能查到**：用同一 mock 算法给「年假制度」之类查询词生成向量，
   向 ES 发 `knn` 查询，top hit 应来自该文档且内容相关。
   验收脚本会从 ES 取第一条 chunk 的向量作为 query 做自检索，
   再单独验证 mock 相似文本的分数关系。

### 9.4 降级场景

| 场景 | 操作 | 期望 |
|---|---|---|
| MQ 关闭 | `.env` 改 `RABBITMQ_ENABLED=false` 重启 | 应用正常启动；publish 成功且 status=1，日志「跳过发消息」；无新增 chunk |
| ES 关闭 | `.env` 改 `ELASTICSEARCH_ENABLED=false` 重启 | 应用正常启动；publish 成功；日志「跳过向量索引写入」 |
| ES 启动时不可用 | 停 es 后启动应用 | 应用仍启动；`VectorIndexService` warn；发布链路不阻塞 |
| 正文为空 | 创建 content 为空串的文档再发布 | 发布成功；consumer warn 跳过，无 chunk、无异常堆积 |
| 重复发布 | 同一文档 PUT 两次 | chunk 不重复，数量不变 |

MQ 故障时注意：v3 选择 **rabbitmq 连接失败则应用启动失败**，
所以「MQ 关闭」场景要通过 `RABBITMQ_ENABLED=false` 测，而不是停容器后启动应用。

### 9.5 清理

- 删除验收创建的文档（软删）
- 按 `document_id` 删除 ES 测试 chunk：

```bash
curl.exe -s -X POST "http://localhost:9200/kh_chunk/_delete_by_query?refresh=true" \
  -H "content-type: application/json" \
  -d '{"query":{"term":{"document_id":"<id>"}}}'
```

- 不动 `volumes/` 里的容器数据

### 9.6 对照参考实现

完成并通过验收后再看：

```bash
git -C ../knowledge-hub-backend show 96707be:src/mq/rabbitmq.service.ts
git -C ../knowledge-hub-backend show 96707be:src/pipeline/chunking.service.ts
git -C ../knowledge-hub-backend show 96707be:src/pipeline/embedding.service.ts
git -C ../knowledge-hub-backend show 96707be:src/pipeline/vector-index.service.ts
git -C ../knowledge-hub-backend show 96707be:src/pipeline/pipeline.orchestrator.ts
```

已知差异（不是错，是取舍）：

| 我们 | 参考实现 | 原因 |
|---|---|---|
| 自研分块 | `@langchain/textsplitters` | 先理解分块机制，少一个重依赖 |
| `fetch` 直连 embeddings | `@langchain/openai` | 看清 HTTP 契约，避免被 SDK 抽象遮住 |
| mock provider | 必须有 API Key | 本机无 Key，验收可离线跑 |
| ES 8.17 无 IK、无 Kibana | IK + Kibana | v3 只做向量，v4 再上全文检索 |
| chunk 配置按字符 | 参考按 token（×2 字符） | 单位直观 |

---

## 10. 常见坑（前端视角）

1. **MQ 连接失败时的选择**：v3 fail-fast，应用不启动；要测降级用
   `RABBITMQ_ENABLED=false`，别停容器后重启应用。
2. **handler 注册晚于 bindConsumers**：consumer 必须在构造函数里注册，
   不要放到 `onModuleInit` 里（provider init 顺序不保证）。
3. **ack 时机**：必须 `await handler` 成功后再 ack；提前 ack 会丢任务。
4. **nack 不要 requeue**：`nack(msg, false, false)`；否则坏消息会无限循环。
5. **消息持久化是两个条件**：exchange/queue durable + publish persistent。
6. **`createChannel({ json: true })`**：payload 自动序列化；手动
   `JSON.stringify` 也能跑，但消费端解析要一致。
7. **ES 单节点 yellow**：副本分片未分配，不是故障；green 需要多节点。
8. **dense_vector.dims 不可变**：改了 `EMBEDDING_DIMENSION` 必须删 `kh_chunk`
   再重建，否则 bulk 400。
9. **bulk 的 `errors` 在响应体里**：HTTP 200 不代表全部成功，必须逐条检查。
10. **refresh**：默认 5s 才可见；验收用 `refresh: true` 或 `wait_for`。
11. **document_id 用 keyword**：雪花 ID 是字符串，数值化会丢精度。
12. **publish_time 必须 ISO**：`new Date().toString()` 不是合法 ES date。
13. **deleteByQuery 索引不存在**：第一次发布时忽略 `index_not_found`。
14. **重新发布先删后写**：不删旧块会有重复召回。
15. **chunkId 稳定性**：`documentId:index` 的 sha256，重发覆盖同一 `_id`。
16. **空正文**：不要嵌入空串；orchestrator 提前 return。
17. **Embedding 批大小**：DashScope text-embedding-v3 上限 10 条/请求。
18. **mock 向量没有语义**：只能验证链路；v11 前必须换真实 embedding。
19. **publish 不回滚**：MQ/ES 失败时文档仍是已发布，靠重新发布修复。
20. **ES 内存**：`ES_JAVA_OPTS=-Xms512m -Xmx512m`，别让它吃掉整机内存。
21. **Docker Hub 拉不动**：用 1panel/daocloud 镜像源拉取后 `docker tag` 回官方名。
    若大层反复 `unexpected EOF`，可用 `curl` 从镜像源按 digest 下载全部 blob，
    校验 sha256 后组装 docker-archive，再 `docker load`（本次 ES 镜像即用此法）。
22. **配置拼写**：`falsse` 这种值能「错着生效」，验收必须看真实输出而不是看配置。
23. **不要提交 `.env` 和任何 API Key**；`EMBEDDING_API_KEY` 为空时用 mock。

---

## 11. 完成标准

全部满足后告诉我「v3 完成了」，我再 review diff 并跑验收：

- [ ] T2 MQ 服务可连接、拓扑正确、消费者注册成功
- [ ] T3 分块实现 + 6 条单测通过
- [ ] T4 mock/openai 两种 provider，mock 单测通过
- [ ] T5 ES 索引 mapping 正确，bulk/删除可用
- [ ] T6 orchestrator 能把一篇文档写进 `kh_chunk`
- [ ] T7 `PUT /documents/:id/publish` 触发异步索引
- [ ] T8 正常链路 + 幂等 + kNN + 降级场景 + v1/v2 回归全部通过
- [ ] `pnpm build`、`pnpm lint`、`pnpm test` 全绿

卡住时把命令、完整报错、相关文件路径发我。
