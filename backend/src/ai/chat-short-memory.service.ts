import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../redis/redis.service.js';
import {
  isWorkingMessage,
  normalizeWorkingMessages,
  type WorkingMessage,
} from './chat-memory.util.js';

/**
 * 对话短期记忆：Redis 热窗口。
 * miss / 故障时由调用方从 Postgres 回填再 save。
 * 只存 user/assistant 原文，不含检索资料、思考、长期记忆系统消息。
 */
@Injectable()
export class ChatShortMemoryService {
  private readonly logger = new Logger(ChatShortMemoryService.name);
  private readonly ttlSeconds: number;
  private readonly maxMessages: number;
  private readonly keyPrefix: string;

  constructor(
    config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const ttl = Number(config.get('CHAT_SHORT_MEMORY_TTL_SECONDS', 86400));
    this.ttlSeconds =
      Number.isFinite(ttl) && ttl > 0 ? Math.trunc(ttl) : 86400;
    const max = Number(config.get('CHAT_SHORT_MEMORY_MAX_MESSAGES', 20));
    this.maxMessages =
      Number.isFinite(max) && max > 0 ? Math.trunc(max) : 20;
    this.keyPrefix =
      config.get<string>('CHAT_SHORT_MEMORY_KEY_PREFIX')?.trim() || 'kh:chat';
  }

  get windowSize(): number {
    return this.maxMessages;
  }

  /** 命中返回消息；key 不存在 / 非数组 / Redis 故障返回 null */
  async tryLoad(
    userId: string,
    sessionId: string,
  ): Promise<WorkingMessage[] | null> {
    try {
      const raw = await this.redis.get(this.key(userId, sessionId));
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return normalizeWorkingMessages(parsed);
    } catch (error) {
      this.logger.warn(
        `短期记忆 Redis 读取失败，改走数据库：${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  async save(
    userId: string,
    sessionId: string,
    messages: WorkingMessage[],
  ): Promise<void> {
    const working = messages
      .filter(isWorkingMessage)
      .slice(-this.maxMessages)
      .map((message) => ({
        role: message.role,
        content: message.content.trim(),
      }));
    try {
      await this.redis.set(
        this.key(userId, sessionId),
        JSON.stringify(working),
        this.ttlSeconds,
      );
    } catch (error) {
      this.logger.warn(
        `短期记忆 Redis 写入失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async appendTurn(
    userId: string,
    sessionId: string,
    history: WorkingMessage[],
    question: string,
    answer: string,
  ): Promise<void> {
    await this.save(userId, sessionId, [
      ...history,
      { role: 'user', content: question },
      { role: 'assistant', content: answer },
    ]);
  }

  async clear(userId: string, sessionId: string): Promise<void> {
    try {
      await this.redis.del(this.key(userId, sessionId));
    } catch (error) {
      this.logger.warn(
        `短期记忆 Redis 删除失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private key(userId: string, sessionId: string): string {
    return `${this.keyPrefix}:${userId}:${sessionId}:messages`;
  }
}
