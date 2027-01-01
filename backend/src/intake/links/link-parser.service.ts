import { Injectable, Logger } from '@nestjs/common';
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
    for (const match of html.slice(start).matchAll(tagPattern)) {
      if (match[1] !== '/') {
        depth += 1;
      } else {
        depth -= 1;
        if (depth === 0) {
          return html.slice(start, start + match.index!);
        }
      }
    }
    return html.slice(start);
  }
  return '';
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

  private async extractGenericWeb(url: string): Promise<PlatformExtraction> {
    const page = await this.http.fetchText(url);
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
    let title = extractHtmlTitle(html);
    let author = extractMeta(html, 'author') || undefined;
    let coverUrl = extractMeta(html, 'og:image') || undefined;
    let body = '';

    // 1. 页面内嵌 SSR 状态（article_content / mark_content）
    const stateRaw = extractAssignedObject(html, '__INITIAL_STATE__');
    if (stateRaw) {
      try {
        const state = JSON.parse(stateRaw.replace(/\bundefined\b/g, 'null')) as unknown;
        const article = findBestObject(state, (record) => {
          let score = 0;
          if (typeof record.title === 'string' && record.title) score += 2;
          if (typeof record.article_content === 'string' && record.article_content) score += 3;
          if (typeof record.mark_content === 'string' && record.mark_content) score += 2;
          if (isRecord(record.user_info)) score += 1;
          if (typeof record.article_id === 'string') score += 1;
          return score;
        });
        if (article) {
          title =
            firstString(
              isRecord(article.article_info) ? article.article_info.title : undefined,
              article.title,
              title,
            ) ?? title;
          const info = isRecord(article.article_info) ? article.article_info : article;
          const user = isRecord(info.user_info)
            ? info.user_info
            : isRecord(article.user_info)
              ? article.user_info
              : undefined;
          author =
            firstString(
              user?.user_name,
              user?.username,
              user?.name,
              isRecord(article.author) ? article.author.name : undefined,
            ) ?? author;
          const rawContent = firstString(
            info.article_content,
            article.article_content,
            info.mark_content,
            article.mark_content,
          );
          if (rawContent) {
            const converted = /<[a-z][\s\S]*>/i.test(rawContent)
              ? htmlToMarkdown(rawContent)
              : rawContent;
            body = converted.trim();
          }
          const infoCover = firstString(info.cover_image, article.cover_image);
          if (infoCover) coverUrl = infoCover;
        }
      } catch {
        /* fallback to JSON-LD / DOM */
      }
    }

    // 2. JSON-LD Article
    if (!body) {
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
            if (!/Article|BlogPosting|NewsArticle/i.test(type)) continue;
            title = firstString(item.headline, item.name, title) ?? title;
            const itemAuthor = isRecord(item.author) ? item.author.name : item.author;
            author = firstString(itemAuthor, author) ?? author;
            const articleBody = firstString(item.articleBody, item.text);
            if (articleBody) body = articleBody;
            break;
          }
        } catch {
          /* ignore malformed JSON-LD */
        }
      }
    }

    // 3. 页面渲染后的正文 DOM
    if (!body) {
      const bodyHtml =
        extractClassInnerHtml(html, ['article-content', 'markdown-body', 'article-viewer']) ||
        html.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)?.[1] ||
        '';
      body = htmlToMarkdown(bodyHtml);
    }
    if (!title) {
      const titleHtml =
        html.match(
          /<h1\b[^>]*class=["'][^"']*article-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i,
        )?.[1] ?? '';
      title = stripHtml(titleHtml);
    }
    if (!author) {
      const authorHtml =
        html.match(
          /<[a-z0-9]+\b[^>]*class=["'][^"']*(?:author-name|username)[^"']*["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i,
        )?.[1] ?? '';
      author = stripHtml(authorHtml) || undefined;
    }

    if (!body.trim()) {
      body = extractMeta(html, 'og:description') || extractMeta(html, 'description');
    }
    if (!title && !body.trim()) {
      throw new Error('未能从掘金文章提取到标题或正文，可能需要登录或文章已删除');
    }
    const finalUrl = page.finalUrl;
    const canonicalTitle = title || '掘金文章';
    return {
      finalUrl,
      title: canonicalTitle,
      author,
      coverUrl,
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

    const parts: string[] = [];
    if (transcript) parts.push(transcript);
    if (description) parts.push(description.trim());
    if (imageCount > 0) parts.push(`（图片笔记，共 ${imageCount} 张图片）`);
    if (tags.length) parts.push(`标签：${tags.map((tag) => `#${tag}`).join(' ')}`);
    let body = parts.filter(Boolean).join('\n\n');
    if (!body) body = title ?? '';
    if (!title && !body) {
      throw new Error('未能从小红书链接提取到内容，可能需要登录或链接已失效');
    }
    if (!transcript) {
      if (!notice) {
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
