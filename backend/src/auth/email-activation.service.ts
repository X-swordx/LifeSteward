import { Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { RedisService } from '../redis/redis.service.js';

const TOKEN_PREFIX = 'email:activation:token:';
const USER_PREFIX = 'email:activation:user:';

export const ACTIVATION_TOKEN_TTL_SECONDS = 24 * 3600;

/**
 * 邮箱激活 token 只存 Redis，24 小时有效。
 * 双 key 设计：token -> userId 用于激活；userId -> token 用于重发时作废旧链接。
 */
@Injectable()
export class EmailActivationService {
  constructor(private readonly redis: RedisService) {}

  private tokenKey(token: string): string {
    return `${TOKEN_PREFIX}${token}`;
  }

  private userKey(userId: string): string {
    return `${USER_PREFIX}${userId}`;
  }

  async createToken(userId: string): Promise<string> {
    const existing = await this.redis.get(this.userKey(userId));
    if (existing) {
      await this.redis.del(this.tokenKey(existing));
    }

    const token = randomBytes(32).toString('hex');
    await this.redis.set(
      this.tokenKey(token),
      userId,
      ACTIVATION_TOKEN_TTL_SECONDS,
    );
    await this.redis.set(
      this.userKey(userId),
      token,
      ACTIVATION_TOKEN_TTL_SECONDS,
    );
    return token;
  }

  /** 消费即失效：同一 token 只能成功激活一次 */
  async consumeToken(token: string): Promise<string | null> {
    const userId = await this.redis.get(this.tokenKey(token));
    if (!userId) return null;
    await this.redis.del(this.tokenKey(token));
    await this.redis.del(this.userKey(userId));
    return userId;
  }

  async deleteByToken(token: string): Promise<void> {
    const userId = await this.redis.get(this.tokenKey(token));
    await this.redis.del(this.tokenKey(token));
    if (userId) {
      await this.redis.del(this.userKey(userId));
    }
  }
}
