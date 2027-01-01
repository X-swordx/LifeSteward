import { createRequire } from 'node:module';
import TurndownService from 'turndown';
import { cleanMarkdown } from '../../document/parser/utils/markdown.util.js';

// turndown-plugin-gfm 是 CJS 包，ESM 下必须用 createRequire 加载。
const require = createRequire(import.meta.url);
const { gfm } = require('turndown-plugin-gfm') as {
  gfm: (service: TurndownService) => void;
};

export function createTurndown(): TurndownService {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  turndown.use(gfm);
  turndown.remove(['script', 'style', 'noscript', 'iframe']);
  return turndown;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function decodeHtmlEntities(input: string): string {
  if (!input) return '';
  return input.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi,
    (match, entity: string) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith('#x')) {
        const code = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (lower.startsWith('#')) {
        const code = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[lower] ?? match;
    },
  );
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  for (const match of tag.matchAll(attrPattern)) {
    const name = match[1]!.toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

export function extractMeta(html: string, key: string): string {
  const wanted = key.toLowerCase();
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(match[0]);
    const name = (attrs.property ?? attrs.name ?? attrs.itemprop ?? '').toLowerCase();
    if (name === wanted && attrs.content) {
      return attrs.content.trim();
    }
  }
  return '';
}

export function extractHtmlTitle(html: string): string {
  const ogTitle = extractMeta(html, 'og:title') || extractMeta(html, 'twitter:title');
  if (ogTitle) return ogTitle;
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1] ? decodeHtmlEntities(match[1]).replace(/\s+/g, ' ').trim() : '';
}

/** 提取指定 id 的脚本 JSON 或页面内联 JSON 文本（未做 JSON.parse） */
export function extractScriptContent(
  html: string,
  options: { id?: string; type?: string } = {},
): string | null {
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptPattern)) {
    const attrs = parseAttributes(`<script ${match[1] ?? ''}>`);
    if (options.id && attrs.id !== options.id) continue;
    if (options.type && attrs.type !== options.type) continue;
    const content = match[2]?.trim();
    if (content) return content;
  }
  return null;
}

/** 从页面脚本赋值（如 window.__INITIAL_STATE__ = {...}）中截取平衡的花括号对象文本 */
export function extractAssignedObject(html: string, marker: string): string | null {
  const index = html.indexOf(marker);
  if (index < 0) return null;
  const start = html.indexOf('{', index + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = start; i < html.length; i += 1) {
    const char = html[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        inString = false;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      inString = true;
      quote = char;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  return null;
}

export function stripHtml(html: string): string {
  if (!html) return '';
  const withoutNoise = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ');
  const spaced = withoutNoise
    .replace(/<\/?(?:p|div|br|li|h[1-6]|tr|section|article|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(spaced)
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

export function htmlToMarkdown(html: string): string {
  if (!html) return '';
  const cleaned = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
  return cleanMarkdown(createTurndown().turndown(cleaned));
}

/** 找到 id 对应的元素并返回其内部 HTML（支持同名标签嵌套） */
export function extractElementInnerHtml(
  html: string,
  id: string,
  tagName = 'div',
): string | null {
  const openPattern = new RegExp(
    `<${tagName}\\b[^>]*\\bid\\s*=\\s*["']${id}["'][^>]*>`,
    'i',
  );
  const openMatch = openPattern.exec(html);
  if (!openMatch) return null;
  const start = openMatch.index + openMatch[0].length;
  const tagPattern = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
  tagPattern.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(html)) !== null) {
    const isClose = match[1] === '/';
    if (!isClose) {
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

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}
