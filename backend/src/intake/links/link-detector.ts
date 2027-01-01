import type { IntakeLinkPlatform } from '../intake.types.js';

export const LINK_PLATFORM_LABELS: Record<IntakeLinkPlatform, string> = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  wechat: '公众号',
  bilibili: 'B站',
  xiaoyuzhou: '小宇宙',
  juejin: '掘金',
  web: '网页',
};

/** 单次录入最多解析的链接数，避免一次提交触发过多外部请求 */
export const MAX_LINKS_PER_INTAKE = 5;

const URL_PATTERN = /https?:\/\/[^\s<>"'，。！？；、）】》]+/gi;

function trimTrailingPunctuation(raw: string): string {
  return raw.replace(/[.,;:!?)\]}>'"]+$/, '');
}

function normalizeUrl(raw: string): string | null {
  try {
    const url = new URL(trimTrailingPunctuation(raw));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function detectLinkPlatform(rawUrl: string): IntakeLinkPlatform {
  let host = '';
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return 'web';
  }
  if (
    host === 'xhslink.com' ||
    host.endsWith('.xhslink.com') ||
    host === 'xiaohongshu.com' ||
    host.endsWith('.xiaohongshu.com')
  ) {
    return 'xiaohongshu';
  }
  if (
    host === 'v.douyin.com' ||
    host.endsWith('.v.douyin.com') ||
    host === 'douyin.com' ||
    host.endsWith('.douyin.com') ||
    host.endsWith('.iesdouyin.com')
  ) {
    return 'douyin';
  }
  if (host === 'mp.weixin.qq.com') return 'wechat';
  if (
    host === 'b23.tv' ||
    host.endsWith('.b23.tv') ||
    host === 'bilibili.com' ||
    host.endsWith('.bilibili.com') ||
    host === 'bili2233.cn' ||
    host.endsWith('.bili2233.cn')
  ) {
    return 'bilibili';
  }
  if (
    host === 'xiaoyuzhoufm.com' ||
    host.endsWith('.xiaoyuzhoufm.com')
  ) {
    return 'xiaoyuzhou';
  }
  if (
    host === 'juejin.cn' ||
    host.endsWith('.juejin.cn') ||
    host === 'juejin.im' ||
    host.endsWith('.juejin.im')
  ) {
    return 'juejin';
  }
  return 'web';
}

export interface ExtractedLink {
  url: string;
  platform: IntakeLinkPlatform;
  platformLabel: string;
}

/** 从用户粘贴的文字（例如分享口令 + 链接）中提取去重后的 http(s) 链接 */
export function extractLinksFromText(text: string): ExtractedLink[] {
  if (!text) return [];
  const seen = new Set<string>();
  const links: ExtractedLink[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = normalizeUrl(match[0]);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const platform = detectLinkPlatform(url);
    links.push({
      url,
      platform,
      platformLabel: LINK_PLATFORM_LABELS[platform],
    });
  }
  return links;
}

/** 去掉文字中的链接，用于判断用户是否还提供了链接以外的有效内容 */
export function stripLinksFromText(text: string): string {
  if (!text) return '';
  return text
    .replace(URL_PATTERN, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
