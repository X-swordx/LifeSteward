import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { compactRewriteContext, type WorkingMessage } from './chat-memory.util.js';
import { extractCompletionContent, parseJsonObject } from './chat-json.util.js';

const rewriteSchema = z.object({
  standalone_query: z.string(),
  need_retrieve: z.boolean(),
});

const REWRITE_PROMPT =
  '你是企业知识库的检索改写器。根据对话把当前问题改写成一条可独立检索的短查询。\n' +
  '\n' +
  '## 要求\n' +
  '- 消解「这个 / 那个 / 谁负责 / 怎么办」等指代，补全省略的主题\n' +
  '- 只保留检索需要的实体、事项、动作，一句中文，尽量不超过 40 字\n' +
  '- 不要编造上文没出现的专有名词、条款号、系统名\n' +
  '- 不要复述助手给出的制度条文、时限、流程细节\n' +
  '- 当前问题已经完整、不依赖上文时，standalone_query 用原问题略作精炼即可\n' +
  '- 寒暄、致谢、与知识库无关 → need_retrieve=false，standalone_query 仍给原问题\n' +
  '- 只输出 JSON：{"standalone_query":"...","need_retrieve":true}，不要输出解释或其他文字';

export type RetrieveQueryPlan = {
  query: string;
  needRetrieve: boolean;
};

/**
 * 检索前把追问改写成独立短查询。未配置 LLM 或改写失败时回退原文。
 */
@Injectable()
export class ChatQueryRewriteService {
  private readonly logger = new Logger(ChatQueryRewriteService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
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
    const timeout = Number(config.get('AI_QUERY_REWRITE_TIMEOUT_MS', 15000));
    this.timeoutMs =
      Number.isFinite(timeout) && timeout > 0 ? timeout : 15000;
  }

  async rewrite(
    question: string,
    history: WorkingMessage[],
  ): Promise<RetrieveQueryPlan> {
    const fallback: RetrieveQueryPlan = { query: question, needRetrieve: true };
    if (!history.length || !this.apiKey) return fallback;

    const context = compactRewriteContext(history);
    if (!context) return fallback;

    try {
      const response = await fetch(
        `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: REWRITE_PROMPT },
              {
                role: 'user',
                content: `对话：\n${context}\n\n当前问题：${question}`,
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
      const parsed = rewriteSchema.parse(
        parseJsonObject(extractCompletionContent(data)),
      );
      const query = parsed.standalone_query.trim() || question;
      this.logger.log(
        `检索改写：needRetrieve=${parsed.need_retrieve} query=${query.slice(0, 80)}`,
      );
      return { query, needRetrieve: parsed.need_retrieve };
    } catch (error) {
      this.logger.warn(
        `检索改写失败，使用原问题：${error instanceof Error ? error.message : String(error)}`,
      );
      return fallback;
    }
  }
}
