# 第 03 章 · RabbitMQ 异步流水线（分块 → Embedding → 向量索引）

> 对应分支：**v3**（commit `128af12`，上一章 `bb4a062`）
> 预计学时：3.5 小时
> 前置：[第 02 章](02-文件上传解析与对象存储.md)、[附录 A · 火山方舟适配手册](appendix/A-火山方舟适配手册.md)
> 学完你能：点"发布文档"后，后台自动把正文切块、调方舟 Embedding 接口转向量、写进 Elasticsearch；在 Kibana 里亲眼看到带向量的数据。

---

## 1. 本章地图

本章新增两个目录、三个中间件：

```
docker-compose.yml              # 改：新增 rabbitmq / es / kibana
elasticsearch/Dockerfile        # 【新】ES 8.17 + IK 中文分词镜像
src/
├── app.module.ts               # 改：注册 PipelineModule、MqModule
├── mq/                          # 【新】消息队列层
│   ├── mq.constants.ts          #   交换机/队列/路由键常量
│   ├── mq.module.ts             #   @Global 模块
│   ├── rabbitmq.service.ts      #   连接管理 + 发消息 + 绑消费者（核心）
│   ├── document-pipeline.publisher.ts   # 生产者：发布文档后发消息
│   ├── document-pipeline.consumer.ts    # 消费者：收到消息调编排器
│   └── messages/pipeline.messages.ts    # 消息体类型
├── pipeline/                    # 【新】RAG 离线索引流水线
│   ├── pipeline.module.ts
│   ├── pipeline.orchestrator.ts # 编排：加载文档→分块→嵌入→写ES
│   ├── chunking.service.ts      # Markdown 分块（LangChain）
│   ├── embedding.service.ts     # 调 Embedding 模型（方舟）
│   ├── vector-index.service.ts  # ES kh_chunk 索引（dense_vector）
│   └── types/pipeline.types.ts  # DocumentChunk / PipelineDocument
└── document/
    ├── document.controller.ts   # 改：PUT /documents/:id/publish
    └── document.service.ts      # 改：publish() 发 MQ 消息
```

| 方法 | 路径 | 作用 |
|---|---|---|
| PUT | `/documents/:id/publish` | 草稿/已发布 → 已发布，并异步触发向量索引 |

---

## 2. 概念课

### 2.1 为什么要异步、要消息队列

第 02 章上传解析是**同步**的：请求一直挂着等解析完。但"发布之后做向量化"完全不同：一篇长文档切几十块、每块都要调一次 Embedding 模型（网络往返），整个过程可能几十秒到几分钟。让用户的 HTTP 请求干等？页面转圈、网关超时、失败了没法自动重试。

**消息队列（MQ）**解决法是"下单"和"后厨做菜"分开：

```mermaid
flowchart LR
  U["🟠 PUT /publish 请求"] --> S["🟦 DocumentService<br/>改状态=已发布"]
  S --> P["🟦 Publisher 发一条消息"]
  P --> Q["🟡 RabbitMQ 队列<br/>（消息先存着）"]
  S --> R["🟦 立刻返回 status=1<br/>（不等向量化）"]
  Q --> C["🟦 Consumer 后台慢慢消费"]
  C --> T["🟦 分块→Embedding→写 ES"]

  classDef io fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef queue fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  class U io
  class S,P,R,C,T proc
  class Q queue
```

前端类比：

- 像点击"导出视频"，网站立刻返回"任务已提交"，后台渲染完再通知你——而不是让按钮转 10 分钟；
- RabbitMQ 在其中扮演**事件总线 / 任务队列**：生产者只管发消息，不关心谁消费、什么时候消费完。这叫**生产者与消费者解耦**。

三个 AMQP 术语先记住（下面声明拓扑时会一一对应）：

| 术语 | 本课的值 | 类比 |
|---|---|---|
| Exchange（交换机） | `rag.reindex.exchange`（topic 类型） | 邮局分拣中心，消息先到这里 |
| Queue（队列） | `kh.rag.reindex.queue` | 具体的收件信箱，消费者从这里取 |
| Routing Key（路由键） | `rag.reindex.by_ids` | 信封上的地址，交换机据此把消息投进绑定的队列 |

消息体很小，只说"要给哪些文档重建索引"，**真正的数据由消费者自己去数据库读**——这是队列系统的好习惯：消息轻、不过期、不冗余。

### 2.2 🎓 知识卡：Embedding 与向量检索

第 00 章你已经用 30 秒直觉理解过向量，这里把它和代码对上：

- **Embedding（嵌入）**：模型把一段文本映射成一个固定长度的浮点数数组（向量），例如 1024 维的 `[0.021, -0.13, ...]`。语义相近的文本，向量在空间里距离也近；
- **kNN 检索**：用户提问也转成向量，用**余弦相似度（cosine）**在所有块向量里找最近的 k 条——这就是"语义搜索"，不依赖字面相同（"年假怎么休"能匹配到写着"带薪休假制度"的段落）；
- Elasticsearch 8 原生支持 `dense_vector` 字段类型和向量搜索，所以本项目用 ES 同时存文本（下一章加关键词检索）和向量。

```mermaid
flowchart LR
  T["📄 文本块"] --> E["🟣 Embedding 模型<br/>(方舟 API)"]
  E --> V["[0.02, -0.13, ...]<br/>1024 维向量"]
  V --> ES[("🟢 ES kh_chunk<br/>dense_vector")]
  Q["❓ 用户问题"] --> QE["🟣 同样转向量"]
  QE --> KNN["最近邻搜索 cosine"]
  ES --> KNN
  KNN --> TOP["命中的文本块 → 喂给 LLM"]

  classDef io fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef ai fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class T,Q io
  class E,QE ai
  class V,KNN proc
  class ES store
  class TOP out
```

### 2.3 🎓 为什么必须先分块（Chunking）

不能把整篇 3 万字文档转成一个向量，原因有三：

1. **模型输入有长度上限**，超长直接被截断；
2. **检索粒度太粗**：一篇文档里只有第 5 章讲年假，整篇向量被其他内容"平均稀释"，召回不准；
3. **喂给 LLM 也放不下**：第 11 章组装 prompt 时需要的是几个相关段落，不是整本书。

本课的分块策略（LangChain `RecursiveCharacterTextSplitter`）：

- **Markdown 感知**：优先按 `# 标题` → `## 标题` → 段落 → 句子递归切，尽量不把语义切断；
- **chunkSize=512 token ≈ 1024 字符**（中英文混合按 1 token≈2 字符保守估算）；
- **chunkOverlap=64 token 重叠**：相邻块保留一小段重复，防止恰好把一句话切成两半导致两边都看不懂；
- 每块还会**带上所属章节标题前缀**，检索回来时块自带上下文。

---

## 3. 设计讲解

### 3.1 发布后的完整链路

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as Controller
  participant S as DocumentService
  participant X as Exchange
  participant Q as kh.rag.reindex.queue
  participant Consumer as Consumer
  participant Orch as PipelineOrchestrator
  participant DB as PG + Mongo
  participant Emb as 方舟 Embedding
  participant ES as Elasticsearch

  U->>C: PUT /documents/:id/publish
  C->>S: publish(id)
  S->>DB: status=Published, publishTime=now
  S->>X: publish(ReindexMessage)
  X->>Q: 按路由键投递
  S-->>U: 立即返回 {status:1, content}
  Q->>Consumer: 推消息
  Consumer->>Orch: handleRagReindex('BY_DOC_IDS', ids)
  Orch->>DB: 读元数据(PG) + 正文(Mongo)
  Orch->>Orch: 分块 chunking
  Orch->>Emb: 批量 embed（10 条/批）
  Emb-->>Orch: 向量数组
  Orch->>ES: 先删旧块，再 bulk 写入
```

两个关键设计决策：

1. **投递失败不回滚发布**：状态已经改成"已发布"，MQ 挂了只打 warn 日志。重新发布一次即可重建索引。保证"发布"这个用户动作永远成功，消息投递是尽力而为；
2. **消费失败 `nack(requeue=false)`**：消息处理报错后不重新入队（否则会无限死循环），直接丢弃并记录错误日志。生产上这通常配合死信队列（DLX）兜底，本课程简化处理。

### 3.2 重建索引的幂等性

同一篇文档可能被反复发布（改完再发）。为避免 ES 里堆重复块，编排器每次 **先按 `document_id` 删光旧块，再写新块**；而且每块的 `_id` 是 `sha256(documentId:chunkIndex)`，内容相同的块即使重复写入也是覆盖（同 `_id`），天然幂等。

---

## 4. 动手实现

### 4.1 启动三个新中间件

`docker-compose.yml` 在 rustfs 服务之前加：

```yaml
  # RabbitMQ —— 文档发布后异步管线（RAG / KG / ES）
  rabbitmq:
    image: rabbitmq:3.13-management    # management 变体自带 Web 管理台
    container_name: knowledge_hub_rabbitmq
    restart: unless-stopped
    ports:
      - "5672:5672"    # AMQP 协议端口（SDK 连这个）
      - "15672:15672"  # Web 管理控制台
    environment:
      RABBITMQ_DEFAULT_USER: guest     # 默认账号
      RABBITMQ_DEFAULT_PASS: guest
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/rabbitmq:/var/lib/rabbitmq  # 消息持久化
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"]
      interval: 10s
      timeout: 10s
      retries: 5

  # Elasticsearch 8.17.0 + IK 中文分词（镜像由本地 Dockerfile 构建）
  es:
    build: ./elasticsearch            # 不是拉官方镜像，而是构建带 IK 的自定义镜像
    container_name: knowledge_hub_elasticsearch
    ports:
      - "9200:9200"
    environment:
      - discovery.type=single-node          # 单机模式（生产是多节点集群）
      - xpack.security.enabled=false        # 关闭登录认证，本地学习免账号密码
      - xpack.security.http.ssl.enabled=false
      - xpack.security.transport.ssl.enabled=false
      - ES_JAVA_OPTS=-Xms512m -Xmx512m      # 限制 ES 的 JVM 内存，默认可能吃光内存
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/es/data:/usr/share/elasticsearch/data
    restart: always

  # Kibana 8.17.0：ES 的可视化控制台，大版本必须和 ES 完全一致
  kibana:
    image: kibana:8.17.0
    container_name: knowledge_hub_kibana
    ports:
      - "5601:5601"
    environment:
      - ELASTICSEARCH_HOSTS=http://es:9200   # 容器网络内用服务名 es 访问
    volumes:
      - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/kibana:/usr/share/kibana/data
    restart: always
    depends_on:
      - es
```

新建 **`elasticsearch/Dockerfile`**（ES 官方镜像不含中文分词器 IK，构建时装上；第 04 章关键词检索才真正用到，本章先装好）：

```dockerfile
# 官方 ES 基础镜像，版本固定 8.17.0
FROM elasticsearch:8.17.0

# 装 IK 中文分词插件；--batch 跳过交互式确认
# 插件版本必须和 ES 版本严格一致（都是 8.17.0），否则 ES 拒绝启动
RUN elasticsearch-plugin install --batch \
    https://release.infinilabs.com/analysis-ik/stable/elasticsearch-analysis-ik-8.17.0.zip
```

启动（es 第一次要构建镜像 + 解压 IK，可能要几分钟）：

```bash
docker compose up -d --build rabbitmq es kibana
# 验证
curl http://localhost:9200        # 返回 ES 的 JSON 版本信息即成功
```

> 若构建 IK 镜像时网络失败：可改成 `image: elasticsearch:8.17.0` 先用裸镜像跑通本章（本章只用 dense_vector，不依赖 IK），第 04 章再解决 IK 安装。

`.env` 追加：

```bash
# ---- RabbitMQ ----
RABBITMQ_ENABLED=true
RABBITMQ_URL=amqp://guest:guest@localhost:5672
RABBITMQ_CONNECT_TIMEOUT_MS=15000

# ---- Elasticsearch ----
ELASTICSEARCH_ENABLED=true
ELASTICSEARCH_NODE=http://localhost:9200

# ---- 分块 ----
RAG_CHUNK_SIZE=512        # 每块目标 token 数
RAG_CHUNK_OVERLAP=64      # 相邻块重叠 token 数

# ---- Embedding（火山方舟，OpenAI 兼容）----
EMBEDDING_API_KEY=<你的方舟API Key>
EMBEDDING_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
EMBEDDING_MODEL=<你的embedding接入点ID，如 ep-2026xxxx>
EMBEDDING_DIMENSION=1024  # ⚠️ 必须是模型支持的维度，且与 ES 索引 dims 一致
EMBEDDING_BATCH_SIZE=10   # 每次请求带几条文本
```

> ⚠️ **维度三件套必须对齐**：方舟模型实际输出维度 = `EMBEDDING_DIMENSION` = ES `kh_chunk` 索引的 `dense_vector.dims`。维度不符写入时 ES 直接报错。如果中途改维度，必须先 `DELETE /kh_chunk` 再重启服务让它按新维度重建（详见附录 A）。

安装依赖：

```bash
pnpm add @elastic/elasticsearch@^8 @langchain/core@^1 @langchain/openai@^1 \
  @langchain/textsplitters@^1 amqp-connection-manager@^5 amqplib@^2
pnpm add -D @types/amqplib@^0.10
```

### 4.2 MQ 层

**🟢 `src/mq/mq.constants.ts`**（拓扑常量，逐行注释版）

```ts
/**
 * RabbitMQ 拓扑常量
 * 队列名带 kh. 前缀，避免和本机其他项目的队列重名。
 */

/** RAG 重建索引交换机（topic 类型：按路由键模式匹配投递） */
export const RAG_REINDEX_EXCHANGE = 'rag.reindex.exchange';

/** 本服务消费的队列 */
export const RAG_REINDEX_QUEUE = 'kh.rag.reindex.queue';

/** 路由键：按文档 ID 列表重建 */
export const RAG_RK_BY_IDS = 'rag.reindex.by_ids';
```

**🟢 `src/mq/messages/pipeline.messages.ts`**

```ts
/** 重建索引任务的类型；目前只有"按文档ID"一种，以后可扩展（如全量重建） */
export type ReindexType = 'BY_DOC_IDS';

/** 消息体：足够轻，只传"做什么 + 哪些文档"，不传正文 */
export interface ReindexMessage {
  taskId: string;            // 本次任务的唯一标识（uuid），日志追踪用
  type: ReindexType;
  documentIds?: string[];    // 雪花 ID 列表（字符串，避开 long 精度问题）
}
```

**🟢 `src/mq/rabbitmq.service.ts`**（连接管理是本章最微妙的代码，请逐行读懂后自己敲）

```ts
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import amqp, {
  AmqpConnectionManager,      // 带自动重连的连接管理器
  ChannelWrapper,            // 通道包装器：断线时发消息会自动排队等重连
} from 'amqp-connection-manager';
import { ConfirmChannel, ConsumeMessage } from 'amqplib';
import {
  RAG_REINDEX_EXCHANGE,
  RAG_REINDEX_QUEUE,
  RAG_RK_BY_IDS,
} from './mq.constants';

// 队列消息处理函数的统一签名：同步或异步均可
export type MessageHandler = (msg: ConsumeMessage) => Promise<void> | void;

@Injectable()
export class RabbitMqService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqService.name);
  private connection: AmqpConnectionManager | null = null;
  private channel: ChannelWrapper | null = null;
  private readonly enabled: boolean;
  // 队列名 → 处理函数。消费者在构造函数里注册（早于 onModuleInit）
  private readonly handlers = new Map<string, MessageHandler>();

  constructor(private readonly config: ConfigService) {
    // 只有显式配成 'false' 才禁用，未配置默认开启
    this.enabled =
      this.config.get<string>('RABBITMQ_ENABLED', 'true') !== 'false';
  }

  get isEnabled() {
    return this.enabled;
  }

  async onModuleInit() {
    if (!this.enabled) {
      this.logger.warn('RabbitMQ 已禁用（RABBITMQ_ENABLED=false）');
      return;
    }

    const url = this.config.get<string>(
      'RABBITMQ_URL',
      'amqp://guest:guest@localhost:5672',
    );
    const safeUrl = this.redactAmqpUrl(url); // 日志里隐藏密码
    const timeoutMs = Number(
      this.config.get<string>('RABBITMQ_CONNECT_TIMEOUT_MS', '15000'),
    );
    this.logger.log(`正在连接 RabbitMQ：${safeUrl}（超时 ${timeoutMs}ms）`);

    // amqp-connection-manager 内置断线自动重连
    this.connection = amqp.connect([url]);
    this.connection.on('connect', (arg) => {
      const connectedUrl =
        typeof arg === 'object' && arg && 'url' in arg
          ? String((arg as { url?: string }).url ?? url)
          : url;
      this.logger.log(`RabbitMQ 已连接：${this.redactAmqpUrl(connectedUrl)}`);
    });
    this.connection.on('disconnect', (err) =>
      this.logger.warn(`RabbitMQ 断开：${this.errorMessage(err?.err ?? err)}`),
    );
    this.connection.on('connectFailed', (err) =>
      this.logger.error(
        `RabbitMQ 连接失败：${this.errorMessage(err?.err ?? err)}（url=${safeUrl}）`,
      ),
    );

    // 创建一个"受管理"的通道：json:true 表示发布时自动 JSON.stringify
    // setup 在每次（重）连接成功后执行，保证交换机/队列/消费者都重新声明
    this.channel = this.connection.createChannel({
      json: true,
      setup: async (ch: ConfirmChannel) => {
        this.logger.log('RabbitMQ channel setup：声明拓扑并绑定消费者');
        await this.assertTopology(ch);
        await this.bindConsumers(ch);
      },
    });

    try {
      // 首次连接加超时保护：连不上就快速失败让应用报错，而不是无限挂起
      await Promise.race([
        this.channel.waitForConnect(),
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(
              new Error(
                `RabbitMQ 连接超时（${timeoutMs}ms）：${safeUrl}。请检查服务是否启动、5672 是否被占用、账号密码是否正确`,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      this.logger.log('RabbitMQ channel 就绪');
    } catch (error) {
      this.logger.error(`RabbitMQ 初始化失败：${this.errorMessage(error)}`);
      await this.connection?.close().catch(() => undefined);
      this.connection = null;
      this.channel = null;
      throw error; // 启动期连不上 MQ 直接让应用启动失败，问题早暴露
    }
  }

  /** 把 amqp://user:pass@host 里的密码替换成 ***，防止密码进日志 */
  private redactAmqpUrl(url: string) {
    return url.replace(/\/\/([^:/@]+):([^@]+)@/, '//$1:***@');
  }

  /** 从各种错误形态里取 message 字符串 */
  private errorMessage(error: unknown) {
    if (error instanceof Error) return error.message;
    if (
      typeof error === 'object' && error && 'message' in error &&
      typeof (error as { message: unknown }).message === 'string'
    ) {
      return (error as { message: string }).message;
    }
    return String(error ?? 'unknown');
  }

  // 应用关闭时主动断开，优雅退出
  async onModuleDestroy() {
    await this.channel?.close();
    await this.connection?.close();
  }

  /** 注册队列消费者处理函数；连接前后调用都行（先存 Map，setup 时绑定） */
  registerHandler(queue: string, handler: MessageHandler) {
    this.handlers.set(queue, handler);
  }

  /** 发消息到交换机；返回是否成功（失败只返回 false，不抛错——发布不该被 MQ 拖垮） */
  async publish(
    exchange: string,
    routingKey: string,
    payload: unknown,
  ): Promise<boolean> {
    if (!this.enabled || !this.channel) {
      this.logger.warn(
        `跳过发消息（MQ 不可用）：exchange=${exchange}, rk=${routingKey}`,
      );
      return false;
    }
    try {
      // persistent: true → 消息落盘，RabbitMQ 重启也不丢
      await this.channel.publish(exchange, routingKey, payload, {
        contentType: 'application/json',
        persistent: true,
      });
      return true;
    } catch (error) {
      this.logger.warn(
        `发消息失败：exchange=${exchange}, rk=${routingKey}, error=${this.errorMessage(error)}`,
      );
      return false;
    }
  }

  /** 声明交换机 + 队列 + 绑定关系（幂等：已存在不会报错） */
  private async assertTopology(ch: ConfirmChannel) {
    await ch.assertExchange(RAG_REINDEX_EXCHANGE, 'topic', { durable: true });
    await ch.assertQueue(RAG_REINDEX_QUEUE, { durable: true }); // durable：队列元数据持久化
    await ch.bindQueue(RAG_REINDEX_QUEUE, RAG_REINDEX_EXCHANGE, RAG_RK_BY_IDS);
    this.logger.log('RabbitMQ 拓扑已声明（RAG）');
  }

  /** 把 Map 里注册的处理函数逐个绑到通道上 */
  private async bindConsumers(ch: ConfirmChannel) {
    for (const [queue, handler] of this.handlers.entries()) {
      await ch.consume(queue, async (msg) => {
        if (!msg) return;
        try {
          await handler(msg);
          ch.ack(msg);           // 处理成功：确认，消息从队列删除
        } catch (error) {
          this.logger.error(
            `消费失败 queue=${queue}: ${this.errorMessage(error)}`,
          );
          // 第二参 multiple=false 只拒绝这一条；第三参 requeue=false 不重新入队
          // （避免毒消息无限重试；生产可改投死信队列）
          ch.nack(msg, false, false);
        }
      });
      this.logger.log(`已注册消费者：${queue}`);
    }
  }
}
```

**🟢 生产者 `src/mq/document-pipeline.publisher.ts`**

```ts
import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DocumentEntity } from '../document/entities/document.entity';
import { RAG_REINDEX_EXCHANGE, RAG_RK_BY_IDS } from './mq.constants';
import { ReindexMessage } from './messages/pipeline.messages';
import { RabbitMqService } from './rabbitmq.service';

/**
 * 文档发布后的知识管线「生产者」。
 * 约定：投递失败只打日志，不回滚文档已发布状态。
 */
@Injectable()
export class DocumentPipelinePublisher {
  private readonly logger = new Logger(DocumentPipelinePublisher.name);

  constructor(private readonly rabbit: RabbitMqService) {}

  /** 发布成功后调用：投递 RAG 分块向量化任务 */
  async afterPublish(document: DocumentEntity) {
    await this.triggerRagReindex(document.id);
  }

  private async triggerRagReindex(documentId: string) {
    const message: ReindexMessage = {
      taskId: randomUUID(),        // 给这次投递一个追踪 ID
      type: 'BY_DOC_IDS',
      documentIds: [documentId],   // 当前只处理单文档，消息结构已支持批量
    };
    const ok = await this.rabbit.publish(
      RAG_REINDEX_EXCHANGE,
      RAG_RK_BY_IDS,
      message,
    );
    this.logger.log(
      `RAG 重建索引${ok ? '已投递' : '投递失败'}：documentId=${documentId}, taskId=${message.taskId}`,
    );
  }
}
```

**🟢 消费者 `src/mq/document-pipeline.consumer.ts`**

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConsumeMessage } from 'amqplib';
import { PipelineOrchestrator } from '../pipeline/pipeline.orchestrator';
import { RAG_REINDEX_QUEUE } from './mq.constants';
import { ReindexMessage } from './messages/pipeline.messages';
import { RabbitMqService } from './rabbitmq.service';

/**
 * 管线消费者。
 * 注意注册时机：在构造函数里 registerHandler，
 * 此时 RabbitMqService.onModuleInit 还没执行，handler 先存进 Map，
 * 等通道 setup 时统一绑定。
 */
@Injectable()
export class DocumentPipelineConsumer {
  private readonly logger = new Logger(DocumentPipelineConsumer.name);

  constructor(
    private readonly rabbit: RabbitMqService,
    private readonly orchestrator: PipelineOrchestrator,
  ) {
    // 构造期注册：保证早于通道 setup
    this.rabbit.registerHandler(RAG_REINDEX_QUEUE, (msg) =>
      this.handleRag(msg),
    );
  }

  private async handleRag(msg: ConsumeMessage) {
    // 消息体是 Buffer，按 utf8 取出再 JSON.parse
    const body = this.parseJson<ReindexMessage>(msg);
    this.logger.log(
      `[RAG] type=${body.type}, taskId=${body.taskId}, documentIds=${JSON.stringify(body.documentIds ?? [])}`,
    );
    await this.orchestrator.handleRagReindex(body.type, body.documentIds);
  }

  private parseJson<T>(msg: ConsumeMessage): T {
    return JSON.parse(msg.content.toString('utf8')) as T;
  }
}
```

**🟢 `src/mq/mq.module.ts`**

```ts
import { Global, Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module';
import { DocumentPipelineConsumer } from './document-pipeline.consumer';
import { DocumentPipelinePublisher } from './document-pipeline.publisher';
import { RabbitMqService } from './rabbitmq.service';

// @Global：DocumentService 要注入 Publisher，就不必让 DocumentModule 再 imports 一次
// imports PipelineModule：消费者构造函数要注入 PipelineOrchestrator
@Global()
@Module({
  imports: [PipelineModule],
  providers: [RabbitMqService, DocumentPipelinePublisher, DocumentPipelineConsumer],
  exports: [RabbitMqService, DocumentPipelinePublisher], // Consumer 只在本模块内用，不导出
})
export class MqModule {}
```

### 4.3 Pipeline 层

**🟢 `src/pipeline/types/pipeline.types.ts`**

```ts
/** 一篇文档切出来的一块文本；最终带 embedding 写入 ES kh_chunk */
export interface DocumentChunk {
  /** 稳定 ID：sha256(documentId:index)，重建时同 ID 覆盖而非新增 */
  chunkId: string;
  documentId: string;
  documentTitle: string;
  /** 实际送去嵌入的文本（可能带章节标题前缀） */
  content: string;
  /** 所属 Markdown 标题；文档开头无标题的块为 null */
  heading?: string | null;
  chunkIndex: number;   // 从 0 开始
  totalChunks: number;  // 切完后统一回填
  categoryId?: string | null;
  authorId?: string | null;
  teamId?: string | null;
  docStatus?: number | null;
  publishTime?: string | null;
  /** 向量：分块阶段没有，EmbeddingService 填充 */
  embedding?: number[];
}

/** 管线内部使用的文档快照（PG 元数据 + Mongo 正文合并而成） */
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
```

**🟢 `src/pipeline/chunking.service.ts`**

```ts
import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { DocumentChunk } from './types/pipeline.types';

@Injectable()
export class ChunkingService {
  private readonly logger = new Logger(ChunkingService.name);
  private readonly splitter: RecursiveCharacterTextSplitter;

  /** token→字符粗换算：中英文混合按 1 token ≈ 2 字符（偏保守，块会略小不超限） */
  private static readonly CHARS_PER_TOKEN = 2.0;

  /** 匹配块内 Markdown ATX 标题行（# ~ ######） */
  private static readonly HEADING_LINE = /^(#{1,6})\s+(.+)$/m;

  constructor(config: ConfigService) {
    const chunkSizeTokens = Number(config.get('RAG_CHUNK_SIZE', 512));
    const chunkOverlapTokens = Number(config.get('RAG_CHUNK_OVERLAP', 64));
    const chunkSize = Math.floor(
      chunkSizeTokens * ChunkingService.CHARS_PER_TOKEN,
    );
    const chunkOverlap = Math.floor(
      chunkOverlapTokens * ChunkingService.CHARS_PER_TOKEN,
    );

    this.splitter = new RecursiveCharacterTextSplitter({
      chunkSize,
      chunkOverlap,
      keepSeparator: true, // 保留分隔符（标题的 # 留在块首）
      separators: [
        // LangChain 内置 markdown 分隔符列表里没有 '\n# '（H1），手动补最前面，
        // 让一级标题也成为最高优先级的切点
        '\n# ',
        ...RecursiveCharacterTextSplitter.getSeparatorsForLanguage('markdown'),
      ],
    });
  }

  async chunk(params: {
    content: string;
    documentId: string;
    documentTitle: string;
    categoryId?: string | null;
    authorId?: string | null;
    teamId?: string | null;
    docStatus?: number | null;
    publishTime?: string | null;
  }): Promise<DocumentChunk[]> {
    const { content, documentId, documentTitle } = params;
    if (!content?.trim()) {
      this.logger.warn(`文档内容为空，跳过分块：documentId=${documentId}`);
      return [];
    }

    const texts = await this.splitter.splitText(content);
    const chunks: DocumentChunk[] = [];
    let currentHeading: string | null = null; // 跨块继承"当前章节标题"

    for (const text of texts) {
      const trimmed = text.trim();
      if (!trimmed) continue;

      // 块里若含标题行，更新当前章节
      const headingInChunk = this.extractHeading(trimmed);
      if (headingInChunk) {
        currentHeading = headingInChunk;
      }

      // 同章节的后续块通常不含标题行：把标题前缀补到块首，保证块自带上下文
      let chunkContent = trimmed;
      if (currentHeading && !ChunkingService.HEADING_LINE.test(trimmed)) {
        chunkContent = `${currentHeading}\n\n${trimmed}`;
      }

      chunks.push({
        // 稳定 ID：同一文档同序号永远算出同一 hash → ES 里是覆盖
        chunkId: createHash('sha256')
          .update(`${documentId}:${chunks.length}`)
          .digest('hex')
          .slice(0, 64),
        documentId,
        documentTitle,
        content: chunkContent,
        heading: currentHeading,
        chunkIndex: chunks.length,
        totalChunks: 0, // 先占位，切完后回填
        categoryId: params.categoryId,
        authorId: params.authorId,
        teamId: params.teamId,
        docStatus: params.docStatus,
        publishTime: params.publishTime,
      });
    }

    const total = chunks.length;
    chunks.forEach((c) => {
      c.totalChunks = total;
    });

    this.logger.debug(`文档分块完成：documentId=${documentId}, totalChunks=${total}`);
    return chunks;
  }

  /** 取块内第一个 ATX 标题的文案（不含 #），没有则 null */
  private extractHeading(text: string): string | null {
    const match = text.match(ChunkingService.HEADING_LINE);
    return match?.[2]?.trim() || null;
  }
}
```

**🟢 `src/pipeline/embedding.service.ts`**（方舟适配重点）

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OpenAIEmbeddings } from '@langchain/openai';

/**
 * 文本向量化服务。
 * LangChain 的 OpenAIEmbeddings 走 OpenAI 的 /embeddings 协议，
 * 方舟提供完全兼容的端点，只需改 baseURL + model + apiKey。
 */
@Injectable()
export class EmbeddingService {
  private readonly logger = new Logger(EmbeddingService.name);
  private readonly dimension: number;
  private readonly embeddings: OpenAIEmbeddings;

  constructor(config: ConfigService) {
    this.dimension = Number(config.get('EMBEDDING_DIMENSION', 1024));

    // 批量上限保护（值非法时回退 10）
    const configuredBatch = Number(config.get('EMBEDDING_BATCH_SIZE', 10));
    const batchSize = Math.min(
      Number.isFinite(configuredBatch) && configuredBatch > 0
        ? configuredBatch
        : 10,
      10,
    );
    if (configuredBatch > 10) {
      this.logger.warn(
        `EMBEDDING_BATCH_SIZE=${configuredBatch} 偏大，已钳制为 10`,
      );
    }

    // Key 三级兜底；方舟用户配 EMBEDDING_API_KEY 即可
    const apiKey =
      config.get<string>('EMBEDDING_API_KEY') ||
      config.get<string>('DASHSCOPE_API_KEY') ||
      config.get<string>('OPENAI_API_KEY');
    if (!apiKey) {
      throw new Error(
        '未配置 EMBEDDING_API_KEY / DASHSCOPE_API_KEY / OPENAI_API_KEY',
      );
    }

    // baseURL 默认值是原课程的 DashScope；方舟用户在 .env 里覆盖：
    // EMBEDDING_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
    // EMBEDDING_MODEL=<方舟 embedding 接入点 ID（ep- 开头）>
    const baseUrl = config.get(
      'EMBEDDING_BASE_URL',
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    const model = config.get('EMBEDDING_MODEL', 'text-embedding-v3');

    this.embeddings = new OpenAIEmbeddings({
      apiKey,
      model,
      dimensions: this.dimension, // 作为请求参数 dimensions 传给模型
      batchSize,
      stripNewLines: false,       // Markdown 块保留换行，换行也有语义
      configuration: {
        baseURL: baseUrl,
      },
    });
  }

  async embed(text: string): Promise<number[]> {
    const [vec] = await this.embedBatch([text]);
    return vec;
  }

  /** 批量嵌入；LangChain 内部会按 batchSize 自动分片发多次请求 */
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const vectors = await this.embeddings.embedDocuments(texts);
    this.logger.debug(`嵌入完成：count=${vectors.length}`);
    return vectors;
  }
}
```

**🟢 `src/pipeline/vector-index.service.ts`**

```ts
import { Client } from '@elastic/elasticsearch';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentChunk } from './types/pipeline.types';

const CHUNK_INDEX = 'kh_chunk'; // ES 里的索引名（≈关系库的"表"）

/**
 * 向量索引存储：ES kh_chunk。
 * - 启动确保索引 mapping 存在（含 dense_vector）
 * - 重建前按 document_id 删旧块
 * - bulk 批量写入带 embedding 的块
 * ES 连不上时整体降级：只打日志，不阻塞应用（向量检索后续章节才用）
 */
@Injectable()
export class VectorIndexService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VectorIndexService.name);
  private es: Client | null = null;
  private readonly esEnabled: boolean;
  private readonly embeddingDims: number;

  constructor(private readonly config: ConfigService) {
    this.esEnabled =
      this.config.get<string>('ELASTICSEARCH_ENABLED', 'true') !== 'false';
    this.embeddingDims = Number(config.get('EMBEDDING_DIMENSION', 1024));
  }

  async onModuleInit() {
    if (!this.esEnabled) {
      this.logger.warn('Elasticsearch 已禁用，RAG 向量索引将跳过写入');
      return;
    }

    const node = this.config.get('ELASTICSEARCH_NODE', 'http://localhost:9200');
    this.es = new Client({ node });
    try {
      const health = await this.es.cluster.health(); // 连一下验证存活
      this.logger.log(`VectorIndex ES 已连接：${node}, status=${health.status}`);
      await this.createIndexIfNotExists();
    } catch (error) {
      // ES 挂了不让应用崩：es 置 null，后续写操作全部跳过
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Elasticsearch 不可用，RAG 向量写入将跳过：${message}`);
      this.es = null;
    }
  }

  async onModuleDestroy() {
    await this.es?.close();
  }

  /** 删除某文档的全部块（重新发布时先清旧） */
  async deleteByDocId(documentId: string) {
    if (!this.es) {
      this.logger.warn(`跳过删除向量块（ES 不可用）：documentId=${documentId}`);
      return;
    }
    try {
      await this.es.deleteByQuery({
        index: CHUNK_INDEX,
        query: { term: { document_id: documentId } }, // 雪花 ID 用字符串精确匹配
        refresh: true, // 立即刷新可见，便于验证；生产可去掉以换取性能
      });
      this.logger.log(`已从 ES 删除文档向量块：documentId=${documentId}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('index_not_found')) return; // 首次发布时索引/数据不存在，正常
      this.logger.error(`ES 删除文档块失败：documentId=${documentId}, error=${message}`);
    }
  }

  /** bulk 写入块；_id = chunkId（稳定 ID 覆盖写） */
  async indexChunks(chunks: DocumentChunk[]) {
    if (!chunks.length) return;
    if (!this.es) {
      this.logger.warn(`跳过向量索引写入（ES 不可用）：chunks=${chunks.length}`);
      return;
    }

    await this.createIndexIfNotExists();

    // ES bulk 协议：操作行 + 数据行成对出现，flatMap 摊平
    const operations = chunks.flatMap((chunk) => [
      { index: { _index: CHUNK_INDEX, _id: chunk.chunkId } },
      this.buildDocMap(chunk),
    ]);

    const response = await this.es.bulk({ refresh: true, operations });

    if (response.errors) {
      // bulk 是"部分失败"模型：整体 200 但每条可能各自报错，要手工汇总
      const failed = response.items
        .filter((item) => item.index?.error)
        .map(
          (item) =>
            `${item.index?._id}: ${item.index?.error?.reason ?? 'unknown'}`,
        );
      this.logger.error(`ES 批量索引部分失败：${failed.join(', ')}`);
      throw new Error(`ES 批量索引部分失败：${failed.length} 条`);
    }

    this.logger.log(`ES 批量索引成功：${chunks.length} chunks → ${CHUNK_INDEX}`);
  }

  /** 创建 kh_chunk 索引与字段映射（mapping ≈ 表结构定义） */
  private async createIndexIfNotExists() {
    if (!this.es) return;

    const exists = await this.es.indices.exists({ index: CHUNK_INDEX });
    if (exists) return; // 已存在绝不重建（重建会丢数据，且 dims 不可改）

    try {
      await this.es.indices.create({
        index: CHUNK_INDEX,
        settings: {
          number_of_shards: 1,      // 单分片，本地够用
          number_of_replicas: 0,    // 单节点不能有副本（副本永远无法分配）
          refresh_interval: '5s',   // 写入后最多 5 秒可搜到
        },
        mappings: {
          properties: {
            chunk_id: { type: 'keyword' },                         // keyword：不分词，精确匹配/聚合
            document_id: { type: 'keyword' },
            document_title: {
              type: 'text',                                          // text：可全文检索
              fields: { keyword: { type: 'keyword' } },             // 同时提供精确匹配子字段
            },
            content: { type: 'text' },
            heading: { type: 'keyword' },
            chunk_index: { type: 'integer' },
            total_chunks: { type: 'integer' },
            category_id: { type: 'keyword' },
            author_id: { type: 'keyword' },
            team_id: { type: 'keyword' },
            doc_status: { type: 'integer' },
            publish_time: { type: 'date' },
            indexed_at: { type: 'date' },
            embedding: {
              type: 'dense_vector',
              dims: this.embeddingDims, // ⚠️ 建索引后不可修改，改维度必须删索引重建
              index: true,              // 开启向量索引（支持 kNN）
              similarity: 'cosine',     // 相似度算法：余弦
            },
          },
        },
      });
      this.logger.log(`ES 索引创建成功：index=${CHUNK_INDEX}, dims=${this.embeddingDims}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('resource_already_exists')) return; // 并发创建的竞态容忍
      this.logger.error(`ES 索引创建失败：${message}`);
      throw error;
    }
  }

  /** DocumentChunk(camelCase) → ES 文档(snake_case)；无向量时不带 embedding 字段 */
  private buildDocMap(chunk: DocumentChunk): Record<string, unknown> {
    const doc: Record<string, unknown> = {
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
    };
    if (chunk.embedding?.length) {
      doc.embedding = chunk.embedding;
    }
    return doc;
  }
}
```

**🟢 `src/pipeline/pipeline.orchestrator.ts`**

```ts
import { Injectable, Logger } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { EntityManager } from 'typeorm';
import { DocumentEntity } from '../document/entities/document.entity';
import {
  DocumentContent,
  DocumentContentDocument,
} from '../document/schemas/document-content.schema';
import { ChunkingService } from './chunking.service';
import { EmbeddingService } from './embedding.service';
import { VectorIndexService } from './vector-index.service';
import { PipelineDocument } from './types/pipeline.types';

/**
 * 管线编排器：负责"加载文档 → 调度各服务"，自己不碰 RabbitMQ。
 * 由 Consumer 调用。
 */
@Injectable()
export class PipelineOrchestrator {
  private readonly logger = new Logger(PipelineOrchestrator.name);

  constructor(
    @InjectEntityManager()
    private readonly em: EntityManager,
    @InjectModel(DocumentContent.name)
    private readonly contentModel: Model<DocumentContentDocument>,
    private readonly chunkingService: ChunkingService,
    private readonly embeddingService: EmbeddingService,
    private readonly vectorIndexService: VectorIndexService,
  ) {}

  async handleRagReindex(type: string, documentIds?: string[]) {
    // 只认识 BY_DOC_IDS；别的类型直接忽略（前向兼容消息格式演进）
    if (type !== 'BY_DOC_IDS' || !documentIds?.length) {
      this.logger.warn(`忽略未支持的 RAG 消息：type=${type}`);
      return;
    }

    const docs = await this.loadDocumentsByIds(documentIds);
    this.logger.log(`RAG 开始索引：type=${type}, total=${docs.length}`);

    // 逐篇处理；单篇失败不影响其他篇（错误被 catch 后记日志继续）
    for (const doc of docs) {
      try {
        await this.reindexOne(doc);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`RAG 索引失败：documentId=${doc.id}, ${message}`);
      }
    }
  }

  /** 单篇：删旧 → 分块 → 嵌入 → 写 ES */
  private async reindexOne(doc: PipelineDocument) {
    if (!doc.content?.trim()) {
      this.logger.warn(`文档内容为空，跳过 RAG：documentId=${doc.id}`);
      return;
    }

    // 1) 先清旧块，保证重复发布不残留
    await this.vectorIndexService.deleteByDocId(doc.id);

    // 2) 分块
    const chunks = await this.chunkingService.chunk({
      content: doc.content,
      documentId: doc.id,
      documentTitle: doc.title,
      categoryId: doc.categoryId,
      authorId: doc.authorId,
      teamId: doc.teamId,
      docStatus: doc.status,
      publishTime: this.toIsoDate(doc.publishTime),
    });
    if (!chunks.length) return;

    // 3) 批量嵌入，按下标对位塞回每个 chunk
    const embeddings = await this.embeddingService.embedBatch(
      chunks.map((c) => c.content),
    );
    for (let i = 0; i < chunks.length; i++) {
      chunks[i].embedding = embeddings[i];
    }

    // 4) 写入 ES
    await this.vectorIndexService.indexChunks(chunks);
    this.logger.log(`RAG 索引完成：documentId=${doc.id}, chunks=${chunks.length}`);
  }

  /** ES date 字段只认 ISO-8601 字符串，Date 对象/非法日期要处理 */
  private toIsoDate(value?: Date | string | null): string | null {
    if (value == null) return null;
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  /** 按 ID 加载：PG 取元数据 + Mongo 取正文，合并成管线 DTO */
  private async loadDocumentsByIds(ids: string[]): Promise<PipelineDocument[]> {
    const result: PipelineDocument[] = [];
    for (const id of ids) {
      const doc = await this.em.findOne(DocumentEntity, {
        where: { id, deleted: false },
      });
      if (!doc) continue;
      const contentDoc = await this.contentModel
        .findOne({ _id: doc.contentId, deleted: false })
        .lean();
      result.push(this.toPipelineDoc(doc, contentDoc?.content ?? ''));
    }
    return result;
  }

  private toPipelineDoc(
    doc: DocumentEntity,
    content: string,
  ): PipelineDocument {
    return {
      id: doc.id,
      title: doc.title,
      content,
      summary: doc.summary,
      categoryId: doc.categoryId,
      authorId: doc.authorId,
      teamId: doc.teamId,
      status: doc.status,
      tags: doc.tags,
      isPublic: doc.isPublic,
      viewCount: doc.viewCount,
      likeCount: doc.likeCount,
      commentCount: doc.commentCount,
      publishTime: doc.publishTime,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    };
  }
}
```

**🟢 `src/pipeline/pipeline.module.ts`**

```ts
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import {
  DocumentContent,
  DocumentContentSchema,
} from '../document/schemas/document-content.schema';
import { ChunkingService } from './chunking.service';
import { EmbeddingService } from './embedding.service';
import { PipelineOrchestrator } from './pipeline.orchestrator';
import { VectorIndexService } from './vector-index.service';

@Module({
  // 编排器要直接读 Mongo 正文
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
  ],
  providers: [ChunkingService, EmbeddingService, VectorIndexService, PipelineOrchestrator],
  // Orchestrator 给 mq 模块用；VectorIndexService 以后章节（删除/下架）会复用
  exports: [PipelineOrchestrator, VectorIndexService],
})
export class PipelineModule {}
```

### 4.4 发布接口接线

**✏️ Controller**：import 里加 `Put`，类中新增方法（加在 `findAll` 和 `findOne` 之间，注意 `:id/publish` 这种静态路径要排在 `:id` 之前才不会被吞，Nest 按声明顺序匹配）：

```ts
/** 直接发布文档（无审核；发布后 MQ 异步触发 RAG） */
@Put(':id/publish')
publish(@Param('id') id: string) {
  return this.documentService.publish(id);
}
```

**✏️ Service**：构造函数再注入一个依赖：

```ts
constructor(
  // ...原有四个
  private readonly pipelinePublisher: DocumentPipelinePublisher,
) {}
```

新增 `publish()` 方法（请自己敲，注意三步：校验状态、写库、尽力投递）：

```ts
async publish(id: string) {
  // 1) 查文档（未删除）；不存在 → NotFoundException
  // 2) 状态必须是 Draft 或 Published（已发布再发布 = 重建索引）； Archived → 400
  // 3) doc.status = Published; doc.publishTime = new Date(); em.save
  // 4) 读 Mongo 正文随响应返回
  // 5) try { publisher.afterPublish(saved) } catch { 只 warn，不回滚 }
  // 返回 { ...saved, content }
}
```

**✏️ `app.module.ts`**：imports 中在 `StorageModule` 前面加两个模块（顺序：PipelineModule 先，MqModule 后——MqModule 依赖它）：

```ts
imports: [
  ConfigModule.forRoot({ isGlobal: true }),
  PipelineModule,
  MqModule,
  StorageModule,
  // ...TypeOrm/Mongoose/Document
],
```

提交：`git commit -m "feat(v3): rabbitmq pipeline + embeddings + es vector index"`。

---

## 5. 运行验证

### 5.1 先确认方舟 embedding 可用

```bash
curl -s https://ark.cn-beijing.volces.com/api/v3/embeddings \
  -H "Authorization: Bearer $ARK_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"<你的embedding接入点ID>","input":["测试句子"],"dimensions":1024}' | jq '.data[0].embedding | length'
```

输出的长度必须等于你配的 `EMBEDDING_DIMENSION`。如果模型不支持该维度参数，按附录 A 调整。

### 5.2 启动并观察日志

```bash
pnpm start:dev
```

启动日志依次应出现：`VectorIndex ES 已连接` → `ES 索引创建成功: index=kh_chunk, dims=1024` → `RabbitMQ 已连接` → `RabbitMQ 拓扑已声明（RAG）` → `已注册消费者：kh.rag.reindex.queue`。

### 5.3 端到端：发布一篇文档

```bash
# 用上一章上传拿到的 documentId（或先 upload/parse 一篇）
DOC_ID='<替换成真实ID>'
curl -s -X PUT "http://localhost:3000/documents/${DOC_ID}/publish" | jq '.status'
# 立刻返回 1（已发布），此时向量可能还在后台建
```

按时间顺序观察后端日志：

1. `RAG 重建索引已投递`（生产者）；
2. RabbitMQ 控制台 http://localhost:15672（guest/guest）→ Queues 标签：能看到 `kh.rag.reindex.queue`，消息有投递/消费计数；
3. `[RAG] type=BY_DOC_IDS, taskId=...`（消费者）；
4. `文档分块完成: totalChunks=N` → `嵌入完成: count=N` → `ES 批量索引成功: N chunks → kh_chunk`。

### 5.4 在 Kibana / ES 里眼见为实

打开 http://localhost:5601 → 左菜单 **Management → Dev Tools**，执行：

```json
GET _cat/indices?v
// 应看到 kh_chunk，docs.count = 块数

GET kh_chunk/_search
{
  "size": 3,
  "query": { "match_all": {} },
  "_source": ["document_id", "heading", "chunk_index", "total_chunks", "content"]
}
// 命中块文档，content 带章节前缀；每条实际还带着 embedding 字段（上面故意没取）
```

再验证向量确实写进去了（取一条看向量长度）：

```json
GET kh_chunk/_search
{ "size": 1, "_source": ["embedding"], "query": { "match_all": {} } }
// script 方式数维度也可以，直接看返回数组长度即可
```

重复发布同一文档：日志会先出现"已从 ES 删除文档向量块"，块数保持不变（幂等生效）。

---

## 6. 对照答案

```bash
git show 128af12:src/mq/rabbitmq.service.ts
git show 128af12:src/pipeline/pipeline.orchestrator.ts
git show 128af12:src/pipeline/vector-index.service.ts
git diff bb4a062 128af12 --stat
```

重点对照：消费成功/失败的 ack/nack 分支、ES bulk 的部分失败判断、编排器"先删后写"的顺序。

---

## 7. 踩坑点 & 方舟适配

- **ES 起不来 / 一直重启**：宿主机内存不足，检查 Docker 内存限制；ES 至少需要约 1GB；确认 `volumes/es/data` 不是用旧版本数据建的（必要时清空该目录重来）；
- **ik 插件构建失败**：网络问题，先按 4.1 的备注用裸镜像，本章不需要 IK；
- **ES 报维度错误**（`dims [-1] != [1024]` 之类）：`EMBEDDING_DIMENSION` 和模型输出不一致，或 kh_chunk 是用旧维度建的——在 Kibana 执行 `DELETE /kh_chunk` 后重启服务重建；
- **应用启动直接崩在 RabbitMQ 超时**：`docker compose ps` 看 rabbitmq 是否 healthy；5672 被别的程序占用时改端口映射和 `RABBITMQ_URL`；
- **日志显示"投递失败"但接口返回成功**：这是设计行为（发布不回滚），修好 MQ 后重新发布即可；
- **embedding 401/模型不存在**：Key 只放 `.env`；model 要填**接入点 ID（ep-开头）**或你在方舟开通的 embedding 模型名，不是聊天模型；
- **消费失败消息消失**：`nack(requeue=false)` 的预期行为，看错误日志修 bug 后重新发布；别误以为消息还在队列里。

---

## 8. 课后练习

1. **观察分块效果**：把 `RAG_CHUNK_SIZE` 调成 256 重启，重新发布同一文档，对比 `totalChunks` 与每块 content 长度；理解块大小对召回的影响（太小→上下文破碎，太大→语义稀释、成本高）；
2. **关掉 ES 演练降级**：`ELASTICSEARCH_ENABLED=false` 启动，发布文档，确认应用不崩、日志出现"跳过写入"；再打开确认重新发布会补建索引；
3. **思考题**：如果 Embedding API 在批量调用到一半限流（429），当前行为是什么？消息会丢吗？如果想让它自动重试 3 次再放弃，应该改哪一层？（提示：编排器的 `embedBatch` 外围，或 consumer 的 nack 策略——第 14 章引入外部 API 时还会遇到这个问题。）

---

进入 [第 04 章：ES 关键词索引与双通道混合召回 →](04-关键词索引与双通道索引.md)
