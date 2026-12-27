# v20 · MinerU 精准解析 + AI 正文不截断

> 目标：v19 的 Agentic RAG / 评测链路已经闭环，但「文档怎么变成 Markdown」还停留在
> 本地轻量 parser：
>
> 1. `FileParserService` 只支持 `pdf / docx / xlsx / pptx / txt / md`，
>    扫描版 PDF、图片、旧版 `doc / ppt / xls` 都进不来；
> 2. 本地 PDF 解析只有文本 / 简单表格，公式、复杂版式、扫描件 OCR 效果差；
> 3. PDF 抽图上传 RustFS 的逻辑绑在 `pdf.parser` 回调里，其它格式没有统一图片托管；
> 4. 上传接口只允许 50MB，大 PDF / Office 直接被 multer 拒绝；
> 5. 检索结果进入 LLM 前被截断到 800 字（改写判断只给 180 字），长制度 / 长表格
>    后半段模型根本看不到，引用与回答容易漏信息。
>
> 本版做两件事：
>
> - **MinerU 精准解析**：新增 `MineruParser`，通过 MinerU v4 文件上传批量接口
>   把 PDF / 图片 / `doc(x)` / `ppt(x)` / `xls(x)` 解析成 Markdown zip；
>   下载 zip 后读 `full.md`，把 `images/` 里的图片上传 RustFS，并回写 Markdown
>   中的相对路径；`txt / md` 仍走本地 `parsePlainText`；
> - **AI 正文不截断**：非流式上下文、流式工具结果、检索切题 / 改写摘要三处
>   去掉 800 / 180 字截断，直接把完整 `content` 交给模型，并把切题 prompt 的
>   「摘录」改为「正文」。
>
> 参考提交是后端 `b4dc6b2 v20`。学习版继续坚持「原生 `fetch` + 手写最小实现」：
> 不引入 MinerU SDK，不新增依赖（`jszip` 已在 `package.json` 中），
> 不把 MinerU 文件下载到磁盘，全部内存流转；行为契约与参考实现对齐，
> 副作用边界在 §0.3 写清楚。

## 0. 先理解：v19 之后还缺什么

### 0.1 五个缺口

```text
1. 格式覆盖窄：
   - 只认识 pdf / docx / xlsx / pptx / txt / md；
   - 图片、扫描件、doc / ppt / xls 全部返回「不支持的文件格式」。

2. 复杂文档解析质量差：
   - 本地 pdf.parser 抽不出扫描件文字；
   - 公式、跨页表格、多栏版式容易丢结构；
   - 图片只有在 PDF 路径下才上传 RustFS，其它格式无法统一托管。

3. 上传限制小：
   - multer fileSize 限制 50MB，MinerU 官方支持 200MB；
   - 大文件在进 Service 前就被拦截，错误信息也不是业务层的。

4. 上下文被截断：
   - ai-chat buildContext：>800 字只留前 800 + "..."；
   - ai-stream packRetrieveResult：同样 800 字截断；
   - chat-query-rewrite summarizeHits：压缩空白后只留 180 字，
     切题 / 改写模型只看到开头，容易误判「不切题」；
   - GRADE_PROMPT 文案仍写「标题和摘录」，与实际传入内容不一致。

5. 配置缺口：
   - .env.example 没有 MINERU_* 配置说明；
   - DocumentModule 没有注册 MineruParser。
```

### 0.2 本版方案总览

```text
POST /documents/upload/parse（multer 200MB）
  → DocumentService.uploadAndCreateDocument
      → FileParserService.parse({ originalname, buffer, size })
          ├─ txt / md
          │    └─ parsePlainText(buffer)               本地直读
          └─ pdf / png / jpg / jpeg / jp2 / webp / gif / bmp
             doc / docx / ppt / pptx / xls / xlsx
               └─ MineruParser.parse(file)
                    1. 校验 <= 200MB
                    2. 申请上传：POST {base}/api/v4/file-urls/batch
                         Authorization: Bearer <MINERU_API_TOKEN>
                         body: { files:[{name,data_id,is_ocr}],
                                 model_version, enable_formula,
                                 enable_table, language }
                       → { batch_id, file_urls:[uploadUrl] }
                    3. PUT uploadUrl（不带 Content-Type）
                    4. 轮询 GET {base}/api/v4/extract-results/batch/{batchId}
                         state=waiting/running → 等待
                         state=done → full_zip_url
                         state=failed → 400 err_msg
                         超时 → 400
                    5. 下载 full_zip_url（zip）
                    6. JSZip 找 full.md
                       - 无图片：cleanMarkdown(md)
                       - 有图片（zip 内 images/*）：
                           RustFS 未启用 → 400
                           逐张 rustfs.uploadBytes(prefix=document-images)
                           rewriteImageUrls(md, rel→url)
                           cleanMarkdown
      → 可选上传原文件 RustFS（documents/）
      → 创建草稿文档 → 返回 contentLength / contentPreview

AI 问答：
  ai-chat.buildContext         → 直接拼 src.content（不截断）
  ai-stream.packRetrieveResult → 直接拼 hit.content（不截断）
  chat-query-rewrite.summarizeHits
                               → hit.content.trim()（不截断不压空白）
  GRADE_PROMPT                 → 「只根据给定标题和正文判断」
```

### 0.3 关键契约与边界

1. **`MineruParser`（`src/document/parser/mineru.parser.ts`）**：
   - 配置全部通过 `ConfigService` 读取：
     - `MINERU_API_TOKEN`：必填，trim 后为空抛
       `BadRequestException('未配置 MINERU_API_TOKEN，无法解析文件')`；
     - `MINERU_API_BASE`：默认 `https://mineru.net`，去掉尾部 `/`；
     - `MINERU_MODEL_VERSION`：默认 `vlm`；
     - `MINERU_LANGUAGE`：默认 `ch`；
     - `MINERU_ENABLE_FORMULA` / `MINERU_ENABLE_TABLE`：默认 `true`，
       只有字符串 `'false'`（大小写不敏感）才视为 false；
     - `MINERU_POLL_INTERVAL_MS`：默认 `3000`；
     - `MINERU_POLL_TIMEOUT_MS`：默认 `600000`；
     - 数字配置 `<= 0` 或非有限值回退默认值；
   - 单文件大小上限 `200 * 1024 * 1024`，超出抛
     `BadRequestException('文件超过 MinerU 限制（200MB）')`；
   - 申请上传时：
     - `fileName = path.posix.basename(file.originalname)`，为空时回退
       `file.<ext>`；
     - `data_id = randomUUID()`；
     - `is_ocr` 对图片扩展名（`png/jpg/jpeg/jp2/webp/gif/bmp`）为 `true`，
       其余为 `false`；
   - PUT 上传**不能带 Content-Type**（否则签名 URL 可能拒绝），
     超时 120s；非 2xx 抛
     `MinerU 文件上传失败（<status>）<最多 180 字符响应>`；
   - 轮询：
     - 每次 GET 带 Bearer token；
     - 单次请求异常（非 `BadRequestException`）只 warn 并继续下一轮；
     - state 变化时打印日志（含 `extracted_pages/total_pages`）；
     - `done` 但无 `full_zip_url` → `MinerU 解析完成但未返回结果压缩包`；
     - `failed` → `MinerU 解析失败: <err_msg | 未知错误>`；
     - 超时 → `MinerU 解析超时（<秒>s），请稍后重试`；
   - `requestJson`：`response.ok && body.code === 0 && body.data != null`
     才算成功，否则抛
     `MinerU 接口失败（<status>）: <msg | 响应前 180 字 | statusText>`；
     默认超时 30s；
   - 下载 zip：超时 120s；非 2xx / 空字节分别抛 400 并记录
     `MinerU 结果已下载: bytes=<n>`；
   - 解压：
     - 用 `JSZip.loadAsync` 在内存读取，不落盘；
     - `full.md` 匹配 `/(^|\/)full\.md$/i`（大小写不敏感），只认文件不认目录；
     - 图片候选限定 `images/` 下、扩展名在图片表内，排除
       `__MACOSX/` 与 `.DS_Store`；
     - 只上传 Markdown 里真正引用到的图片（`rel` 或 `./rel` 出现在正文）；
     - 相对路径以 `full.md` 所在目录为基准，`relativeImagePath` 兜底取
       `images/` 之后部分，避免 zip 多一层目录时找不到；
     - 图片 Content-Type 按扩展名映射，未知类型回退
       `application/octet-stream`；`prefix: 'document-images'`；
     - 有图片但 `rustfs.isEnabled() === false` 抛
       `BadRequestException('解析结果包含图片，但 RustFS 未启用，无法替换图片地址')`；
     - 替换时同时处理 `./images/x.png` 与 `images/x.png`，按 `from` 长度
       降序替换，避免短路径误伤；最后统一 `cleanMarkdown`；
   - 导出纯函数 `rewriteImageUrls(markdown, urlByPath)` 方便单测。

2. **`FileParserService`**：
   - 扩展名集合：
     - `MINERU_EXTENSIONS` = `pdf png jpg jpeg jp2 webp gif bmp doc docx ppt pptx xls xlsx`；
     - `LOCAL_TEXT_EXTENSIONS` = `txt md`；
     - 支持列表 = 两者并集；
   - 构造函数改为注入 `MineruParser`（不再注入 `RustfsService`）；
   - `parse`：先校验支持 / 非空，再按集合分发；解析后打印
     `解析完成：<name>，耗时 <ms>ms，字符数 <n>`，trim 为空抛
     `解析结果为空，可能是扫描版文件或文件没有可提取的文本`；
   - 旧 `parsers/*.ts` 文件先保留（不删除依赖 / 历史代码），只是不再被
     `FileParserService` 调用；
   - 注意 `MINERU_EXTENSIONS` 中的 `doc/ppt/xls` 没有本地 parser，
     必须走 MinerU，避免回到 switch default 报错。

3. **上传接口与模块**：
   - `DocumentController` `upload/parse` 的 multer `fileSize`
     从 `50 * 1024 * 1024` 调到 `200 * 1024 * 1024`；
   - `DocumentModule` providers 增加 `MineruParser`；
   - `.env.example` 增加注释形式的 MinerU 配置块（不要把真实 token 写入）；
   - `DocumentService.uploadAndCreateDocument` 只做日志顺序对齐：成功日志在
     构造返回值前打，注释补充「请求在解析完成前不返回」；不改业务行为。

4. **AI 不截断**：
   - `AiChatService.buildContext`：`[i] title/heading\n${src.content}`；
   - `AiStreamService.packRetrieveResult`：`[index] title/heading\n${hit.content}`；
   - `ChatQueryRewriteService.summarizeHits`：去掉 `replace(/\s+/g, ' ')` 与
     `.slice(0, 180)`，改为 `${hit.content.trim()}`；
   - `GRADE_PROMPT`：`只根据给定标题和正文判断，不要假设库里还有别的文档`；
   - **不改** `ChatSource.excerpt` 的 200 字展示摘要（那是 API 展示字段，
     不是喂给模型的正文）；不改 rerank 输入截断（rerank 服务自身有长度预算）。

5. **错误与副作用边界**：
   - MinerU 失败统一抛 `BadRequestException`，由 `DocumentService` 原样透传
     → HTTP 400；不创建文档、不上传原文件；
   - 解析成功但 `create` 失败时，可能已在 RustFS 留下 `document-images/`
     孤儿图片（与 v2 原文件残留同类，接受为已知限制）；
   - 单测全部 mock `fetch` / `RustfsService` / `ConfigService`，不发真实网络；
   - E2E 用本地 stub 模拟 MinerU，绝不使用真实 token、不读取线上 `.env`。

## 1. 交付范围与目录

```text
src/document/parser/mineru.parser.ts        新增：MinerU v4 客户端 + zip 处理
src/document/parser/file-parser.service.ts  修改：MinerU / 本地文本分发
src/document/document.module.ts             修改：注册 MineruParser
src/document/document.controller.ts         修改：上传上限 200MB
src/document/document.service.ts            微调：日志顺序 / 注释
src/ai/ai-chat.service.ts                   修改：buildContext 不截断
src/ai/ai-stream.service.ts                 修改：packRetrieveResult 不截断
src/ai/chat-query-rewrite.service.ts        修改：summarizeHits / GRADE_PROMPT
.env.example                                修改：MINERU_* 配置示例
src/document/parser/mineru.parser.spec.ts   新增
src/document/parser/file-parser.service.spec.ts 新增
docs/v20-mineru-parse.md                    本任务卡
PROGRESS.md                                 勾选 + v20 小节
```

不改：数据库 schema、RabbitMQ 消息格式、ES / Neo4j 索引结构、API 路由与响应字段、
`package.json` 依赖（`jszip` 已存在）、其他 parser 旧文件。

---

## 2. T1 `src/document/parser/mineru.parser.ts`：MinerU 客户端与 zip 处理

### 2.1 动手顺序

1. 先定义类型：`MineruParseInput`、`MineruEnvelope<T>`、`BatchCreated`、
   `ExtractItem`、`BatchResult`、`IMAGE_CONTENT_TYPES`、`MAX_FILE_BYTES`；
2. 搭 `parse` 主流程：验大小 → `submitAndWait` → `downloadZip` →
   `markdownFromZip`；
3. 写配置读取小工具：`token()` / `baseUrl()` / `numberConfig()` /
   `boolConfig()`；
4. 写 HTTP 三步：`requestJson` / `uploadFile` / `downloadZip`，
   注意 PUT 不带 Content-Type、超时 signal；
5. 写 zip 处理：找 `full.md` → 过滤图片 → 上传 RustFS → `rewriteImageUrls`
   → `cleanMarkdown`；
6. 写纯函数 `rewriteImageUrls` / `isZipImage` / `relativeImagePath` /
   `isImageExtension`，放在文件末尾（`rewriteImageUrls` 导出）；
7. 所有相对 import 带 `.js` 后缀（学习版 ESM）。

### 2.2 代码骨架

```ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import JSZip from 'jszip';
import path from 'path';
import { randomUUID } from 'crypto';
import { RustfsService } from '../../storage/rustfs.service.js';
import { cleanMarkdown, getExtension } from './utils/markdown.util.js';

export interface MineruParseInput {
  originalname: string;
  buffer: Buffer;
}

const MAX_FILE_BYTES = 200 * 1024 * 1024;

const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jp2: 'image/jp2',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

interface MineruEnvelope<T> {
  code?: number;
  msg?: string;
  data?: T;
}

interface BatchCreated {
  batch_id?: string;
  file_urls?: string[];
}

interface ExtractItem {
  file_name?: string;
  state?: string;
  full_zip_url?: string;
  err_msg?: string;
  extract_progress?: {
    extracted_pages?: number;
    total_pages?: number;
  };
}

interface BatchResult {
  extract_result?: ExtractItem[];
}

@Injectable()
export class MineruParser {
  private readonly logger = new Logger(MineruParser.name);

  constructor(
    private readonly config: ConfigService,
    private readonly rustfs: RustfsService,
  ) {}

  async parse(file: MineruParseInput): Promise<string> {
    if (file.buffer.length > MAX_FILE_BYTES) {
      throw new BadRequestException('文件超过 MinerU 限制（200MB）');
    }

    const zipUrl = await this.submitAndWait(file);
    const zipBytes = await this.downloadZip(zipUrl);
    return this.markdownFromZip(zipBytes);
  }

  private async submitAndWait(file: MineruParseInput): Promise<string> {
    const token = this.token();
    const base = this.baseUrl();
    const fileName =
      path.posix.basename(file.originalname) ||
      `file.${getExtension(file.originalname)}`;
    const extension = getExtension(fileName);
    const dataId = randomUUID();

    const created = await this.requestJson<BatchCreated>(
      `${base}/api/v4/file-urls/batch`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          files: [
            {
              name: fileName,
              data_id: dataId,
              is_ocr: isImageExtension(extension),
            },
          ],
          model_version: this.config.get<string>('MINERU_MODEL_VERSION', 'vlm'),
          enable_formula: this.boolConfig('MINERU_ENABLE_FORMULA', true),
          enable_table: this.boolConfig('MINERU_ENABLE_TABLE', true),
          language: this.config.get<string>('MINERU_LANGUAGE', 'ch'),
        }),
      },
    );

    const batchId = created.batch_id;
    const uploadUrl = created.file_urls?.[0];
    if (!batchId || !uploadUrl) {
      throw new BadRequestException('MinerU 未返回上传链接');
    }

    this.logger.log(`MinerU 已申请上传: batch=${batchId}, name=${fileName}`);
    await this.uploadFile(uploadUrl, file.buffer);

    const interval = this.numberConfig('MINERU_POLL_INTERVAL_MS', 3000);
    const timeout = this.numberConfig('MINERU_POLL_TIMEOUT_MS', 600_000);
    const deadline = Date.now() + timeout;
    let lastState = '';

    while (Date.now() < deadline) {
      let items: ExtractItem[] = [];
      try {
        const result = await this.requestJson<BatchResult>(
          `${base}/api/v4/extract-results/batch/${batchId}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        items = result.extract_result ?? [];
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`MinerU 轮询失败，稍后重试: ${message}`);
      }

      const item = items[0];
      const state = item?.state ?? 'waiting';
      if (state !== lastState) {
        const progress = item?.extract_progress;
        const pages =
          progress?.total_pages != null
            ? ` ${progress.extracted_pages ?? 0}/${progress.total_pages}`
            : '';
        this.logger.log(`MinerU 解析状态: batch=${batchId}, state=${state}${pages}`);
        lastState = state;
      }

      if (item?.state === 'done') {
        if (!item.full_zip_url) {
          throw new BadRequestException('MinerU 解析完成但未返回结果压缩包');
        }
        return item.full_zip_url;
      }
      if (item?.state === 'failed') {
        throw new BadRequestException(
          `MinerU 解析失败: ${item.err_msg || '未知错误'}`,
        );
      }

      await sleep(interval);
    }

    throw new BadRequestException(
      `MinerU 解析超时（${Math.round(timeout / 1000)}s），请稍后重试`,
    );
  }

  private async uploadFile(uploadUrl: string, bytes: Buffer): Promise<void> {
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new BadRequestException(
        `MinerU 文件上传失败（${response.status}）${detail.slice(0, 180)}`,
      );
    }
  }

  private async downloadZip(zipUrl: string): Promise<Buffer> {
    const response = await fetch(zipUrl, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new BadRequestException(`下载 MinerU 解析结果失败（${response.status}）`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length) {
      throw new BadRequestException('MinerU 解析结果压缩包为空');
    }
    this.logger.log(`MinerU 结果已下载: bytes=${bytes.length}`);
    return bytes;
  }

  private async markdownFromZip(zipBytes: Buffer): Promise<string> {
    const zip = await JSZip.loadAsync(zipBytes);
    const mdEntry = Object.values(zip.files).find(
      (entry) => !entry.dir && /(^|\/)full\.md$/i.test(entry.name),
    );
    if (!mdEntry) {
      throw new BadRequestException('MinerU 结果中没有 full.md');
    }

    const markdown = await mdEntry.async('string');
    const imageEntries = Object.values(zip.files).filter((entry) => {
      if (!isZipImage(entry.name, entry.dir)) return false;
      const rel = relativeImagePath(mdEntry.name, entry.name);
      return markdown.includes(rel) || markdown.includes(`./${rel}`);
    });

    if (!imageEntries.length) {
      return cleanMarkdown(markdown);
    }

    if (!this.rustfs.isEnabled()) {
      throw new BadRequestException(
        '解析结果包含图片，但 RustFS 未启用，无法替换图片地址',
      );
    }

    const urlByPath = new Map<string, string>();
    for (const entry of imageEntries) {
      const rel = relativeImagePath(mdEntry.name, entry.name);
      const bytes = await entry.async('nodebuffer');
      const ext = getExtension(entry.name);
      const url = await this.rustfs.uploadBytes(bytes, {
        fileName: path.posix.basename(entry.name),
        contentType: IMAGE_CONTENT_TYPES[ext] ?? 'application/octet-stream',
        prefix: 'document-images',
      });
      urlByPath.set(rel, url);
    }

    this.logger.log(`MinerU 图片已上传 RustFS: count=${urlByPath.size}`);
    return cleanMarkdown(rewriteImageUrls(markdown, urlByPath));
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: MineruEnvelope<T> | null = null;
    try {
      body = text ? (JSON.parse(text) as MineruEnvelope<T>) : null;
    } catch {
      body = null;
    }

    if (!response.ok || !body || body.code !== 0 || body.data == null) {
      const reason = body?.msg || text.slice(0, 180) || response.statusText;
      throw new BadRequestException(
        `MinerU 接口失败（${response.status}）: ${reason}`,
      );
    }
    return body.data;
  }

  private token(): string {
    const token = this.config.get<string>('MINERU_API_TOKEN')?.trim();
    if (!token) {
      throw new BadRequestException('未配置 MINERU_API_TOKEN，无法解析文件');
    }
    return token;
  }

  private baseUrl(): string {
    return (
      this.config.get<string>('MINERU_API_BASE') || 'https://mineru.net'
    ).replace(/\/$/, '');
  }

  private numberConfig(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  private boolConfig(key: string, fallback: boolean): boolean {
    const raw = this.config.get<string | boolean>(key);
    if (raw == null || raw === '') return fallback;
    if (typeof raw === 'boolean') return raw;
    return raw.toLowerCase() !== 'false';
  }
}

function isImageExtension(extension: string): boolean {
  return Object.prototype.hasOwnProperty.call(IMAGE_CONTENT_TYPES, extension);
}

function isZipImage(name: string, dir: boolean): boolean {
  if (dir) return false;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.includes('__MACOSX/') || normalized.endsWith('.DS_Store')) {
    return false;
  }
  if (!/(^|\/)images\/[^/]+$/i.test(normalized)) return false;
  return isImageExtension(getExtension(normalized));
}

function relativeImagePath(mdEntryName: string, imageEntryName: string): string {
  const mdPath = mdEntryName.replace(/\\/g, '/');
  const imagePath = imageEntryName.replace(/\\/g, '/');
  const mdDir = path.posix.dirname(mdPath);
  const rel = path.posix.relative(mdDir === '.' ? '' : mdDir, imagePath);
  if (rel && !rel.startsWith('..')) return rel;
  const idx = imagePath.toLowerCase().lastIndexOf('images/');
  return idx >= 0 ? imagePath.slice(idx) : path.posix.basename(imagePath);
}

export function rewriteImageUrls(
  markdown: string,
  urlByPath: Map<string, string>,
): string {
  const replacements: Array<[string, string]> = [];
  for (const [rel, url] of urlByPath) {
    const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    replacements.push([`./${normalized}`, url], [normalized, url]);
  }
  replacements.sort((a, b) => b[0].length - a[0].length);

  let result = markdown;
  for (const [from, url] of replacements) {
    if (result.includes(from)) {
      result = result.split(from).join(url);
    }
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```

### 2.3 容易踩的坑

- **PUT 不要带 Content-Type**：`fetch` 传入 `Buffer` / `Uint8Array` 时不要加
  `headers`，否则对象存储签名 URL 可能 403；参考实现显式转 `new Uint8Array(bytes)`；
- **轮询异常不要立即失败**：网络抖动 / 偶发 5xx 应 warn 后重试；但 `requestJson`
  抛出的 `BadRequestException`（例如 code 非 0）要向上抛，别吞掉；
- **超时要能测**：循环用 `Date.now() < deadline`，`MINERU_POLL_TIMEOUT_MS`
  很小时可能一次都不轮询直接超时；单测里同时 fake timers 或把 timeout 设成
  1ms 并让 fetch 立即 resolve，确保不会无限等待；
- **`full.md` 层级**：MinerU zip 可能是 `full.md` 或 `some-dir/full.md`，
  图片路径要相对 `full.md` 所在目录计算；用 `path.posix`，因为 zip 内是 `/`；
- **不要上传未引用的图片**：zip 里可能带 `images/` 下全部页面图，只上传
  Markdown 中 `includes(rel)` 或 `includes('./' + rel)` 的；
- **路径替换顺序**：先替换长的 `./images/a.png` 再替换 `images/a.png`，
  否则 `images/a.png` 会先命中 `./images/a.png` 的尾部导致留下 `./` 残片；
- **zip 解析失败**：`JSZip.loadAsync` 抛错会冒泡到 `DocumentService` 被包成
  400 `文件解析失败: ...`，无需额外包装；但空 zip / 损坏 zip 单测要覆盖；
- **ESM 后缀**：学习版所有相对 import 必须 `.js`，`import path from 'path'`
  与 `import JSZip from 'jszip'` 可保持默认导入（项目已 esModuleInterop）；
- **不要读线上 `.env`**：配置只从注入的 `ConfigService` 取，单测用内存 map。

### 2.4 自测点

- 成功路径：POST 申请 → PUT（无 Content-Type）→ 轮询 waiting→running→done
  → 下载 zip → 返回 Markdown；
- 请求体字段：`name` / `data_id`（uuid）/ `is_ocr` / `model_version` /
  `enable_formula` / `enable_table` / `language` 正确；
- 图片扩展名 `is_ocr=true`，PDF / Office 为 `false`；
- 含图片 zip：RustFS 收到 `prefix=document-images`、正确 contentType 与文件名，
  Markdown 中 `./images/a.png` 与 `images/a.png` 均替换为返回 URL；
- 不含图片 zip：不调用 RustFS，返回清理后的 Markdown；
- 有图片但 RustFS 未启用 → 400；
- 缺 token / 未返回上传链接 / 上传失败 / `code!==0` / `failed` / 超时 /
  缺 `full_zip_url` / 下载失败 / 空 zip / 缺 `full.md` → 各自 400 文案；
- `MAX_FILE_BYTES` 边界：等于 200MB 允许，超过 400（单测可用 `Buffer.alloc`
  较小值或直接构造 stub 对象避免分配 200MB？实际 `Buffer.alloc(200MB+1)` 可行但
  耗内存；可把常量和判断保持简单，单测用 `vi.spyOn` 或只测超限一次，注意 CI 内存）。

### 2.5 复盘问题

1. 为什么申请上传后由服务端自动开始解析，而 PUT 不能带 Content-Type？
2. 轮询中哪些错误应该重试、哪些应该立即失败？如果所有异常都重试会怎样？
3. zip 中 `full.md` 在子目录时，图片相对路径如何计算？`relativeImagePath`
   的兜底为什么取最后一个 `images/`？
4. 为什么只上传被 Markdown 引用的图片？如果不筛选会有什么副作用？
5. `requestJson` 为什么同时检查 HTTP 状态、`code === 0` 和 `data != null`？
6. 有图片但 RustFS 未启用时，为什么选择报错而不是保留原相对路径？

---

## 3. T2 `src/document/parser/file-parser.service.ts`：分发改造

### 3.1 动手顺序

1. 把 `SUPPORTED_EXTENSIONS` 拆成 `MINERU_EXTENSIONS` 与
   `LOCAL_TEXT_EXTENSIONS`，支持列表取并集；
2. 构造函数 `rustfs` 换 `mineru: MineruParser`；
3. 删除 `parseDocx / parsePdf / parsePptx / parseXlsx / parseXlsxWithFallback`
   的 import 与调用；
4. `parse` 中校验后按 `MINERU_EXTENSIONS.has(extension)` 分发：
   是 → `this.mineru.parse(file)`；否 → `parsePlainText(file.buffer)`；
5. 保留日志、空结果校验与 `BadRequestException` 文案。

### 3.2 代码骨架

```ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { MineruParser } from './mineru.parser.js';
import { parsePlainText } from './parsers/plain-text.parser.js';
import { getExtension } from './utils/markdown.util.js';

const MINERU_EXTENSIONS = new Set([
  'pdf',
  'png',
  'jpg',
  'jpeg',
  'jp2',
  'webp',
  'gif',
  'bmp',
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
]);

const LOCAL_TEXT_EXTENSIONS = new Set(['txt', 'md']);

const SUPPORTED_EXTENSIONS = new Set([
  ...MINERU_EXTENSIONS,
  ...LOCAL_TEXT_EXTENSIONS,
]);

export interface ParseInput {
  originalname: string;
  buffer: Buffer;
  size?: number;
}

@Injectable()
export class FileParserService {
  private readonly logger = new Logger(FileParserService.name);

  constructor(private readonly mineru: MineruParser) {}

  isSupported(ext: string): boolean {
    return SUPPORTED_EXTENSIONS.has(ext.toLowerCase());
  }

  supportedList(): string {
    return [...SUPPORTED_EXTENSIONS].join(', ');
  }

  async parse(file: ParseInput): Promise<string> {
    const extension = getExtension(file.originalname);

    if (!this.isSupported(extension)) {
      throw new BadRequestException(
        `不支持的文件格式：${extension ? `.${extension}` : '(无扩展名)'}，支持：${this.supportedList()}`,
      );
    }

    if (!file.buffer?.length) {
      throw new BadRequestException('文件内容为空');
    }

    const startedAt = Date.now();
    const markdown = MINERU_EXTENSIONS.has(extension)
      ? await this.mineru.parse(file)
      : parsePlainText(file.buffer);

    this.logger.log(
      `解析完成：${file.originalname}，耗时 ${Date.now() - startedAt}ms，字符数 ${markdown.length}`,
    );

    const trimmed = markdown.trim();
    if (!trimmed) {
      throw new BadRequestException(
        '解析结果为空，可能是扫描版文件或文件没有可提取的文本',
      );
    }

    return trimmed;
  }
}
```

### 3.3 容易踩的坑

- `FileParserService` 的 `ParseInput` 有可选 `size`，`MineruParser` 输入只需
  `originalname + buffer`，结构兼容可直接传 `file`；
- 扩展名大小写：`getExtension` 已小写；`isSupported` 也 `toLowerCase`；
- 别把 `txt / md` 也路由到 MinerU（参考实现明确本地直读，E2E 要验证不会请求
  MinerU stub）；
- `supportedList()` 输出顺序会影响错误文案；集合顺序按参考定义即可；
- 别删除旧 parser 文件 / 依赖，其它历史文档或测试可能仍引用；只需解除
  `FileParserService` 的 import；
- 注入变化会影响任何手工 new `FileParserService(rustfs)` 的测试/代码；搜一遍
  `new FileParserService` 确认无残留。

### 3.4 自测点

- `isSupported('PDF')` / `'doc'` / `'png'` / `'xlsx'` 为 true；
  `'exe'` / `''` 为 false；
- `parse` 对 `.pdf` / `.png` / `.docx` / `.xls` 调用 `mineru.parse`；
- `parse` 对 `.txt` / `.md` 不调用 `mineru.parse`，去 BOM 后返回 trim 文本；
- 空 buffer → 400 `文件内容为空`；MinerU 返回空白 → 400 `解析结果为空...`；
- `supportedList()` 包含全部 16 个扩展名。

### 3.5 复盘问题

1. 为什么要区分 `MINERU_EXTENSIONS` 与 `LOCAL_TEXT_EXTENSIONS`，而不是一个
   `switch`？
2. `doc / ppt / xls` 没有本地 parser，为什么必须在支持列表里？
3. 为什么保留旧 parser 文件而不是本版删除？
4. 解析日志的耗时包含 MinerU 网络等待吗？这对排查问题有什么影响？

---

## 4. T3 模块 / 控制器 / `.env.example` / `DocumentService` 微调

### 4.1 动手顺序

1. `document.module.ts`：import `MineruParser`，providers 增加它（exports 不必
   导出，除非其他模块需要；参考只放 providers）；
2. `document.controller.ts`：`fileSize` 改为 `200 * 1024 * 1024`；
3. `.env.example`：在 RustFS 配置块后、RabbitMQ 前加 MinerU 注释配置块；
4. `document.service.ts`：注释补「请求在解析完成前不返回」，成功日志移到
   构造返回值之前（行为不变）。

### 4.2 代码骨架

```ts
// document.module.ts
import { MineruParser } from './parser/mineru.parser.js';
// ...
providers: [
  DocumentService,
  DocumentReviewService,
  FileParserService,
  MineruParser,
],
```

```ts
// document.controller.ts
FileInterceptor('file', { limits: { fileSize: 200 * 1024 * 1024 } }),
```

```dotenv
# .env.example（放在 RUSTFS_PUBLIC_READ 之后）
# MinerU 精准解析（PDF / 图片 / Office → Markdown zip）
# Token 在 https://mineru.net/apiManage/token 创建
# MINERU_API_TOKEN=
# MINERU_API_BASE=https://mineru.net
# MINERU_MODEL_VERSION=vlm
# MINERU_LANGUAGE=ch
# MINERU_ENABLE_FORMULA=true
# MINERU_ENABLE_TABLE=true
# MINERU_POLL_INTERVAL_MS=3000
# MINERU_POLL_TIMEOUT_MS=600000
```

```ts
// document.service.ts
/** 上传并解析文件 → 创建草稿文档。请求在解析完成前不返回。 */
// ...
const previewLen = Math.min(200, parsedContent.length);
this.logger.log(
  `文件解析并创建文档成功：documentId=${created.id}, title=${title}, ext=${extension}, chars=${parsedContent.length}, fileUrl=${fileUrl}`,
);

return {
  documentId: created.id,
  title,
  fileUrl,
  fileSize: file.size,
  fileExtension: extension,
  contentLength: parsedContent.length,
  contentPreview: parsedContent.slice(0, previewLen),
  status: DocumentStatus.Draft,
};
```

### 4.3 容易踩的坑

- `DocumentModule` 所在模块已 import `StorageModule`（全局），`MineruParser`
  可注入 `RustfsService`；`ConfigService` 是全局模块，无需额外 import；
- 改 multer 200MB 后，内存占用会上升；这是参考实现行为，学习版接受；
- `.env.example` 只加注释项，不要加未注释的空 `MINERU_API_TOKEN=`，否则
  `ConfigService` 读到空串会走「未配置 token」分支（结果相同但示例更清晰用注释）；
- `DocumentService` 不要改成「先返回再后台解析」：参考明确要求请求在解析完成
  前不返回，保证 `documentId` / `contentPreview` 是真实结果。

### 4.4 自测点

- Nest 应用可启动，`DocumentModule` 依赖注入无循环；
- 上传 >50MB（可在 E2E 用约 51MB 的 txt 文件验证，或单测检查 interceptor
  配置不可直接读；E2E 选 51MB txt 避免触发 MinerU）不被 multer 拒绝；
  但注意 200MB 测试不要分配过大内存，51MB 足够证明上限已提升；
- `.env.example` 能被 dotenv 正常解析（注释项不制造空值）。

### 4.5 复盘问题

1. `MineruParser` 为什么只需要在 `DocumentModule` 注册一次？
2. multer 的 `fileSize` 超限时 Nest 返回什么错误？为什么业务层的 200MB 校验
   仍然需要保留？
3. `DocumentService` 中「解析 → 上传原文件 → 写库」的顺序有什么代价？

---

## 5. T4 AI 三处取消截断 + prompt 文案

### 5.1 动手顺序

1. `ai-chat.service.ts` `buildContext`：去掉 `snippet` 800 截断；
2. `ai-stream.service.ts` `packRetrieveResult`：去掉 `snippet` 800 截断；
3. `chat-query-rewrite.service.ts` `summarizeHits`：去掉空白压缩与 180 截断；
4. `GRADE_PROMPT`：`摘录` → `正文`；
5. 全仓搜索 `slice(0, 800)`、`slice(0, 180)`、`摘录` 相关测试，确认只改
   喂给模型的内容，不改 `excerpt()` 展示摘要。

### 5.2 代码骨架

```ts
// ai-chat.service.ts
private buildContext(hits: ChunkHit[]): string {
  return hits
    .map((src, i) => {
      const heading = src.heading ? ` / ${src.heading}` : '';
      return `[${i + 1}] ${src.documentTitle}${heading}\n${src.content}`;
    })
    .join('\n\n');
}
```

```ts
// ai-stream.service.ts packRetrieveResult
context: hits
  .map((hit, i) => {
    const source = sources[i];
    const heading = hit.heading ? ` / ${hit.heading}` : '';
    return `[${source.index}] ${hit.documentTitle}${heading}\n${hit.content}`;
  })
  .join('\n\n'),
```

```ts
// chat-query-rewrite.service.ts
// GRADE_PROMPT
'- 只根据给定标题和正文判断，不要假设库里还有别的文档\n' +

private summarizeHits(hits: ChunkHit[], limit = 5): string {
  return hits
    .slice(0, limit)
    .map((hit, i) => {
      const heading = hit.heading ? ` / ${hit.heading}` : '';
      const score = Number.isFinite(hit.score) ? hit.score.toFixed(2) : '-';
      return `${i + 1}. ${hit.documentTitle}${heading}（分=${score}）\n${hit.content.trim()}`;
    })
    .join('\n');
}
```

### 5.3 容易踩的坑

- `summarizeHits` 保留 `trim()`，但不要再 `replace(/\s+/g, ' ')`：压缩空白会
  破坏 Markdown 表格 / 代码块，MinerU 解析出的正文尤其依赖原始换行；
- `AiChatService.excerpt()` 的 200 字 `...` 是 `sources[].excerpt` 展示字段，
  测试 `ai-chat.service.spec.ts` 有断言，**不要动**；
- `reranker.service.spec.ts` 里 `documents` 的 `...` 截断是 rerank 输入预算，
  参考 v20 没改，不要顺手动；
- 改完检查 token 预算：完整正文变长，但 E2E 用 stub LLM，不会烧真实 token；
- `packRetrieveResult` 的 `sources[i]` 依赖顺序一致，别改成用 `hit.index`。

### 5.4 自测点

- 单测：构造 1000+ 字 `content`，断言 `buildContext` 传入 LLM 的 prompt 包含
  尾部标记且不含 `...`；`packRetrieveResult` 工具返回的 `context` 含完整正文；
  `summarizeHits` 经 grade / rewrite 调用时 prompt 含 180 字后的尾部标记，
  且多行文本的换行保留；
- 确认 `sources[].excerpt` 仍为 200 字截断（现有测试保持通过）；
- 现有 AI 测试全绿；若某测试依赖旧截断行为，更新为「完整正文」断言。

### 5.5 复盘问题

1. 为什么展示摘要 `excerpt` 仍截断，而喂给模型的 context 不截断？
2. `summarizeHits` 不压缩空白有什么好处？对模型判断切题有什么影响？
3. 取消截断后，检索 topK=5 时 prompt 可能多大？如果要加保护应该加在哪一层？
4. 流式与非流式两处 context 拼接为什么必须保持一致？

---

## 6. T5 单元测试 + build / lint / test

- 新增 `src/document/parser/mineru.parser.spec.ts`：
  - 用 `ConfigService` mock（`get(key, fallback)` 查 map）与 `RustfsService`
    mock（`isEnabled` / `uploadBytes`）；
  - 用 `vi.stubGlobal('fetch', vi.fn())` 按 URL / method 分派：
    - POST `/api/v4/file-urls/batch` 返回 `{ code:0, data:{ batch_id, file_urls:[uploadUrl] } }`；
    - PUT `uploadUrl` 返回 200；
    - GET `/api/v4/extract-results/batch/:id` 按调用次数返回
      `waiting → running(1/2) → done(full_zip_url)`；
    - GET `zipUrl` 返回用 `JSZip` 现场构造的 zip buffer；
  - 断言申请请求体、Authorization、PUT 无 Content-Type、轮询次数与日志；
  - 成功：图片上传 RustFS 参数（prefix / contentType / fileName）与 Markdown
    URL 替换、`cleanMarkdown`；
  - 无图片：RustFS 不被调用；
  - 错误分支：200MB 超限（可 mock 一个 `buffer.length` 超过上限的
    稀疏对象？`Buffer` 的 length 只读，实际分配 200MB+1 一次可接受；
    或把上限校验抽 helper 以便测试——优先保持参考实现，E2E/单测平衡）、
    缺 token、`code!==0`、非 JSON 响应、缺 batch_id / uploadUrl、PUT 非 2xx、
    轮询 failed、done 无 full_zip_url、超时（`MINERU_POLL_TIMEOUT_MS=1` 且
    fetch 仍返回 running 前先让 deadline 过期？若 while 一次都不进也能测；
    最好 fake timers 控制 interval）、下载非 2xx、空 zip、zip 缺 full.md、
    有图片但 RustFS 未启用；
  - `rewriteImageUrls`：`./images/a.png` / `images/a.png` / HTML `<img src>`、
    多个路径、长路径优先、未命中不变；
  - `relativeImagePath` 通过子目录 `full.md` 的 zip 用例间接验证。
- 新增 `src/document/parser/file-parser.service.spec.ts`：
  - 路由：14 个 MinerU 扩展名调用 mock `mineru.parse`；`txt` / `md` 本地读取
    不调用；BOM 去除；空结果 / 不支持 / 空 buffer 错误；
  - `isSupported` / `supportedList`。
- 扩展/新增 AI spec 断言（优先在现有 `ai-chat.service.spec.ts` /
  `ai-stream.service.spec.ts` / `chat-query-rewrite.service.spec.ts` 加用例）：
  - 长正文（>800 字，尾部有唯一 marker）进入非流式 context 与流式工具 context；
  - 长正文（>180 字，多行）进入 grade / rewrite prompt，换行保留；
  - `GRADE_PROMPT` 含「标题和正文」。
- 确认 `document.service.spec.ts` / `document-access.spec.ts` 等使用 mock
  `FileParserService` 的测试不受构造函数变化影响（它们用 `as unknown as`）。
- 跑：
  - `pnpm test`（v19 基线 39 文件 / 488 条）；
  - `pnpm build`；
  - `pnpm lint`（仅剩既有 5 条 `document.service.ts` `no-misused-spread`）；
- 记录文件数 / 用例数 / 结果到任务卡 §14 与 PROGRESS。
- 实测结果：待填写。

---

## 7. T6 端到端验收 + 清理

### 7.1 环境

- 真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；
- 应用实例从 `dist/main.js` 启动，临时目录 `D:/AI-agent/kh-v20-e2e-tmp` 为 CWD，
  显式注入非密钥环境变量（**不读取线上 `.env`**）：
  - `app3100`：完整配置 + MinerU 指向本地 stub：
    - `MINERU_API_TOKEN=e2e-mineru-token`
    - `MINERU_API_BASE=http://127.0.0.1:4015`
    - `MINERU_MODEL_VERSION=vlm`
    - `MINERU_LANGUAGE=ch`
    - `MINERU_ENABLE_FORMULA=true`
    - `MINERU_ENABLE_TABLE=true`
    - `MINERU_POLL_INTERVAL_MS=20`
    - `MINERU_POLL_TIMEOUT_MS=3000`
    - `RUSTFS_ENABLED=true`（真实 RustFS 验证图片公开 URL 可访问）
  - `app3101`：降低 MinerU 超时、`RUSTFS_ENABLED=false`（验证有图片时 400）
    或用于「未配置 token」场景；至少覆盖：
    - `app3101`：`MINERU_API_BASE=http://127.0.0.1:4015` 但**不配置
      `MINERU_API_TOKEN`** → 上传 PDF 返回 400「未配置 MINERU_API_TOKEN」；
    - 可选 `app3102`：`MINERU_POLL_TIMEOUT_MS=100` +
      `MINERU_POLL_INTERVAL_MS=50`，stub 对特定文件名始终返回 running →
      超时 400；或复用 3100 用 stub 按文件名路由 failed / running / 缺 full.md；
- stub：
  - 4011 LLM（沿用 v19 stub：classify / grade / rewrite / 流式；记录收到的
    prompt / messages，便于断言不截断）；
  - 4012 Mem0（可沿用或最小 no-op）；
  - 4013 Bocha（可沿用或按需）；
  - **4015 MinerU stub**：
    - `POST /api/v4/file-urls/batch`：校验 `Authorization: Bearer e2e-mineru-token`，
      解析 body，记录 `(fileName, isImage, batchId, body)`；返回
      `{ code:0, msg:'ok', data:{ batch_id, file_urls:['http://127.0.0.1:4015/upload/<batchId>'] } }`；
    - `PUT /upload/<batchId>`：保存上传字节，**记录是否带 Content-Type**；
      按文件名决定行为：
      - 普通文件：下一次 GET 先 `running`，再 `done`，
        `full_zip_url: 'http://127.0.0.1:4015/zip/<batchId>'`；
      - 含 `fail` 的文件名：`failed` + `err_msg: 'mock parse failed'`；
      - 含 `running` 的文件名：始终 `running`（用于超时）；
    - `GET /api/v4/extract-results/batch/<batchId>`：按状态机返回；
    - `GET /zip/<batchId>`：动态构造 zip（JSZip）：
      - 默认：`full.md` 含标题、段落与 `![fig](./images/fig.png)`，
        `images/fig.png` 为 1x1 PNG bytes；
      - 文件名含 `noimg`：`full.md` 无图片引用，无 `images/`；
      - 文件名含 `no-md`：zip 只有 `images/a.png`，无 `full.md`；
      - 文件名含 `nested`：`result/full.md` + `result/images/fig.png`；
      - 文件名含 `empty`：空 zip（或空 `full.md`）验证空结果 / 解析失败；
    - 记录所有请求日志到内存 / 文件供断言；
- 运行方式：临时目录下 `node runner.js`，真实 stdout 生成 3 页终端截图，
  push 到进度画布 v20 区块下方。

### 7.2 断言矩阵（至少覆盖）

1. 基线快照（PG / Mongo / ES / Neo4j / Redis / 端口）与启动健康检查：
   - app3100 / app3101 启动成功、健康检查 200；
   - app3100 日志出现 `MinerU 已申请上传` / `MinerU 解析状态` /
     `MinerU 图片已上传 RustFS`（在上传含图文件后）；
2. 登录：
   - admin / user 登录成功；
3. MinerU 上传解析（app3100）：
   - 上传含图 PDF（或 png）→ 200：返回 `documentId` / `title`（去扩展名）/
     `fileExtension` / `status=0` / `contentLength` / `contentPreview`；
     - 4015 收到 `POST /api/v4/file-urls/batch`，Bearer token 正确，
       body 中 `files[0].name` 正确、`is_ocr` 对图片为 true、PDF 为 false，
       `model_version=vlm`、`enable_formula=true`、`enable_table=true`、
       `language=ch`；
     - `PUT` 请求没有 Content-Type（或为空），上传字节与原文件一致；
     - 轮询出现 `waiting/running → done`，不重复刷屏日志；
     - 响应 `contentPreview` 含正文；通过 `GET /documents/:id/content`
       （或详情接口）取完整正文：`./images/fig.png` 已替换为 RustFS URL，
       且该 URL 可 GET 到 200、字节与 stub 的 PNG 一致（真实 RustFS 验证）；
   - 上传嵌套目录 zip（文件名含 `nested`）→ 图片路径正确替换；
   - 上传无图文件（`noimg`）→ 200，正文无图片，RustFS 未新增
     `document-images/` 对象（或 stub 不触发 upload 日志）；
   - 上传中文名文件 → 标题正确解码、MinerU 收到的 `name` 为中文；
   - 上传 `doc` / `xls` / `pptx` 各一个（stub 可统一返回相同 zip）→ 均走 MinerU
     且成功创建草稿；
4. 本地文本与上传限制：
   - 上传 `.txt` / `.md`（含 BOM）→ 200，正文正确去 BOM，4015 **没有**收到
     该文件请求；
   - 上传不支持 `.exe` → 400 且错误含支持列表；
   - 上传约 51MB `.txt`（如重复行生成，验证 200MB 上限；注意避开 200MB 完整
     内存压力）→ 200/或至少不是 multer 413；文档创建成功后可清理（若 51MB
     太大导致 ES/Mongo 慢，可只验证 `POST /documents/upload/parse` 返回 200，
     清理该文档时按 id 删除）；
   - 空文件 → 400 `文件内容为空`；
5. MinerU 错误路径（app3100 / app3101）：
   - app3101 无 token 上传 PDF → 400 `未配置 MINERU_API_TOKEN，无法解析文件`，
     4015 无请求，无文档创建；
   - 文件名含 `fail` → 400 `MinerU 解析失败: mock parse failed`；
   - 文件名含 `running`（超时）→ 400 `MinerU 解析超时`（按 3s timeout 或
     缩短配置）；
   - 文件名含 `no-md` → 400 含 `MinerU 结果中没有 full.md`；
   - 文件名含 `empty` → 400（空结果 / 解析结果为空，按 stub 构造）；
   - RustFS 未启用且 zip 有图片：用 app3101 若禁用了 RustFS（但 app3101 同时
     需要 token 才能到图片分支；可启动 app3102 或把 app3101 设为有 token 无
     RustFS，再用另一个实例测无 token）→ 400 含 `RustFS 未启用`；
   - 上述失败均不新增 PG 文档 / Mongo 活跃正文；
6. AI 正文不截断回归：
   - 创建并发布一篇长文档（正文 >1200 字，在 800 字符之后放唯一 marker
     `TAIL_MARKER_V20`；发布后等待 ES 分块可检索；注意分块大小 1024，
     marker 放在同一 chunk 内或第二个 chunk，确保检索命中）；
   - 调 `POST /ai/chat`（stub 4011 走普通回答 / 或 grade 后回答）：
     - 断言 4011 收到的 LLM messages / prompt 中含 `TAIL_MARKER_V20`，
       且对应 context 段落不含 `...` 截断（具体检查 `documents` 相关
       messages 中含完整尾部）；
     - 4011 的 grade / rewrite 请求（如果触发）的 prompt 含 >180 字后的尾部
       文本，且 `GRADE_PROMPT` 文案为「只根据给定标题和正文判断」；
   - 调 `POST /ai/chat/stream`：触发 `retrieve_knowledge`，断言 4011 收到的
     工具结果 context 含 `TAIL_MARKER_V20` 且无 800 字截断；
   - 确认 `sources[].excerpt` 仍 <= 203 字（展示摘要未被误改）；
7. 文档发布 / 索引 / 清理回归：
   - 将 MinerU 创建的草稿发布（`DOCUMENT_REQUIRE_APPROVAL=false` 直接
     Published）→ ES 索引出现分块与文档；
   - 删除所有测试文档（含 51MB 文档、长文档）→ 文档软删、Mongo 活跃恢复；
8. 清理：
   - 删除测试文档 / 会话 / 消息；ES `kh_chunk` / `kh_document` 0；
     Neo4j 0 节点；PG 恢复基线（活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 /
     全部文档 159 / 会话 0 / 消息 0 / userRoles 4 / permissions 17 /
     rolePermissions 11 / roles 3 / reviews 0）；Mongo 总数 163 / 活跃 1；
     Redis DBSIZE 0；
   - RustFS 中 `document-images/` 下本次测试上传的图片对象清理（如可定位；
     至少记录数量，避免残留）
   - 应用 + stub 进程结束、端口 3100 / 3101 / 4011–4015 释放、临时目录删除；
   - 真实 E2E stdout 渲染 3 张终端 PNG，push 到画布 v20 区块下方并重拉验证。

---

## 8. T7 文档 / PROGRESS / 画布 / 收尾

- `PROGRESS.md`：
  - 阶段 E 路线图 v20 勾选（`- [x] v20 MinerU 精准解析（commit ... · tag learn-v20；任务卡：[docs/v20-mineru-parse.md](docs/v20-mineru-parse.md)）`）；
  - 新增 `**v20 已完成**` 小节（放在 v19 小节之前），写清目标、T1–T7、
    实测断言数、单测 / build / lint、画布元素与截图、已知限制；
- 更新画布「从0开发知识库」：
  - 在 v19 内容下方新增 v20 区块（与 v19 同 x，约 120 间距）；
  - 阶段 E 版本行补 `v20 · MinerU 精准解析 ✅`；
  - 按画布规范：先 pull → 编辑（保留已有 ID，新元素
    `<descriptive>_<6位随机>`，不手写 `index`）→ `--measure` 0 溢出 →
    预览检查 → push → 重拉验证；保存元素列表到 `.canvasagents/v20-elements.json`；
  - E2E 截图区块（真实日志 3 张终端截图）同样在文字后
    `canvas-agents render`，重拉验证并保存 `.canvasagents/v20-e2e-elements.json`；
  - 全程画布文本用真实换行，不用 `|`；
- 等用户说「v20 完成了」后再：
  - feature commit `feat(v20): MinerU 精准解析`（含
    `Co-Authored-By: Claude Code <anthropic@anthropic.com>`）；
  - annotated tag `learn-v20`；
  - docs commit `docs: mark v20 complete (<hash>, tag learn-v20)`，
    把 PROGRESS / 任务卡 / 画布里的 `commit 待提交` 占位替换成实际 hash / tag，
    再 push / 重拉画布；
  - 不 push 远端。

---

## 9. 验收清单

- [x] `MineruParser` 实现 v4 申请上传 / PUT（无 Content-Type）/ 轮询 /
      下载 zip / `full.md` + `images/` 上传 RustFS + 路径替换 + `cleanMarkdown`；
- [x] 配置项（token / base / model / language / formula / table / poll interval /
      timeout）与默认值、错误文案对齐参考；
- [x] 200MB 单文件校验 + 上传接口 multer 限制 200MB；
- [x] `FileParserService` 16 个扩展名路由正确：MinerU vs txt/md 本地；
      旧 parser 不再被调用但文件保留；
- [x] `DocumentModule` 注册 `MineruParser`；`.env.example` 有 MINERU_* 注释块；
- [x] AI 三处截断移除（800 / 800 / 180 + 空白压缩），`GRADE_PROMPT` 文案更新；
      `sources[].excerpt` 展示摘要保持不变；
- [x] 单测全绿，`pnpm build` 通过，`pnpm lint` 仅剩既有 5 条告警；
- [x] E2E 断言全过并清理恢复基线，真实 stdout 截图 push 到画布，临时目录删除、
      端口释放；
- [x] PROGRESS / 任务卡 §10 / 画布 v20 区块与 E2E 截图同步完成；
- [x] 未引入新依赖、未改数据库、未读取线上 `.env`、未 push 远端。

---

## 10. E2E 实测结果

- 时间：2026-12-24
- 方式：`D:\AI-agent\kh-v20-e2e-tmp\runner.js`（约 1900 行，真实 PG / Mongo / Redis /
  ES / Neo4j / RabbitMQ / RustFS + stub LLM 4011 / stub MinerU 4015）；三个应用实例
  `3100`（完整配置）/ `3101`（无 `MINERU_API_TOKEN`）/ `3102`（`RUSTFS_ENABLED=false`），
  显式非密钥 env，未读取 live `.env`。
- 结果：`RESULT: 73/73 assertions passed, 0 failed`；分组：基线+启动 10 / 成功上传 20 /
  错误路径 9 / 发布 ES+KG 5 / AI 不截断 19 / 清理恢复 10。
- 关键覆盖：
  - 成功路径 11 篇（`sample.pdf`、中文名 `报告.pdf`、图片 `scan.png`、Office 5 种、
    嵌套 `result/full.md`、无图、txt、md），MinerU 请求字段 / PUT 字节与无 Content-Type /
    `full.md` 正文 / RustFS 图片 GET 200 字节一致 / 无二次替换 / PG+Mongo 精确 +11；
  - 错误路径：无 token、state=failed、轮询 3s 超时（98 次轮询）、缺 full.md、
    空白结果、非法 zip、接口 `code!=0`、RustFS 禁用且含图；全部不落库；
  - 发布 / 删除：ES `kh_chunk` / `kh_document` 写入、KG 建图完成后删除、ES 与 Neo4j
    清空、PG/Mongo 软删除；
  - AI 不截断：长文档 1272 字 → 2 chunks（chunk1 含 `markerAt=957`），非流式
    `buildContext` / grade / rewrite 摘要、流式 `context` 与第二轮 tool message
    `contextLen=1443` 均保留 marker，`excerpt` 仍为 203 字（200 字 + `...`），
    `oldTrunc=false`；
  - 清理后基线：PG activeUsers 3 / activeTeams 2 / teamMembers 3 / activeDocs 0 /
    allDocs 159 / sessions 0 / messages 0 / userRoles 4 / permissions 17 /
    rolePermissions 11 / roles 3 / reviews 0；Mongo total 163 / active 1；Redis DBSIZE 0；
    ES kh_chunk 0 / kh_document 0；Neo4j 0；RustFS 11 keys（清理本次新增 8 个
    `document-images` + 11 个 `documents` 对象）；
  - 3100/3101/3102、4011、4015 端口全部释放。
- 真实 stdout 已渲染为 3 张终端风格 PNG 并 push 到画布「21 · v20 E2E 实测截图」：
  `wgt_n3yw8m7w`（680x580）、`wgt_4y2a57qp`（680x271）、`wgt_3q9ti15b`（680x518）。
- 画布同步：v20 业务区块 28 元素 + E2E 区块 6 文字 + 3 图片；阶段 E 版本行
  `v20 · MinerU 精准解析 ✅`；重拉后画布版本 243 / 元素 536；`--measure` 0 文本溢出。

---

## 11. 已知限制与 v21 交接

- 学习版 MinerU 适配只覆盖文件上传批量接口 + 轮询 + zip 结果：
  - 不做批量多文件并行解析（一次只提交 1 个文件）；
  - 不解析 `content_list.json` / 中间产物，只用 `full.md`；
  - 不重试失败的 MinerU 任务（失败直接返回 400 由用户重传）；
  - 轮询基于内存 sleep，进程重启会丢失正在等待的任务；
  - 图片 / 原文件上传 RustFS 失败时可能残留已上传对象，不做补偿删除；
- 200MB 限制与内存解析意味着大文件请求占用内存较高，生产可考虑流式上传 /
  对象存储直传；
- 取消 AI 正文截断后，长文档 + topK 会让 prompt 显著变长；后续如需控制成本，
  应在检索 / 拼装层按 token 预算裁剪，而不是恢复硬编码字符截断；
- 旧的本地 parser 文件（pdf / docx / pptx / xlsx）保留但不再被
  `FileParserService` 使用，后续版本如确认无引用可清理；
- 学习版主动修复参考实现 `rewriteImageUrls` 的顺序替换缺陷：改为单次扫描 regex
  （keys 按长度降序、排除前导 URL/路径字符），避免 RustFS URL 中的
  `document-images/fig.png` 再次命中 `images/fig.png` 被二次替换；
- 学习版 E2E 用本地 stub 模拟 MinerU 与 LLM，不验证真实 MinerU 云端解析质量；
- 交接 v21：分类 / 评论 / 点赞 / 收藏 / 分享 / 版本 / 通知。
