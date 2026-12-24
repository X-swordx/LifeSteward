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
import {
  ChatQueryRewriteService,
  type ChatRoutePlan,
} from './chat-query-rewrite.service.js';
import {
  retrieveAndGrade,
  type GradedRetrieve,
} from './agentic-retrieve.js';
import {
  WebSearchService,
  type WebSearchResult,
} from './web-search.service.js';
import { dbRowsToMessages, type WorkingMessage } from './chat-memory.util.js';
import {
  formatGraphContext,
  GraphBuildService,
} from '../pipeline/graph-build.service.js';
import { accessFromUser } from '../document/document-access.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChatSource } from './chat.types.js';
import type { ChatStreamDto } from './dto/chat-stream.dto.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import type {
  ChatEvalHit,
  ChatEvalSnapshot,
} from './eval/eval.types.js';
import {
  updateCurrentTrace,
  withObservation,
  withTraceAttrs,
} from '../observability/langfuse.js';

const EXCERPT_LEN = 200;
const MAX_MODEL_CALLS = 8;
const DEFAULT_TITLE = '新对话';
const QUESTION_TITLE_LEN = 30;

interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

const RETRIEVE_KNOWLEDGE_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'retrieve_knowledge',
    description:
      '检索企业知识库一次（仅当前用户可见文档）并评估是否切题。不会自动再查。首次必须与 retrieve_graph 在同一次并行调用。eval.ok 为 false 时先 rewrite_query，再用新词再调本工具。本轮最多两次。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '适合检索的关键词或短句' },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '条数，默认与请求一致',
        },
      },
      required: ['query'],
    },
  },
};

const RETRIEVE_GRAPH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'retrieve_graph',
    description:
      '检索知识图谱实体与关系（仅当前用户可见文档抽取出的图）。入参必须是短实体名，多个用空格或 / 分隔，例如「发票 / 报销」，不要整句。首次检索知识库时必须与 retrieve_knowledge 在同一次并行调用。图谱只说明实体关系，不能当制度原文。仅当还要查其他实体名时再单独再调。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '短实体名，多个用空格或 / 分隔，不要整句',
        },
      },
      required: ['query'],
    },
  },
};

const REWRITE_QUERY_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'rewrite_query',
    description:
      '根据上次检索评估改写检索词。仅在 retrieve_knowledge 返回 insufficient 后调用，再把返回的 query 交给 retrieve_knowledge。',
    parameters: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: '希望改写时强调的缺口，可空' },
      },
    },
  },
};

const WEB_SEARCH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      '联网搜索公开信息（Bocha）。仅在知识库循环结束后仍 insufficient，或本轮只需公开时效信息时调用。不要用网页替代已切题的知识库资料。',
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

interface TurnState {
  retrieveCount: number;
  lastRetrieve?: GradedRetrieve;
}

type AgentEvalTrace = {
  retrieves: GradedRetrieve[];
  graphUsed: boolean;
  webSnippets: string[];
};

interface TurnToolContext {
  question: string;
  topK: number;
  user: AuthUser;
  emit: (event: unknown) => void;
  persistSources: ChatSource[];
  state: TurnState;
  plan: ChatRoutePlan;
  trace?: AgentEvalTrace;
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
 * SSE 流式问答：意图路由 → 按意图挂载知识库 / 改写 / 图谱 / 联网工具 →
 * 原生 function calling 循环（最多 8 次模型调用、知识库最多两次检索）→
 * 流式转发。不引入 LangChain / AI SDK。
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
    private readonly graph: GraphBuildService,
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

    return withObservation('chat-stream', (update) =>
      withTraceAttrs(
        { userId: user.userId, tags: ['ai-chat', 'agentic-rag'] },
        () => this.runStreamChat(dto, user, res, question, update),
      ),
    );
  }

  private async runStreamChat(
    dto: ChatStreamDto,
    user: AuthUser,
    res: ExpressResponse,
    question: string,
    update: (fields: Record<string, unknown>) => void,
  ): Promise<void> {
    const session = dto.sessionId
      ? await this.sessions.touchTitle(user.userId, dto.sessionId, question)
      : await this.sessions.create(user.userId, {
          title: titleFromQuestion(question),
        });
    updateCurrentTrace({ sessionId: session.id });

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

      this.writeEvent(res, {
        type: 'data-status',
        data: { stage: 'intent', text: '正在识别意图…' },
      });
      const memHitsP = this.longMemory.search(
        user.userId,
        session.id,
        question,
      );
      const plan = await this.queryRewrite.classify(question, history);
      this.writeEvent(res, {
        type: 'data-intent',
        data: {
          intent: plan.intent,
          label: plan.label,
          query: plan.query,
          graphQueries: plan.graphQueries,
          allowRetrieve: plan.allowRetrieve,
          allowGraph: plan.allowGraph,
          allowWeb: plan.allowWeb,
        },
      });

      const memHits = await memHitsP;
      const memoryMsg = this.longMemory.buildSystemMessage(memHits);
      const turn = await this.runAgentTurn({
        question,
        topK: dto.topK ?? 5,
        user,
        plan,
        memoryMsg,
        history,
        emit: (event) => this.writeEvent(res, event),
      });
      const finalAnswer = turn.answer;
      const citedSources = turn.sources;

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

      update({
        input: { question },
        output: { answer: finalAnswer, sources: citedSources },
        metadata: { intent: plan.intent },
      });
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

  private async runAgentTurn(opts: {
    question: string;
    topK: number;
    user: AuthUser;
    plan: ChatRoutePlan;
    memoryMsg: string | null;
    history: WorkingMessage[];
    emit: (event: unknown) => void;
    trace?: AgentEvalTrace;
  }): Promise<{ answer: string; sources: ChatSource[] }> {
    const { question, topK, user, plan, memoryMsg, history, emit, trace } =
      opts;
    const tools = buildToolsForPlan(plan);
    const allowedNames = new Set(tools.map((tool) => tool.function.name));
    const persistSources: ChatSource[] = [];
    const state: TurnState = { retrieveCount: 0 };
    const messages: ChatMessage[] = [
      { role: 'system', content: systemForPlan(plan) },
      ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
      ...history.map((message) => ({
        role:
          message.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: message.content,
      })),
      { role: 'user', content: question },
    ];

    let answerText = '';
    let modelCalls = 0;
    while (modelCalls < MAX_MODEL_CALLS) {
      modelCalls += 1;
      const round = await this.callModelStream(messages, modelCalls, tools, emit);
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
        emit({
          type: 'tool-input-start',
          toolCallId: tc.id,
          toolName: tc.name,
        });
        emit({
          type: 'tool-input-delta',
          toolCallId: tc.id,
          inputTextDelta: tc.arguments,
        });

        const parsed = parseToolArguments(tc.arguments);
        emit({
          type: 'tool-input-available',
          toolCallId: tc.id,
          toolName: tc.name,
          input: parsed.input,
        });

        let output: unknown;
        if (parsed.error) {
          output = { query: '', items: [], error: parsed.error };
        } else if (!allowedNames.has(tc.name)) {
          output = { error: `未知工具：${tc.name}` };
        } else {
          output = await this.runTurnTool(tc.name, parsed.input, {
            question,
            topK,
            user,
            emit,
            persistSources,
            state,
            plan,
            trace,
          });
        }

        emit({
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

    const trimmed = answerText.trim();
    const sources = citedSourcesFor(trimmed, persistSources);
    return { answer: trimmed || '未能生成回答。', sources };
  }

  async runForEval(
    question: string,
    topK: number,
    user: AuthUser,
  ): Promise<ChatEvalSnapshot> {
    const trimmed = question.trim();
    return withObservation('agentic-eval', async (update) => {
      const [plan, memHits] = await Promise.all([
        this.queryRewrite.classify(trimmed, []),
        this.longMemory.search(user.userId, undefined, trimmed),
      ]);
      const trace: AgentEvalTrace = {
        retrieves: [],
        graphUsed: false,
        webSnippets: [],
      };
      const base = {
        question: trimmed,
        intent: plan.intent,
        allowRetrieve: plan.allowRetrieve,
        allowGraph: plan.allowGraph,
        allowWeb: plan.allowWeb,
        graphQueries: plan.graphQueries,
      };
      if (!this.apiKey) {
        const snapshot: ChatEvalSnapshot = {
          ...base,
          answer: '未配置 LLM Key，无法生成回答',
          retrieveCount: 0,
          rewritten: false,
          graphUsed: false,
          webUsed: false,
          rawHits: [],
          gradedHits: [],
          webSnippet: '',
        };
        update({
          input: { question: trimmed },
          output: { answer: snapshot.answer, intent: plan.intent },
        });
        return snapshot;
      }
      const memoryMsg = this.longMemory.buildSystemMessage(memHits);
      const turn = await this.runAgentTurn({
        question: trimmed,
        topK,
        user,
        history: [],
        plan,
        memoryMsg,
        emit: () => undefined,
        trace,
      });
      const last = trace.retrieves.at(-1);
      const snapshot: ChatEvalSnapshot = {
        ...base,
        answer: turn.answer,
        retrieveCount: trace.retrieves.length,
        rewritten: Boolean(last?.eval.retried),
        retryQuery: last?.eval.retryQuery,
        retrieveEval: last?.eval,
        graphUsed: trace.graphUsed,
        webUsed: trace.webSnippets.length > 0,
        rawHits: (last?.rawHits ?? []).map(toEvalHit),
        gradedHits: trace.retrieves.flatMap((r) => r.hits).map(toEvalHit),
        webSnippet: trace.webSnippets.join('\n\n'),
      };
      update({
        input: { question: trimmed },
        output: {
          answer: snapshot.answer,
          intent: plan.intent,
          eval: snapshot.retrieveEval,
        },
        metadata: {
          retrieveCount: snapshot.retrieveCount,
          hitTitles: snapshot.rawHits.map((h) => h.documentTitle),
        },
      });
      return snapshot;
    });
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
    tools: ToolDefinition[],
    onEvent: (event: unknown) => void,
  ): Promise<{
    contentText: string;
    toolCalls: Array<{ id: string; name: string; arguments: string }>;
  }> {
    let response: Response;
    try {
      const body: Record<string, unknown> = {
        model: this.model,
        temperature: 0.2,
        stream: true,
        ...(this.enableThinking ? { enable_thinking: true } : {}),
        messages,
      };
      if (tools.length) {
        body.tools = tools;
        body.tool_choice = 'auto';
        body.parallel_tool_calls = true;
      }
      response = await fetch(
        `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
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

  private async runTurnTool(
    name: string,
    input: Record<string, unknown>,
    ctx: TurnToolContext,
  ): Promise<unknown> {
    if (name === 'retrieve_knowledge') {
      return this.runRetrieveTool(input, ctx);
    }
    if (name === 'rewrite_query') {
      return this.runRewriteTool(input, ctx);
    }
    if (name === 'retrieve_graph') {
      return this.runGraphSearchTool(input, ctx);
    }
    if (name === 'web_search') {
      return this.runWebSearchTool(input, ctx);
    }
    return { error: `未知工具：${name}` };
  }

  private async runRetrieveTool(
    input: Record<string, unknown>,
    ctx: TurnToolContext,
  ): Promise<unknown> {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) {
      return {
        query: '',
        items: [],
        error: '缺少检索词 query',
        insufficient: true,
      };
    }
    if (ctx.state.retrieveCount >= 2) {
      return {
        query,
        items: [],
        insufficient: true,
        error: '本轮知识库最多检索两次，请根据已有评估作答或联网',
      };
    }
    ctx.state.retrieveCount += 1;
    const result = await retrieveAndGrade({
      question: ctx.question,
      query,
      topK: clampTopK(input.topK, ctx.topK),
      user: ctx.user,
      retrieval: this.retrieval,
      rewrite: this.queryRewrite,
      retried: ctx.state.retrieveCount > 1,
      previousQuery: ctx.state.lastRetrieve?.usedQuery,
    });
    ctx.state.lastRetrieve = result;
    ctx.trace?.retrieves.push(result);
    const emit = ctx.emit;
    emit({ type: 'data-eval', data: result.eval });

    if (result.eval.reason === 'error') {
      this.logger.warn(`RAG 检索失败：${result.eval.text}`);
      return {
        query: result.usedQuery,
        items: [],
        error: result.eval.text,
        insufficient: true,
        eval: result.eval,
      };
    }
    if (!result.eval.ok) {
      return packRetrieveResult(
        [],
        result.usedQuery,
        ctx.persistSources,
        emit,
        { insufficient: true, eval: result.eval },
      );
    }
    return packRetrieveResult(
      result.hits,
      result.usedQuery,
      ctx.persistSources,
      emit,
      { eval: result.eval },
    );
  }

  private async runRewriteTool(
    input: Record<string, unknown>,
    ctx: TurnToolContext,
  ): Promise<unknown> {
    const last = ctx.state.lastRetrieve;
    if (!last) {
      return { error: '请先调用 retrieve_knowledge' };
    }
    if (last.eval.ok) {
      return { error: '当前资料已切题，无需改写', query: last.usedQuery };
    }
    ctx.emit({
      type: 'data-status',
      data: { stage: 'rewrite', text: '正在改写检索词…' },
    });
    const retryQuery = await this.queryRewrite.rewriteAfterRetrieve(
      ctx.question,
      last.usedQuery,
      last.grade,
      last.rawHits,
    );
    if (!retryQuery) {
      return {
        error: '无法改写出与上次不同的检索词',
        previousQuery: last.usedQuery,
        reason: last.eval.text,
      };
    }
    return {
      query: retryQuery,
      previousQuery: last.usedQuery,
      reason: last.eval.text,
      focus: typeof input.focus === 'string' ? input.focus : undefined,
    };
  }

  private async runGraphSearchTool(
    input: Record<string, unknown>,
    ctx: TurnToolContext,
  ): Promise<unknown> {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    const keywords = [...ctx.plan.graphQueries, ...(query ? [query] : [])];
    const hit = await this.graph.retrieveForChat(
      keywords,
      8,
      accessFromUser(ctx.user),
    );
    if (ctx.trace) ctx.trace.graphUsed = true;
    ctx.emit({ type: 'data-graph', data: hit });
    return {
      query: hit.query,
      entities: hit.entities,
      relations: hit.relations,
      documents: hit.documents,
      context: formatGraphContext(hit),
      insufficient: !hit.entities.length && !hit.relations.length,
    };
  }

  private async runWebSearchTool(
    input: Record<string, unknown>,
    ctx: TurnToolContext,
  ): Promise<unknown> {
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
    let result: WebSearchResult;
    try {
      result = await this.webSearch.search(query, count);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = { query, items: [], error: message };
    }
    ctx.trace?.webSnippets.push(formatWebSnippet(result));
    return result;
  }
}

function buildToolsForPlan(plan: ChatRoutePlan): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  if (plan.allowRetrieve) {
    tools.push(RETRIEVE_KNOWLEDGE_TOOL, REWRITE_QUERY_TOOL);
  }
  if (plan.allowGraph) {
    tools.push(RETRIEVE_GRAPH_TOOL);
  }
  if (plan.allowWeb) {
    tools.push(WEB_SEARCH_TOOL);
  }
  return tools;
}

function systemForPlan(plan: ChatRoutePlan): string {
  let prompt =
    '你是企业知识库助手，必须按 Agentic RAG 循环作答，不要跳步。' +
    '结合对话历史和记忆里的用户背景，但制度/流程以本轮检索资料为准。' +
    `本轮意图：${plan.label}。`;
  if (plan.allowRetrieve && plan.allowGraph) {
    const graphHint = plan.graphQueries.length
      ? plan.graphQueries.join(' / ')
      : '从问题抽出的短实体名';
    prompt +=
      `知识库建议检索词「${plan.query}」，图谱建议检索词「${graphHint}」。` +
      '第一步必须在同一次回复里并行调用 retrieve_knowledge 和 retrieve_graph，两个都要调：' +
      '不要先查库再决定是否查图，不要只调其中一个，也不要等一个返回再调另一个。' +
      'retrieve_graph 的 query 必须是短实体名（空格或 / 分隔），不要整句。' +
      '循环：① 并行检索；② 若知识库 eval.ok 则用文档 context 作答并标 [n]，图谱只看实体关系、不能当制度原文；' +
      '③ 若 insufficient，先 rewrite_query，再用新词再次 retrieve_knowledge（知识库最多两次）；图谱词变了才再调 retrieve_graph；' +
      '④ 两次后仍不足再考虑联网。eval.ok 后不要再检索、不要改写。不要第三次 retrieve_knowledge。' +
      '图谱为空不要编造关系。不要用记忆替代文档。';
  } else if (plan.allowRetrieve) {
    prompt +=
      `建议检索词「${plan.query}」，可改写成更准的 query。` +
      '循环：① retrieve_knowledge；② 若 eval.ok 则用 context 作答并标 [n]；' +
      '③ 若 insufficient，先 rewrite_query，再用返回的新词再次 retrieve_knowledge（知识库最多两次）；' +
      '④ 两次后仍不足再考虑联网。eval.ok 后不要再检索、不要改写。' +
      '不要第三次 retrieve_knowledge。不要用记忆替代文档。';
  } else {
    prompt += '不要调用 retrieve_knowledge 或 rewrite_query。';
  }
  if (!plan.allowGraph) {
    prompt += '不要调用 retrieve_graph。';
  }
  if (plan.intent === 'chitchat') {
    prompt += '这是闲聊，直接回应，不要调用任何工具。';
  } else if (plan.intent === 'profile') {
    prompt += '这是个人偏好或身份问题，根据记忆回答，不要检索知识库。';
  } else if (plan.intent === 'kb') {
    prompt +=
      '两次检索后仍 insufficient：明确说知识库没有相关内容，禁止编造制度，不要联网。';
  } else if (plan.intent === 'web') {
    prompt += '用 web_search 查公开信息，用标题+链接说明，不要编造。';
  } else if (plan.intent === 'kb_then_web') {
    prompt +=
      '先走完知识库循环；两次后仍 insufficient 再 web_search。联网结果用标题+链接说明，不要把网页写成内部制度。';
  }
  if (!plan.allowWeb) {
    prompt += '不要调用 web_search。';
  }
  prompt += '资料不够就明确说不知道。';
  return prompt;
}

function packRetrieveResult(
  hits: ChunkHit[],
  query: string,
  persistSources: ChatSource[],
  writeEvent: (event: unknown) => void,
  extra: Record<string, unknown> = {},
): unknown {
  const offset = persistSources.length;
  const sources = hits.map((hit, i) => ({
    index: offset + i + 1,
    documentId: hit.documentId,
    documentTitle: hit.documentTitle,
    heading: hit.heading,
    excerpt: excerpt(hit.content),
    score: hit.score,
  }));
  persistSources.push(...sources);
  writeEvent({ type: 'data-sources', data: persistSources });
  for (const source of sources) {
    writeEvent({
      type: 'source-document',
      sourceId: source.documentId,
      mediaType: 'text/markdown',
      title: `[${source.index}] ${source.documentTitle}`,
    });
  }
  return {
    query,
    items: sources.map((source) => ({
      index: source.index,
      documentId: source.documentId,
      documentTitle: source.documentTitle,
      heading: source.heading,
      excerpt: source.excerpt,
    })),
    context: hits
      .map((hit, i) => {
        const source = sources[i];
        const heading = hit.heading ? ` / ${hit.heading}` : '';
        const snippet =
          hit.content.length > 800
            ? `${hit.content.slice(0, 800)}...`
            : hit.content;
        return `[${source.index}] ${hit.documentTitle}${heading}\n${snippet}`;
      })
      .join('\n\n'),
    ...extra,
  };
}

function clampTopK(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(Math.max(Math.trunc(value), 1), 10);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(Math.trunc(parsed), 1), 10);
    }
  }
  return fallback;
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

function formatWebSnippet(web: WebSearchResult): string {
  if (web.error) return web.error;
  if (!web.items.length) return '无结果。';
  return web.items
    .map((hit) => `${hit.title}\n${hit.url}\n${hit.snippet}`)
    .join('\n\n');
}

function toEvalHit(hit: ChunkHit): ChatEvalHit {
  const text = hit.content.replace(/\s+/g, ' ').trim();
  return {
    documentId: hit.documentId,
    documentTitle: hit.documentTitle,
    heading: hit.heading,
    score: hit.score,
    excerpt: text.length > 400 ? `${text.slice(0, 400)}...` : text,
  };
}
