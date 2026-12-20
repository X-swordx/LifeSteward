import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectEntityManager } from '@nestjs/typeorm';
import type { EntityManager } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import { AiMessageEntity } from './entities/ai-message.entity.js';
import { AiSessionEntity } from './entities/ai-session.entity.js';
import type { ChatSource } from './chat.types.js';
import { ChatShortMemoryService } from './chat-short-memory.service.js';
import { ChatLongMemoryService } from './chat-long-memory.service.js';
import type {
  CreateSessionDto,
  QuerySessionDto,
  UpdateSessionDto,
} from './dto/session.dto.js';

const DEFAULT_TITLE = '新对话';
const QUESTION_TITLE_LEN = 30;
const SESSION_TITLE_LEN = 80;

@Injectable()
export class ChatSessionService {
  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly shortMemory: ChatShortMemoryService,
    private readonly longMemory: ChatLongMemoryService,
  ) {}

  async pageMine(userId: string, query: QuerySessionDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const [items, total] = await this.em.findAndCount(AiSessionEntity, {
      where: { userId },
      order: { updatedAt: 'DESC' },
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { items, total, page, pageSize };
  }

  async create(userId: string, dto: CreateSessionDto) {
    const title = dto.title?.trim() || DEFAULT_TITLE;
    const session = this.em.create(AiSessionEntity, {
      id: nextSnowflakeId(),
      userId,
      title: title.slice(0, SESSION_TITLE_LEN),
    });
    return this.em.save(session);
  }

  async rename(userId: string, id: string, dto: UpdateSessionDto) {
    const session = await this.getOwned(userId, id);
    session.title = dto.title.trim().slice(0, SESSION_TITLE_LEN);
    return this.em.save(session);
  }

  async remove(userId: string, id: string) {
    await this.getOwned(userId, id);
    await this.em.delete(AiMessageEntity, { sessionId: id });
    await this.em.delete(AiSessionEntity, { id });
    await this.shortMemory.clear(userId, id);
    await this.longMemory.clearSession(userId, id);
    return { message: '已删除' };
  }

  async listMessages(userId: string, sessionId: string) {
    await this.getOwned(userId, sessionId);
    return this.em.find(AiMessageEntity, {
      where: { sessionId },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
  }

  /** 最近 N 条，时间正序，供 Redis miss 时回填工作窗口 */
  async listRecentMessages(userId: string, sessionId: string, limit: number) {
    await this.getOwned(userId, sessionId);
    const rows = await this.em.find(AiMessageEntity, {
      where: { sessionId },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: Math.max(limit, 1),
    });
    return rows.reverse();
  }

  /** 仍为默认标题时，用首问覆盖 */
  async touchTitle(userId: string, id: string, question: string) {
    const session = await this.getOwned(userId, id);
    if (session.title === DEFAULT_TITLE) {
      session.title = this.titleFromQuestion(question);
    }
    return this.em.save(session);
  }

  async appendTurn(
    userId: string,
    sessionId: string | undefined,
    question: string,
    answer: string,
    sources: ChatSource[],
  ): Promise<AiSessionEntity> {
    const session = sessionId
      ? await this.getOwned(userId, sessionId)
      : await this.create(userId, { title: this.titleFromQuestion(question) });

    if (session.title === DEFAULT_TITLE) {
      session.title = this.titleFromQuestion(question);
    }
    session.updatedAt = new Date();
    await this.em.save(session);

    const userMessage = this.em.create(AiMessageEntity, {
      id: nextSnowflakeId(),
      sessionId: session.id,
      role: 'user',
      content: question,
    });
    const assistantMessage = this.em.create(AiMessageEntity, {
      id: nextSnowflakeId(),
      sessionId: session.id,
      role: 'assistant',
      content: answer,
      sources: sources.length ? sources : null,
    });
    await this.em.save([userMessage, assistantMessage]);
    return session;
  }

  private async getOwned(
    userId: string,
    id: string,
  ): Promise<AiSessionEntity> {
    const session = await this.em.findOne(AiSessionEntity, {
      where: { id, userId },
    });
    if (!session) {
      throw new NotFoundException('会话不存在');
    }
    return session;
  }

  private titleFromQuestion(question: string): string {
    const text = question.replace(/\s+/g, ' ').trim();
    if (!text) return DEFAULT_TITLE;
    return text.length > QUESTION_TITLE_LEN
      ? `${text.slice(0, QUESTION_TITLE_LEN)}…`
      : text;
  }
}
