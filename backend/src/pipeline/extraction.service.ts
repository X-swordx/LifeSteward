import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  buildExtractionSystemPrompt,
  mockExtract,
  normalizeExtraction,
  parseExtractionResponse,
  type KgExtractionLlmOutput,
} from './kg-extraction.schema.js';
import type { ExtractionResult } from './types/pipeline.types.js';

export type ExtractionProvider = 'mock' | 'openai';

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 必须是正整数，当前值：${value}`);
  }
  return parsed;
}

/**
 * 从单个 chunk 抽取实体 / 关系。
 *
 * - provider=mock（默认）：解析 [[E:...]] / [[R:...]] 标记，零成本、确定性；
 * - provider=openai：调用任意 OpenAI 兼容 /chat/completions，Zod 校验 JSON。
 *
 * 单块失败由 GraphBuildService 捕获并跳过；这里不重试，避免拖垮发布消费。
 */
@Injectable()
export class ExtractionService {
  private readonly logger = new Logger(ExtractionService.name);
  private readonly provider: ExtractionProvider;
  private readonly maxEntities: number;
  private readonly maxRelations: number;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(config: ConfigService) {
    const rawProvider = config
      .get<string>('KG_EXTRACTION_PROVIDER', 'mock')
      .trim()
      .toLowerCase();
    if (rawProvider !== 'mock' && rawProvider !== 'openai') {
      throw new Error(
        `KG_EXTRACTION_PROVIDER 只支持 mock / openai，当前值：${rawProvider}`,
      );
    }
    this.provider = rawProvider;

    this.maxEntities = positiveInteger(
      config.get<string>('KG_MAX_ENTITIES', '12'),
      'KG_MAX_ENTITIES',
    );
    this.maxRelations = positiveInteger(
      config.get<string>('KG_MAX_RELATIONS', '15'),
      'KG_MAX_RELATIONS',
    );

    this.apiKey =
      config.get<string>('KG_LLM_API_KEY')?.trim() ||
      config.get<string>('OPENAI_API_KEY')?.trim() ||
      config.get<string>('LLM_API_KEY')?.trim() ||
      config.get<string>('DASHSCOPE_API_KEY')?.trim() ||
      '';

    this.baseUrl =
      config.get<string>('KG_LLM_BASE_URL')?.trim() ||
      config.get<string>('OPENAI_BASE_URL')?.trim() ||
      config.get<string>('LLM_BASE_URL')?.trim() ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1';

    this.model =
      config.get<string>('KG_LLM_MODEL')?.trim() ||
      config.get<string>('MODEL_NAME')?.trim() ||
      config.get<string>('LLM_MODEL')?.trim() ||
      'qwen-plus';

    this.timeoutMs = positiveInteger(
      config.get<string>('KG_LLM_TIMEOUT_MS', '60000'),
      'KG_LLM_TIMEOUT_MS',
    );

    if (this.provider === 'openai' && !this.apiKey) {
      throw new Error(
        'KG_EXTRACTION_PROVIDER=openai 时必须配置 KG_LLM_API_KEY（兼容 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY）',
      );
    }

    this.logger.log(
      `KG 抽取 provider=${this.provider} model=${this.model} maxEntities=${this.maxEntities} maxRelations=${this.maxRelations}`,
    );
  }

  async extract(
    content: string,
    heading: string | null | undefined,
    documentTitle: string,
  ): Promise<ExtractionResult> {
    if (!content?.trim()) {
      return { entities: [], relations: [] };
    }

    if (this.provider === 'mock') {
      return mockExtract(content, this.maxEntities, this.maxRelations);
    }

    return this.extractByLlm(content, heading, documentTitle);
  }

  private async extractByLlm(
    content: string,
    heading: string | null | undefined,
    documentTitle: string,
  ): Promise<ExtractionResult> {
    const started = Date.now();
    const prompt = buildExtractionSystemPrompt(
      this.maxEntities,
      this.maxRelations,
    );
    const user = `文档标题: ${documentTitle}\n章节: ${heading ?? '无'}\n\n内容:\n${content.slice(0, 4000)}`;

    const parsed = await this.requestOpenAi(prompt, user);
    const result = normalizeExtraction(
      parsed,
      this.maxEntities,
      this.maxRelations,
    );

    this.logger.log(
      `KG 抽取完成：title=${documentTitle}, elapsed=${Date.now() - started}ms, chars=${content.length}, entities=${result.entities.length}, relations=${result.relations.length}`,
    );
    return result;
  }

  private async requestOpenAi(
    system: string,
    user: string,
  ): Promise<KgExtractionLlmOutput> {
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
          temperature: 0.1,
          // DashScope 兼容模式支持 json_object；仍要求 prompt 里写明 JSON 结构
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );

    if (!response.ok) {
      const body = (await response.text()).slice(0, 200);
      throw new Error(
        `KG 抽取请求失败：status=${response.status} body=${body}`,
      );
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const raw = this.extractMessageContent(data);
    return parseExtractionResponse(raw);
  }

  /** OpenAI 兼容接口的 content 通常是 string；部分模型返回分段数组 */
  private extractMessageContent(data: {
    choices?: Array<{ message?: { content?: unknown } }>;
  }): string {
    const content = data.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return content;
    }
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') {
            return part;
          }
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
    throw new Error('KG 抽取返回缺少 choices[0].message.content');
  }
}
