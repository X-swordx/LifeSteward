import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { AiChatService } from './ai-chat.service.js';
import { AiStreamService } from './ai-stream.service.js';
import { ChatSessionService } from './chat-session.service.js';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatDto } from './dto/chat.dto.js';
import { ChatStreamDto } from './dto/chat-stream.dto.js';
import { RagSearchDto } from './dto/rag-search.dto.js';
import {
  CreateSessionDto,
  QuerySessionDto,
  UpdateSessionDto,
} from './dto/session.dto.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { PermissionCode } from '../common/constants/permissions.js';

@Controller()
export class AiController {
  constructor(
    private readonly aiChat: AiChatService,
    private readonly aiStream: AiStreamService,
    private readonly retrieval: HybridRetrievalService,
    private readonly sessions: ChatSessionService,
  ) {}

  /**
   * RAG 混合检索：关键词 BM25 + 向量 kNN → RRF → rerank。
   * 不调用 LLM，只返回 kh_chunk 命中。
   */
  @Post('rag/search')
  @RequirePermission(PermissionCode.search)
  search(@Body() dto: RagSearchDto, @CurrentUser() user: AuthUser) {
    return this.retrieval.retrieve(dto.query.trim(), dto.topK ?? 5, user);
  }

  /** RAG 对话：混合检索后再作答，可选落库到会话 */
  @Post('ai/chat')
  @RequirePermission(PermissionCode.search)
  chat(@Body() dto: ChatDto, @CurrentUser() user: AuthUser) {
    return this.aiChat.chat(dto.content, dto.topK ?? 5, user, dto.sessionId);
  }

  /** SSE 流式作答：RAG + 原生 function calling（web_search） */
  @Post('ai/chat/stream')
  @RequirePermission(PermissionCode.search)
  streamChat(
    @Body() dto: ChatStreamDto,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
  ) {
    return this.aiStream.streamChat(dto, user, res);
  }

  /** 我的会话分页列表 */
  @Get('ai/sessions')
  @RequirePermission(PermissionCode.search)
  listSessions(@CurrentUser() user: AuthUser, @Query() query: QuerySessionDto) {
    return this.sessions.pageMine(user.userId, query);
  }

  /** 新建会话 */
  @Post('ai/sessions')
  @RequirePermission(PermissionCode.search)
  createSession(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateSessionDto,
  ) {
    return this.sessions.create(user.userId, dto);
  }

  /** 某个会话的历史消息 */
  @Get('ai/sessions/:id/messages')
  @RequirePermission(PermissionCode.search)
  listSessionMessages(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ) {
    return this.sessions.listMessages(user.userId, id);
  }

  /** 重命名会话 */
  @Patch('ai/sessions/:id')
  @RequirePermission(PermissionCode.search)
  renameSession(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateSessionDto,
  ) {
    return this.sessions.rename(user.userId, id, dto);
  }

  /** 删除会话及其消息 */
  @Delete('ai/sessions/:id')
  @RequirePermission(PermissionCode.search)
  deleteSession(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.sessions.remove(user.userId, id);
  }
}
