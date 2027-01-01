import { Injectable, Logger } from '@nestjs/common';
import {
  MineruParser,
  type MineruParseInput,
} from '../../document/parser/mineru.parser.js';
import type {
  IntakeLinkKind,
  IntakeLinkPlatform,
  IntakeLinkTranscriptSource,
} from '../intake.types.js';
import { AsrService } from './asr.service.js';
import {
  decodeHtmlEntities,
  extractAssignedObject,
  extractElementInnerHtml,
  extractHtmlTitle,
  extractMeta,
  extractScriptContent,
  formatDuration,
  htmlToMarkdown,
  stripHtml,
} from './html.util.js';
import {
  detectLinkPlatform,
  LINK_PLATFORM_LABELS,
} from './link-detector.js';
import { SafeHttpClient } from './safe-http.client.js';

export const MAX_LINK_CONTENT_CHARS = 60_000;
/** 小红书图文笔记最多解析的图片数（平台单篇上限 18 张） */
const MAX_XHS_OCR_IMAGES = 18;
/** 单张链接图片下载大小上限 */
const MAX_LINK_IMAGE_BYTES = 15 * 1024 * 1024;
const IMAGE_EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/jp2': 'jp2',
};

export interface ParsedLink {
  url: string;
  finalUrl?: string;
  platform: IntakeLinkPlatform;
  platformLabel: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  coverUrl?: string;
  contentKind: IntakeLinkKind;
  status: 'ok' | 'failed';
  error?: string;
  transcriptSource?: IntakeLinkTranscriptSource;
  notice?: string;
  /** 供 LLM 整理的正文 / 字幕 / 转写文本（失败时为空） */
  content: string;
}

interface PlatformExtraction {
  finalUrl?: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  coverUrl?: string;
  contentKind: IntakeLinkKind;
  body: string;
  transcriptSource?: IntakeLinkTranscriptSource;
  notice?: string;
}

const MOBILE_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
};

function capContent(content: string): { content: string; truncated: boolean } {
  const trimmed = content.trim();
  if (trimmed.length <= MAX_LINK_CONTENT_CHARS) {
    return { content: trimmed, truncated: false };
  }
  return {
    content: trimmed.slice(0, MAX_LINK_CONTENT_CHARS),
    truncated: true,
  };
}

function composeContent(params: {
  title: string;
  author?: string;
  durationSeconds?: number;
  url: string;
  body: string;
  transcriptSource?: IntakeLinkTranscriptSource;
}): string {
  const meta: string[] = [];
  if (params.author) meta.push(`作者：${params.author}`);
  if (params.durationSeconds) {
    meta.push(`时长：${formatDuration(params.durationSeconds)}`);
  }
  meta.push(`链接：${params.url}`);
  const lines = [params.title ? `# ${params.title}` : '', meta.join('\n')];
  if (params.body.trim()) {
    if (params.transcriptSource === 'subtitle') {
      lines.push('## 视频字幕\n\n' + params.body.trim());
    } else if (params.transcriptSource === 'asr') {
      lines.push('## 语音转写\n\n' + params.body.trim());
    } else {
      lines.push(params.body.trim());
    }
  }
  return lines.filter(Boolean).join('\n\n');
}

function parseIsoDuration(value: string): number | undefined {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(
    value.trim(),
  );
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;
  return total > 0 ? Math.round(total) : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('//')) return `https:${value}`;
  if (value.startsWith('http://')) {
    try {
      if (new URL(value).hostname.toLowerCase().endsWith('xhscdn.com')) {
        return `https://${value.slice('http://'.length)}`;
      }
    } catch {
      return undefined;
    }
  }
  return /^https?:\/\//i.test(value) ? value : undefined;
}

/** 从小红书笔记 imageList 收集图片地址：详情图优先，按顺序去重 */
function collectXhsImageUrls(note: Record<string, unknown>): string[] {
  const imageList = Array.isArray(note.imageList) ? note.imageList : [];
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const entry of imageList) {
    if (!isRecord(entry)) continue;
    const infoList = Array.isArray(entry.infoList)
      ? entry.infoList.filter(isRecord)
      : [];
    const h5Detail = infoList.find((info) => info.imageScene === 'H5_DTL');
    const h5Preview = infoList.find((info) => info.imageScene === 'H5_PRV');
    const candidates = [
      h5Detail?.url,
      entry.url,
      h5Preview?.url,
      entry.urlDefault,
      entry.urlPre,
      infoList[0]?.url,
    ];
    let picked: string | undefined;
    for (const candidate of candidates) {
      const normalized = normalizeImageUrl(candidate);
      if (normalized) {
        picked = normalized;
        break;
      }
    }
    if (picked && !seen.has(picked)) {
      seen.add(picked);
      urls.push(picked);
    }
  }
  return urls;
}

function imageFileName(
  index: number,
  contentType: string,
  url: string,
): string {
  const mime = contentType.toLowerCase().split(';')[0]?.trim() ?? '';
  let extension = IMAGE_EXT_BY_MIME[mime];
  if (!extension) {
    try {
      const match = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname);
      const candidate = match?.[1]?.toLowerCase();
      if (candidate === 'jpeg') {
        extension = 'jpg';
      } else if (candidate && Object.values(IMAGE_EXT_BY_MIME).includes(candidate)) {
        extension = candidate;
      }
    } catch {
      /* ignore */
    }
  }
  return `image-${String(index + 1).padStart(2, '0')}.${extension ?? 'jpg'}`;
}

function imageTitleFromUrl(rawUrl: string): string {
  try {
    const segment = new URL(rawUrl).pathname.split('/').filter(Boolean).pop() ?? '';
    const decoded = decodeURIComponent(segment).replace(/\.[a-z0-9]{2,5}$/i, '').trim();
    if (decoded) return decoded.slice(0, 80);
  } catch {
    /* ignore */
  }
  return '图片内容';
}

function demoteMarkdownHeadings(text: string, levels = 2): string {
  return text.replace(/^(#{1,6})\s+/gm, (_full, hashes: string) => {
    return `${'#'.repeat(Math.min(6, hashes.length + levels))} `;
  });
}

/** 按 class 名查找第一个元素并返回其内部 HTML（支持同名标签嵌套） */
function extractClassInnerHtml(
  html: string,
  classNames: string[],
  tagName = 'div',
): string {
  for (const className of classNames) {
    const openPattern = new RegExp(
      `<${tagName}\\b[^>]*\\bclass\\s*=\\s*["'][^"']*\\b${className}\\b[^"']*["'][^>]*>`,
      'i',
    );
    const openMatch = openPattern.exec(html);
    if (!openMatch) continue;
    const start = openMatch.index + openMatch[0].length;
    const tagPattern = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
    tagPattern.lastIndex = start;
    let depth = 1;
    let match: RegExpExecArray | null;
    while ((match = tagPattern.exec(html)) !== null) {
      if (match[1] !== '/') {
        depth += 1;
      } else {
        depth -= 1;
        if (depth === 0) {
          return html.slice(start, match.index);
        }
      }
    }
    return html.slice(start);
  }
  return '';
}

/** 跳过 JS 字符串字面量，返回结束引号后的位置；不合法时返回 -1 */
function skipJsStringLiteral(source: string, quoteIndex: number): number {
  const quote = source[quoteIndex];
  if (quote !== '"' && quote !== "'" && quote !== '`') return -1;
  let i = quoteIndex + 1;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '\\') {
      i += 2;
      continue;
    }
    if (char === quote) return i + 1;
    if (quote === '`' && char === '$' && source[i + 1] === '{') return -1;
    i += 1;
  }
  return -1;
}

/** 读取 JS 字符串字面量的解码值（支持常见转义与 \uXXXX） */
function readJsStringLiteral(
  source: string,
  quoteIndex: number,
): { value: string; end: number } | null {
  const quote = source[quoteIndex];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let value = '';
  let i = quoteIndex + 1;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '\\') {
      const escaped = source[i + 1];
      if (escaped === undefined) return null;
      i += 2;
      switch (escaped) {
        case 'n':
          value += '\n';
          break;
        case 'r':
          value += '\r';
          break;
        case 't':
          value += '\t';
          break;
        case 'b':
          value += '\b';
          break;
        case 'f':
          value += '\f';
          break;
        case 'v':
          value += '\v';
          break;
        case '0':
          value += '\0';
          break;
        case '\n':
          break;
        case '\r':
          if (source[i] === '\n') i += 1;
          break;
        case 'x': {
          const hex = source.slice(i, i + 2);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            value += String.fromCharCode(Number.parseInt(hex, 16));
            i += 2;
          } else {
            value += 'x';
          }
          break;
        }
        case 'u': {
          if (source[i] === '{') {
            const close = source.indexOf('}', i + 1);
            const hex = close > i ? source.slice(i + 1, close) : '';
            if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
              value += String.fromCodePoint(Number.parseInt(hex, 16));
              i = close + 1;
            } else {
              value += 'u';
            }
          } else {
            const hex = source.slice(i, i + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              value += String.fromCharCode(Number.parseInt(hex, 16));
              i += 4;
            } else {
              value += 'u';
            }
          }
          break;
        }
        default:
          value += escaped;
          break;
      }
      continue;
    }
    if (char === quote) {
      return { value, end: i + 1 };
    }
    if (quote === '`' && char === '$' && source[i + 1] === '{') {
      return null;
    }
    value += char;
    i += 1;
  }
  return null;
}

/** 找到成对括号，跳过字符串与注释 */
function findMatchingDelimiter(
  source: string,
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '"' || char === "'" || char === '`') {
      const end = skipJsStringLiteral(source, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (char === '/' && source[i + 1] === '/') {
      const nextLine = source.indexOf('\n', i + 2);
      i = nextLine < 0 ? source.length : nextLine + 1;
      continue;
    }
    if (char === '/' && source[i + 1] === '*') {
      const endComment = source.indexOf('*/', i + 2);
      i = endComment < 0 ? source.length : endComment + 2;
      continue;
    }
    if (char === open) {
      depth += 1;
    } else if (char === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/** 按顶层分隔符切分（跳过字符串与括号内部） */
function splitTopLevel(source: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '"' || char === "'" || char === '`') {
      const end = skipJsStringLiteral(source, i);
      if (end > i) {
        i = end;
        continue;
      }
    }
    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
    } else if (char === delimiter && depth === 0) {
      parts.push(source.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(source.slice(start));
  return parts;
}

function resolveNuxtArgLiteral(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  if (value.startsWith('"') || value.startsWith("'") || value.startsWith('`')) {
    return readJsStringLiteral(value, 0)?.value ?? '';
  }
  return '';
}

/** Nuxt 压缩状态：解析函数参数与实参的简单字符串映射，用于还原 title 等变量 */
function buildNuxtArgResolver(script: string): ((name: string) => string) | null {
  const header = /__NUXT__\s*=\s*\(?\s*function\s*\(([^)]*)\)\s*\{/.exec(script);
  if (!header) return null;
  const paramNames = (header[1] ?? '')
    .split(',')
    .map((item) => item.trim().replace(/^\.\.\./, ''))
    .filter((item) => /^[A-Za-z_$][\w$]*$/.test(item));
  if (paramNames.length === 0) return null;
  const bodyOpen = (header.index ?? 0) + header[0].length - 1;
  const bodyEnd = findMatchingDelimiter(script, bodyOpen, '{', '}');
  if (bodyEnd < 0) return null;
  let cursor = bodyEnd + 1;
  while (cursor < script.length && /\s/.test(script[cursor]!)) cursor += 1;
  if (script[cursor] !== '(') return null;
  const argsEnd = findMatchingDelimiter(script, cursor, '(', ')');
  if (argsEnd < 0) return null;
  const args = splitTopLevel(script.slice(cursor + 1, argsEnd), ',');
  const values = new Map<string, string>();
  paramNames.forEach((name, index) => {
    values.set(name, resolveNuxtArgLiteral(args[index] ?? ''));
  });
  return (name) => values.get(name) ?? '';
}

function skipWhitespace(source: string, start: number): number {
  let i = start;
  while (i < source.length && /\s/.test(source[i]!)) i += 1;
  return i;
}

function readJsFieldValueAt(
  source: string,
  start: number,
  resolveIdentifier?: (name: string) => string,
): string | null {
  const index = skipWhitespace(source, start);
  const char = source[index];
  if (char === '"' || char === "'" || char === '`') {
    return readJsStringLiteral(source, index)?.value ?? null;
  }
  if (resolveIdentifier) {
    const ident = /^[A-Za-z_$][\w$]*/.exec(source.slice(index, index + 64));
    if (ident) {
      const value = resolveIdentifier(ident[0]);
      if (value.trim()) return value;
    }
  }
  return null;
}

/** 从 JS/JSON 文本中读取指定字段的字符串字面量或变量值（跳过字符串内容） */
function extractJsFieldValues(
  source: string,
  fieldName: string,
  resolveIdentifier?: (name: string) => string,
): string[] {
  const values: string[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === '"' || char === "'" || char === '`') {
      const end = skipJsStringLiteral(source, i);
      if (end < 0) {
        i += 1;
        continue;
      }
      if (end - i <= fieldName.length + 2) {
        const key = readJsStringLiteral(source, i);
        if (key?.value === fieldName) {
          const cursor = skipWhitespace(source, end);
          if (source[cursor] === ':' || source[cursor] === '=') {
            const value = readJsFieldValueAt(source, cursor + 1, resolveIdentifier);
            if (value?.trim()) values.push(value);
          }
        }
      }
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = i;
      i += 1;
      while (i < source.length && /[\w$]/.test(source[i]!)) i += 1;
      if (source.slice(start, i) === fieldName) {
        const cursor = skipWhitespace(source, i);
        if (source[cursor] === ':' || source[cursor] === '=') {
          const value = readJsFieldValueAt(source, cursor + 1, resolveIdentifier);
          if (value?.trim()) values.push(value);
        }
      }
      continue;
    }
    i += 1;
  }
  return values;
}

interface JuejinSsrFields {
  title?: string;
  author?: string;
  coverUrl?: string;
  bodyCandidates: string[];
}

function cleanJuejinTitle(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/\s+/g, ' ')
    .replace(/\s*[-_|–—]\s*掘金\s*$/i, '')
    .trim();
}

function juejinRawToMarkdown(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return /<[a-z][\s\S]*>/i.test(trimmed) ? htmlToMarkdown(trimmed) : trimmed;
}

/** 解析掘金 Nuxt SSR 状态（window.__NUXT__ 压缩函数或普通 JSON） */
function extractNuxtPackedFields(script: string): JuejinSsrFields {
  const resolve = buildNuxtArgResolver(script) ?? (() => '');
  const fields: JuejinSsrFields = { bodyCandidates: [] };
  const infoKey = /(?:^|[{,;\s])["']?article_info["']?\s*:\s*\{/.exec(script);
  let infoBlock = '';
  if (infoKey) {
    const openIndex = (infoKey.index ?? 0) + infoKey[0].length - 1;
    const closeIndex = findMatchingDelimiter(script, openIndex, '{', '}');
    if (closeIndex > openIndex) infoBlock = script.slice(openIndex, closeIndex + 1);
  }

  const title = extractJsFieldValues(infoBlock || script, 'title', resolve)[0];
  if (title) fields.title = cleanJuejinTitle(title);

  const scopes = infoBlock ? [infoBlock, script] : [script];
  for (const scope of scopes) {
    const author = [
      ...extractJsFieldValues(scope, 'user_name', resolve),
      ...extractJsFieldValues(scope, 'username', resolve),
    ].find((value) => value.trim());
    if (author) {
      fields.author = author.trim();
      break;
    }
  }

  const cover = extractJsFieldValues(infoBlock || script, 'cover_image', resolve).find(
    (value) => value.trim(),
  );
  if (cover) fields.coverUrl = cover.trim();

  for (const fieldName of ['web_html_content', 'mark_content', 'article_content']) {
    for (const value of extractJsFieldValues(script, fieldName, resolve)) {
      if (value.trim()) fields.bodyCandidates.push(juejinRawToMarkdown(value));
    }
  }
  return fields;
}

function extractJuejinJsonLd(html: string): JuejinSsrFields {
  const result: JuejinSsrFields = { bodyCandidates: [] };
  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed: unknown = JSON.parse(match[1]!.trim());
      const items = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const item of items) {
        if (!isRecord(item)) continue;
        const rawType = item['@type'];
        const type =
          typeof rawType === 'string'
            ? rawType
            : Array.isArray(rawType)
              ? rawType.filter((value): value is string => typeof value === 'string').join(' ')
              : '';
        if (!/Article|BlogPosting|NewsArticle/i.test(type)) continue;
        const title = firstString(item.headline, item.name);
        if (title && !result.title) result.title = cleanJuejinTitle(title);
        const author = isRecord(item.author)
          ? firstString(item.author.name, item.author['@id'])
          : typeof item.author === 'string'
            ? item.author
            : undefined;
        if (author && !result.author) result.author = author;
        if (!result.coverUrl) {
          const image = item.image;
          if (typeof image === 'string') result.coverUrl = image;
          else if (Array.isArray(image)) result.coverUrl = firstString(image[0]);
          else if (isRecord(image)) result.coverUrl = firstString(image.url, image.contentUrl);
        }
        const body = firstString(item.articleBody, item.text);
        if (body) result.bodyCandidates.push(juejinRawToMarkdown(body));
      }
    } catch {
      /* ignore malformed JSON-LD */
    }
  }
  return result;
}

function applyJuejinStateObject(state: unknown, target: JuejinSsrFields): void {
  const article = findBestObject(state, (record) => {
    let score = 0;
    if (typeof record.title === 'string' && record.title) score += 2;
    if (typeof record.article_content === 'string' && record.article_content) score += 3;
    if (typeof record.mark_content === 'string' && record.mark_content) score += 2;
    if (typeof record.web_html_content === 'string' && record.web_html_content) score += 3;
    if (isRecord(record.user_info)) score += 1;
    if (typeof record.article_id === 'string') score += 1;
    return score;
  });
  if (!article) return;

  const info = isRecord(article.article_info) ? article.article_info : article;
  const title = firstString(info.title, article.title);
  if (title && !target.title) target.title = cleanJuejinTitle(title);
  const user = isRecord(info.user_info)
    ? info.user_info
    : isRecord(article.user_info)
      ? article.user_info
      : undefined;
  const author = firstString(
    user?.user_name,
    user?.username,
    user?.name,
    isRecord(article.author) ? article.author.name : undefined,
  );
  if (author && !target.author) target.author = author;
  for (const raw of [
    info.article_content,
    article.article_content,
    info.mark_content,
    article.mark_content,
    info.web_html_content,
    article.web_html_content,
  ]) {
    if (typeof raw === 'string' && raw.trim()) {
      target.bodyCandidates.push(juejinRawToMarkdown(raw));
    }
  }
  const cover = firstString(info.cover_image, article.cover_image);
  if (cover && !target.coverUrl) target.coverUrl = cover;
}

/**
 * 在任意 JSON 结构里按打分找到最符合的条目（小红书笔记 / 抖音作品 / 小宇宙单集）。
 */
function findBestObject(
  root: unknown,
  score: (value: Record<string, unknown>) => number,
): Record<string, unknown> | null {
  let best: Record<string, unknown> | null = null;
  let bestScore = 0;
  const seen = new Set<unknown>();
  const stack: unknown[] = [root];
  while (stack.length) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    const record = current as Record<string, unknown>;
    const value = score(record);
    if (value > bestScore) {
      bestScore = value;
      best = record;
    }
    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return best;
}

@Injectable()
export class LinkParserService {
  private readonly logger = new Logger(LinkParserService.name);

  constructor(
    private readonly http: SafeHttpClient,
    private readonly asr: AsrService,
    private readonly mineru: MineruParser,
  ) {}

  /** 识别并解析一个链接；任何失败都收敛为 status=failed，不抛异常 */
  async parse(rawUrl: string): Promise<ParsedLink> {
    const platform = detectLinkPlatform(rawUrl);
    const platformLabel = LINK_PLATFORM_LABELS[platform];
    try {
      const extracted = await this.extractByPlatform(rawUrl, platform);
      const capped = capContent(
        composeContent({
          title: extracted.title,
          author: extracted.author,
          durationSeconds: extracted.durationSeconds,
          url: extracted.finalUrl ?? rawUrl,
          body: extracted.body,
          transcriptSource: extracted.transcriptSource,
        }),
      );
      const notices = [extracted.notice];
      if (capped.truncated) notices.push('链接内容过长，已截断部分内容');
      const notice = notices.filter(Boolean).join('；') || undefined;
      return {
        url: rawUrl,
        finalUrl: extracted.finalUrl,
        platform,
        platformLabel,
        title: extracted.title,
        author: extracted.author,
        durationSeconds: extracted.durationSeconds,
        coverUrl: extracted.coverUrl,
        contentKind: extracted.contentKind,
        status: 'ok',
        transcriptSource: extracted.transcriptSource,
        notice,
        content: capped.content,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`链接解析失败：${rawUrl}，${message}`);
      return {
        url: rawUrl,
        platform,
        platformLabel,
        title: this.fallbackTitle(rawUrl, platformLabel),
        contentKind: platform === 'xiaoyuzhou' ? 'audio' : 'link',
        status: 'failed',
        error: message,
        transcriptSource: 'none',
        content: '',
      };
    }
  }

  private fallbackTitle(url: string, platformLabel: string): string {
    try {
      const parsed = new URL(url);
      return `${platformLabel} · ${parsed.hostname}`;
    } catch {
      return `${platformLabel}链接`;
    }
  }

  private async extractByPlatform(
    url: string,
    platform: IntakeLinkPlatform,
  ): Promise<PlatformExtraction> {
    switch (platform) {
      case 'wechat':
        return this.extractWechat(url);
      case 'bilibili':
        return this.extractBilibili(url);
      case 'xiaoyuzhou':
        return this.extractXiaoyuzhou(url);
      case 'douyin':
        return this.extractDouyin(url);
      case 'xiaohongshu':
        return this.extractXiaohongshu(url);
      case 'juejin':
        return this.extractJuejin(url);
      default:
        return this.extractGenericWeb(url);
    }
  }

  private async extractWechat(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url, { maxBytes: 8 * 1024 * 1024 });
    const html = page.text;
    const title =
      extractHtmlTitle(html) ||
      stripHtml(extractElementInnerHtml(html, 'activity-name', 'h1') ?? '') ||
      '公众号文章';
    const author =
      extractMeta(html, 'author') ||
      stripHtml(extractElementInnerHtml(html, 'js_name', 'span') ?? '') ||
      undefined;
    const bodyHtml =
      extractElementInnerHtml(html, 'js_content', 'div') ||
      html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
      '';
    let body = htmlToMarkdown(bodyHtml);
    if (!body) body = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    if (!body.trim()) {
      throw new Error('未能从公众号文章提取到正文，可能需要验证或文章已删除');
    }
    return {
      finalUrl: page.finalUrl,
      title,
      author,
      coverUrl: extractMeta(html, 'og:image') || undefined,
      contentKind: 'article',
      body,
      transcriptSource: 'description',
    };
  }

  /** 直接指向图片的链接：下载图片并 OCR，返回识别文字 */
  private async extractImageLink(
    finalUrl: string,
    contentType: string,
    buffer: Buffer,
  ): Promise<PlatformExtraction> {
    if (!buffer.length) {
      throw new Error('图片内容为空');
    }
    if (!this.mineru.isEnabled()) {
      throw new Error('未配置图片解析服务（MINERU_API_TOKEN），无法解析图片链接');
    }
    const texts = await this.mineru.ocrImages([
      {
        originalname: imageFileName(0, contentType, finalUrl),
        buffer,
      },
    ]);
    const body = texts[0]?.trim() ?? '';
    if (!body) {
      throw new Error('未能识别图片中的文字内容');
    }
    return {
      finalUrl,
      title: imageTitleFromUrl(finalUrl),
      contentKind: 'article',
      body,
      transcriptSource: 'description',
    };
  }

  private async extractGenericWeb(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url);
    if (page.contentType.toLowerCase().startsWith('image/')) {
      return this.extractImageLink(page.finalUrl, page.contentType, page.buffer);
    }
    const html = page.text;
    const title = extractHtmlTitle(html);
    const author = extractMeta(html, 'author') || extractMeta(html, 'og:site_name') || undefined;
    const bodyHtml =
      html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ??
      html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ??
      html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ??
      html;
    let body = htmlToMarkdown(bodyHtml);
    if (!body.trim()) {
      body = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    }
    if (!title && !body.trim()) {
      throw new Error('未能从网页提取到标题或正文');
    }
    return {
      finalUrl: page.finalUrl,
      title: title || '未命名网页',
      author,
      coverUrl: extractMeta(html, 'og:image') || undefined,
      contentKind: 'article',
      body,
      transcriptSource: 'description',
    };
  }

  private async extractBilibili(url: string): Promise<PlatformExtraction> {
    let pageUrl = url;
    let bvid = /BV[0-9A-Za-z]{10}/.exec(url)?.[0];
    if (!bvid) {
      const page = await this.http.fetchText(url, { maxBytes: 1024 * 1024 });
      pageUrl = page.finalUrl;
      bvid = /BV[0-9A-Za-z]{10}/.exec(pageUrl)?.[0];
    }
    if (!bvid) return this.extractGenericWeb(pageUrl);

    const apiHeaders = {
      referer: 'https://www.bilibili.com/',
      origin: 'https://www.bilibili.com',
    };
    const view = await this.http.fetchJson<{
      code?: number;
      message?: string;
      data?: {
        title?: string;
        desc?: string;
        duration?: number;
        pic?: string;
        aid?: number;
        cid?: number;
        owner?: { name?: string };
        pages?: Array<{ cid?: number }>;
      };
    }>(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers: apiHeaders,
      maxBytes: 1024 * 1024,
    });
    if (view.code !== 0 || !view.data) {
      throw new Error(
        `B站视频信息获取失败${view.message ? `：${view.message}` : ''}`,
      );
    }
    const data = view.data;
    const title = firstString(data.title) ?? `B站视频 ${bvid}`;
    const author = firstString(data.owner?.name);
    const description = firstString(data.desc) ?? '';
    const durationSeconds =
      typeof data.duration === 'number' && data.duration > 0
        ? data.duration
        : undefined;
    const aid = data.aid;
    const cid = data.cid ?? data.pages?.[0]?.cid;

    let transcript = '';
    let transcriptSource: IntakeLinkTranscriptSource = 'none';
    let notice: string | undefined;

    // 1. 优先公开字幕
    if (aid && cid) {
      try {
        const player = await this.http.fetchJson<{
          code?: number;
          data?: {
            subtitle?: {
              subtitles?: Array<{
                lan?: string;
                subtitle_url?: string;
              }>;
            };
          };
        }>(
          `https://api.bilibili.com/x/player/v2?aid=${aid}&cid=${cid}`,
          { headers: apiHeaders, maxBytes: 1024 * 1024 },
        );
        const subtitles = player.data?.subtitle?.subtitles ?? [];
        const selected =
          subtitles.find((item) => /zh|ai-zh/i.test(item.lan ?? '')) ??
          subtitles.find((item) => item.subtitle_url);
        if (selected?.subtitle_url) {
          const subUrl = selected.subtitle_url.startsWith('//')
            ? `https:${selected.subtitle_url}`
            : selected.subtitle_url;
          const subtitle = await this.http.fetchJson<{
            body?: Array<{ content?: string }>;
          }>(subUrl, { headers: apiHeaders, maxBytes: 4 * 1024 * 1024 });
          const lines = (subtitle.body ?? [])
            .map((item) => (item.content ?? '').trim())
            .filter(Boolean);
          if (lines.length) {
            transcript = lines.join('\n');
            transcriptSource = 'subtitle';
          }
        }
      } catch (error) {
        this.logger.warn(
          `B站字幕获取失败，继续尝试其他来源：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    // 2. 无字幕时尝试下载音频转写
    if (!transcript && cid && this.asr.isEnabled()) {
      try {
        const audioUrl = await this.resolveBilibiliAudioUrl(bvid, cid, apiHeaders);
        if (audioUrl) {
          transcript = await this.asr.transcribeUrl(audioUrl);
          transcriptSource = 'asr';
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice = `视频语音转写失败（${message}），已回退到视频简介`;
        this.logger.warn(`B站视频 ${bvid} 转写失败：${message}`);
      }
    }

    if (!transcript) {
      if (!notice) {
        notice = this.asr.isEnabled()
          ? '未获取到视频字幕或可下载音频，仅提取到视频简介'
          : '未获取到视频字幕，且未配置语音转写服务（ASR_API_KEY），仅提取到视频简介';
      }
      transcriptSource = description ? 'description' : 'none';
    }

    const body = transcript || description;
    if (!title && !body) {
      throw new Error('未能从B站视频提取到标题或内容');
    }
    if (notice && !description && !transcript) {
      throw new Error('未能从B站视频提取到字幕、音频或简介');
    }
    return {
      finalUrl: pageUrl,
      title,
      author,
      durationSeconds,
      coverUrl: firstString(data.pic)?.replace(/^http:/, 'https:'),
      contentKind: 'video',
      body: transcript || description || '（该视频暂无简介）',
      transcriptSource,
      notice,
    };
  }

  private async resolveBilibiliAudioUrl(
    bvid: string,
    cid: number,
    headers: Record<string, string>,
  ): Promise<string | null> {
    const play = await this.http.fetchJson<{
      code?: number;
      data?: {
        dash?: { audio?: Array<{ baseUrl?: string; base_url?: string }> };
        durl?: Array<{ url?: string }>;
      };
    }>(
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=16&fnval=16&fourk=0`,
      { headers, maxBytes: 1024 * 1024 },
    );
    if (play.code !== 0 || !play.data) return null;
    const dashAudio = play.data.dash?.audio?.[0];
    return firstString(dashAudio?.baseUrl, dashAudio?.base_url, play.data.durl?.[0]?.url) ?? null;
  }

  private async extractXiaoyuzhou(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url, { headers: MOBILE_HEADERS, maxBytes: 8 * 1024 * 1024 });
    const html = page.text;
    let title = extractHtmlTitle(html);
    let author: string | undefined;
    let durationSeconds: number | undefined;
    let audioUrl: string | undefined;
    let coverUrl = extractMeta(html, 'og:image') || undefined;
    let bodyText = '';

    // 1. __NEXT_DATA__
    const nextRaw = extractScriptContent(html, { id: '__NEXT_DATA__' });
    if (nextRaw) {
      try {
        const nextData: unknown = JSON.parse(nextRaw);
        const episode = findBestObject(nextData, (record) => {
          let score = 0;
          if (typeof record.title === 'string' && record.title) score += 2;
          if (typeof record.description === 'string') score += 1;
          if (typeof record.shownotes === 'string') score += 3;
          if (isRecord(record.audio) || isRecord(record.enclosure) || isRecord(record.podcast)) {
            score += 3;
          }
          if (typeof record.eid === 'string' || typeof record.id === 'string') score += 1;
          return score;
        });
        if (episode) {
          title = firstString(episode.title, title) ?? title;
          author =
            firstString(
              isRecord(episode.podcast) ? episode.podcast.author : undefined,
              isRecord(episode.podcast) ? episode.podcast.title : undefined,
              episode.author,
            ) ?? author;
          const rawDuration = episode.duration ?? episode.durationSeconds;
          if (typeof rawDuration === 'number' && rawDuration > 0) {
            durationSeconds = Math.round(rawDuration);
          } else if (typeof rawDuration === 'string') {
            durationSeconds = parseIsoDuration(rawDuration);
          }
          const audio = isRecord(episode.audio)
            ? episode.audio
            : isRecord(episode.enclosure)
              ? episode.enclosure
              : undefined;
          audioUrl =
            firstString(
              audio?.url,
              audio?.src,
              audio?.contentUrl,
              episode.audioUrl,
              episode.enclosureUrl,
            ) ?? audioUrl;
          const cover = episode.image ?? episode.cover ?? episode.coverUrl;
          if (isRecord(cover)) {
            coverUrl = firstString(cover.picUrl, cover.url, coverUrl) ?? coverUrl;
          } else if (typeof cover === 'string' && cover) {
            coverUrl = cover;
          }
          bodyText =
            firstString(episode.shownotes, episode.description, episode.summary) ?? '';
        }
      } catch {
        /* fallback to meta / JSON-LD */
      }
    }

    // 2. JSON-LD PodcastEpisode
    if (!bodyText || !audioUrl) {
      for (const match of html.matchAll(
        /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
      )) {
        try {
          const ld = JSON.parse(match[1]!.trim()) as Record<string, unknown>;
          const graph = Array.isArray(ld['@graph']) ? ld['@graph'] : [ld];
          for (const item of graph) {
            if (!isRecord(item)) continue;
            const rawType = item['@type'];
            const type =
              typeof rawType === 'string'
                ? rawType
                : Array.isArray(rawType)
                  ? rawType.filter((t): t is string => typeof t === 'string').join(' ')
                  : '';
            if (!/PodcastEpisode|Episode|AudioObject/i.test(type)) continue;
            title = firstString(item.name, title) ?? title;
            author =
              firstString(
                isRecord(item.partOfSeries) ? item.partOfSeries.name : undefined,
                item.author,
              ) ?? author;
            const audio = isRecord(item.audio) ? item.audio : undefined;
            audioUrl =
              firstString(audio?.contentUrl, audio?.url, item.audio) ?? audioUrl;
            if (!bodyText) {
              bodyText = firstString(item.description, item.text) ?? '';
            }
            if (!durationSeconds && typeof item.duration === 'string') {
              durationSeconds = parseIsoDuration(item.duration);
            }
          }
        } catch {
          /* ignore malformed JSON-LD */
        }
      }
    }

    if (!bodyText) {
      bodyText = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    }
    if (!audioUrl) {
      const mediaMatch = html.match(/https:\/\/media\.xyzcdn\.net\/[^"'\s\\]+/i);
      audioUrl = mediaMatch?.[0]?.replace(/\\u002F/g, '/');
    }

    let transcript = '';
    let transcriptSource: IntakeLinkTranscriptSource = 'none';
    let notice: string | undefined;
    if (audioUrl && this.asr.isEnabled()) {
      try {
        transcript = await this.asr.transcribeUrl(audioUrl);
        transcriptSource = 'asr';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice = `播客语音转写失败（${message}），已回退到节目简介`;
        this.logger.warn(`小宇宙音频转写失败：${message}`);
      }
    }

    const shownotes = bodyText ? htmlToMarkdown(bodyText) : '';
    const body = transcript || shownotes || stripHtml(bodyText);
    if (!title && !body) {
      throw new Error('未能从小宇宙节目页提取到标题或内容');
    }
    if (!transcript) {
      if (!notice) {
        notice = this.asr.isEnabled()
          ? '未能找到可下载的播客音频，仅提取到节目简介'
          : '未配置语音转写服务（ASR_API_KEY），仅提取到播客简介 / 节目笔记';
      }
      transcriptSource = body ? 'description' : 'none';
    }
    return {
      finalUrl: page.finalUrl,
      title: title || '小宇宙播客',
      author,
      durationSeconds,
      coverUrl,
      contentKind: 'audio',
      body,
      transcriptSource,
      notice,
    };
  }

  private parsePossibleJson(raw: string): unknown {
    const trimmed = raw.trim();
    try {
      return JSON.parse(trimmed);
    } catch {
      try {
        return JSON.parse(decodeURIComponent(trimmed));
      } catch {
        return null;
      }
    }
  }

  private async extractDouyin(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url, {
      headers: { ...MOBILE_HEADERS, referer: 'https://www.douyin.com/' },
      maxBytes: 8 * 1024 * 1024,
    });
    const html = page.text;
    let title = extractHtmlTitle(html);
    let author: string | undefined;
    let durationSeconds: number | undefined;
    let coverUrl = extractMeta(html, 'og:image') || extractMeta(html, 'og:image:url') || undefined;
    let description = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    let videoUrl: string | undefined;

    const candidates: string[] = [];
    const universal = extractScriptContent(html, { id: '__UNIVERSAL_DATA_FOR_REHYDRATION__' });
    if (universal) candidates.push(universal);
    const routerData = extractAssignedObject(html, 'window._ROUTER_DATA');
    if (routerData) candidates.push(routerData);
    const renderData = extractScriptContent(html, { id: 'RENDER_DATA' });
    if (renderData) candidates.push(renderData);

    for (const raw of candidates) {
      const parsed = this.parsePossibleJson(raw);
      if (!parsed) continue;
      const item = findBestObject(parsed, (record) => {
        let score = 0;
        if (typeof record.desc === 'string' && record.desc) score += 2;
        if (isRecord(record.video)) score += 3;
        if (isRecord(record.author)) score += 1;
        if (typeof record.aweme_id === 'string' || typeof record.awemeId === 'string') score += 1;
        return score;
      });
      if (!item) continue;
      description = firstString(item.desc, description) ?? description;
      title = firstString(item.desc, title) ?? title;
      const authorRecord = isRecord(item.author) ? item.author : undefined;
      author = firstString(authorRecord?.nickname, authorRecord?.unique_id) ?? author;
      const video = isRecord(item.video) ? item.video : undefined;
      if (video) {
        const rawDuration = video.duration;
        if (typeof rawDuration === 'number' && rawDuration > 0) {
          durationSeconds =
            rawDuration > 1000 ? Math.round(rawDuration / 1000) : Math.round(rawDuration);
        }
        const playAddr = isRecord(video.play_addr) ? video.play_addr : undefined;
        const urlList = Array.isArray(playAddr?.url_list) ? playAddr.url_list : undefined;
        const bitRate = Array.isArray(video.bit_rate) ? video.bit_rate[0] : undefined;
        const bitRatePlay = isRecord(bitRate) && isRecord(bitRate.play_addr)
          ? bitRate.play_addr
          : undefined;
        const bitRateList = Array.isArray(bitRatePlay?.url_list)
          ? bitRatePlay.url_list
          : undefined;
        videoUrl = firstString(
          urlList?.[0],
          bitRateList?.[0],
          Array.isArray(video.playAddr) ? video.playAddr[0] : undefined,
        );
        const cover = isRecord(video.cover) ? video.cover : undefined;
        const coverList = Array.isArray(cover?.url_list) ? cover.url_list : undefined;
        coverUrl = firstString(coverList?.[0], coverUrl) ?? coverUrl;
      }
      break;
    }

    if (!title) {
      const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
      title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]).trim() : '抖音视频';
    }
    let transcript = '';
    let transcriptSource: IntakeLinkTranscriptSource = 'none';
    let notice: string | undefined;
    if (videoUrl && this.asr.isEnabled()) {
      try {
        transcript = await this.asr.transcribeUrl(videoUrl);
        transcriptSource = 'asr';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice = `视频语音转写失败（${message}），已回退到视频文案`;
        this.logger.warn(`抖音视频转写失败：${message}`);
      }
    }
    const body = transcript || description || '';
    if (!body && !title) {
      throw new Error('未能从抖音链接提取到视频文案，可能需要登录或链接已失效');
    }
    if (!transcript) {
      if (!notice) {
        notice = this.asr.isEnabled()
          ? '未能获取抖音视频音轨，仅提取到视频文案'
          : '未配置语音转写服务（ASR_API_KEY），仅提取到抖音视频文案';
      }
      transcriptSource = body ? 'description' : 'none';
    }
    return {
      finalUrl: page.finalUrl,
      title: title || body.slice(0, 40),
      author,
      durationSeconds,
      coverUrl,
      contentKind: 'video',
      body: body || '（该视频暂无文案）',
      transcriptSource,
      notice,
    };
  }

  private async extractJuejin(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url, {
      headers: { referer: 'https://juejin.cn/' },
      maxBytes: 8 * 1024 * 1024,
    });
    const html = page.text;
    const fields: JuejinSsrFields = { bodyCandidates: [] };

    // 1. 先抓齐页面内嵌的文章内容与元信息：
    //    JSON-LD、旧版 __INITIAL_STATE__、Nuxt __NUXT__ 状态。
    const jsonLd = extractJuejinJsonLd(html);
    if (jsonLd.title) fields.title = jsonLd.title;
    if (jsonLd.author) fields.author = jsonLd.author;
    if (jsonLd.coverUrl) fields.coverUrl = jsonLd.coverUrl;
    fields.bodyCandidates.push(...jsonLd.bodyCandidates);

    const initialStateRaw = extractAssignedObject(html, '__INITIAL_STATE__');
    if (initialStateRaw) {
      try {
        const state = JSON.parse(initialStateRaw.replace(/\bundefined\b/g, 'null')) as unknown;
        applyJuejinStateObject(state, fields);
      } catch {
        /* 继续尝试其他来源 */
      }
    }

    const nuxtStart = html.indexOf('window.__NUXT__');
    if (nuxtStart >= 0) {
      const scriptEnd = html.indexOf('</script>', nuxtStart);
      const script = html.slice(nuxtStart, scriptEnd < 0 ? undefined : scriptEnd);
      const packed = extractNuxtPackedFields(script);
      if (packed.title) fields.title = packed.title;
      if (packed.author) fields.author = packed.author;
      if (packed.coverUrl) fields.coverUrl = packed.coverUrl;
      fields.bodyCandidates.push(...packed.bodyCandidates);
    }

    // 2. 页面渲染后的正文 DOM。
    const domHtml =
      extractClassInnerHtml(html, ['article-viewer', 'markdown-body', 'article-content']) ||
      extractElementInnerHtml(html, 'article-root') ||
      html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
      html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i)?.[1] ||
      '';
    const domBody = juejinRawToMarkdown(domHtml);
    if (domBody.trim()) fields.bodyCandidates.push(domBody);

    // 3. 标题 / 作者 / 封面回退。
    if (!fields.title) {
      const domTitleHtml =
        html.match(
          /<h1\b[^>]*class=["'][^"']*article-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i,
        )?.[1] ?? '';
      fields.title =
        cleanJuejinTitle(stripHtml(domTitleHtml)) ||
        cleanJuejinTitle(extractMeta(html, 'og:title')) ||
        cleanJuejinTitle(extractMeta(html, 'twitter:title')) ||
        cleanJuejinTitle(extractHtmlTitle(html));
    }
    if (!fields.author) {
      const authorHtml =
        html.match(
          /<[a-z0-9]+\b[^>]*class=["'][^"']*(?:author-name|username)[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i,
        )?.[1] ?? '';
      fields.author =
        stripHtml(authorHtml) || extractMeta(html, 'author') || undefined;
    }
    if (!fields.coverUrl) {
      fields.coverUrl =
        extractMeta(html, 'og:image') ||
        extractMeta(html, 'twitter:image') ||
        undefined;
    }

    // 4. 选取最完整的正文；仍为空时回退到整页内容，再交给智能录入的草稿流程提炼。
    let body = '';
    for (const candidate of fields.bodyCandidates) {
      const trimmed = candidate.trim();
      if (trimmed.length > body.length) body = trimmed;
    }
    if (!body) {
      const fullPageHtml =
        /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] ?? html;
      body = juejinRawToMarkdown(fullPageHtml);
    }
    if (!body) {
      body = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    }
    if (!body.trim()) {
      throw new Error('未能从掘金文章提取到正文，可能需要登录或文章已删除');
    }

    const title = cleanJuejinTitle(fields.title ?? '');
    return {
      finalUrl: page.finalUrl,
      title: title || '掘金文章',
      author: fields.author,
      coverUrl: fields.coverUrl,
      contentKind: 'article',
      body: body.trim(),
      transcriptSource: 'description',
    };
  }

  private async extractXiaohongshu(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url, {
      headers: { ...MOBILE_HEADERS, referer: 'https://www.xiaohongshu.com/' },
      maxBytes: 8 * 1024 * 1024,
    });
    const html = page.text;
    let title = extractHtmlTitle(html);
    let description =
      extractMeta(html, 'og:description') ||
      extractMeta(html, 'description') ||
      extractMeta(html, 'og:title') ||
      '';
    let author: string | undefined;
    let durationSeconds: number | undefined;
    let videoUrl: string | undefined;
    let imageCount = 0;
    let imageUrls: string[] = [];
    let coverUrl = extractMeta(html, 'og:image') || undefined;
    const tags: string[] = [];

    const stateRaw = extractAssignedObject(html, '__INITIAL_STATE__');
    if (stateRaw) {
      try {
        const state = JSON.parse(stateRaw.replace(/\bundefined\b/g, 'null')) as unknown;
        const note = findBestObject(state, (record) => {
          let score = 0;
          if (typeof record.title === 'string' || typeof record.displayTitle === 'string') score += 2;
          if (typeof record.desc === 'string') score += 2;
          if (isRecord(record.video)) score += 3;
          if (Array.isArray(record.imageList)) score += 2;
          if (isRecord(record.user)) score += 1;
          if (typeof record.noteId === 'string') score += 1;
          return score;
        });
        if (note) {
          const noteTitle = firstString(note.title, note.displayTitle);
          const noteDesc = firstString(note.desc, note.description);
          if (noteTitle) title = noteTitle;
          if (noteDesc) description = noteDesc;
          const user = isRecord(note.user) ? note.user : undefined;
          author = firstString(user?.nickname, user?.nickName, user?.name);
          if (Array.isArray(note.tagList)) {
            for (const tag of note.tagList) {
              if (isRecord(tag)) {
                const name = firstString(tag.name);
                if (name) tags.push(name);
              }
            }
          }
          if (Array.isArray(note.imageList)) imageCount = note.imageList.length;
          imageUrls = collectXhsImageUrls(note);
          const video = isRecord(note.video) ? note.video : undefined;
          if (video) {
            const media = isRecord(video.media) ? video.media : undefined;
            const stream = isRecord(media?.stream) ? media.stream : undefined;
            const h264 = Array.isArray(stream?.h264) ? stream.h264[0] : undefined;
            const h265 = Array.isArray(stream?.h265) ? stream.h265[0] : undefined;
            videoUrl = firstString(
              isRecord(h264) ? h264.masterUrl : undefined,
              isRecord(h265) ? h265.masterUrl : undefined,
              isRecord(video.consumer) ? video.consumer.originVideoKey : undefined,
            );
            const capa = isRecord(video.capa) ? video.capa : undefined;
            if (typeof capa?.duration === 'number' && capa.duration > 0) {
              durationSeconds = Math.round(capa.duration);
            }
          }
          if (!coverUrl) {
            const imageList = Array.isArray(note.imageList) ? note.imageList : [];
            const first = isRecord(imageList[0]) ? imageList[0] : undefined;
            coverUrl = firstString(first?.urlDefault, first?.url, first?.urlPre, coverUrl) ?? coverUrl;
          }
        }
      } catch {
        /* fallback to meta */
      }
    }

    const isVideo = Boolean(videoUrl) || Boolean(description && /视频/.test(title ?? ''));
    let transcript = '';
    let transcriptSource: IntakeLinkTranscriptSource = 'none';
    let notice: string | undefined;
    if (videoUrl && this.asr.isEnabled()) {
      try {
        transcript = await this.asr.transcribeUrl(videoUrl);
        transcriptSource = 'asr';
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        notice = `视频语音转写失败（${message}），已回退到笔记正文`;
        this.logger.warn(`小红书视频转写失败：${message}`);
      }
    }

    // 图文笔记：下载图片并 OCR，把图片里的文字并入笔记内容。
    let imageOcrTexts: string[] = [];
    if (!isVideo && imageUrls.length > 0) {
      const imagesToOcr = imageUrls.slice(0, MAX_XHS_OCR_IMAGES);
      if (!this.mineru.isEnabled()) {
        notice = '未配置图片解析服务（MINERU_API_TOKEN），仅提取到笔记正文';
      } else {
        const downloaded = await Promise.all(
          imagesToOcr.map(async (imageUrl, index) => {
            try {
              const response = await this.http.fetch(imageUrl, {
                headers: {
                  ...MOBILE_HEADERS,
                  referer: 'https://www.xiaohongshu.com/',
                  accept:
                    'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                },
                maxBytes: MAX_LINK_IMAGE_BYTES,
                timeoutMs: 30_000,
              });
              const contentType = response.contentType.toLowerCase();
              if (!contentType.startsWith('image/') || !response.buffer.length) {
                this.logger.warn(`小红书图片响应不是有效图片：${imageUrl}`);
                return null;
              }
              return {
                originalname: imageFileName(
                  index,
                  contentType,
                  response.finalUrl,
                ),
                buffer: response.buffer,
              } satisfies MineruParseInput;
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              this.logger.warn(`小红书图片下载失败：${imageUrl}，${message}`);
              return null;
            }
          }),
        );
        const files = downloaded.filter(
          (item): item is MineruParseInput => item !== null,
        );
        if (files.length === 0) {
          notice = '未能下载小红书图片，仅提取到笔记正文';
        } else {
          try {
            const texts = await this.mineru.ocrImages(files);
            imageOcrTexts = texts.map((text) => text.trim());
            const recognized = imageOcrTexts.filter(Boolean).length;
            const failedDownloads = imagesToOcr.length - files.length;
            if (recognized === 0) {
              notice = '小红书图片未识别到文字，仅提取到笔记正文';
            } else if (failedDownloads > 0 || recognized < files.length) {
              notice = `部分图片未解析成功，已识别 ${recognized}/${imagesToOcr.length} 张图片文字`;
            } else if (imageUrls.length > imagesToOcr.length) {
              notice = `图片较多，仅解析前 ${imagesToOcr.length} 张`;
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            notice = `图片内容解析失败（${message}），仅提取到笔记正文`;
            this.logger.warn(`小红书图片 OCR 失败：${message}`);
          }
        }
      }
    }

    const parts: string[] = [];
    if (transcript) parts.push(transcript);
    if (description) parts.push(description.trim());
    if (imageCount > 0) parts.push(`（图片笔记，共 ${imageCount} 张图片）`);
    const ocrSections: string[] = [];
    for (let index = 0; index < imageOcrTexts.length; index += 1) {
      const text = imageOcrTexts[index];
      if (!text) continue;
      ocrSections.push(
        `### 图 ${index + 1}\n\n${demoteMarkdownHeadings(text)}`,
      );
    }
    if (ocrSections.length > 0) {
      parts.push(`## 图片文字内容\n\n${ocrSections.join('\n\n')}`);
    }
    if (tags.length) parts.push(`标签：${tags.map((tag) => `#${tag}`).join(' ')}`);
    let body = parts.filter(Boolean).join('\n\n');
    if (!body) body = title ?? '';
    if (!title && !body) {
      throw new Error('未能从小红书链接提取到内容，可能需要登录或链接已失效');
    }
    if (!transcript) {
      if (isVideo && !notice) {
        notice = this.asr.isEnabled()
          ? '未能获取小红书视频音轨，仅提取到笔记正文'
          : '未配置语音转写服务（ASR_API_KEY），仅提取到笔记正文 / 视频文案';
      }
      transcriptSource = body ? 'description' : 'none';
    }
    return {
      finalUrl: page.finalUrl,
      title: title || body.slice(0, 40),
      author,
      durationSeconds,
      coverUrl,
      contentKind: isVideo ? 'video' : 'article',
      body,
      transcriptSource,
      notice,
    };
  }
}
