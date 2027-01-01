import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SafeHttpClient } from './safe-http.client.js';

const DEFAULT_ASR_TIMEOUT_MS = 120_000;
const DEFAULT_ASR_MAX_BYTES = 50 * 1024 * 1024;

function filenameFromUrl(rawUrl: string, contentType: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const base = pathname.split('/').filter(Boolean).pop() ?? '';
    if (/\.[a-z0-9]{2,5}$/i.test(base)) return base;
  } catch {
    /* ignore */
  }
  const type = contentType.toLowerCase();
  if (type.includes('wav')) return 'audio.wav';
  if (type.includes('mpeg') || type.includes('mp3')) return 'audio.mp3';
  if (type.includes('mp4') || type.includes('m4a')) return 'audio.m4a';
  if (type.includes('ogg')) return 'audio.ogg';
  if (type.includes('webm')) return 'audio.webm';
  return 'audio.mp3';
}

export interface AsrResult {
  text: string;
}

/**
 * 音视频 / 播客语音转写（OpenAI 兼容 /audio/transcriptions 接口）。
 *
 * 未配置 ASR_API_KEY 时禁用；调用方回退到字幕 / 简介，并在录入结果里给出提示。
 */
@Injectable()
export class AsrService {
  private readonly logger = new Logger(AsrService.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly language: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(
    private readonly config: ConfigService,
    private readonly http: SafeHttpClient,
  ) {
    this.apiKey = (config.get<string>('ASR_API_KEY') ?? '').trim();
    this.baseUrl = (
      config.get<string>('ASR_BASE_URL') ?? 'https://api.openai.com/v1'
    )
      .trim()
      .replace(/\/+$/, '');
    this.model = (config.get<string>('ASR_MODEL') ?? 'whisper-1').trim();
    this.language = (config.get<string>('ASR_LANGUAGE') ?? 'zh').trim();

    const timeout = Number(config.get('ASR_TIMEOUT_MS', DEFAULT_ASR_TIMEOUT_MS));
    this.timeoutMs =
      Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_ASR_TIMEOUT_MS;
    const maxBytes = Number(config.get('ASR_MAX_BYTES', DEFAULT_ASR_MAX_BYTES));
    this.maxBytes =
      Number.isFinite(maxBytes) && maxBytes > 0
        ? maxBytes
        : DEFAULT_ASR_MAX_BYTES;
  }

  isEnabled(): boolean {
    return Boolean(this.apiKey);
  }

  /** 下载远程音频/视频并转写为文本 */
  async transcribeUrl(mediaUrl: string): Promise<string> {
    if (!this.isEnabled()) {
      throw new Error('未配置语音转写服务（ASR_API_KEY）');
    }
    const media = await this.http.fetch(mediaUrl, {
      maxBytes: this.maxBytes,
      timeoutMs: Math.max(this.timeoutMs, 60_000),
      headers: { accept: 'audio/*,video/*,*/*' },
    });
    const fileName = filenameFromUrl(media.finalUrl, media.contentType);
    return this.transcribeBuffer(media.buffer, fileName, media.contentType);
  }

  async transcribeBuffer(
    buffer: Buffer,
    fileName: string,
    contentType = 'application/octet-stream',
  ): Promise<string> {
    if (!this.isEnabled()) {
      throw new Error('未配置语音转写服务（ASR_API_KEY）');
    }
    if (!buffer.length) {
      throw new Error('音频内容为空');
    }
    if (buffer.length > this.maxBytes) {
      throw new Error('音视频文件过大，无法转写');
    }
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(buffer)], { type: contentType }),
      fileName,
    );
    form.append('model', this.model);
    form.append('response_format', 'json');
    if (this.language) form.append('language', this.language);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.apiKey}` },
        body: form,
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(
          `语音转写接口返回 ${response.status} ${detail}`.trim(),
        );
      }
      const data = (await response.json()) as { text?: unknown };
      const text =
        typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) throw new Error('语音转写结果为空');
      this.logger.log(`语音转写完成：${fileName}，字符数 ${text.length}`);
      return text;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('语音转写超时');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
