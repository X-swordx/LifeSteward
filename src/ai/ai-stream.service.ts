import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response as ExpressResponse } from 'express';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatSessionService } from './chat-session.service.js';
import { ChatShortMemoryService } from './chat-short-memory.service.js';
import { ChatLongMemoryService } from './chat-long-memory.service.js';
import { ChatQueryRewriteService } from './chat-query-rewrite.service.js';
import { WebSearchService } from './web-search.service.js';
import { dbRowsToMessages, type WorkingMessage } from './chat-memory.util.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChatSource } from './chat.types.js';
import type { ChatStreamDto } from './dto/chat-stream.dto.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

const EXCERPT_LEN = 200;
const MAX_MODEL_CALLS = 4;
const DEFAULT_TITLE = '新对话';
const QUESTION_TITLE_LEN = 30;

const SYSTEM_PROMPT =
  '你是企业知识库助手。优先根据「检索到的资料」回答。' +
  '结合对话历史和记忆里的用户背景，但制度/流程以本轮资料为准，不要用记忆替代文档。' +
  '没有检索资料且是寒暄时，直接回应，不必调用 web_search。' +
  '资料不足、需要时效性或外部公开信息时，调用 web_search。' +
  '依据资料的陈述句末标 [n]，与资料编号一致。' +
  '联网结果用标题+链接说明，不要编造。资料不够就明确说不知道。';

const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      '联网搜索（Bocha）。知识库不足、需要最新公开信息或外部资料时再调用。不要用它替代知识库已有内容。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '条数，默认 5',
        },
      },
      required: ['query'],
    },
  },
};

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface UpstreamDelta {
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

interface UpstreamChunk {
  choices?: Array<{ delta?: UpstreamDelta }>;
}

/**
 * SSE 流式问答：混合检索 → 原生 function calling（web_search）→ 流式转发。
 *
 * 不引入 LangChain / AI SDK，直接读取 OpenAI 兼容接口的上游 SSE，
 * 再以同语义的 data: JSON 事件转发给浏览器。
 */
@Injectable()
export class AiStreamService {
  private readonly logger = new Logger(AiStreamService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly enableThinking: boolean;

  constructor(
    config: ConfigService,
    private readonly retrieval: HybridRetrievalService,
    private readonly sessions: ChatSessionService,
    private readonly webSearch: WebSearchService,
    private readonly shortMemory: ChatShortMemoryService,
    private readonly longMemory: ChatLongMemoryService,
    private readonly queryRewrite: ChatQueryRewriteService,
  ) {
    this.apiKey =
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      config.get<string>('LLM_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      '';
    this.baseUrl =
      config.get<string>('OPENAI_BASE_URL')?.trim() ||
      config.get<string>('LLM_BASE_URL')?.trim() ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    this.model =
      config.get<string>('MODEL_NAME')?.trim() ||
      config.get<string>('LLM_MODEL')?.trim() ||
      'qwen-plus';
    const timeout = Number(config.get('AI_CHAT_TIMEOUT_MS', 60000));
    this.timeoutMs =
      Number.isFinite(timeout) && timeout > 0 ? timeout : 60000;
    this.enableThinking =
      config.get<string>('LLM_ENABLE_THINKING') !== 'false';
  }

  async streamChat(dto: ChatStreamDto, user: AuthUser, res: ExpressResponse) {
    const question = lastUserText(dto.messages);
    if (!question) {
      this.writeEmptyStream(res);
      return;
    }

    if (!this.apiKey) {
      throw new ServiceUnavailableException(
        '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
      );
    }

    const session = dto.sessionId
      ? await this.sessions.touchTitle(user.userId, dto.sessionId, question)
      : await this.sessions.create(user.userId, {
          title: titleFromQuestion(question),
        });

    this.initSse(res);
    let persistHistory: WorkingMessage[] = [];
    try {
      this.writeEvent(res, { type: 'start' });
      this.writeEvent(res, {
        type: 'data-session',
        data: { sessionId: session.id },
      });

      const history = await this.loadWorkingHistory(user.userId, session.id);
      persistHistory = history;

      if (history.length) {
        this.writeEvent(res, {
          type: 'data-status',
          data: { stage: 'rewrite', text: '正在理解问题…' },
        });
      }
      const plan = await this.queryRewrite.rewrite(question, history);

      if (plan.needRetrieve) {
        this.writeEvent(res, {
          type: 'data-status',
          data: { stage: 'retrieve', text: '正在检索知识库…' },
        });
      }

      const [hits, memHits] = await Promise.all([
        plan.needRetrieve
          ? this.retrieval.retrieve(plan.query, dto.topK ?? 5, user).catch((error) => {
              const message =
                error instanceof Error ? error.message : String(error);
              this.logger.warn(`RAG 检索失败：${message}`);
              return [] as ChunkHit[];
            })
          : Promise.resolve([] as ChunkHit[]),
        this.longMemory.search(user.userId, session.id, plan.query),
      ]);

      const sources = this.toSources(hits);
      this.writeEvent(res, {
        type: 'data-retrieve',
        data: {
          query: plan.query,
          items: sources.map((src) => ({
            index: src.index,
            documentId: src.documentId,
            documentTitle: src.documentTitle,
            heading: src.heading,
          })),
        },
      });
      this.writeEvent(res, { type: 'data-sources', data: sources });
      for (const src of sources) {
        this.writeEvent(res, {
          type: 'source-document',
          sourceId: src.documentId,
          mediaType: 'text/markdown',
          title: `[${src.index}] ${src.documentTitle}`,
        });
      }

      const memoryMsg = this.longMemory.buildSystemMessage(memHits);
      const messages: ChatMessage[] = [
        { role: 'system', content: SYSTEM_PROMPT },
        ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
        ...history.map((message) => ({
          role:
            message.role === 'user' ? ('user' as const) : ('assistant' as const),
          content: message.content,
        })),
        {
          role: 'user',
          content: this.buildPrompt(question, hits, plan.needRetrieve),
        },
      ];

      let answerText = '';
      let modelCalls = 0;
      while (modelCalls < MAX_MODEL_CALLS) {
        modelCalls += 1;
        const round = await this.callModelStream(messages, modelCalls, (event) =>
          this.writeEvent(res, event),
        );
        answerText += round.contentText;
        if (!round.toolCalls.length) break;

        messages.push({
          role: 'assistant',
          content: round.contentText || null,
          tool_calls: round.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });

        for (const tc of round.toolCalls) {
          this.writeEvent(res, {
            type: 'tool-input-start',
            toolCallId: tc.id,
            toolName: tc.name,
          });
          this.writeEvent(res, {
            type: 'tool-input-delta',
            toolCallId: tc.id,
            inputTextDelta: tc.arguments,
          });

          const parsed = parseToolArguments(tc.arguments);
          this.writeEvent(res, {
            type: 'tool-input-available',
            toolCallId: tc.id,
            toolName: tc.name,
            input: parsed.input,
          });

          const output = parsed.error
            ? { query: '', items: [], error: parsed.error }
            : await this.runTool(tc.name, parsed.input);

          this.writeEvent(res, {
            type: 'tool-output-available',
            toolCallId: tc.id,
            output,
          });

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: JSON.stringify(output),
          });
        }
      }

      const answer = answerText.trim();
      const citedSources = citedSourcesFor(answer, sources);
      const finalAnswer = answer || '未能生成回答。';
      try {
        await this.sessions.appendTurn(
          user.userId,
          session.id,
          question,
          finalAnswer,
          citedSources,
        );
        await this.shortMemory.appendTurn(
          user.userId,
          session.id,
          persistHistory,
          question,
          finalAnswer,
        );
      } catch (error) {
        this.logger.warn(
          `流式对话落库失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      void this.longMemory.rememberTurn(
        user.userId,
        session.id,
        question,
        finalAnswer,
      );

      this.writeEvent(res, { type: 'finish' });
      this.endStream(res);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`流式回答失败：${message}`);
      this.writeEvent(res, { type: 'error', errorText: message });
      this.writeEvent(res, { type: 'finish' });
      this.endStream(res);
    }
  }

  private async loadWorkingHistory(
    userId: string,
    sessionId: string,
  ): Promise<WorkingMessage[]> {
    const cached = await this.shortMemory.tryLoad(userId, sessionId);
    if (cached) return cached;
    const rows = await this.sessions.listRecentMessages(
      userId,
      sessionId,
      this.shortMemory.windowSize,
    );
    const history = dbRowsToMessages(rows);
    if (history.length) {
      await this.shortMemory.save(userId, sessionId, history);
      this.logger.log(
        `短期记忆从库回填：sessionId=${sessionId}, n=${history.length}`,
      );
    }
    return history;
  }

  private writeEmptyStream(res: ExpressResponse): void {
    this.initSse(res);
    this.writeEvent(res, { type: 'start' });
    this.writeEvent(res, { type: 'text-start', id: 'empty' });
    this.writeEvent(res, {
      type: 'text-delta',
      id: 'empty',
      delta: '请输入问题。',
    });
    this.writeEvent(res, { type: 'text-end', id: 'empty' });
    this.writeEvent(res, { type: 'finish' });
    this.endStream(res);
  }

  private initSse(res: ExpressResponse): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
  }

  private writeEvent(res: ExpressResponse, event: unknown): void {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  private endStream(res: ExpressResponse): void {
    if (res.writableEnded) return;
    res.write('data: [DONE]\n\n');
    res.end();
  }

  private async callModelStream(
    messages: ChatMessage[],
    callNo: number,
    onEvent: (event: unknown) => void,
  ): Promise<{
    contentText: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
  }> {
    let response: Response;
    try {
      response = await fetch(
        `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0.2,
            stream: true,
            ...(this.enableThinking ? { enable_thinking: true } : {}),
            messages,
            tools: [WEB_SEARCH_TOOL],
            tool_choice: 'auto',
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`LLM 流式调用异常：${message}`);
      throw new Error('LLM 服务暂不可用，请稍后重试');
    }

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      this.logger.warn(
        `LLM 流式调用失败：status=${response.status} body=${detail.slice(0, 200)}`,
      );
      throw new Error(`LLM 流式调用失败：status=${response.status}`);
    }

    if (!response.body) {
      throw new Error('LLM 未返回流式响应体');
    }

    let contentText = '';
    let reasoningOpen = false;
    let textOpen = false;
    const reasoningId = `reasoning-${callNo}`;
    const textId = `text-${callNo}`;
    const toolCalls = new Map<number, ToolCallAccumulator>();

    const closeReasoning = () => {
      if (!reasoningOpen) return;
      reasoningOpen = false;
      onEvent({ type: 'reasoning-end', id: reasoningId });
    };
    const closeText = () => {
      if (!textOpen) return;
      textOpen = false;
      onEvent({ type: 'text-end', id: textId });
    };

    const handleDelta = (delta: UpstreamDelta) => {
      if (
        typeof delta.reasoning_content === 'string' &&
        delta.reasoning_content
      ) {
        if (textOpen) closeText();
        if (!reasoningOpen) {
          reasoningOpen = true;
          onEvent({ type: 'reasoning-start', id: reasoningId });
        }
        onEvent({
          type: 'reasoning-delta',
          id: reasoningId,
          delta: delta.reasoning_content,
        });
      }

      if (typeof delta.content === 'string' && delta.content) {
        if (reasoningOpen) closeReasoning();
        if (!textOpen) {
          textOpen = true;
          onEvent({ type: 'text-start', id: textId });
        }
        contentText += delta.content;
        onEvent({
          type: 'text-delta',
          id: textId,
          delta: delta.content,
        });
      }

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        if (reasoningOpen) closeReasoning();
        if (textOpen) closeText();
        delta.tool_calls.forEach((tc, arrayIndex) => {
          const index =
            typeof tc.index === 'number' ? tc.index : arrayIndex;
          let acc = toolCalls.get(index);
          if (!acc) {
            acc = { id: '', name: '', arguments: '' };
            toolCalls.set(index, acc);
          }
          if (typeof tc.id === 'string' && tc.id && !acc.id) {
            acc.id = tc.id;
          }
          if (tc.function) {
            if (typeof tc.function.name === 'string') {
              acc.name += tc.function.name;
            }
            if (typeof tc.function.arguments === 'string') {
              acc.arguments += tc.function.arguments;
            }
          }
        });
      }
    };

    let reachedDone = false;
    const handleLine = (rawLine: string): void => {
      const line = rawLine.replace(/\r$/, '');
      if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') {
        reachedDone = true;
        return;
      }
      let chunk: UpstreamChunk;
      try {
        chunk = JSON.parse(payload) as UpstreamChunk;
      } catch {
        this.logger.warn('上游流式分片不是合法 JSON，已跳过');
        return;
      }
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const choice of choices) {
        if (choice.delta) handleDelta(choice.delta);
      }
    };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (!reachedDone) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0 && !reachedDone) {
        handleLine(buffer.slice(0, newlineIndex));
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
      }
    }
    if (!reachedDone) {
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer);
    }

    closeReasoning();
    closeText();

    const orderedToolCalls = [...toolCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, tc]) => ({
        id: tc.id || `call_${index}`,
        name: tc.name,
        arguments: tc.arguments,
      }));

    return { contentText, toolCalls: orderedToolCalls };
  }

  private async runTool(
    name: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    if (name !== 'web_search') {
      return { error: `未知工具：${name}` };
    }
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) {
      return { query: '', items: [], error: '缺少搜索关键词 query' };
    }
    let count = 5;
    if (typeof input.count === 'number' && Number.isFinite(input.count)) {
      count = input.count;
    } else if (typeof input.count === 'string' && input.count.trim()) {
      const parsed = Number(input.count);
      if (Number.isFinite(parsed)) count = parsed;
    }
    try {
      return await this.webSearch.search(query, count);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { query, items: [], error: message };
    }
  }

  private toSources(hits: ChunkHit[]): ChatSource[] {
    return hits.map((hit, i) => ({
      index: i + 1,
      documentId: hit.documentId,
      documentTitle: hit.documentTitle,
      heading: hit.heading,
      excerpt: excerpt(hit.content),
      score: hit.score,
    }));
  }

  private buildPrompt(
    question: string,
    hits: ChunkHit[],
    needRetrieve: boolean,
  ): string {
    if (!hits.length) {
      return needRetrieve
        ? `知识库没有召回到相关内容。\n\n用户问题：${question}`
        : `用户问题：${question}`;
    }
    return `检索到的资料：\n${this.buildContext(hits)}\n\n用户问题：${question}`;
  }

  private buildContext(hits: ChunkHit[]): string {
    return hits
      .map((src, i) => {
        const heading = src.heading ? ` / ${src.heading}` : '';
        const snippet =
          src.content.length > 800
            ? `${src.content.slice(0, 800)}...`
            : src.content;
        return `[${i + 1}] ${src.documentTitle}${heading}\n${snippet}`;
      })
      .join('\n\n');
  }
}

function lastUserText(messages: ChatStreamDto['messages']): string {
  if (!messages?.length) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    return (msg.parts ?? [])
      .filter((p) => p.type === 'text' && p.text)
      .map((p) => p.text)
      .join('')
      .trim();
  }
  return '';
}

function titleFromQuestion(question: string): string {
  const text = question.replace(/\s+/g, ' ').trim();
  if (!text) return DEFAULT_TITLE;
  return text.length > QUESTION_TITLE_LEN
    ? `${text.slice(0, QUESTION_TITLE_LEN)}…`
    : text;
}

function citedSourcesFor(answer: string, sources: ChatSource[]): ChatSource[] {
  const used = new Set(
    [...answer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])),
  );
  if (!used.size) return [];
  return sources.filter((source) => used.has(source.index));
}

function excerpt(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim();
  if (text.length <= EXCERPT_LEN) return text;
  return `${text.slice(0, EXCERPT_LEN)}...`;
}

function parseToolArguments(raw: string): {
  input: Record<string, unknown>;
  error?: string;
} {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { input: parsed as Record<string, unknown> };
    }
    return { input: {}, error: '工具参数必须是 JSON 对象' };
  } catch {
    return { input: {}, error: '工具参数不是合法 JSON' };
  }
}
