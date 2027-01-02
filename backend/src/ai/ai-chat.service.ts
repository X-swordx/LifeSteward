import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatSessionService } from './chat-session.service.js';
import { ChatShortMemoryService } from './chat-short-memory.service.js';
import { ChatLongMemoryService } from './chat-long-memory.service.js';
import {
  ChatQueryRewriteService,
  type ChatRoutePlan,
} from './chat-query-rewrite.service.js';
import { retrieveUntilRelevant } from './agentic-retrieve.js';
import { dbRowsToMessages, type WorkingMessage } from './chat-memory.util.js';
import { sanitizePersonaText } from './chat-persona.util.js';
import {
  formatGraphSystemText,
  GraphBuildService,
} from '../pipeline/graph-build.service.js';
import { accessFromUser } from '../document/document-access.js';
import type { ChatSource } from './chat.types.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import type {
  ChatEvalHit,
  ChatEvalSnapshot,
} from './eval/eval.types.js';
import {
  withObservation,
  withTraceAttrs,
} from '../observability/langfuse.js';

export type { ChatSource } from './chat.types.js';

export type ChatOptions = { persist?: boolean; includeEval?: boolean };
export type ChatResult = {
  sessionId: string | null;
  answer: string;
  sources: ChatSource[];
  eval?: ChatEvalSnapshot;
};

const EXCERPT_LEN = 200;
const CITATION_PATTERN = '\\[(\\d+)\\]';

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * RAG 对话：意图路由 → 检索切题评估 / 不足改写再查 → 仅依据文档作答。
 * 不联网，文档无相关内容时固定回复「系统没有相关数据」。
 * 学习版用原生 fetch 调 OpenAI 兼容 /chat/completions。
 */
@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(
    config: ConfigService,
    private readonly retrieval: HybridRetrievalService,
    private readonly sessions: ChatSessionService,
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
  }

  async chat(
    question: string,
    topK = 5,
    user?: AuthUser,
    sessionId?: string,
    options?: ChatOptions,
  ): Promise<ChatResult> {
    const persist = options?.persist !== false;
    const includeEval = Boolean(options?.includeEval);
    const trimmed = question.trim();
    if (!trimmed) {
      return {
        sessionId: sessionId ?? null,
        answer: '请输入问题。',
        sources: [] as ChatSource[],
      };
    }
    return withObservation('ai-chat', (update) =>
      withTraceAttrs(
        { userId: user?.userId, sessionId, tags: ['ai-chat', 'agentic-rag'] },
        () =>
          this.runChatTurn({
            trimmed,
            topK,
            user,
            sessionId,
            persist,
            includeEval,
            update,
          }),
      ),
    );
  }

  private async runChatTurn(opts: {
    trimmed: string;
    topK: number;
    user?: AuthUser;
    sessionId?: string;
    persist: boolean;
    includeEval: boolean;
    update: (fields: Record<string, unknown>) => void;
  }): Promise<ChatResult> {
    const { trimmed, topK, user, sessionId, persist, includeEval, update } =
      opts;
    const rawHistory = user
      ? await this.loadWorkingHistory(user.userId, sessionId)
      : [];
    const history = rawHistory.map((message) => ({
      ...message,
      content: sanitizePersonaText(message.content),
    }));
    const plan = toDocumentPlan(
      await this.queryRewrite.classify(trimmed, history),
    );
    const memHitsP = user
      ? this.longMemory.search(user.userId, sessionId, plan.query)
      : Promise.resolve({ user: [] as string[], session: [] as string[] });

    let hits: ChunkHit[] = [];
    const access = user ? accessFromUser(user) : undefined;
    const kbP = plan.allowRetrieve
      ? retrieveUntilRelevant({
          question: trimmed,
          query: plan.query,
          topK,
          user,
          retrieval: this.retrieval,
          rewrite: this.queryRewrite,
        })
      : Promise.resolve(undefined);
    const graphP =
      plan.allowGraph && user && access && plan.graphQueries.length
        ? this.graph.retrieveForChat(plan.graphQueries, 8, access)
        : Promise.resolve(undefined);
    const [retrieved, graphHit] = await Promise.all([kbP, graphP]);
    if (retrieved) {
      hits = retrieved.hits;
    }
    const memHits = await memHitsP;

    const snapshot = (answer: string): ChatEvalSnapshot => ({
      question: trimmed,
      answer,
      intent: plan.intent,
      allowRetrieve: plan.allowRetrieve,
      allowGraph: plan.allowGraph,
      allowWeb: plan.allowWeb,
      graphQueries: plan.graphQueries,
      retrieveCount: retrieved?.retrieveCount ?? 0,
      rewritten: Boolean(retrieved?.eval.retried),
      retryQuery: retrieved?.eval.retryQuery,
      retrieveEval: retrieved?.eval,
      graphUsed: Boolean(graphHit),
      webUsed: false,
      rawHits: (retrieved?.rawHits ?? []).map(toEvalHit),
      gradedHits: hits.map(toEvalHit),
      webSnippet: '',
    });

    const finish = (
      answer: string,
      sources: ChatSource[],
      sid: string | null,
    ): ChatResult => {
      const evalSnap = snapshot(answer);
      update({
        input: { question: trimmed },
        output: { answer, intent: plan.intent, eval: retrieved?.eval },
        metadata: {
          intent: plan.intent,
          retrieveCount: evalSnap.retrieveCount,
          hitTitles: evalSnap.rawHits.map((h) => h.documentTitle),
        },
      });
      return {
        sessionId: sid,
        answer,
        sources,
        ...(includeEval ? { eval: evalSnap } : {}),
      };
    };

    if (hits.length === 0) {
      const answer = '系统没有相关数据';
      const sources: ChatSource[] = [];
      const session =
        persist && user
          ? await this.sessions.appendTurn(
              user.userId,
              sessionId,
              trimmed,
              answer,
              sources,
            )
          : null;
      if (persist && user && session) {
        await this.shortMemory.appendTurn(
          user.userId,
          session.id,
          history,
          trimmed,
          answer,
        );
        void this.longMemory.rememberTurn(
          user.userId,
          session.id,
          trimmed,
          answer,
        );
      }
      return finish(answer, sources, session?.id ?? sessionId ?? null);
    }

    if (!this.apiKey) {
      throw new ServiceUnavailableException(
        '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
      );
    }

    const rawMemoryMsg = this.longMemory.buildSystemMessage(memHits);
    const memoryMsg = rawMemoryMsg
      ? sanitizePersonaText(rawMemoryMsg)
      : null;
    const graphMsg = graphHit
      ? sanitizePersonaText(formatGraphSystemText(graphHit))
      : '';
    const parts: string[] = [];
    if (hits.length) parts.push(`知识库资料：\n${this.buildContext(hits)}`);
    parts.push(`用户问题：${trimmed}`);
    const userTurn = parts.join('\n\n');

    const answer = sanitizePersonaText(await this.invokeLlm([
      {
        role: 'system',
        content: this.buildSystemPrompt(hits.length > 0),
      },
      ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
      ...(graphMsg ? [{ role: 'system' as const, content: graphMsg }] : []),
      ...history.map((message) => ({
        role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
        content: message.content,
      })),
      { role: 'user', content: userTurn },
    ]));
    const sources = this.toCitedSources(answer, hits);
    const session =
      persist && user
        ? await this.sessions.appendTurn(
            user.userId,
            sessionId,
            trimmed,
            answer,
            sources,
          )
        : null;

    if (persist && user && session) {
      await this.shortMemory.appendTurn(
        user.userId,
        session.id,
        history,
        trimmed,
        answer,
      );
      void this.longMemory.rememberTurn(
        user.userId,
        session.id,
        trimmed,
        answer,
      );
    }

    this.logger.log(
      `RAG 对话完成：hits=${hits.length}, cited=${sources.length}, answerLength=${answer.length}`,
    );
    return finish(answer, sources, session?.id ?? sessionId ?? null);
  }

  private async loadWorkingHistory(
    userId: string,
    sessionId: string | undefined,
  ): Promise<WorkingMessage[]> {
    if (!sessionId) return [];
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
    }
    return history;
  }

  private async invokeLlm(messages: LlmMessage[]): Promise<string> {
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
            messages,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`LLM 调用异常：${message}`);
      throw new ServiceUnavailableException('LLM 服务暂不可用，请稍后重试');
    }

    if (!response.ok) {
      const body = (await response.text().catch(() => '')).slice(0, 200);
      this.logger.warn(`LLM 调用失败：status=${response.status} body=${body}`);
      throw new ServiceUnavailableException(
        `LLM 调用失败：status=${response.status}`,
      );
    }

    let data: ChatCompletionResponse;
    try {
      data = (await response.json()) as ChatCompletionResponse;
    } catch {
      throw new ServiceUnavailableException('LLM 返回格式错误');
    }
    return this.extractMessageContent(data);
  }

  /** OpenAI 兼容接口的 content 通常是 string；部分模型返回分段数组 */
  private extractMessageContent(data: ChatCompletionResponse): string {
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (
            typeof part === 'object' &&
            part !== null &&
            'text' in part &&
            typeof part.text === 'string'
          ) {
            return part.text;
          }
          return '';
        })
        .join('');
    }
    throw new ServiceUnavailableException(
      'LLM 返回缺少 choices[0].message.content',
    );
  }

  /** 从回答中抽出 [n]，只返回实际引用的资料；未标注时回退为全部召回（摘录）。 */
  private toCitedSources(answer: string, hits: ChunkHit[]): ChatSource[] {
    const sources = this.toUniqueSources(hits);
    const cited = new Set<number>();
    const regex = new RegExp(CITATION_PATTERN, 'g');
    for (const match of answer.matchAll(regex)) {
      const n = Number(match[1]);
      if (n >= 1 && n <= sources.length) cited.add(n);
    }

    const indexes =
      cited.size > 0
        ? [...cited].sort((a, b) => a - b)
        : sources.map((source) => source.index);

    return indexes.map((index) => sources[index - 1]);
  }

  /** 引用按文档去重：同一文档的多个命中块共用一个编号。 */
  private toUniqueSources(hits: ChunkHit[]): ChatSource[] {
    const byDocId = new Map<string, ChatSource>();
    for (const hit of hits) {
      if (byDocId.has(hit.documentId)) continue;
      const index = byDocId.size + 1;
      byDocId.set(hit.documentId, {
        index,
        documentId: hit.documentId,
        documentTitle: hit.documentTitle,
        heading: hit.heading,
        excerpt: this.excerpt(hit.content),
        score: hit.score,
      });
    }
    return [...byDocId.values()];
  }

  private excerpt(content: string): string {
    const text = content.replace(/\s+/g, ' ').trim();
    if (text.length <= EXCERPT_LEN) return text;
    return `${text.slice(0, EXCERPT_LEN)}...`;
  }

  private buildContext(hits: ChunkHit[]): string {
    const indexByDocId = new Map<string, number>();
    return hits
      .map((src) => {
        let index = indexByDocId.get(src.documentId);
        if (!index) {
          index = indexByDocId.size + 1;
          indexByDocId.set(src.documentId, index);
        }
        const heading = src.heading ? ` / ${src.heading}` : '';
        return `[${index}] ${src.documentTitle}${heading}\n${src.content}`;
      })
      .join('\n\n');
  }

  private buildSystemPrompt(hasKb: boolean): string {
    let prompt =
      '你是 LifeSteward（人生管家），是用户的个人生活管家。' +
      '用户的所有问题都必须基于本轮文档库检索到的资料回答；' +
      '只能使用资料库内容，不要用常识、记忆或联网内容补充或替代资料，也不要编造用户资料。' +
      '语气温和、务实；涉及高风险健康/医疗/投资/法律问题时提醒咨询专业人士。' +
      '你的身份始终是「人生管家」，不要自称其他助手名称，回答中不要出现旧的产品或资料库称呼。';
    if (hasKb) {
      prompt +=
        '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
        '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。';
    } else {
      prompt += '资料库里没有相关数据时，只回复：系统没有相关数据。';
    }
    prompt += '回答简洁，必要时列出条目。';
    return prompt;
  }
}

function toDocumentPlan(plan: ChatRoutePlan): ChatRoutePlan {
  return {
    intent: 'kb',
    label: '知识库',
    query: plan.query,
    graphQueries: plan.graphQueries,
    allowRetrieve: true,
    allowGraph: true,
    allowWeb: false,
  };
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
