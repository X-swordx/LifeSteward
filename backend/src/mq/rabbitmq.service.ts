import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import amqp, {
  type AmqpConnectionManager,
  type ChannelWrapper,
} from 'amqp-connection-manager';
import type { ConfirmChannel, ConsumeMessage } from 'amqplib';
import {
  KG_GRAPH_EXCHANGE,
  KG_GRAPH_QUEUE,
  KG_RK_BUILD_BY_IDS,
  KG_RK_DELETE,
  RAG_REINDEX_EXCHANGE,
  RAG_REINDEX_QUEUE,
  RAG_RK_BY_IDS,
  RAG_RK_DELETE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_INDEX_QUEUE,
  SEARCH_RK_DELETE,
  SEARCH_RK_INDEX,
} from './mq.constants.js';

const DEFAULT_URL = 'amqp://guest:guest@localhost:5672';
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

/** 消费者处理函数：成功即 ack，抛错按退避延迟重试，超过上限才丢弃 */
export type RabbitMqMessageHandler = (
  message: ConsumeMessage,
) => Promise<void> | void;

/**
 * RabbitMQ 基础层。
 *
 * - onModuleInit：连接、建 ConfirmChannel、声明拓扑、绑定消费者
 * - publish：投递持久化消息（失败返回 false，不抛）
 * - registerHandler：登记 queue → handler（必须在 onModuleInit 之前调用）
 * - onModuleDestroy：关闭 channel / connection
 */
@Injectable()
export class RabbitMqService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitMqService.name);

  private readonly enabled: boolean;
  private readonly url: string;
  private readonly connectTimeoutMs: number;
  private readonly consumeMaxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;

  private connection: AmqpConnectionManager | null = null;
  private channel: ChannelWrapper | null = null;

  /**
   * queue → handler。
   *
   * Consumer 必须在构造函数里调用 registerHandler：Nest 会先实例化所有
   * provider，再调用 onModuleInit，因此这里登记一定早于 bindConsumers。
   */
  private readonly handlers = new Map<string, RabbitMqMessageHandler>();

  constructor(private readonly config: ConfigService) {
    this.enabled = config.get<string>('RABBITMQ_ENABLED', 'true') !== 'false';
    this.url = config.get<string>('RABBITMQ_URL', DEFAULT_URL);

    const timeout = Number(
      config.get<string>(
        'RABBITMQ_CONNECT_TIMEOUT_MS',
        String(DEFAULT_CONNECT_TIMEOUT_MS),
      ),
    );
    this.connectTimeoutMs =
      Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_CONNECT_TIMEOUT_MS;

    const maxRetries = Number(
      config.get<string>('RABBITMQ_CONSUME_MAX_RETRIES', '8'),
    );
    this.consumeMaxRetries =
      Number.isFinite(maxRetries) && maxRetries >= 0 ? Math.trunc(maxRetries) : 8;
    const baseDelay = Number(
      config.get<string>('RABBITMQ_CONSUME_RETRY_BASE_MS', '60000'),
    );
    this.retryBaseDelayMs =
      Number.isFinite(baseDelay) && baseDelay > 0 ? baseDelay : 60_000;
    const maxDelay = Number(
      config.get<string>('RABBITMQ_CONSUME_RETRY_MAX_MS', '900000'),
    );
    this.retryMaxDelayMs =
      Number.isFinite(maxDelay) && maxDelay > 0 ? maxDelay : 900_000;
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn(
        'RABBITMQ_ENABLED=false，RabbitMQ 未启用，消息投递会被跳过',
      );
      return;
    }

    this.connection = amqp.connect([this.url]);

    this.connection.on('connect', () => {
      this.logger.log(`RabbitMQ 已连接：${this.redactAmqpUrl(this.url)}`);
    });
    this.connection.on('disconnect', ({ err }) => {
      this.logger.warn(
        `RabbitMQ 连接断开${err ? `：${err.message}` : ''}，等待自动重连`,
      );
    });
    this.connection.on('connectFailed', ({ err }) => {
      this.logger.warn(`RabbitMQ 连接失败：${err.message}，等待自动重连`);
    });

    this.channel = this.connection.createChannel({
      json: true,
      setup: async (ch: ConfirmChannel) => {
        this.logger.log('RabbitMQ channel setup：声明拓扑并绑定消费者');
        await this.assertTopology(ch);
        await this.bindConsumers(ch);
        this.logger.log('RabbitMQ channel 就绪');
      },
    });

    this.channel.on('error', (error) => {
      this.logger.error(`RabbitMQ channel 错误：${this.errorMessage(error)}`);
    });

    try {
      await this.waitForConnect();
    } catch (error) {
      // v3 选择 fail-fast：MQ 没起来时应用不启动，比「应用起来了但消息
      // 永远发不出去」更容易排查。想降级的话在这里 warn + 置空即可。
      this.logger.error(`RabbitMQ 启动失败：${this.errorMessage(error)}`);
      await this.connection.close().catch(() => undefined);
      this.connection = null;
      this.channel = null;
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.channel?.close().catch((error: unknown) => {
      this.logger.warn(
        `关闭 RabbitMQ channel 失败：${this.errorMessage(error)}`,
      );
    });
    await this.connection?.close().catch((error: unknown) => {
      this.logger.warn(
        `关闭 RabbitMQ 连接失败：${this.errorMessage(error)}`,
      );
    });
    this.channel = null;
    this.connection = null;
  }

  /**
   * 投递消息。
   *
   * 失败返回 false 而不是抛错：调用方（发布接口）不应因为 MQ 故障回滚。
   */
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
      await this.channel.publish(exchange, routingKey, payload, {
        contentType: 'application/json',
        // 消息落盘，broker 重启不丢；队列本身也必须 durable。
        persistent: true,
      });
      return true;
    } catch (error) {
      this.logger.warn(
        `发消息失败：exchange=${exchange}, rk=${routingKey}：${this.errorMessage(error)}`,
      );
      return false;
    }
  }

  registerHandler(queue: string, handler: RabbitMqMessageHandler): void {
    this.handlers.set(queue, handler);
    this.logger.log(`RabbitMQ 消费者已登记：queue=${queue}`);
  }

  private async assertTopology(ch: ConfirmChannel): Promise<void> {
    // durable: true —— RabbitMQ 重启后交换机/队列/绑定仍然存在。
    // assertQueue 幂等，重复声明同名同参数不会报错。
    await ch.assertExchange(RAG_REINDEX_EXCHANGE, 'topic', { durable: true });
    await ch.assertQueue(RAG_REINDEX_QUEUE, { durable: true });
    await ch.bindQueue(RAG_REINDEX_QUEUE, RAG_REINDEX_EXCHANGE, RAG_RK_BY_IDS);
    // 删除消息和重建消息共用 RAG 队列，多绑一个 routing key。
    await ch.bindQueue(RAG_REINDEX_QUEUE, RAG_REINDEX_EXCHANGE, RAG_RK_DELETE);

    await ch.assertExchange(SEARCH_INDEX_EXCHANGE, 'topic', {
      durable: true,
    });
    await ch.assertQueue(SEARCH_INDEX_QUEUE, { durable: true });
    await ch.bindQueue(
      SEARCH_INDEX_QUEUE,
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_INDEX,
    );
    await ch.bindQueue(
      SEARCH_INDEX_QUEUE,
      SEARCH_INDEX_EXCHANGE,
      SEARCH_RK_DELETE,
    );

    await ch.assertExchange(KG_GRAPH_EXCHANGE, 'topic', {
      durable: true,
    });
    await ch.assertQueue(KG_GRAPH_QUEUE, { durable: true });
    await ch.bindQueue(
      KG_GRAPH_QUEUE,
      KG_GRAPH_EXCHANGE,
      KG_RK_BUILD_BY_IDS,
    );
    await ch.bindQueue(KG_GRAPH_QUEUE, KG_GRAPH_EXCHANGE, KG_RK_DELETE);

    this.logger.log(
      `RabbitMQ 拓扑已声明（RAG + Search + KG）：rag=${RAG_REINDEX_QUEUE}, search=${SEARCH_INDEX_QUEUE}, kg=${KG_GRAPH_QUEUE}`,
    );
  }

  private async bindConsumers(ch: ConfirmChannel): Promise<void> {
    for (const [queue, handler] of this.handlers) {
      await ch.consume(queue, (message) => {
        // message 为 null 表示 consumer 被 broker 取消，无需处理。
        if (!message) {
          return;
        }
        // ChannelWrapper.consume 的回调是同步签名，异步处理不能让它变成
        // 未处理的 Promise。
        void this.handleMessage(ch, queue, handler, message);
      });
      this.logger.log(`RabbitMQ 消费者已绑定：queue=${queue}`);
    }
  }

  private async handleMessage(
    ch: ConfirmChannel,
    queue: string,
    handler: RabbitMqMessageHandler,
    message: ConsumeMessage,
  ): Promise<void> {
    try {
      await handler(message);
      // 处理成功才 ack；提前 ack 会在处理失败时丢任务。
      ch.ack(message);
    } catch (error) {
      if (this.scheduleRetry(ch, queue, message, error)) {
        return;
      }
      this.logger.error(
        `消费失败 queue=${queue}（已达最大重试次数，丢弃）：${this.errorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      // 不重回队列，避免毒消息无限循环。
      ch.nack(message, false, false);
    }
  }

  /**
   * 延迟重试：把原消息带 x-retry-count 头重新投回队列默认交换机。
   * 原消息在重投成功后才 ack；若进程重启，未 ack 的消息会由 broker 重新投递。
   */
  private scheduleRetry(
    ch: ConfirmChannel,
    queue: string,
    message: ConsumeMessage,
    error: unknown,
  ): boolean {
    const headers = (message.properties?.headers ?? {}) as Record<
      string,
      unknown
    >;
    const rawCount = Number(headers['x-retry-count'] ?? 0);
    const retryCount =
      Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 0;
    if (retryCount >= this.consumeMaxRetries) {
      return false;
    }

    const delayMs = Math.min(
      this.retryBaseDelayMs * 2 ** retryCount,
      this.retryMaxDelayMs,
    );
    this.logger.warn(
      `消费失败 queue=${queue}，${delayMs}ms 后第 ${retryCount + 1}/` +
        `${this.consumeMaxRetries} 次重试：${this.errorMessage(error)}`,
    );

    const timer = setTimeout(() => {
      if (!this.channel) {
        return;
      }
      const nextHeaders = {
        ...headers,
        'x-retry-count': retryCount + 1,
      };
      try {
        ch.publish(
          '',
          queue,
          message.content,
          {
            persistent: true,
            contentType:
              message.properties?.contentType ?? 'application/json',
            headers: nextHeaders,
            timestamp: Math.floor(Date.now() / 1000),
          },
          (err) => {
            if (err) {
              this.logger.error(
                `重试消息投递失败 queue=${queue}：${this.errorMessage(err)}`,
              );
              try {
                ch.nack(message, false, false);
              } catch {
                // channel 已关闭时由 broker 自动重回队列
              }
              return;
            }
            try {
              ch.ack(message);
            } catch {
              // 同上
            }
          },
        );
      } catch (publishError) {
        this.logger.error(
          `重试消息投递异常 queue=${queue}：${this.errorMessage(publishError)}`,
        );
        try {
          ch.nack(message, false, true);
        } catch {
          // channel 已关闭时由 broker 自动重回队列
        }
      }
    }, delayMs);
    timer.unref?.();
    return true;
  }

  private async waitForConnect(): Promise<void> {
    if (!this.channel) {
      throw new Error('RabbitMQ channel 尚未创建');
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.channel.waitForConnect(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `RabbitMQ 连接超时（${this.connectTimeoutMs}ms）`,
                ),
              ),
            this.connectTimeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /** 日志里隐藏 AMQP URL 中的密码 */
  private redactAmqpUrl(url: string): string {
    return url.replace(/\/\/([^:/@]+):([^@]+)@/, '//$1:***@');
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
