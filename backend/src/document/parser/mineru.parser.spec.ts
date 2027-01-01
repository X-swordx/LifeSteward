import type { ConfigService } from '@nestjs/config';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MineruParser, rewriteImageUrls } from './mineru.parser.js';
import type { RustfsService } from '../../storage/rustfs.service.js';

function urlOf(input: string | URL | Request): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function createConfig(values: Record<string, string | number | boolean> = {}) {
  return {
    get: (key: string, fallback: unknown) =>
      key in values ? values[key] : fallback,
  } as unknown as ConfigService;
}

function createRustfs(enabled = true) {
  const uploadBytes = vi
    .fn()
    .mockImplementation(async (bytes: Buffer, opts: { fileName: string }) => {
      return `http://rustfs.local/document-images/${opts.fileName}?bytes=${bytes.length}`;
    });
  const rustfs = {
    isEnabled: vi.fn(() => enabled),
    uploadBytes,
  };
  return { rustfs: rustfs as unknown as RustfsService, uploadBytes };
}

function jsonResponse(data: unknown, opts?: { status?: number; ok?: boolean }) {
  return new Response(JSON.stringify(data), {
    status: opts?.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function apiOk<T>(data: T) {
  return jsonResponse({ code: 0, msg: 'ok', data });
}

async function makeZip(files: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) {
    zip.file(name, content);
  }
  return zip.generateAsync({ type: 'nodebuffer' });
}

interface FetchCall {
  url: string;
  init?: RequestInit;
  body?: unknown;
}

function installFetch(options: {
  created?: Record<string, unknown>;
  states?: Array<Record<string, unknown>>;
  zipBytes?: Buffer;
  zipStatus?: number;
  uploadStatus?: number;
  batchError?: { status?: number; body?: unknown };
  downloadStatus?: number;
}) {
  const states = [...(options.states ?? [])];
  const calls: FetchCall[] = [];
  const fetchMock = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = urlOf(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/api/v4/file-urls/batch')) {
        calls.push({
          url,
          init,
          body: init?.body ? JSON.parse(init.body as string) : undefined,
        });
        if (options.batchError) {
          return jsonResponse(options.batchError.body ?? {}, {
            status: options.batchError.status ?? 200,
          });
        }
        return apiOk(
          options.created ?? {
            batch_id: 'batch-1',
            file_urls: ['http://upload.local/file-1'],
          },
        );
      }
      if (method === 'PUT') {
        calls.push({ url, init });
        return new Response('', { status: options.uploadStatus ?? 200 });
      }
      if (url.includes('/api/v4/extract-results/batch/')) {
        calls.push({ url, init });
        const item = states.shift() ?? { state: 'done', full_zip_url: 'http://zip.local/result.zip' };
        return apiOk({ extract_result: [item] });
      }
      if (url.startsWith('http://zip.local/')) {
        calls.push({ url, init });
        const status = options.downloadStatus ?? options.zipStatus ?? 200;
        if (status !== 200) {
          return new Response('download failed', { status });
        }
        return new Response(new Uint8Array(options.zipBytes ?? Buffer.alloc(0)), {
          status: 200,
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    },
  );
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, calls };
}

describe('MineruParser', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('成功解析含图 zip：申请 / PUT / 轮询 / 下载 / 图片上传 / 路径替换', async () => {
    const zipBytes = await makeZip({
      'full.md': '# 标题\n\n段落\n\n![fig](./images/fig.png)\n\n![same](images/fig.png)\n',
      'images/fig.png': Buffer.from([1, 2, 3]),
      'images/unused.png': Buffer.from([9]),
    });
    const { calls } = installFetch({
      states: [
        { state: 'running', extract_progress: { extracted_pages: 1, total_pages: 2 } },
        { state: 'done', full_zip_url: 'http://zip.local/result.zip' },
      ],
      zipBytes,
    });
    const { rustfs, uploadBytes } = createRustfs(true);
    const parser = new MineruParser(
      createConfig({
        MINERU_API_TOKEN: 'tok',
        MINERU_API_BASE: 'http://mineru.local/',
        MINERU_POLL_INTERVAL_MS: 1,
      }),
      rustfs,
    );

    const markdown = await parser.parse({
      originalname: '制度.pdf',
      buffer: Buffer.from('%PDF-1.4'),
    });

    expect(markdown).toBe(
      '# 标题\n\n段落\n\n![fig](http://rustfs.local/document-images/fig.png?bytes=3)\n\n![same](http://rustfs.local/document-images/fig.png?bytes=3)',
    );

    const batchCall = calls.find((c) => c.url.endsWith('/api/v4/file-urls/batch'))!;
    expect(batchCall.url).toBe('http://mineru.local/api/v4/file-urls/batch');
    const headers = batchCall.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok');
    expect(headers['Content-Type']).toBe('application/json');
    const body = batchCall.body as {
      files: Array<{ name: string; data_id: string; is_ocr: boolean }>;
      model_version: string;
      enable_formula: boolean;
      enable_table: boolean;
      language: string;
    };
    expect(body.files[0]!.name).toBe('制度.pdf');
    expect(body.files[0]!.data_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.files[0]!.is_ocr).toBe(false);
    expect(body.model_version).toBe('vlm');
    expect(body.enable_formula).toBe(true);
    expect(body.enable_table).toBe(true);
    expect(body.language).toBe('ch');

    const putCall = calls.find((c) => c.init?.method === 'PUT')!;
    expect(putCall.url).toBe('http://upload.local/file-1');
    expect((putCall.init?.headers as Record<string, string> | undefined)?.[
      'Content-Type'
    ]).toBeUndefined();
    expect(putCall.init?.body).toBeInstanceOf(Uint8Array);

    expect(uploadBytes).toHaveBeenCalledTimes(1);
    expect(uploadBytes).toHaveBeenCalledWith(Buffer.from([1, 2, 3]), {
      fileName: 'fig.png',
      contentType: 'image/png',
      prefix: 'document-images',
    });
    expect(
      calls.filter((c) => c.url.includes('/extract-results/batch/batch-1')),
    ).toHaveLength(2);
    expect(calls.some((c) => c.url === 'http://zip.local/result.zip')).toBe(true);
  });

  it('图片扩展名 is_ocr=true，并透传自定义配置', async () => {
    const zipBytes = await makeZip({ 'full.md': '仅有文字' });
    const { calls } = installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes,
    });
    const { rustfs, uploadBytes } = createRustfs(true);
    const parser = new MineruParser(
      createConfig({
        MINERU_API_TOKEN: 'tok',
        MINERU_API_BASE: 'http://mineru.local',
        MINERU_MODEL_VERSION: 'pipeline',
        MINERU_LANGUAGE: 'en',
        MINERU_ENABLE_FORMULA: 'false',
        MINERU_ENABLE_TABLE: false,
        MINERU_POLL_INTERVAL_MS: 1,
      }),
      rustfs,
    );

    await expect(
      parser.parse({ originalname: '扫描件.PNG', buffer: Buffer.from([1]) }),
    ).resolves.toBe('仅有文字');

    const body = calls.find((c) => c.url.endsWith('/file-urls/batch'))!.body as {
      files: Array<{ name: string; is_ocr: boolean }>;
      model_version: string;
      language: string;
      enable_formula: boolean;
      enable_table: boolean;
    };
    expect(body.files[0]!.name).toBe('扫描件.PNG');
    expect(body.files[0]!.is_ocr).toBe(true);
    expect(body.model_version).toBe('pipeline');
    expect(body.language).toBe('en');
    expect(body.enable_formula).toBe(false);
    expect(body.enable_table).toBe(false);
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it('嵌套目录 full.md：图片相对路径正确替换', async () => {
    const zipBytes = await makeZip({
      'result/full.md': 'see ![fig](./images/fig.jpeg)',
      'result/images/fig.jpeg': Buffer.from([7, 8]),
    });
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes,
    });
    const { rustfs, uploadBytes } = createRustfs(true);
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );

    const markdown = await parser.parse({
      originalname: 'a.pdf',
      buffer: Buffer.from('x'),
    });
    expect(markdown).toBe(
      'see ![fig](http://rustfs.local/document-images/fig.jpeg?bytes=2)',
    );
    expect(uploadBytes).toHaveBeenCalledWith(Buffer.from([7, 8]), {
      fileName: 'fig.jpeg',
      contentType: 'image/jpeg',
      prefix: 'document-images',
    });
  });

  it('zip 有图片但 Markdown 未引用时不上传', async () => {
    const zipBytes = await makeZip({
      'full.md': '文字内容',
      'images/fig.png': Buffer.from([1]),
    });
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes,
    });
    const { rustfs, uploadBytes } = createRustfs(true);
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );

    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).resolves.toBe('文字内容');
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it('超过 200MB 直接 400', async () => {
    const parser = new MineruParser(createConfig(), createRustfs().rustfs);
    const fakeBuffer = { length: 200 * 1024 * 1024 + 1 } as Buffer;
    await expect(
      parser.parse({ originalname: 'big.pdf', buffer: fakeBuffer }),
    ).rejects.toThrow('文件超过 MinerU 限制（200MB）');
  });

  it('未配置 token 抛 400 且不请求 MinerU', async () => {
    const { fetchMock } = installFetch({});
    const parser = new MineruParser(createConfig(), createRustfs().rustfs);
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('未配置 MINERU_API_TOKEN，无法解析文件');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('申请接口 code 非 0 / 非 JSON 抛 400', async () => {
    const { rustfs } = createRustfs();
    installFetch({
      batchError: { status: 200, body: { code: 1, msg: 'bad token' } },
    });
    const parser1 = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok' }),
      rustfs,
    );
    await expect(
      parser1.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 接口失败（200）: bad token');

    vi.unstubAllGlobals();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('oops', { status: 500 })),
    );
    const parser2 = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok' }),
      rustfs,
    );
    await expect(
      parser2.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 接口失败（500）: oops');
  });

  it('未返回 batch_id 或上传链接抛 400', async () => {
    const { rustfs } = createRustfs();
    installFetch({ created: { batch_id: 'b1', file_urls: [] } });
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok' }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 未返回上传链接');
  });

  it('PUT 上传失败抛 400 并带状态码与响应片段', async () => {
    const { rustfs } = createRustfs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = urlOf(input);
        if (url.endsWith('/file-urls/batch')) {
          return apiOk({
            batch_id: 'b1',
            file_urls: ['http://upload.local/file'],
          });
        }
        return new Response('denied', { status: 403 });
      }),
    );
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok' }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 文件上传失败（403）denied');
  });

  it('轮询 failed 抛 400 带 err_msg', async () => {
    const { rustfs } = createRustfs();
    installFetch({
      states: [{ state: 'failed', err_msg: 'bad pdf' }],
    });
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 解析失败: bad pdf');
  });

  it('done 但缺 full_zip_url 抛 400', async () => {
    const { rustfs } = createRustfs();
    installFetch({ states: [{ state: 'done' }] });
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 解析完成但未返回结果压缩包');
  });

  it('轮询超时抛 400', async () => {
    const { rustfs } = createRustfs();
    installFetch({ states: [{ state: 'running' }] });
    const parser = new MineruParser(
      createConfig({
        MINERU_API_TOKEN: 'tok',
        MINERU_POLL_INTERVAL_MS: 5,
        MINERU_POLL_TIMEOUT_MS: 5,
      }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow(/MinerU 解析超时（\d+s），请稍后重试/);
  });

  it('轮询请求异常时 warn 并重试', async () => {
    const { rustfs } = createRustfs();
    const zipBytes = await makeZip({ 'full.md': 'ok' });
    let pollCount = 0;
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = urlOf(input);
        if (url.endsWith('/file-urls/batch')) {
          return apiOk({
            batch_id: 'b1',
            file_urls: ['http://upload.local/file'],
          });
        }
        if (init?.method === 'PUT') return new Response('', { status: 200 });
        if (url.includes('/extract-results/')) {
          pollCount += 1;
          if (pollCount === 1) throw new Error('network down');
          return apiOk({
            extract_result: [
              { state: 'done', full_zip_url: 'http://zip.local/r.zip' },
            ],
          });
        }
        if (url.startsWith('http://zip.local/')) {
          return new Response(new Uint8Array(zipBytes), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).resolves.toBe('ok');
    expect(pollCount).toBe(2);
  });

  it('下载失败 / 空压缩包 / 缺 full.md / 非法 zip 抛 400', async () => {
    const { rustfs } = createRustfs();
    const failed = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      downloadStatus: 502,
    });
    await expect(
      failed.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('下载 MinerU 解析结果失败（502）');

    vi.unstubAllGlobals();
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes: Buffer.alloc(0),
    });
    await expect(
      failed.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 解析结果压缩包为空');

    vi.unstubAllGlobals();
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes: await makeZip({ 'images/a.png': Buffer.from([1]) }),
    });
    await expect(
      failed.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('MinerU 结果中没有 full.md');

    vi.unstubAllGlobals();
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes: Buffer.from('not a zip'),
    });
    await expect(
      failed.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow();
  });

  it('有图片但 RustFS 未启用抛 400', async () => {
    const zipBytes = await makeZip({
      'full.md': '![fig](./images/fig.png)',
      'images/fig.png': Buffer.from([1]),
    });
    installFetch({
      states: [{ state: 'done', full_zip_url: 'http://zip.local/r.zip' }],
      zipBytes,
    });
    const { rustfs } = createRustfs(false);
    const parser = new MineruParser(
      createConfig({ MINERU_API_TOKEN: 'tok', MINERU_POLL_INTERVAL_MS: 1 }),
      rustfs,
    );
    await expect(
      parser.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('解析结果包含图片，但 RustFS 未启用，无法替换图片地址');
  });

  it('ocrImages 批量 OCR：强制 is_ocr=true、去图片引用且不依赖 RustFS', async () => {
    const zip1 = await makeZip({
      'full.md': '# 图一标题\n\n![](images/a.jpg)\n\n## 深蹲\n\n20次/组',
      'images/a.jpg': Buffer.from([1]),
    });
    const zip2 = await makeZip({
      'full.md': '# 图二标题\n\n![](images/b.jpg)\n\n跳绳 100次/组',
    });
    const calls: FetchCall[] = [];
    let pollCount = 0;
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = urlOf(input);
        const method = init?.method ?? 'GET';
        if (method === 'POST' && url.endsWith('/api/v4/file-urls/batch')) {
          calls.push({
            url,
            init,
            body: init?.body ? JSON.parse(init.body as string) : undefined,
          });
          return apiOk({
            batch_id: 'batch-ocr',
            file_urls: ['http://upload.local/1', 'http://upload.local/2'],
          });
        }
        if (method === 'PUT') {
          calls.push({ url, init });
          return new Response('', { status: 200 });
        }
        if (url.includes('/api/v4/extract-results/batch/batch-ocr')) {
          calls.push({ url, init });
          pollCount += 1;
          if (pollCount === 1) {
            return apiOk({
              extract_result: [
                { file_name: 'p1.jpg', state: 'running' },
                {
                  file_name: 'p2.jpg',
                  state: 'done',
                  full_zip_url: 'http://zip.local/2.zip',
                },
              ],
            });
          }
          return apiOk({
            extract_result: [
              {
                file_name: 'p1.jpg',
                state: 'done',
                full_zip_url: 'http://zip.local/1.zip',
              },
              {
                file_name: 'p2.jpg',
                state: 'done',
                full_zip_url: 'http://zip.local/2.zip',
              },
            ],
          });
        }
        if (url === 'http://zip.local/1.zip') {
          return new Response(new Uint8Array(zip1), { status: 200 });
        }
        if (url === 'http://zip.local/2.zip') {
          return new Response(new Uint8Array(zip2), { status: 200 });
        }
        throw new Error(`unexpected ${method} ${url}`);
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const { rustfs, uploadBytes } = createRustfs(false);
    const parser = new MineruParser(
      createConfig({
        MINERU_API_TOKEN: 'tok',
        MINERU_API_BASE: 'http://mineru.local',
        MINERU_POLL_INTERVAL_MS: 1,
      }),
      rustfs,
    );

    const texts = await parser.ocrImages([
      { originalname: 'p1.jpg', buffer: Buffer.from('1') },
      { originalname: 'p2.jpg', buffer: Buffer.from('2') },
    ]);

    expect(texts).toEqual([
      '# 图一标题\n\n## 深蹲\n\n20次/组',
      '# 图二标题\n\n跳绳 100次/组',
    ]);
    expect(pollCount).toBe(2);
    expect(parser.isEnabled()).toBe(true);
    const batchCall = calls.find((call) =>
      call.url.endsWith('/file-urls/batch'),
    )!;
    const body = batchCall.body as {
      files: Array<{ name: string; is_ocr: boolean }>;
    };
    expect(body.files).toHaveLength(2);
    expect(body.files.map((file) => file.is_ocr)).toEqual([true, true]);
    expect(body.files.map((file) => file.name)).toEqual(['p1.jpg', 'p2.jpg']);
    expect(calls.filter((call) => call.init?.method === 'PUT')).toHaveLength(2);
    expect(uploadBytes).not.toHaveBeenCalled();
  });

  it('ocrImages 单张失败返回空串，其余图片继续', async () => {
    const zip2 = await makeZip({ 'full.md': '第二张文字' });
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = urlOf(input);
        if (init?.method === 'POST' && url.endsWith('/file-urls/batch')) {
          return apiOk({
            batch_id: 'batch-partial',
            file_urls: ['http://upload.local/1', 'http://upload.local/2'],
          });
        }
        if (init?.method === 'PUT') return new Response('', { status: 200 });
        if (url.includes('/extract-results/batch/batch-partial')) {
          return apiOk({
            extract_result: [
              { file_name: 'bad.jpg', state: 'failed', err_msg: '图片损坏' },
              {
                file_name: 'ok.jpg',
                state: 'done',
                full_zip_url: 'http://zip.local/2.zip',
              },
            ],
          });
        }
        if (url === 'http://zip.local/2.zip') {
          return new Response(new Uint8Array(zip2), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    );
    vi.stubGlobal('fetch', fetchMock);
    const parser = new MineruParser(
      createConfig({
        MINERU_API_TOKEN: 'tok',
        MINERU_API_BASE: 'http://mineru.local',
        MINERU_POLL_INTERVAL_MS: 1,
      }),
      createRustfs(false).rustfs,
    );

    const texts = await parser.ocrImages([
      { originalname: 'bad.jpg', buffer: Buffer.from('1') },
      { originalname: 'ok.jpg', buffer: Buffer.from('2') },
    ]);

    expect(texts).toEqual(['', '第二张文字']);
  });

  it('rewriteImageUrls：长路径优先、HTML src、未命中不变', () => {
    const urls = new Map<string, string>([
      ['images/a.png', 'http://r/a'],
      ['images/sub/a.png', 'http://r/sub-a'],
      ['images/miss.png', 'http://r/miss'],
    ]);
    const md = [
      '![1](./images/a.png)',
      '![2](images/a.png)',
      '![3](images/sub/a.png)',
      '<img src="images/sub/a.png" />',
    ].join('\n');
    expect(rewriteImageUrls(md, urls)).toBe(
      [
        '![1](http://r/a)',
        '![2](http://r/a)',
        '![3](http://r/sub-a)',
        '<img src="http://r/sub-a" />',
      ].join('\n'),
    );
  });
});
