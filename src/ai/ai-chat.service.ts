import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatSessionService } from './chat-session.service.js';
import type { ChatSource } from './chat.types.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

export type { ChatSource } from './chat.types.js';

const EXCERPT_LEN = 200;
const CITATION_PATTERN = '\\[(\\d+)\\]';

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

/**
 * RAG 对话：kh_chunk 混合检索（关键词 + 向量 + RRF + rerank）→ LLM 作答。
 *
 * 学习版用原生 fetch 调 OpenAI 兼容 /chat/completions，不引入 LangChain。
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
  ): Promise<{
    sessionId: string | null;
    answer: string;
    sources: ChatSource[];
  }> {
    const trimmed = question.trim();
    if (!trimmed) {
      return {
        sessionId: sessionId ?? null,
        answer: '请输入问题。',
        sources: [] as ChatSource[],
      };
    }

    const hits = await this.retrieval.retrieve(trimmed, topK, user);
    if (!hits.length) {
      const answer = '知识库里没有相关内容。';
      const sources: ChatSource[] = [];
      const session = user
        ? await this.sessions.appendTurn(
            user.userId,
            sessionId,
            trimmed,
            answer,
            sources,
          )
        : null;
      return {
        sessionId: session?.id ?? sessionId ?? null,
        answer,
        sources,
      };
    }

    if (!this.apiKey) {
      throw new ServiceUnavailableException(
        '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
      );
    }

    const context = this.buildContext(hits);
    const answer = await this.invokeLlm(trimmed, context);
    const sources = this.toCitedSources(answer, hits);
    const session = user
      ? await this.sessions.appendTurn(
          user.userId,
          sessionId,
          trimmed,
          answer,
          sources,
        )
      : null;
    this.logger.log(
      `RAG 对话完成：hits=${hits.length}, cited=${sources.length}, answerLength=${answer.length}`,
    );
    return {
      sessionId: session?.id ?? sessionId ?? null,
      answer,
      sources,
    };
  }

  private async invokeLlm(question: string, context: string): Promise<string> {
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
            messages: [
              {
                role: 'system',
                content:
                  '你是企业知识库助手。只根据「检索到的资料」回答用户问题。' +
                  '若资料不足以回答，明确说不知道，不要编造。' +
                  '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
                  '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。' +
                  '回答简洁，必要时列出条目。',
              },
              {
                role: 'user',
                content: `检索到的资料：\n${context}\n\n用户问题：${question}`,
              },
            ],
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
    const cited = new Set<number>();
    const regex = new RegExp(CITATION_PATTERN, 'g');
    for (const match of answer.matchAll(regex)) {
      const n = Number(match[1]);
      if (n >= 1 && n <= hits.length) cited.add(n);
    }

    const indexes =
      cited.size > 0
        ? [...cited].sort((a, b) => a - b)
        : hits.map((_, i) => i + 1);

    return indexes.map((index) => this.toSource(index, hits[index - 1]));
  }

  private toSource(index: number, hit: ChunkHit): ChatSource {
    return {
      index,
      documentId: hit.documentId,
      documentTitle: hit.documentTitle,
      heading: hit.heading,
      excerpt: this.excerpt(hit.content),
      score: hit.score,
    };
  }

  private excerpt(content: string): string {
    const text = content.replace(/\s+/g, ' ').trim();
    if (text.length <= EXCERPT_LEN) return text;
    return `${text.slice(0, EXCERPT_LEN)}...`;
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
