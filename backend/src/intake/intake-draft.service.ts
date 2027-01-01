import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import {
  extractCompletionContent,
  parseJsonObject,
} from '../ai/chat-json.util.js';
import type { IntakeDraft } from './intake.types.js';

export const INTAKE_SOURCE_CHAR_BUDGET = 60000;
export const MAX_CORE_POINTS = 5;
/** 长文（含整页链接内容）整理输出较长，默认给模型留足生成时间 */
export const DEFAULT_AI_INTAKE_TIMEOUT_MS = 120_000;

export const INTAKE_SYSTEM_PROMPT = `你是 LifeSteward 的智能录入整理助手。用户会给出文字说明、附件解析结果和/或分享链接（网页文章、视频、播客）的提取内容，请把它们整理成一篇结构化知识文档草稿，并生成“速览卡片”。

## 硬性规则
- 只使用 <source> 中给出的事实，不得编造来源中没有出现的条款、数字、日期、人名、链接或结论。
- 保留原文中的关键条件、数字、时间与单位；来源没有说明的地方写“（原文未说明）”，不要猜测补全。
- 不要复述“请帮我整理”“帮我录入”等操作指令，只整理事实内容。
- 正文使用 Markdown 分节组织，标题清晰，必要时使用列表或表格；不要虚构引用链接。
- 标签应是 1～4 个字的主题词，不要带 #，最多 10 个。
- 来源是视频、播客、长文或笔记时，先提炼 2～5 条核心观点（corePoints，每条一句话、不超过 80 字），正文开头用 “## 核心观点” 小节列出这些观点，再按主题整理详细内容。
- 只输出一个 JSON 对象，字段固定为 title、summary、content、tags、corePoints：
  {"title":"文档标题","summary":"一句话摘要","content":"Markdown 正文","tags":["标签1","标签2"],"corePoints":["核心观点1","核心观点2"]}
- 不要输出 Markdown 代码围栏、解释或其他文字。`;

const rawDraftSchema = z.object({
  title: z.string(),
  summary: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  corePoints: z.array(z.string()).optional(),
});

export interface IntakeSourceFile {
  name: string;
  content: string;
}

export interface IntakeSourceLink {
  platformLabel: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  url: string;
  contentKind?: string;
  transcriptSource?: string;
  content: string;
}

export interface IntakeDraftInput {
  text?: string;
  files: IntakeSourceFile[];
  links?: IntakeSourceLink[];
}

export interface IntakeDraftOutcome {
  draft: IntakeDraft;
  aiError?: string;
  truncated: boolean;
}

function escapeSourceText(value: string): string {
  return value.replace(/<\/source/gi, '&lt;/source');
}

function escapeSourceName(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cleanCorePoint(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*+]|\d+[.)、])\s*/, '')
    .replace(/^#+\s*/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从正文里的「核心观点」小节或列表项中提取备选观点 */
export function extractCorePointsFromContent(content: string): string[] {
  const points: string[] = [];
  const push = (raw: string) => {
    const point = cleanCorePoint(raw).slice(0, 80);
    if (point && !points.includes(point) && points.length < MAX_CORE_POINTS) {
      points.push(point);
    }
  };

  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let inSection = false;
  for (const line of lines) {
    const heading = /^#{2,4}\s*(.+?)\s*$/.exec(line);
    if (heading) {
      inSection = /核心观点|要点|速览/.test(heading[1] ?? '');
      continue;
    }
    if (inSection) {
      const item = /^\s*(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(line);
      if (item) push(item[1] ?? '');
      else if (!line.trim()) continue;
    }
  }
  if (points.length > 0) return points;

  for (const line of lines) {
    const item = /^\s*(?:[-*+]|\d+[.)、])\s+(.+)$/.exec(line);
    if (item) push(item[1] ?? '');
  }
  if (points.length > 0) return points;

  const sentences = content
    .replace(/^\s*#{1,6}\s+.*$/gm, ' ')
    .split(/[。！？!?\n]+/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 6);
  for (const sentence of sentences) push(sentence);
  return points;
}

export function normalizeCorePoints(
  raw: unknown,
  fallbackContent: string,
): string[] {
  const points: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const point = cleanCorePoint(item).slice(0, 80);
      if (point && !points.includes(point)) points.push(point);
      if (points.length >= MAX_CORE_POINTS) break;
    }
  }
  if (points.length === 0) {
    return extractCorePointsFromContent(fallbackContent);
  }
  return points;
}

/**
 * 把用户文本、链接提取结果与附件解析结果拼成带 <source> 分隔的模型输入。
 * 超出字符预算时截断并返回 truncated=true，调用方据此记录 warning。
 */
export function buildIntakePrompt(input: IntakeDraftInput): {
  content: string;
  truncated: boolean;
} {
  const parts: string[] = [];
  let remaining = INTAKE_SOURCE_CHAR_BUDGET;
  let truncated = false;

  const text = (input.text ?? '').trim();
  if (text) {
    let value = text;
    if (value.length > remaining) {
      value = value.slice(0, remaining);
      truncated = true;
    }
    remaining -= value.length;
    parts.push(`<source type="text">\n${escapeSourceText(value)}\n</source>`);
  }

  for (const link of input.links ?? []) {
    const content = (link.content ?? '').trim();
    if (!content) continue;
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    let value = content;
    if (value.length > remaining) {
      value = value.slice(0, remaining);
      truncated = true;
    }
    remaining -= value.length;
    const attrs = [
      `type="link"`,
      `platform="${escapeSourceName(link.platformLabel)}"`,
      `name="${escapeSourceName(link.title)}"`,
      `url="${escapeSourceName(link.url)}"`,
    ];
    if (link.contentKind) {
      attrs.push(`kind="${escapeSourceName(link.contentKind)}"`);
    }
    parts.push(
      `<source ${attrs.join(' ')}>\n${escapeSourceText(value)}\n</source>`,
    );
  }

  for (const file of input.files) {
    const content = (file.content ?? '').trim();
    if (!content) continue;
    if (remaining <= 0) {
      truncated = true;
      continue;
    }
    let value = content;
    if (value.length > remaining) {
      value = value.slice(0, remaining);
      truncated = true;
    }
    remaining -= value.length;
    parts.push(
      `<source type="file" name="${escapeSourceName(file.name)}">\n${escapeSourceText(value)}\n</source>`,
    );
  }

  return { content: parts.join('\n\n'), truncated };
}

/** 规范化 LLM 输出的草稿字段；标题或正文为空时抛错以便重试。 */
export function normalizeIntakeDraft(raw: unknown): IntakeDraft {
  const parsed = rawDraftSchema.parse(raw);
  const title = parsed.title.trim().slice(0, 200);
  const content = parsed.content.trim();
  if (!title) throw new Error('LLM 输出缺少标题');
  if (!content) throw new Error('LLM 输出正文为空');

  const summary = parsed.summary.trim().slice(0, 500);
  const tags: string[] = [];
  for (const rawTag of parsed.tags) {
    const tag = rawTag
      .trim()
      .replace(/^#+/, '')
      .trim()
      .slice(0, 20);
    if (tag && !tags.includes(tag)) {
      tags.push(tag);
    }
    if (tags.length >= 10) break;
  }
  const corePoints = normalizeCorePoints(parsed.corePoints, content);

  return { title, summary, content, tags, corePoints };
}

/** 原文降级草稿：不经过模型，不伪造 AI 摘要、核心观点或标签。 */
export function buildDegradedDraft(input: IntakeDraftInput): IntakeDraft {
  const text = (input.text ?? '').trim();
  const firstLine =
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && !/^https?:\/\/\S+$/i.test(line)) ?? '';

  const firstLink = (input.links ?? []).find((link) => link.title.trim());
  const firstFile = input.files.find((file) => (file.content ?? '').trim());
  const titleSource =
    firstLine ||
    firstLink?.title.trim() ||
    (firstFile?.name ?? '').replace(/\.[^.]+$/, '').trim() ||
    '未命名文档';

  const sections: string[] = [];
  if (text) sections.push(text);
  for (const link of input.links ?? []) {
    const content = (link.content ?? '').trim();
    if (content) sections.push(`## ${link.title}\n\n${content}`);
  }
  for (const file of input.files) {
    const content = (file.content ?? '').trim();
    if (content) sections.push(`## ${file.name}\n\n${content}`);
  }
  const content = sections.join('\n\n').trim();
  const summary = content.replace(/\s+/g, ' ').trim().slice(0, 120);
  const corePoints = extractCorePointsFromContent(
    (input.links ?? [])
      .map((link) => link.content ?? '')
      .filter(Boolean)
      .join('\n') || content,
  );

  return {
    title: titleSource.slice(0, 200),
    summary,
    content,
    tags: [],
    corePoints,
  };
}

/**
 * 智能录入草稿生成：LLM 输出 JSON 并用 schema 校验；
 * 失败最多重试一次，仍失败返回原文降级草稿。
 */
@Injectable()
export class IntakeDraftService {
  private readonly logger = new Logger(IntakeDraftService.name);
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
    const timeout = Number(
      config.get('AI_INTAKE_TIMEOUT_MS', DEFAULT_AI_INTAKE_TIMEOUT_MS),
    );
    this.timeoutMs =
      Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_AI_INTAKE_TIMEOUT_MS;
  }

  async generate(input: IntakeDraftInput): Promise<IntakeDraftOutcome> {
    const prompt = buildIntakePrompt(input);
    const degraded = buildDegradedDraft(input);

    if (!prompt.content) {
      return {
        draft: degraded,
        aiError: '没有可用于整理的来源内容',
        truncated: prompt.truncated,
      };
    }

    if (!this.apiKey) {
      return {
        draft: degraded,
        aiError: 'AI 服务未配置，已返回原文草稿',
        truncated: prompt.truncated,
      };
    }

    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const draft = await this.callLlm(prompt.content);
        return {
          draft,
          truncated: prompt.truncated,
        };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `录入整理模型调用失败（第 ${attempt + 1} 次）：${lastError}`,
        );
      }
    }

    const reason = lastError.slice(0, 160);
    return {
      draft: degraded,
      aiError: reason
        ? `AI 整理失败，已返回原文草稿：${reason}`
        : 'AI 整理失败，已返回原文草稿',
      truncated: prompt.truncated,
    };
  }

  private async callLlm(userContent: string): Promise<IntakeDraft> {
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
            { role: 'system', content: INTAKE_SYSTEM_PROMPT },
            { role: 'user', content: userContent },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`模型接口返回 ${response.status} ${detail}`.trim());
    }
    const data: unknown = await response.json();
    const raw = parseJsonObject(extractCompletionContent(data));
    return normalizeIntakeDraft(raw);
  }
}
