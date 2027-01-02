import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { extractCompletionContent, parseJsonObject } from './chat-json.util.js';
import { sanitizePersonaText } from './chat-persona.util.js';

const memorySchema = z.object({
  write_user: z.boolean(),
  write_session: z.boolean(),
  reason: z.string(),
});

const CLASSIFIER_PROMPT =
  '你是 LifeSteward（人生管家）的记忆分类器。判断本轮是否有「新事实」要写入 Mem0。\n' +
  '\n' +
  '## user 层（跨会话）\n' +
  '- 用户身份、职业、居住地、家庭或社交关系自称\n' +
  '- 长期目标与偏好：减重/健身目标、作息习惯、饮食禁忌、回答风格（如答短一点、回答带示例）\n' +
  '- 持久约束：过敏、慢性病、语言、称呼\n' +
  '\n' +
  '## session 层（仅当前会话）\n' +
  '- 正在推进的事项、这次要整理或记录的内容、已确认的下一步\n' +
  '- 用户说「这次」「本轮」的上下文\n' +
  '\n' +
  '## 均不写入\n' +
  '- 寒暄、致谢、纯确认\n' +
  '- 助手根据资料库/检索资料说出的原文、条目、负责人或时间（那是资料事实，不是用户记忆）\n' +
  '- 文档检索结果、引用编号 [n]\n' +
  '- 无信息增量的复述\n' +
  '\n' +
  '## 原则\n' +
  '1. 资料库内容永远不要写成 user 记忆\n' +
  '2. 「这次先看体检报告第三节」→ session，不要标成 user\n' +
  '3. user 与 session 可同时为 true\n' +
  '4. 一次性提问且未产生需跨轮记住的约定 → 均为 false\n' +
  '\n' +
  '只输出 JSON：{"write_user":true|false,"write_session":true|false,"reason":"一句话分类理由"}，不要输出解释或其他文字';

const ADD_INSTRUCTIONS =
  '只用用户说的话抽取记忆，一句完整中文。' +
  '只保存身份、目标、偏好、约束，或用户声明的本轮任务。' +
  '不要保存资料原文、具体条目、时间点、人名或引用编号。' +
  '不要译成英文。';

const MEMORY_FOOTER =
  '以上仅作背景，涉及用户保存的资料时以本轮检索资料为准，不要用记忆替代原文。';

export type LongMemoryHits = {
  user: string[];
  session: string[];
};

/**
 * 对话长期记忆（Mem0 REST，原生 fetch）。未配置 MEM0_API_KEY 时全部跳过。
 * 记忆只用于改写问题和补上下文，不作资料事实来源。
 */
@Injectable()
export class ChatLongMemoryService {
  private readonly logger = new Logger(ChatLongMemoryService.name);
  private readonly mem0Key: string;
  private readonly host: string;
  private readonly topK: number;
  private readonly llmApiKey: string;
  private readonly llmBaseUrl: string;
  private readonly llmModel: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    this.mem0Key = config.get<string>('MEM0_API_KEY')?.trim() || '';
    this.host = (
      config.get<string>('MEM0_HOST')?.trim() || 'https://api.mem0.ai'
    ).replace(/\/+$/, '');
    const topK = Number(config.get('MEM0_TOP_K', 5));
    this.topK = Number.isFinite(topK) && topK > 0 ? Math.trunc(topK) : 5;

    this.llmApiKey =
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      config.get<string>('LLM_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      '';
    this.llmBaseUrl =
      config.get<string>('OPENAI_BASE_URL')?.trim() ||
      config.get<string>('LLM_BASE_URL')?.trim() ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    this.llmModel =
      config.get<string>('MODEL_NAME')?.trim() ||
      config.get<string>('LLM_MODEL')?.trim() ||
      'qwen-plus';
    const timeout = Number(config.get('AI_CHAT_TIMEOUT_MS', 60000));
    this.timeoutMs =
      Number.isFinite(timeout) && timeout > 0 ? timeout : 60000;

    if (!this.mem0Key) {
      this.logger.warn('未配置 MEM0_API_KEY，跳过长期记忆');
    }
  }

  get enabled(): boolean {
    return Boolean(this.mem0Key);
  }

  async search(
    userId: string,
    sessionId: string | undefined,
    query: string,
  ): Promise<LongMemoryHits> {
    const empty: LongMemoryHits = { user: [], session: [] };
    if (!this.mem0Key) return empty;
    try {
      const [userRes, sessionRes] = await Promise.all([
        this.mem0Request('/v3/memories/search/', 'POST', {
          query,
          filters: { user_id: userId },
          top_k: this.topK,
        }),
        sessionId
          ? this.mem0Request('/v3/memories/search/', 'POST', {
              query,
              filters: {
                AND: [{ user_id: userId }, { run_id: sessionId }],
              },
              top_k: this.topK,
            })
          : Promise.resolve({ results: [] }),
      ]);
      return {
        user: this.memoryTexts(userRes),
        session: this.memoryTexts(sessionRes),
      };
    } catch (error) {
      this.logger.warn(
        `Mem0 检索失败：${error instanceof Error ? error.message : String(error)}`,
      );
      return empty;
    }
  }

  buildSystemMessage(hits: LongMemoryHits): string | null {
    const blocks: string[] = [];
    if (hits.user.length) {
      blocks.push(
        `【用户长期记忆】\n${hits.user.map((line) => `- ${line}`).join('\n')}`,
      );
    }
    if (hits.session.length) {
      blocks.push(
        `【当前会话记忆】\n${hits.session.map((line) => `- ${line}`).join('\n')}`,
      );
    }
    if (!blocks.length) return null;
    return `${blocks.join('\n\n')}\n\n${MEMORY_FOOTER}`;
  }

  async rememberTurn(
    userId: string,
    sessionId: string,
    question: string,
    answer: string,
  ): Promise<void> {
    if (!this.mem0Key || !this.llmApiKey) return;
    try {
      const { write_user, write_session, reason } =
        await this.classifyTurn(question, answer);
      const messages = [{ role: 'user', content: question }];
      const written: string[] = [];
      if (write_user) {
        await this.mem0Request('/v3/memories/add/', 'POST', {
          messages,
          user_id: userId,
          custom_instructions: ADD_INSTRUCTIONS,
          infer: true,
        });
        written.push('user');
      }
      if (write_session) {
        await this.mem0Request('/v3/memories/add/', 'POST', {
          messages,
          user_id: userId,
          run_id: sessionId,
          custom_instructions: ADD_INSTRUCTIONS,
          infer: true,
        });
        written.push('session');
      }
      this.logger.log(`Mem0 分类：${reason}；写入=${written.join(',') || '无'}`);
    } catch (error) {
      this.logger.warn(
        `Mem0 写入失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async clearSession(userId: string, sessionId: string): Promise<void> {
    if (!this.mem0Key) return;
    try {
      await this.mem0Request('/v1/memories/', 'DELETE', undefined, {
        user_id: userId,
        run_id: sessionId,
      });
    } catch (error) {
      this.logger.warn(
        `Mem0 会话层清理失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async classifyTurn(
    question: string,
    answer: string,
  ): Promise<z.infer<typeof memorySchema>> {
    const response = await fetch(
      `${this.llmBaseUrl.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.llmApiKey}`,
        },
        body: JSON.stringify({
          model: this.llmModel,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: CLASSIFIER_PROMPT },
            {
              role: 'user',
              content: `用户：${question}\n助手（仅供判断，不要当作用户事实）：${answer.slice(0, 300)}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`status=${response.status} body=${detail}`);
    }
    const data: unknown = await response.json();
    return memorySchema.parse(
      parseJsonObject(extractCompletionContent(data)),
    );
  }

  private async mem0Request(
    path: string,
    method: string,
    body?: unknown,
    query?: Record<string, string>,
  ): Promise<unknown> {
    const search = query ? `?${new URLSearchParams(query).toString()}` : '';
    const response = await fetch(`${this.host}${path}${search}`, {
      method,
      headers: {
        authorization: `Token ${this.mem0Key}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`status=${response.status} body=${detail}`);
    }
    const text = await response.text().catch(() => '');
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Mem0 返回不是合法 JSON');
    }
  }

  private memoryTexts(payload: unknown): string[] {
    const results = Array.isArray(payload)
      ? payload
      : payload &&
          typeof payload === 'object' &&
          Array.isArray((payload as { results?: unknown }).results)
        ? (payload as { results: unknown[] }).results
        : [];
    return results
      .map((item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as { memory?: unknown }).memory === 'string'
          ? (item as { memory: string }).memory
          : null,
      )
      .filter((text): text is string => Boolean(text));
  }
}
