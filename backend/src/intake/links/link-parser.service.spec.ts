import { describe, expect, it, vi } from 'vitest';
import type { AsrService } from './asr.service.js';
import { LinkParserService } from './link-parser.service.js';
import type { SafeHttpClient, SafeFetchResponse } from './safe-http.client.js';

function textResponse(finalUrl: string, text: string): {
  finalUrl: string;
  contentType: string;
  text: string;
  buffer: Buffer;
} {
  return {
    finalUrl,
    contentType: 'text/html; charset=utf-8',
    text,
    buffer: Buffer.from(text),
  };
}

function createParser(options: { asrEnabled?: boolean; transcribe?: string } = {}) {
  const http = {
    fetchText: vi.fn(),
    fetchJson: vi.fn(),
    fetch: vi.fn(async (): Promise<SafeFetchResponse> => ({
      finalUrl: 'https://cdn.example.com/audio.mp3',
      status: 200,
      contentType: 'audio/mpeg',
      buffer: Buffer.from('audio'),
    })),
  };
  const asr = {
    isEnabled: vi.fn(() => options.asrEnabled ?? false),
    transcribeUrl: vi.fn(async () => options.transcribe ?? '这是语音转写结果'),
    transcribeBuffer: vi.fn(),
  };
  const parser = new LinkParserService(
    http as unknown as SafeHttpClient,
    asr as unknown as AsrService,
  );
  return { parser, http, asr };
}

describe('LinkParserService 公众号', () => {
  it('提取公众号文章标题、作者与正文', async () => {
    const { parser, http } = createParser();
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://mp.weixin.qq.com/s/abc',
        `<html><head>
          <meta property="og:title" content="如何做好知识管理" />
          <meta name="author" content="小林" />
          <meta property="og:image" content="https://img.example.com/cover.jpg" />
        </head><body>
          <span id="js_name">小林</span>
          <div id="js_content"><p>第一段内容</p><div><p>嵌套的第二段</p></div></div>
        </body></html>`,
      ),
    );

    const result = await parser.parse('https://mp.weixin.qq.com/s/abc');

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('wechat');
    expect(result.platformLabel).toBe('公众号');
    expect(result.contentKind).toBe('article');
    expect(result.title).toBe('如何做好知识管理');
    expect(result.author).toBe('小林');
    expect(result.content).toContain('第一段内容');
    expect(result.content).toContain('嵌套的第二段');
  });

  it('公众号正文为空时返回失败并给出可读错误', async () => {
    const { parser, http } = createParser();
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://mp.weixin.qq.com/s/abc',
        '<html><head><title>验证</title></head><body></body></html>',
      ),
    );

    const result = await parser.parse('https://mp.weixin.qq.com/s/abc');

    expect(result.status).toBe('failed');
    expect(result.error).toContain('公众号文章');
  });
});

describe('LinkParserService B站', () => {
  const bilibiliHtml = '';
  const bvid = 'BV1xx411c7mD';

  function mockView(http: ReturnType<typeof createParser>['http'], desc = '视频简介') {
    http.fetchJson.mockImplementation(async (url: string) => {
      if (url.includes('/web-interface/view')) {
        return {
          code: 0,
          data: {
            title: '一小时搞懂 RAG',
            desc,
            duration: 3600,
            pic: 'http://i0.hdslb.com/cover.jpg',
            aid: 1001,
            cid: 2002,
            owner: { name: '知识UP主' },
          },
        };
      }
      throw new Error(`unexpected ${url}`);
    });
  }

  it('优先使用公开字幕并还原字幕链接', async () => {
    const { parser, http } = createParser();
    mockView(http);
    http.fetchJson.mockImplementation(async (url: string) => {
      if (url.includes('/web-interface/view')) {
        return {
          code: 0,
          data: {
            title: '一小时搞懂 RAG',
            desc: '视频简介',
            duration: 3600,
            aid: 1001,
            cid: 2002,
            owner: { name: '知识UP主' },
          },
        };
      }
      if (url.includes('/x/player/v2')) {
        return {
          code: 0,
          data: {
            subtitle: {
              subtitles: [
                { lan: 'en', subtitle_url: '//aisubtitle.hdslb.com/1.json' },
                { lan: 'zh-CN', subtitle_url: '//aisubtitle.hdslb.com/zh.json' },
              ],
            },
          },
        };
      }
      if (url.includes('zh.json')) {
        return { body: [{ content: '第一句字幕' }, { content: '第二句字幕' }] };
      }
      throw new Error(`unexpected ${url}`);
    });

    const result = await parser.parse(`https://www.bilibili.com/video/${bvid}`);

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('bilibili');
    expect(result.contentKind).toBe('video');
    expect(result.title).toBe('一小时搞懂 RAG');
    expect(result.author).toBe('知识UP主');
    expect(result.durationSeconds).toBe(3600);
    expect(result.transcriptSource).toBe('subtitle');
    expect(result.content).toContain('第一句字幕');
    expect(result.content).toContain('第二句字幕');
    expect(result.notice).toBeUndefined();
    expect(bilibiliHtml).toBe('');
  });

  it('无字幕且未配置 ASR 时回退简介并提示配置 ASR_API_KEY', async () => {
    const { parser, http } = createParser({ asrEnabled: false });
    mockView(http, '这是一段视频简介');
    http.fetchJson.mockImplementation(async (url: string) => {
      if (url.includes('/web-interface/view')) {
        return {
          code: 0,
          data: {
            title: '一小时搞懂 RAG',
            desc: '这是一段视频简介',
            duration: 3600,
            aid: 1001,
            cid: 2002,
            owner: { name: '知识UP主' },
          },
        };
      }
      if (url.includes('/x/player/v2')) {
        return { code: 0, data: { subtitle: { subtitles: [] } } };
      }
      throw new Error(`unexpected ${url}`);
    });

    const result = await parser.parse(`https://b23.tv/${bvid}`);

    expect(result.status).toBe('ok');
    expect(result.finalUrl).toBe(`https://b23.tv/${bvid}`);
    expect(result.transcriptSource).toBe('description');
    expect(result.content).toContain('这是一段视频简介');
    expect(result.notice).toContain('ASR_API_KEY');
  });

  it('无字幕但配置 ASR 时下载音频并转写', async () => {
    const { parser, http, asr } = createParser({
      asrEnabled: true,
      transcribe: '转写后的完整视频内容',
    });
    http.fetchJson.mockImplementation(async (url: string) => {
      if (url.includes('/web-interface/view')) {
        return {
          code: 0,
          data: {
            title: '一小时搞懂 RAG',
            desc: '视频简介',
            duration: 3600,
            aid: 1001,
            cid: 2002,
            owner: { name: '知识UP主' },
          },
        };
      }
      if (url.includes('/x/player/v2')) {
        return { code: 0, data: { subtitle: { subtitles: [] } } };
      }
      if (url.includes('/x/player/playurl')) {
        return {
          code: 0,
          data: { dash: { audio: [{ baseUrl: 'https://cdn.example.com/audio.m4s' }] } },
        };
      }
      throw new Error(`unexpected ${url}`);
    });

    const result = await parser.parse(`https://www.bilibili.com/video/${bvid}`);

    expect(result.status).toBe('ok');
    expect(result.transcriptSource).toBe('asr');
    expect(result.content).toContain('转写后的完整视频内容');
    expect(asr.transcribeUrl).toHaveBeenCalledWith('https://cdn.example.com/audio.m4s');
  });
});

describe('LinkParserService 小宇宙 / 抖音 / 小红书', () => {
  it('解析小宇宙单集并在配置 ASR 时转写音频', async () => {
    const { parser, http, asr } = createParser({
      asrEnabled: true,
      transcribe: '播客全文转写',
    });
    const nextData = {
      props: {
        pageProps: {
          episode: {
            eid: 'ep-1',
            title: '如何养成阅读习惯',
            description: '<p>节目简介内容</p>',
            shownotes: '<p>本期聊聊读书</p>',
            duration: 1800,
            audio: { url: 'https://media.xyzcdn.net/audio.m4a' },
            podcast: { title: '读书会', author: '阿哲' },
          },
        },
      },
    };
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://www.xiaoyuzhoufm.com/episode/ep-1',
        `<html><head><title>如何养成阅读习惯</title></head><body>
          <script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script>
        </body></html>`,
      ),
    );

    const result = await parser.parse('https://www.xiaoyuzhoufm.com/episode/ep-1');

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('xiaoyuzhou');
    expect(result.contentKind).toBe('audio');
    expect(result.title).toBe('如何养成阅读习惯');
    expect(result.author).toBe('阿哲');
    expect(result.durationSeconds).toBe(1800);
    expect(result.transcriptSource).toBe('asr');
    expect(result.content).toContain('播客全文转写');
    expect(asr.transcribeUrl).toHaveBeenCalledWith(
      'https://media.xyzcdn.net/audio.m4a',
    );
  });

  it('未配置 ASR 时小宇宙回退到节目笔记并提示', async () => {
    const { parser, http } = createParser({ asrEnabled: false });
    const nextData = {
      props: {
        pageProps: {
          episode: {
            title: '如何养成阅读习惯',
            shownotes: '<p>本期聊聊读书的三个方法</p>',
            audio: { url: 'https://media.xyzcdn.net/audio.m4a' },
          },
        },
      },
    };
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://www.xiaoyuzhoufm.com/episode/ep-1',
        `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nextData)}</script></body></html>`,
      ),
    );

    const result = await parser.parse('https://www.xiaoyuzhoufm.com/episode/ep-1');

    expect(result.status).toBe('ok');
    expect(result.transcriptSource).toBe('description');
    expect(result.content).toContain('本期聊聊读书的三个方法');
    expect(result.notice).toContain('ASR_API_KEY');
  });

  it('解析抖音分享页文案与作者', async () => {
    const { parser, http } = createParser({ asrEnabled: false });
    const routerData = {
      loaderData: {
        'video_(id)/page': {
          videoInfoRes: {
            item_list: [
              {
                aweme_id: '712345',
                desc: '三个提高效率的小技巧',
                author: { nickname: '效率研究员' },
                video: {
                  duration: 15000,
                  play_addr: { url_list: ['https://v.example.com/video.mp4'] },
                  cover: { url_list: ['https://v.example.com/cover.jpg'] },
                },
              },
            ],
          },
        },
      },
    };
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://www.iesdouyin.com/share/video/712345/',
        `<html><head><meta property="og:title" content="三个提高效率的小技巧" /></head><body>
          <script>window._ROUTER_DATA = ${JSON.stringify(routerData)}</script>
        </body></html>`,
      ),
    );

    const result = await parser.parse('https://v.douyin.com/iRNBho6u/');

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('douyin');
    expect(result.contentKind).toBe('video');
    expect(result.title).toBe('三个提高效率的小技巧');
    expect(result.author).toBe('效率研究员');
    expect(result.durationSeconds).toBe(15);
    expect(result.transcriptSource).toBe('description');
    expect(result.content).toContain('三个提高效率的小技巧');
    expect(result.finalUrl).toBe('https://www.iesdouyin.com/share/video/712345/');
  });

  it('解析小红书笔记正文与作者', async () => {
    const { parser, http } = createParser({ asrEnabled: false });
    const state = {
      note: {
        noteDetailMap: {
          '66abc': {
            note: {
              noteId: '66abc',
              title: '通勤穿搭分享',
              desc: '今天分享三套通勤搭配',
              user: { nickname: '穿搭博主' },
              imageList: [{ urlDefault: 'https://img.example.com/1.jpg' }],
              tagList: [{ name: '穿搭' }],
            },
          },
        },
      },
    };
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://www.xiaohongshu.com/explore/66abc',
        `<html><head><meta property="og:title" content="通勤穿搭分享" /></head><body>
          <script>window.__INITIAL_STATE__ = ${JSON.stringify(state)}</script>
        </body></html>`,
      ),
    );

    const result = await parser.parse('http://xhslink.com/a/abc123');

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('xiaohongshu');
    expect(result.contentKind).toBe('article');
    expect(result.title).toBe('通勤穿搭分享');
    expect(result.author).toBe('穿搭博主');
    expect(result.content).toContain('今天分享三套通勤搭配');
    expect(result.content).toContain('图片笔记，共 1 张图片');
    expect(result.content).toContain('#穿搭');
  });

  it('抓取失败时收敛为 failed 状态', async () => {
    const { parser, http } = createParser();
    http.fetchText.mockRejectedValue(new Error('链接请求失败（HTTP 404）'));

    const result = await parser.parse('https://mp.weixin.qq.com/s/missing');

    expect(result.status).toBe('failed');
    expect(result.error).toContain('404');
    expect(result.content).toBe('');
  });
});

describe('LinkParserService 掘金', () => {
  it('从页面内嵌状态提取文章标题、作者与正文', async () => {
    const { parser, http } = createParser();
    const state = {
      article: {
        article_id: '7123456789012345678',
        article_info: {
          title: '前端性能优化实战',
          article_content:
            '<h2>首屏优化</h2><p>减少首屏请求数量</p><pre><code>console.log(1)</code></pre>',
          user_info: { user_name: '掘金作者' },
          cover_image: 'https://img.example.com/cover.png',
        },
      },
    };
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://juejin.cn/post/7123456789012345678',
        `<html><head><title>掘金</title></head><body>
          <script>window.__INITIAL_STATE__ = ${JSON.stringify(state)}</script>
        </body></html>`,
      ),
    );

    const result = await parser.parse(
      'https://juejin.cn/post/7123456789012345678',
    );

    expect(result.status).toBe('ok');
    expect(result.platform).toBe('juejin');
    expect(result.platformLabel).toBe('掘金');
    expect(result.contentKind).toBe('article');
    expect(result.title).toBe('前端性能优化实战');
    expect(result.author).toBe('掘金作者');
    expect(result.coverUrl).toBe('https://img.example.com/cover.png');
    expect(result.content).toContain('## 首屏优化');
    expect(result.content).toContain('减少首屏请求数量');
    expect(result.content).toContain('链接：https://juejin.cn/post/7123456789012345678');
  });

  it('页面状态缺失时从正文 DOM 与 meta 提取内容', async () => {
    const { parser, http } = createParser();
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://juejin.cn/post/7123456789012345678',
        `<html><head>
          <meta property="og:title" content="深入理解事件循环" />
          <meta name="author" content="小掘" />
        </head><body>
          <div class="article-viewer markdown-body"><h2>宏任务</h2><p>事件循环先执行同步代码</p><div><p>再处理微任务</p></div></div>
        </body></html>`,
      ),
    );

    const result = await parser.parse(
      'https://juejin.cn/post/7123456789012345678',
    );

    expect(result.status).toBe('ok');
    expect(result.title).toBe('深入理解事件循环');
    expect(result.author).toBe('小掘');
    expect(result.transcriptSource).toBe('description');
    expect(result.content).toContain('## 宏任务');
    expect(result.content).toContain('事件循环先执行同步代码');
    expect(result.content).toContain('再处理微任务');
  });

  it('未提取到掘金文章内容时返回失败并给出可读错误', async () => {
    const { parser, http } = createParser();
    http.fetchText.mockResolvedValue(
      textResponse(
        'https://juejin.cn/post/7123456789012345678',
        '<html><head></head><body></body></html>',
      ),
    );

    const result = await parser.parse(
      'https://juejin.cn/post/7123456789012345678',
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('掘金文章');
  });
});
