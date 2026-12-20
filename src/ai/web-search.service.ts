import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  siteName?: string;
}

export interface WebSearchResult {
  query: string;
  items: WebSearchHit[];
  error?: string;
}

interface BochaResponse {
  code?: number;
  msg?: string;
  data?: {
    webPages?: {
      value?: Array<{
        name?: string;
        url?: string;
        summary?: string;
        snippet?: string;
        siteName?: string;
      }>;
    };
  };
}

const BOCHA_DEFAULT_BASE_URL = 'https://api.bochaai.com';
const BOCHA_TIMEOUT_MS = 15_000;

/** Bocha Web Search，与参考实现同一接口 */
@Injectable()
export class WebSearchService {
  private readonly logger = new Logger(WebSearchService.name);
  private readonly baseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.baseUrl =
      config.get<string>('BOCHA_BASE_URL')?.trim() || BOCHA_DEFAULT_BASE_URL;
  }

  async search(query: string, count = 5): Promise<WebSearchResult> {
    const apiKey = this.config.get<string>('BOCHA_API_KEY')?.trim();
    if (!apiKey) {
      return {
        query,
        items: [],
        error: '未配置 BOCHA_API_KEY，无法联网搜索',
      };
    }

    const normalizedCount = Number.isFinite(count) ? Math.trunc(count) : 5;
    const clampedCount = Math.min(Math.max(normalizedCount, 1), 10);
    const endpoint = `${this.baseUrl.replace(/\/+$/, '')}/v1/web-search`;

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          freshness: 'noLimit',
          summary: true,
          count: clampedCount,
        }),
        signal: AbortSignal.timeout(BOCHA_TIMEOUT_MS),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        this.logger.warn(`Bocha 搜索失败：status=${response.status}`);
        return {
          query,
          items: [],
          error: `搜索失败（${response.status}）${detail.slice(0, 120)}`,
        };
      }

      let json: BochaResponse;
      try {
        json = (await response.json()) as BochaResponse;
      } catch {
        return { query, items: [], error: '搜索接口返回格式错误' };
      }

      if (json.code !== 200 || !json.data) {
        return {
          query,
          items: [],
          error: json.msg ?? '搜索接口返回异常',
        };
      }

      const items = (json.data.webPages?.value ?? [])
        .filter((page) => page.url && page.name)
        .map((page) => ({
          title: page.name as string,
          url: page.url as string,
          snippet: (page.summary || page.snippet || '').trim(),
          siteName: page.siteName,
        }));

      return { query, items };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Bocha 搜索异常：${message}`);
      return { query, items: [], error: message };
    }
  }
}
