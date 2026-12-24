import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { compactRewriteContext, type WorkingMessage } from './chat-memory.util.js';
import { extractCompletionContent, parseJsonObject } from './chat-json.util.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';
import { withObservation } from '../observability/langfuse.js';

export const CHAT_INTENTS = [
  'chitchat',
  'profile',
  'kb',
  'web',
  'kb_then_web',
] as const;

export type ChatIntent = (typeof CHAT_INTENTS)[number];

export type ChatRoutePlan = {
  intent: ChatIntent;
  label: string;
  query: string;
  /** 图谱用的短实体名，如 发票 / 报销 / 差旅；整句不能拿去对图 */
  graphQueries: string[];
  /** kb / kb_then_web 才查知识库 */
  allowRetrieve: boolean;
  /** 与 allowRetrieve 相同：要查知识库的轮次才查图谱 */
  allowGraph: boolean;
  /** web / kb_then_web 才查联网 */
  allowWeb: boolean;
};

export type RetrieveQueryPlan = {
  query: string;
  needRetrieve: boolean;
};

export type HitGrade = {
  ok: boolean;
  reason: 'empty' | 'relevant' | 'irrelevant';
  text: string;
};

const INTENT_LABEL: Record<ChatIntent, string> = {
  chitchat: '闲聊',
  profile: '个人偏好',
  kb: '知识库',
  web: '联网搜索',
  kb_then_web: '知识库，不足则联网',
};

const routeSchema = z.object({
  intent: z.enum(CHAT_INTENTS),
  standalone_query: z.string(),
  graph_queries: z.array(z.string()).optional(),
});

const gradeSchema = z.object({
  relevant: z.boolean(),
  reason: z.string(),
});

const retryRewriteSchema = z.object({
  query: z.string(),
});

const ROUTE_PROMPT =
  '你是企业知识库助手的意图与检索改写器。根据对话历史和当前问题，判断本轮意图，给出文档检索句，以及图谱要用的短实体名。\n' +
  '\n' +
  '## 意图\n' +
  '- chitchat：问好、致谢、道别、与知识库无关的闲聊\n' +
  '- profile：只问或修改用户自己的称呼、部门、岗位、回答偏好（例如「我是哪个部门」「以后回答短一点」）\n' +
  '- kb：公司制度、流程、岗位职责、内部系统、业务规范\n' +
  '- web：只要公开时效信息（例如汇率、天气、新闻），不需要公司内部资料\n' +
  '- kb_then_web：先查公司知识库，库里的资料不够时再联网补充\n' +
  '\n' +
  '## 易混\n' +
  '- 「我是哪个部门」是问用户自己的信息，属于 profile；「预算审核员属于哪个部门」是问岗位职责，属于 kb\n' +
  '- 「以后回答短一点」是对回答风格的要求，属于 profile\n' +
  '- 记忆里的用户部门、偏好只作背景，不改变当前问题的意图类型\n' +
  '\n' +
  '## standalone_query\n' +
  '- 若是知识库问题，消解「这个 / 那个 / 它 / 那次」等指代，补全省略的主语或事项，写成可独立检索的一句中文，尽量不超过 40 字\n' +
  '- 只保留检索需要的实体、事项、动作，不要编造上文没有出现的专有名词、条款号、系统名\n' +
  '- 不要复述助手给出的制度条文、时限、流程细节\n' +
  '- chitchat / profile / web 类问题：standalone_query 直接用当前问题，不要改写\n' +
  '\n' +
  '## graph_queries\n' +
  '- 只在 kb / kb_then_web 填写，其他意图必须空数组\n' +
  '- 每个词 2～4 个字的实体短名（人 / 岗 / 制度对象），不要整句、不要问号\n' +
  '- 必须拆开：发票如何报销 → 发票、报销；发票报销流程和要求 → 发票、报销\n' +
  '- 可补 1 个同域短名（报销可带差旅）\n' +
  '- 禁止：流程、要求、办法、如何、怎么、什么、是什么\n' +
  '\n' +
  '- 只输出 JSON：{"intent":"kb","standalone_query":"...","graph_queries":["...","..."]}，不要输出解释或其他文字';

const GRADE_PROMPT =
  '你是企业知识库的检索评估员。判断下面命中的资料是否能支持回答用户问题。\n' +
  '\n' +
  '## 判定\n' +
  '- relevant=true：资料与问题属于同一主题，或涉及同一制度、政策、岗位、流程，可用来回答问题\n' +
  '- relevant=false：资料只是字面有相同词语但主题不同（例如问「加班餐补怎么报」，命中「差旅报销制度」），或只是泛泛提及、无法支持回答\n' +
  '- 只根据给出的标题和摘录判断，不要假设知识库里还有别的文档\n' +
  '- 不要因为资料提到相关词语就判为切题\n' +
  '- 只输出 JSON：{"relevant":true,"reason":"一句话理由"}，不要输出解释或其他文字';

const RETRY_REWRITE_PROMPT =
  '你是企业知识库的检索改写器。上次检索没有找到切题资料，请换一种检索问法。\n' +
  '\n' +
  '## 要求\n' +
  '- 紧扣用户的原始问题，不要偏离主题\n' +
  '- 不要重复上次的检索词\n' +
  '- 可以换同义词、调整语序、补全用户问题里已有的实体或动作\n' +
  '- 不要编造上文没有出现的条款号、系统名或专有名词\n' +
  '- 输出一句中文短查询，不超过 40 字\n' +
  '- 只输出 JSON：{"query":"新的检索词"}，不要输出解释或其他文字';

/**
 * 对话前置的意图路由与检索质量评估：
 * classify 决定意图与检索词；gradeHits 判断命中是否切题；
 * rewriteAfterRetrieve 在不足时换词再查。
 * 未配置 LLM 或调用失败时全部安全回退。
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

  async classify(
    question: string,
    history: WorkingMessage[],
  ): Promise<ChatRoutePlan> {
    return withObservation('intent-classify', async (update) => {
      const fallback = this.toPlan('kb', question);
      if (!this.apiKey) {
        update({ input: question, output: fallback });
        return fallback;
      }

      const context = compactRewriteContext(history);
      const userContent = context
        ? `对话：\n${context}\n\n当前问题：${question}`
        : `当前问题：${question}`;
      try {
        const parsed = await this.callJson(
          routeSchema,
          ROUTE_PROMPT,
          userContent,
        );
        const query = parsed.standalone_query.trim() || question;
        const plan = this.toPlan(parsed.intent, query, parsed.graph_queries);
        this.logger.log(
          `意图：${plan.intent} query=${plan.query.slice(0, 80)} graph=${plan.graphQueries.join('/') || '-'}`,
        );
        update({ input: question, output: plan });
        return plan;
      } catch (error) {
        this.logger.warn(
          `意图识别失败，按知识库处理：${error instanceof Error ? error.message : String(error)}`,
        );
        update({ input: question, output: fallback, metadata: { error: true } });
        return fallback;
      }
    });
  }

  async rewrite(
    question: string,
    history: WorkingMessage[],
  ): Promise<RetrieveQueryPlan> {
    const plan = await this.classify(question, history);
    return { query: plan.query, needRetrieve: plan.allowRetrieve };
  }

  async gradeHits(question: string, hits: ChunkHit[]): Promise<HitGrade> {
    return withObservation('retrieve-grade', async (update) => {
      if (!hits.length) {
        const empty = { ok: false, reason: 'empty', text: '未检索到资料' };
        update({ input: { question, n: 0 }, output: empty });
        return empty as HitGrade;
      }
      if (!this.apiKey) {
        const fallback: HitGrade = {
          ok: true,
          reason: 'relevant',
          text: '有召回（未配置评估模型）',
        };
        update({ input: { question, n: hits.length }, output: fallback });
        return fallback;
      }
      try {
        const parsed = await this.callJson(
          gradeSchema,
          GRADE_PROMPT,
          `用户问题：${question}\n\n命中资料：\n${this.summarizeHits(hits)}`,
        );
        const ok = parsed.relevant;
        const text =
          parsed.reason.trim() || (ok ? '资料切题' : '资料不切题');
        this.logger.log(
          `检索评估：${ok ? '切题' : '不切题'} ${text.slice(0, 80)}`,
        );
        const grade: HitGrade = {
          ok,
          reason: ok ? 'relevant' : 'irrelevant',
          text,
        };
        update({ input: { question, n: hits.length }, output: grade });
        return grade;
      } catch (error) {
        this.logger.warn(
          `检索评估失败，按有召回放行：${error instanceof Error ? error.message : String(error)}`,
        );
        const fallback: HitGrade = {
          ok: true,
          reason: 'relevant',
          text: '评估失败，按有召回处理',
        };
        update({
          input: { question, n: hits.length },
          output: fallback,
          metadata: { error: true },
        });
        return fallback;
      }
    });
  }

  async rewriteAfterRetrieve(
    question: string,
    previousQuery: string,
    grade: HitGrade,
    hits: ChunkHit[],
  ): Promise<string> {
    return withObservation('rewrite-query', async (update) => {
      const fallback = this.distinctQuery(question, previousQuery);
      if (!this.apiKey) {
        update({
          input: { question, previousQuery },
          output: { query: fallback },
        });
        return fallback;
      }

      const hitBlock = hits.length
        ? `\n上次命中（不切题）：\n${this.summarizeHits(hits, 3)}`
        : '\n上次无命中。';
      try {
        const parsed = await this.callJson(
          retryRewriteSchema,
          RETRY_REWRITE_PROMPT,
          `用户问题：${question}\n上次检索词：${previousQuery}\n不足原因：${grade.text}${hitBlock}`,
        );
        const query = this.distinctQuery(
          parsed.query.trim(),
          previousQuery,
        );
        if (!query) {
          update({
            input: { question, previousQuery },
            output: { query: fallback },
          });
          return fallback;
        }
        this.logger.log(
          `检索改写：${previousQuery.slice(0, 40)} → ${query.slice(0, 40)}`,
        );
        update({
          input: { question, previousQuery },
          output: { query },
        });
        return query;
      } catch (error) {
        this.logger.warn(
          `检索改写失败，回退原问题：${error instanceof Error ? error.message : String(error)}`,
        );
        update({
          input: { question, previousQuery },
          output: { query: fallback },
          metadata: { error: true },
        });
        return fallback;
      }
    });
  }

  private async callJson<T>(
    schema: z.ZodType<T>,
    systemPrompt: string,
    userContent: string,
  ): Promise<T> {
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
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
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
    return schema.parse(parseJsonObject(extractCompletionContent(data)));
  }

  private toPlan(
    intent: ChatIntent,
    query: string,
    graphQueries?: string[],
  ): ChatRoutePlan {
    const kb = intent === 'kb' || intent === 'kb_then_web';
    return {
      intent,
      label: INTENT_LABEL[intent],
      query,
      graphQueries: kb
        ? (graphQueries ?? []).map((q) => q.trim()).filter(Boolean)
        : [],
      allowRetrieve: kb,
      allowGraph: kb,
      allowWeb: intent === 'web' || intent === 'kb_then_web',
    };
  }

  private summarizeHits(hits: ChunkHit[], limit = 5): string {
    return hits
      .slice(0, limit)
      .map((hit, i) => {
        const heading = hit.heading ? ` / ${hit.heading}` : '';
        const score = Number.isFinite(hit.score) ? hit.score.toFixed(2) : '-';
        const snippet = hit.content.replace(/\s+/g, ' ').trim().slice(0, 180);
        return `${i + 1}. ${hit.documentTitle}${heading}（分=${score}）\n${snippet}`;
      })
      .join('\n');
  }

  private distinctQuery(next: string, previous: string): string {
    const query = next.replace(/\s+/g, ' ').trim();
    if (!query) return '';
    if (query === previous.replace(/\s+/g, ' ').trim()) return '';
    return query;
  }
}
