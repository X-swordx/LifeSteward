import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface SafeFetchResponse {
  finalUrl: string;
  status: number;
  contentType: string;
  buffer: Buffer;
}

export const DEFAULT_LINK_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_LINK_FETCH_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 4;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((item) => Number(item));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::' || normalized === '::1') return true;
  const first = normalized.split(':')[0] ?? '';
  const firstValue = Number.parseInt(first || '0', 16);
  if (Number.isFinite(firstValue)) {
    // fc00::/7（唯一本地地址）与 fe80::/10（链路本地）
    if ((firstValue & 0xfe00) === 0xfc00) return true;
    if ((firstValue & 0xffc0) === 0xfe80) return true;
    if ((firstValue & 0xff00) === 0xff00) return true;
  }
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return isPrivateIpv4(mapped);
  }
  return false;
}

export function isPrivateIpAddress(address: string): boolean {
  const cleaned = address.replace(/^\[|\]$/g, '');
  const family = isIP(cleaned);
  if (family === 4) return isPrivateIpv4(cleaned);
  if (family === 6) return isPrivateIpv6(cleaned);
  return false;
}

/**
 * 198.18.0.0/15 是 RFC 2544 基准测试保留段，Clash / mihomo 等 TUN 代理常用它做
 * fake-IP 映射（所有域名都解析到这个段，由代理接管转发）。仅对域名解析结果放行，
 * 字面 IP 仍按内网地址拦截，避免绕过 SSRF 校验直接访问保留地址。
 */
function isFakeIpRange(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

export function isBlockedResolvedAddress(address: string): boolean {
  return isPrivateIpAddress(address) && !isFakeIpRange(address);
}

/**
 * 校验外部链接，拒绝 file:/javascript: 等协议以及内网地址，避免 SSRF。
 * 返回规范化后的 URL；不合法时抛出可直接展示给用户的错误。
 */
export function assertSafeHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('链接格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('仅支持 http/https 链接');
  }
  if (url.username || url.password) {
    throw new Error('链接不能包含用户名或密码');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('链接缺少域名');
  if (isIP(host)) {
    if (isPrivateIpAddress(host)) {
      throw new Error('不支持访问内网或本机地址');
    }
    return url;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('不支持访问内网或本机地址');
  }
  return url;
}

/**
 * 安全的 HTTP 客户端：
 * - 只允许访问公网 http/https 地址（校验字面 IP 与 DNS 解析结果）；
 * - 手动跟随重定向并逐跳校验；
 * - 限制单次响应体积与超时，避免被超大文件或慢响应拖垮。
 */
@Injectable()
export class SafeHttpClient {
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxBytes: number;
  private readonly allowPrivateNetwork: boolean;

  constructor(config: ConfigService) {
    const timeout = Number(config.get('LINK_FETCH_TIMEOUT_MS', DEFAULT_LINK_FETCH_TIMEOUT_MS));
    this.defaultTimeoutMs =
      Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_LINK_FETCH_TIMEOUT_MS;
    const maxBytes = Number(config.get('LINK_FETCH_MAX_BYTES', DEFAULT_LINK_FETCH_MAX_BYTES));
    this.defaultMaxBytes =
      Number.isFinite(maxBytes) && maxBytes > 0
        ? maxBytes
        : DEFAULT_LINK_FETCH_MAX_BYTES;
    this.allowPrivateNetwork =
      (config.get<string>('LINK_FETCH_ALLOW_PRIVATE') ?? '').toLowerCase() === 'true';
  }

  async fetch(url: string, options: SafeFetchOptions = {}): Promise<SafeFetchResponse> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBytes = options.maxBytes ?? this.defaultMaxBytes;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    let current = assertSafeHttpUrl(url);

    for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
      if (!this.allowPrivateNetwork) {
        await this.assertHostResolvesToPublic(current.hostname);
      }
      const response = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...options.headers,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) {
          throw new Error(`链接返回 ${response.status} 但缺少跳转地址`);
        }
        if (redirect === maxRedirects) {
          throw new Error('链接跳转次数过多');
        }
        const next = new URL(location, current);
        current = assertSafeHttpUrl(next.toString());
        continue;
      }

      if (!response.ok) {
        throw new Error(`链接请求失败（HTTP ${response.status}）`);
      }

      const buffer = await this.readLimitedBody(response, maxBytes);
      return {
        finalUrl: current.toString(),
        status: response.status,
        contentType: response.headers.get('content-type') ?? '',
        buffer,
      };
    }

    throw new Error('链接跳转次数过多');
  }

  async fetchText(url: string, options: SafeFetchOptions = {}): Promise<{
    finalUrl: string;
    contentType: string;
    text: string;
    buffer: Buffer;
  }> {
    const result = await this.fetch(url, options);
    const contentType = result.contentType.toLowerCase();
    let text = result.buffer.toString('utf8');
    if (
      contentType.includes('gbk') ||
      contentType.includes('gb2312') ||
      contentType.includes('gb18030')
    ) {
      try {
        text = new TextDecoder('gbk').decode(result.buffer);
      } catch {
        /* 保留 UTF-8 结果 */
      }
    }
    return {
      finalUrl: result.finalUrl,
      contentType: result.contentType,
      text,
      buffer: result.buffer,
    };
  }

  async fetchJson<T>(url: string, options: SafeFetchOptions = {}): Promise<T> {
    const result = await this.fetchText(url, options);
    try {
      return JSON.parse(result.text) as T;
    } catch {
      throw new Error('外部接口返回的不是合法 JSON');
    }
  }

  private async assertHostResolvesToPublic(hostname: string): Promise<void> {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (isIP(host)) {
      if (isPrivateIpAddress(host)) {
        throw new Error('不支持访问内网或本机地址');
      }
      return;
    }
    let addresses: Array<{ address: string }>;
    try {
      addresses = await dnsLookup(host, { all: true });
    } catch {
      throw new Error(`无法解析域名：${host}`);
    }
    if (addresses.some((item) => isBlockedResolvedAddress(item.address))) {
      throw new Error('不支持访问内网或本机地址');
    }
  }

  private async readLimitedBody(
    response: Response,
    maxBytes: number,
  ): Promise<Buffer> {
    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > maxBytes) {
        throw new Error('链接内容过大，已停止读取');
      }
      return buffer;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error('链接内容过大，已停止读取');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
}
