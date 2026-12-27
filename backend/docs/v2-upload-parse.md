# v2 任务卡：文件上传 + 多格式解析 + RustFS

> 目标：用户上传 pdf / docx / xlsx / pptx / txt / md，后端把文件解析成 **Markdown 正文**，
> 走 v1 的双写流程创建一篇草稿；原文件同时存进 RustFS（S3 兼容对象存储）。
>
> 下游（v3 分块 / Embedding / ES）只认 Markdown 正文，所以「解析质量」直接决定后面 RAG 的上限。

## 0. 先建立这几个概念

| 概念 | 前端里的近似东西 | 在本版中的角色 |
| --- | --- | --- |
| 对象存储（S3 API） | 云盘 / CDN 后面的文件服务 | 原文件、PDF 抽出的图片 |
| bucket / key | 顶层目录 / 完整对象路径 | `knowledge-hub` / `documents/2026/11/14/xxx-uuid.pdf` |
| path-style | URL 走 `host/bucket/key`，不是 `bucket.host/key` | RustFS 必须开 `forcePathStyle: true` |
| multipart/form-data | 带文件的表单 | 上传接口的请求格式 |
| Multer | Express 的文件上传中间件 | Nest 用 `FileInterceptor` 包装它；默认存内存 → `file.buffer` |
| Markdown | 带结构的纯文本 | 所有格式统一转成它，再进 Mongo `content` |
| 解析器分发 | 策略模式 / 按扩展名 switch | `FileParserService` 按扩展名调用具体 parser |
| 公开 URL vs 预签名 URL | 静态资源直链 vs 带签名的临时链接 | v2 先返回公开直链；权限化在后续版本 |

**为什么用 RustFS**：它是 S3 协议兼容的本地对象存储，docker 一条命令就能起。
代码里用标准 `@aws-sdk/client-s3`，以后换 MinIO / 阿里云 OSS / AWS S3 只改配置，不改业务代码。

**为什么统一转 Markdown**：Word/PPT/Excel/PDF 的结构差异太大，下游分块、向量化、LLM 抽取
都基于同一种文本格式最省事。v2 的解析质量就是后面检索效果的地基。

## 1. 本版交付范围

**做：**

- docker compose 增加 RustFS 服务（S3 API 9000 / 控制台 9001）。
- `StorageModule` + `RustfsService`：启动时确保 bucket 存在；上传字节并返回 URL。
- `markdown.util.ts`：表格转 Markdown、文件名解码、扩展名、标题等纯函数。
- `FileParserService`：按扩展名分发；统一空结果/不支持格式的报错。
- 5 个 parser：txt/md、docx、xlsx、pptx、pdf（PDF 尽量抽图并上传）。
- `POST /documents/upload/parse`：multipart 上传 → 解析 → 创建草稿 → 返回结果。
- 验收：6 种格式 + 4 类错误场景 + 原有 v1 接口不回归。

**不做（后面版本再做）：**

- 把原文件 URL 持久化到 `kh_document`（v2 只在响应里返回；后续版本加字段）。
- OCR / 扫描版 PDF（v20 MinerU 精准解析）。
- 异步解析 / MQ 管线（v3；v2 是同步解析）。
- 分块、Embedding、ES 索引（v3）。
- 病毒扫描、MIME 深度校验、文件类型白名单之外的安全加固。
- 预签名 URL、下载鉴权（v7 之后接权限体系）。
- 删除文档时清理 RustFS 对象（后续版本补；v2 先接受对象残留）。

## 2. 目录建议

```
src/
  storage/
    storage.module.ts
    rustfs.service.ts
  document/
    dto/
      upload-parse.dto.ts
    parser/
      file-parser.service.ts
      parsers/
        plain-text.parser.ts
        docx.parser.ts
        xlsx.parser.ts
        pptx.parser.ts
        pdf.parser.ts
      utils/
        markdown.util.ts
    document.controller.ts      # 加一个上传路由
    document.module.ts          # 注册 FileParserService
    document.service.ts         # 加 uploadAndCreateDocument
```

## 3. 任务分解

### T1 基础设施（已完成 ✅）

这一项不涉及业务逻辑，我已经替你做完，你只需要确认环境：

**1）依赖（`package.json` 里应该能看到）**

```bash
pnpm add @aws-sdk/client-s3 mammoth turndown turndown-plugin-gfm exceljs jszip officeparser pdf-parse
pnpm add -D @types/multer @types/turndown
```

- `@aws-sdk/client-s3`：S3 客户端。
- `mammoth`：docx → HTML；`turndown` + `turndown-plugin-gfm`：HTML → Markdown。
- `exceljs`：xlsx 结构化读取。
- `jszip`：pptx 本质是 zip + XML，自己解压。
- `officeparser`：pptx/xlsx 的兜底解析。**锁定 7.3.0**：v8 要求 Node ≥ 22.23.4，
  当前机器 Node 22.20.0 不满足，npm 只是警告、运行时会踩坑。
  它依赖的 `tesseract.js` postinstall 只打印赞助信息（我们不用 OCR），
  已在 `pnpm-workspace.yaml` 的 `allowBuilds` 里放行，避免 pnpm 每次 install 报错。
- `pdf-parse`：注意装的是 **v2**，API 和网上大量 v1 教程完全不同（见 T4-7）。
- `@types/multer`：`Express.Multer.File` 类型来源。

> 本机有两个 pnpm 主版本（PATH 上是 10.33，node_modules 是 11.13 装的）。
> 平时 `pnpm build/test/start` 不受影响；只有 `pnpm add` 会报
> `ERR_PNPM_UNEXPECTED_STORE`。v2 依赖我已经用 pnpm 11 装好，你不用再装。
> 以后要加依赖时告诉我，我来对齐版本。

**2）`docker-compose.yml` 增加 rustfs 服务**

关键点：

```yaml
rustfs:
  image: rustfs/rustfs:1.0.5
  container_name: knowledge_hub_rustfs
  ports:
    - "9000:9000"   # S3 API
    - "9001:9001"   # 控制台
  environment:
    RUSTFS_VOLUMES: /data/rustfs0
    RUSTFS_ADDRESS: 0.0.0.0:9000
    RUSTFS_CONSOLE_ADDRESS: 0.0.0.0:9001
    RUSTFS_CONSOLE_ENABLE: "true"
    RUSTFS_ACCESS_KEY: rustfsadmin
    RUSTFS_SECRET_KEY: rustfsadmin
    RUSTFS_UNSAFE_BYPASS_DISK_CHECK: "true"
  volumes:
    - ${DOCKER_VOLUME_DIRECTORY:-.}/volumes/rustfs0:/data/rustfs0
```

`volumes/` 已在 `.gitignore` 里，数据不会进 git。

**3）`.env.example` 和 `.env` 增加**

```dotenv
RUSTFS_ENABLED=true
RUSTFS_ENDPOINT=http://localhost:9000
RUSTFS_PUBLIC_URL=http://localhost:9000
RUSTFS_ACCESS_KEY=rustfsadmin
RUSTFS_SECRET_KEY=rustfsadmin
RUSTFS_BUCKET=knowledge-hub
RUSTFS_REGION=us-east-1
# 本地开发允许匿名读（bucket policy）；生产环境设为 false 并改用预签名 URL
RUSTFS_PUBLIC_READ=true
```

**4）启动并验证**

```bash
docker compose up -d rustfs
docker compose ps rustfs
curl -i http://localhost:9000/health
```

- 健康检查应返回 200。
- 浏览器打开 `http://localhost:9001`，账号/密码都是 `rustfsadmin`。
- 本机 Docker Hub 的 TLS 握手不稳定，我已经通过镜像站下载分层、组装并 `docker load`
  了 `rustfs/rustfs:1.0.5`，镜像已在本地，`docker compose up -d rustfs` 不会重新拉取。
  **不要执行 `docker compose pull rustfs`**，否则会再次走 Docker Hub。

### T2 工具函数（已完成 ✅）

文件：[markdown.util.ts](../src/document/parser/utils/markdown.util.ts)（读一遍，后面 parser 全靠它）

| 函数 | 作用 | 关键规则 |
| --- | --- | --- |
| `cleanMarkdown(text)` | 统一换行、压缩空行、去首尾空白 | `\r\n` → `\n`；4 个以上连续换行压成 3 个 |
| `escapeTableCell(value)` | 表格单元格转义 | `|` → `\|`；换行压成空格 |
| `toMarkdownTable(rows)` | 二维数组 → Markdown 表格 | 首行表头；列数按所有行最大值对齐；缺的补空串 |
| `getExtension(filename)` | 小写扩展名（不含点） | 无扩展名返回 `''` |
| `decodeUploadFilename(filename)` | 修复中文文件名乱码 | multipart 文件名常被按 latin1 解码，需要 latin1 → utf8 还原 |
| `titleFromFilename(filename)` | 去扩展名作为标题 | 空文件名返回「未命名文档」 |

自己写一个小例子确认：

```bash
node -e "import('./dist/document/parser/utils/markdown.util.js').then(m => { console.log(m.toMarkdownTable([['a','b'],['c|d','e']])); console.log(m.decodeUploadFilename('ç³è®º.pdf')); })"
```

（先 `pnpm build`。）

### T3 RustfsService（你来写，本版第一个 Service）

文件：`src/storage/rustfs.service.ts`、`src/storage/storage.module.ts`

#### T3-1 先写模块

`StorageModule` 用 `@Global()` 装饰，并在 `AppModule` 的 `imports` 里注册一次。
这样 `DocumentModule` 里的 `FileParserService` / `DocumentService` 不用再 import 就能注入
`RustfsService`。

```ts
@Global()
@Module({
  providers: [RustfsService],
  exports: [RustfsService],
})
export class StorageModule {}
```

**为什么 Global**：存储是横切基础设施（就像 ConfigModule）。每个用到它的模块都 import 一次
也可以，但模块一多就容易漏。

#### T3-2 OnModuleInit：读配置 + 建 S3Client

实现 `OnModuleInit`。构造函数注入 `ConfigService`，把配置读到私有字段：

- `enabled`：`RUSTFS_ENABLED !== 'false'`。
- `bucket`：`RUSTFS_BUCKET`，默认 `knowledge-hub`。
- `publicBaseUrl`：优先 `RUSTFS_PUBLIC_URL`，否则用 `RUSTFS_ENDPOINT`；记得去掉末尾 `/`。
- `publicRead`：`RUSTFS_PUBLIC_READ !== 'false'`，本地默认开启匿名读。
- `client`：`new S3Client({ endpoint, region, credentials, forcePathStyle: true })`。

**必须 `forcePathStyle: true`**。RustFS 的 bucket 在 path 里：
`http://localhost:9000/knowledge-hub/documents/...`。不加这个参数，SDK 会拼成
`http://knowledge-hub.localhost:9000/...`，直接 DNS 解析失败。

`RUSTFS_ENABLED=false` 时打一条 warn 并直接返回，不建 client。
提供 `isEnabled(): boolean`，后面解析服务据此决定是否上传图片。

启动时异步调用一次 `ensureBucket()`（`void ... .catch(...)`，失败只 warn 不阻塞启动，
首次上传时会再试一次）。

#### T3-3 ensureBucket：幂等地创建 bucket + 公开读策略

S3 没有「bucket 不存在就创建」的原子命令，只能：

1. `HeadBucketCommand` 探测 → 成功就跳过创建。
2. 失败 → `CreateBucketCommand` 创建。
3. 创建报错时，如果错误信息里是 `BucketAlreadyOwnedByYou` / `BucketAlreadyExists` /
   `already exists`，当成成功（并发初始化时会发生）；其他错误继续抛。
4. 如果 `publicRead` 为 true，调用 `PutBucketPolicyCommand` 设置匿名读策略。

策略内容（只允许读对象，不允许列举/写）：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PublicReadGetObject",
      "Effect": "Allow",
      "Principal": "*",
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::knowledge-hub/*"]
    }
  ]
}
```

**实测**：RustFS 1.0.5 默认拒绝匿名 GET（403）。不设这条策略，`fileUrl` 在浏览器里
打不开，PDF 里嵌的 `![](url)` 也显示不出来。`PutBucketPolicy` 是覆盖式写入，
每次启动都调一次没关系。

**安全提醒**：公开读桶是本地开发的便利，不是生产方案。生产环境应
`RUSTFS_PUBLIC_READ=false`，下载走预签名 URL（v7 接权限体系时再做）。策略失败只打
warn、不阻塞启动，验收时用 `curl -I fileUrl` 暴露问题。

#### T3-4 uploadBytes：上传并拼 URL

签名建议：

```ts
export interface UploadBytesOptions {
  fileName: string;
  contentType: string;
  /** 对象 key 前缀，默认 documents */
  prefix?: string;
}

async uploadBytes(
  bytes: Buffer | Uint8Array,
  options: UploadBytesOptions,
): Promise<string>
```

流程：

1. `isEnabled()` 为 false → 抛 `ServiceUnavailableException`（HTTP 503），
   不要静默假装成功。
2. `await ensureBucket()`。
3. 生成 key：
   - 前缀去掉首尾 `/`，默认 `documents`。
   - 扩展名：`extname(fileName)`；没有就按 contentType 猜（pdf/png/jpg/webp）。
   - 文件名主体做安全清洗：只保留字母、数字、下划线、中文、点、短横线，截断 64 字符。
   - 加 `randomUUID()`，避免同名覆盖。
   - 日期目录：`YYYY/MM/DD`（按服务器本地时间即可）。
   - 最终形如：`documents/2026/11/14/需求文档-a1b2...-.docx`。
4. `PutObjectCommand` 传 `Bucket / Key / Body / ContentType / ContentLength`。
5. 返回 `${publicBaseUrl}/${bucket}/${key}`。

**为什么 key 里要带 UUID**：对象存储没有「重名覆盖」的业务语义；同名文件必须各自独立，
否则两个用户传同名文件会互相覆盖。

**为什么返回 URL 而不是 key**：v2 先让调用方直接拿到可访问地址。等 v7 有权限体系后，
再改成返回 key + 预签名 URL，避免公开读。

#### T3-5 自测（写完 T3 再进 T4）

先 `pnpm build`，然后建一个临时 `t3-check.mjs`（跑完删掉，不进 git）：

```js
import { NestFactory } from '@nestjs/core';
import { AppModule } from './dist/app.module.js';
import { RustfsService } from './dist/storage/rustfs.service.js';

const app = await NestFactory.createApplicationContext(AppModule, {
  logger: ['error', 'warn', 'log'],
});
const rustfs = app.get(RustfsService);
console.log('enabled =', rustfs.isEnabled());

const url = await rustfs.uploadBytes(Buffer.from('hello rustfs'), {
  fileName: 't3 自测.txt',
  contentType: 'text/plain',
  prefix: 'checks',
});
console.log('url =', url);

const res = await fetch(url);
console.log('GET', res.status, await res.text());

await app.close();
```

```bash
node t3-check.mjs
```

期望：控制台打印 bucket 已创建/已存在、策略已设置、上传成功、`GET 200 hello rustfs`。
如果 `GET` 返回 403：说明 `PutBucketPolicy` 没执行或策略的 `Resource` 写错了
（bucket 名拼错也会 403），先查这里，不要去改 URL。

### T4 FileParserService + 5 个 parser（你来写，本版核心）

#### T4-1 FileParserService：分发层

文件：`src/document/parser/file-parser.service.ts`

```ts
const SUPPORTED_EXTENSIONS = new Set(['pdf', 'docx', 'xlsx', 'pptx', 'txt', 'md']);

export interface ParseInput {
  originalname: string;
  buffer: Buffer;
  size?: number;
}
```

对外方法：

- `isSupported(ext): boolean` —— 大小写不敏感。
- `supportedList(): string` —— 逗号拼接，用于错误提示。
- `parse(file: ParseInput): Promise<string>` —— 统一入口。

`parse` 的执行顺序（照抄这个顺序，别调换）：

1. `getExtension(originalname)`。
2. 不支持 → `BadRequestException`，错误信息里带上支持列表。
3. `buffer` 为空 → `BadRequestException('文件内容为空')`。
4. 按扩展名 switch：
   - `txt` / `md` → `parsePlainText(buffer)`
   - `docx` → `parseDocx(buffer)`
   - `pptx` → `parsePptx(buffer)`
   - `xlsx` → `parseXlsxWithFallback(buffer)`
   - `pdf` → `parsePdf(buffer, { uploadImage: ... })`
5. 记录耗时和字符数（`Logger.log`）。
6. **结果 `trim()` 为空** → `BadRequestException('解析结果为空...')`。
7. 返回 Markdown。

PDF 的 `uploadImage` 只在 `rustfs.isEnabled()` 时传：

```ts
uploadImage: this.rustfs.isEnabled()
  ? (bytes, fileName, contentType) =>
      this.rustfs.uploadBytes(bytes, { fileName, contentType, prefix: 'pdf-images' })
  : undefined
```

**为什么要传回调而不是在 parser 里注入 RustfsService**：parser 保持纯函数/可单测，
存储实现由上层决定。以后换 OSS 只改这一处。

XLSX 兜底：

```ts
try {
  return await parseXlsx(buffer);
} catch (err) {
  this.logger.warn(`exceljs 解析失败，降级 officeparser: ${...}`);
  const { parseOffice } = await import('officeparser');
  const ast = await parseOffice(buffer, { fileType: 'xlsx' });
  const { value } = await ast.to('md');
  return value ?? '';
}
```

注意是 **动态 import**：officeparser 比较重，只有兜底路径才加载。

#### T4-2 plain-text parser（最简单，先写它）

文件：`src/document/parser/parsers/plain-text.parser.ts`

```ts
export function parsePlainText(buffer: Buffer): string {
  return buffer.toString('utf8');
}
```

可选：去掉 UTF-8 BOM（`replace(/^\uFEFF/, '')`），Windows 记事本存的文件常带 BOM。

#### T4-3 docx parser：mammoth + turndown

文件：`src/document/parser/parsers/docx.parser.ts`

两步转换：

1. `mammoth.convertToHtml({ buffer }, { styleMap })` —— docx → HTML。
2. `TurndownService` + GFM 插件 —— HTML → Markdown。

`styleMap` 要把 **中英文两套 Word 内置样式** 都映射上：

```ts
styleMap: [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Heading 1'] => h1:fresh",
  // ... Heading 2/3/4
  "p[style-name='标题 1'] => h1:fresh",
  "p[style-name='标题 2'] => h2:fresh",
  // ... 标题 3/4
]
```

不映射中文样式，中文版 Word 的标题会全部退化成普通段落，下游分块就丢层级。

Turndown 配置：

```ts
const turndown = new TurndownService({
  headingStyle: 'atx',     // # 标题
  codeBlockStyle: 'fenced',// ``` 代码块
  bulletListMarker: '-',
});
```

**ESM 坑**：`turndown-plugin-gfm` 是 CJS。`"type": "module"` 下用
`createRequire(import.meta.url)` 加载：

```ts
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gfm } = require('turndown-plugin-gfm') as {
  gfm: (service: TurndownService) => void;
};
turndown.use(gfm);
```

（`@types/multer` 之外，`@types/turndown` 也要装；`turndown-plugin-gfm` 没有官方类型，
用上面的断言即可。）

最后 `cleanMarkdown(turndown.turndown(html))`。

#### T4-4 xlsx parser：exceljs

文件：`src/document/parser/parsers/xlsx.parser.ts`

流程：

1. `new ExcelJS.Workbook()`；`await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer)`。
2. `workbook.eachSheet(sheet => ...)`：
   - 先 push `## ${sheet.name}`。
   - 逐行读取；每个 sheet 维护自己的 `maxCols`。
   - `sheet.eachRow({ includeEmpty: false }, row => ...)`。
3. 每个 sheet 结束：所有行右侧补空串到 `maxCols`，再 `toMarkdownTable`。
4. 最外层 `cleanMarkdown(parts.join('\n'))`。

**exceljs 的三个坑：**

- `row.values` 的下标 **从 1 开始**（不是 0），第 0 位永远是 `undefined`。
- `row.actualCellCount` 只统计非空单元格，稀疏行（中间空列）会少算；
  用 `Math.max(row.actualCellCount, values.length - 1)` 取真实末列。
- 单元格 `value` 不是字符串，可能是：

| 类型 | 取法 |
| --- | --- |
| 公式对象 `{ formula, result }` | 优先取 `result` |
| 超链接 `{ text, hyperlink }` | 取 `text` |
| 富文本 `{ richText: [{ text }] }` | 拼接各段 `text` |
| `Date` | `toISOString()` |
| number / boolean | `String(value)` |

写一个 `cellToString(value)` 统一处理，别在循环里写一长串 `if`。

#### T4-5 pptx parser：jszip + 正则提取（带兜底）

文件：`src/document/parser/parsers/pptx.parser.ts`

pptx 就是一个 zip，幻灯片在 `ppt/slides/slideN.xml`。

1. `JSZip.loadAsync(buffer)`。
2. 过滤 `^ppt/slides/slide\d+\.xml$`，**按数字排序**（`slide2 < slide10`；
   直接字符串排序会得到 1, 10, 11, 2...）。
3. 每页输出 `## 幻灯片 N`。
4. 先抽表格（`<a:tbl>` → `<a:tr>` → `<a:tc>`），用 `toMarkdownTable` 输出。
5. **从 XML 里删掉 `<a:tbl ...>...</a:tbl>` 区块**，否则单元格文字会在正文里重复出现。
6. 标题：按 `<p:sp ...>` 切分 shape，找 `<p:ph type="ctrTitle">` / `type="title"`，
   段落拼成 `### 标题`。
7. 正文：提取所有 `<a:p>` 段落；每个段落内：
   - `<a:t>text</a:t>` 拼接文本；
   - `<a:br/>` 转成换行；
   - XML 实体反转义（`&lt; &gt; &amp; &quot; &apos;`）。
8. 正文里跳过已经作为标题出现过的文本，避免重复。
9. 解压/提取抛错 → 降级 officeparser：

```ts
const ast = await parseOffice(buffer, { fileType: 'pptx' });
const { value } = await ast.to('md');
```

**说明**：用正则解析 OOXML 是「够用」而不是「完备」——复杂版式、SmartArt、备注页
会有遗漏。v2 接受这个精度，兜底路径保证至少能出文本。

#### T4-6 pdf parser：pdf-parse v2 + 图片抽取

文件：`src/document/parser/parsers/pdf.parser.ts`

**先强调 API**：装的是 `pdf-parse@2.x`，用法是 class：

```ts
import { PDFParse } from 'pdf-parse';

const parser = new PDFParse({ data: buffer });
const textResult = await parser.getText(); // { text, pages: [{ num, text }] }
const imageResult = await parser.getImage({ imageThreshold: 50, imageBuffer: true, imageDataUrl: false });
const tableResult = await parser.getTable();
await parser.destroy(); // 必须释放，内部有 wasm/pdfjs 资源
```

网上大量教程是 `const pdf = require('pdf-parse'); pdf(buffer)` —— 那是 v1，
类型和返回值都对不上，别照抄。

建议实现顺序：

1. `try { ... } finally { await parser.destroy(); }`，保证异常也释放资源。
2. **文本**：按 `pages` 逐页取；没有 pages 时退回 `text`。
3. **图片（可选）**：只有调用方传了 `uploadImage` 才做：
   - `getImage({ imageThreshold: 50, imageBuffer: true, imageDataUrl: false })`。
   - 过滤宽或高小于阈值的图（装饰图标/噪点）。
   - 用文件头魔法字节判断 MIME：JPEG `FF D8 FF`、PNG `89 50 4E 47`、WebP `RIFF`。
   - 每张单独 `uploadImage(bytes, fileName, contentType)`；
     单张失败只 warn 并跳过，不影响整份文档。
   - 按页记录 URL。
4. **拼装**：每页先文本，再该页图片 `![](url)`，页与页之间空行。
5. **表格（尽力而为）**：
   - `getTable()` 返回结构不稳定，先写一个 `normalizeTable(raw)` 归一成 `string[][]`。
   - 只有正文里还没有 `| ---` 表头分隔行时，才追加到文末「检测到的表格」章节，
     避免和正文重复。
   - 表格提取失败不抛错。
6. 图片批量提取失败也只 warn，降级纯文本。

**扫描版 PDF 的文本是空的**，最终会命中 FileParserService 的「解析结果为空」→ 400。
这是预期行为；OCR 在 v20 用 MinerU。

#### T4-7 parser 自测

先不经过 HTTP，直接跑 parser：

```bash
pnpm build
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parsePlainText } from './dist/document/parser/parsers/plain-text.parser.js';
console.log(parsePlainText(readFileSync('README.md')).slice(0, 200));
"
```

docx/xlsx/pptx/pdf 需要真实文件。准备 4 个样例放到 `test/fixtures/`（不要提交大文件，
或只提交很小的样例）：

- 一个带标题/列表/表格的 `.docx`
- 一个多 sheet、含公式或日期的 `.xlsx`
- 一个多页、含表格的 `.pptx`
- 一个文本可复制的 `.pdf`（扫描件不算）

每写完一个 parser 就先单独跑它，别等 5 个一起写。

### T5 上传接口（你来写）

#### T5-1 UploadParseDto

文件：`src/document/dto/upload-parse.dto.ts`

multipart 表单字段全是字符串，所以：

- `categoryId / teamId / authorId / tags / remark / createBy`：
  `@IsOptional() @IsString()`。
- `isPublic` 要手动转换：

```ts
@IsOptional()
@Transform(({ value }) => {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  return value;
})
@IsBoolean()
isPublic?: boolean;
```

`@Transform` 必须写在 `@IsBoolean` 前面（装饰器执行顺序：转换 → 校验）。

**不要**在这个 DTO 里接收 `title` / `content` / `status`：

- `title` 从文件名推导；
- `content` 来自解析结果；
- `status` 强制 `Draft`。

全局 `ValidationPipe` 开了 `forbidNonWhitelisted`，客户端多传一个字段就会 400——
这是有意的，防止绕过。

#### T5-2 DocumentService.add 方法 `uploadAndCreateDocument`

文件：`src/document/document.service.ts`

签名：

```ts
async uploadAndCreateDocument(
  file: Express.Multer.File,
  meta: UploadParseDto = {},
)
```

构造函数新增两个依赖：

```ts
private readonly fileParserService: FileParserService,
private readonly rustfs: RustfsService,
```

执行顺序：

1. `file?.buffer?.length` 为空 → 400（Controller 已挡一次，Service 再挡一次）。
2. `decodeUploadFilename(file.originalname)` 修复中文文件名。
3. `getExtension(...)`；`fileParserService.isSupported(ext)` 不支持 → 400，带支持列表。
   **先校验扩展名再解析**，别浪费 CPU。
4. 打日志：文件名、大小、扩展名。
5. `await fileParserService.parse({ originalname, buffer, size })`。
   - parser 抛的 `BadRequestException` 原样向上抛；
   - 其他异常包成 `BadRequestException('文件解析失败: ...')`，并 `logger.error`。
6. 原文件上传（`rustfs.isEnabled()` 时）：
   ```ts
   fileUrl = await this.rustfs.uploadBytes(file.buffer, {
     fileName: originalFilename,
     contentType: file.mimetype || 'application/octet-stream',
     prefix: 'documents',
   });
   ```
   失败 → `BadRequestException('原文件上传失败: ...')`。
   未启用 → warn 并跳过，`fileUrl = null`。
7. `title = titleFromFilename(originalFilename)`。
8. 调 v1 的 `this.create({...})`：
   - `title`、`content: parsedContent`
   - `categoryId / teamId / authorId / tags / remark / createBy / isPublic` 从 meta 透传
   - `status: DocumentStatus.Draft`
9. 返回：

```ts
{
  documentId: created.id,
  title,
  fileUrl,
  fileSize: file.size,
  fileExtension: extension,
  contentLength: parsedContent.length,
  contentPreview: parsedContent.slice(0, 200),
  status: DocumentStatus.Draft,
}
```

**顺序为什么是 解析 → 上传原文件 → 写库**：

- 先解析，不合格的文件根本不浪费对象存储。
- 写库放最后，`create` 内部已经处理了 Mongo/Postgres 的双写补偿。
- 已知限制：如果 `create` 失败，RustFS 里会留下一个孤儿对象。v2 接受这个残留，
  后续版本用清理任务/事件补救；不要在 v2 里为一个边缘场景写分布式事务。

#### T5-3 Controller 加路由

文件：`src/document/document.controller.ts`

```ts
@Post('upload/parse')
@UseInterceptors(
  FileInterceptor('file', { limits: { fileSize: 50 * 1024 * 1024 } }),
)
uploadAndParse(
  @UploadedFile() file: Express.Multer.File,
  @Body() meta: UploadParseDto,
) {
  if (!file) {
    throw new BadRequestException('请上传文件（form-data 字段名: file）');
  }
  return this.documentService.uploadAndCreateDocument(file, meta);
}
```

要点：

- `FileInterceptor` 来自 `@nestjs/platform-express`。
- 表单字段名固定 `file`；名字不对 → `file` 为 `undefined` → 400。
- 默认 multer 存内存（没配 `dest`），所以 `file.buffer` 可用。
- `50MB` 超限时 multer 抛 `LIMIT_FILE_SIZE`，Nest 转成 **413**。
- 路由路径是 `POST /documents/upload/parse`；静态路径写在 `@Get(':id')` 前面只是可读性，
  不影响匹配（HTTP 方法不同）。

**TS 类型坑**：项目 `tsconfig.json` 的 `types` 白名单只有 `vitest/globals` 和 `node`，
`Express.Multer.File` 这个全局命名空间来自 `@types/multer`，不会被自动加载。
在 `tsconfig.json` 的 `types` 里加上 `"multer"`：

```json
"types": ["vitest/globals", "node", "multer"]
```

否则编译报 `Namespace 'Express' has no exported member 'Multer'` 之类的错。

#### T5-4 接线

1. `document.module.ts`：`providers: [DocumentService, FileParserService]`，
   `exports: [DocumentService, FileParserService]`。
2. `app.module.ts`：`imports` 里加 `StorageModule`（放在 `ConfigModule` 之后即可）。
3. `DocumentService` 构造函数注入 `FileParserService` 和 `RustfsService`。

完成后 `pnpm build`，再 `pnpm start:dev`。

### T6 验收（逐条跑）

#### 6.1 正常上传（Bash / Git Bash）

```bash
BASE=http://localhost:3000

# txt
curl -s -X POST "$BASE/documents/upload/parse" \
  -F "file=@test/fixtures/sample.md" \
  -F "categoryId=1001" \
  -F "isPublic=true"

# docx
curl -s -X POST "$BASE/documents/upload/parse" \
  -F "file=@test/fixtures/sample.docx" \
  -F "tags=制度,流程"

# xlsx / pptx / pdf 同理，换文件名
```

期望（每次）：

```json
{
  "documentId": "3799...（字符串）",
  "title": "sample",
  "fileUrl": "http://localhost:9000/knowledge-hub/documents/2026/11/14/sample-....md",
  "fileSize": 123,
  "fileExtension": "md",
  "contentLength": 456,
  "contentPreview": "...",
  "status": 0
}
```

逐项确认：

1. `documentId` 是字符串，不是 number。
2. `title` 是去掉扩展名的文件名。
3. `fileExtension` 小写。
4. `status` 恒为 0（草稿），即使客户端传 `status=1` 也应该 400（字段不在 DTO 白名单）。
5. `contentPreview` 不超过 200 字符。

然后查库/查接口：

```bash
curl -s "$BASE/documents/<documentId>" | head -c 500
```

- `content` 必须是 Markdown（docx 应有 `#` / `-` / 表格；xlsx 应有 `## Sheet` + 表格；
  pptx 应有 `## 幻灯片 N`；pdf 有正文文本）。
- `wordCount` 由 v1 的 `countWords` 自动重算，不应为 0（扫描件除外）。

RustFS：

- 浏览器打开 `http://localhost:9001`，bucket `knowledge-hub` 下能看到
  `documents/...`；PDF 还应有 `pdf-images/...`。
- `curl -I "<fileUrl>"` 期望 200；403 则见 T3-5 的说明。

#### 6.2 错误场景（全部应失败）

| 场景 | 操作 | 期望 |
| --- | --- | --- |
| 不支持格式 | 上传 `.zip` | 400，提示支持列表 |
| 没带文件 | 只传 `-F "categoryId=1"` | 400，提示字段名 `file` |
| 空文件 | `-F "file=@empty.txt"`（0 字节） | 400 |
| 超大文件 | 上传 > 50MB | 413 |
| 多传字段 | 加 `-F "status=1"` | 400（`forbidNonWhitelisted`） |
| 中文文件名 | `-F "file=@需求文档.docx"` | `title` 不乱码 |

#### 6.3 PowerShell 5.1（Windows 自带）

PS 5.1 的 `curl` 是 `Invoke-WebRequest` 的别名，**没有 `-F`**；
`Invoke-RestMethod -Form` 也是 PowerShell 7 才有的。所以显式调用 Git 自带的 `curl.exe`：

```powershell
$BASE = "http://localhost:3000"
curl.exe -s -X POST "$BASE/documents/upload/parse" `
  -F "file=@D:\path\to\sample.docx" `
  -F "isPublic=true"
```

中文路径加引号即可；如果终端显示乱码，先确认 `chcp 65001`。

#### 6.4 不回归

```bash
pnpm build
pnpm lint
pnpm test
```

再跑一遍 v1 的五个接口（创建 / 列表 / 详情 / 更新 / 删除），确认没有回归。
重点看：`pnpm test` 里原有的单测仍通过。

## 4. 常见坑（前端视角）

1. **pdf-parse 版本 API 不同**：v2 是 class + `getText/getImage/getTable/destroy`；
   网上 v1 教程的 `pdf(buffer)` 不能照抄。
2. **ESM 后缀**：所有相对 import 必须带 `.js`（`./dto/upload-parse.dto.js`），
   这是 `"type": "module"` + `nodenext` 的硬性要求。
3. **turndown-plugin-gfm 是 CJS**：必须 `createRequire`，别直接 `import { gfm }`。
4. **docx 中文样式**：`标题 1/2/3` 不映射，中文 Word 标题全变普通段落。
5. **exceljs `row.values` 从 1 开始**，不是 0；稀疏行用 `values.length - 1` 兜底列数。
6. **pptx slide 排序按数字**，不是字符串；删表格区块再抽正文，避免重复。
7. **PDF 图片阈值**：装饰图（几十像素）不传，否则一份文档能传几百张小图。
8. **PDF 单张图片失败要跳过**，不能因为一张图让整份文档解析失败。
9. **multer 内存模式**：50MB 上限 × 并发数是内存压力；v2 先这样，v3 异步化时再改流式。
10. **中文文件名乱码**：multipart 文件名可能按 latin1 解码，必须 `decodeUploadFilename`。
11. **multipart 的 boolean 是字符串**：`"true"` / `"1"` 要 `@Transform` 转成真布尔。
12. **`forbidNonWhitelisted`**：上传表单里多一个未声明字段就 400，调试时先看 DTO。
13. **`Express.Multer.File` 类型**：`tsconfig.json` 的 `types` 白名单要加 `"multer"`。
14. **RustFS 必须 `forcePathStyle: true`**，否则 SDK 走 virtual-host 风格 DNS 失败。
15. **bucket 创建要幂等**：并发启动会撞 `BucketAlreadyExists`，要吞掉这一类错误。
16. **URL 拼接**：`RUSTFS_PUBLIC_URL` 末尾的 `/` 要 trim 掉，否则出现 `//bucket`。
17. **同步解析会阻塞请求**：大文件解析期间这个请求占满 CPU；v3 用 MQ 异步化。
18. **不要提交 `volumes/`、样例大文件、上传测试产物**；`.gitignore` 已处理 volumes。
19. **RustFS 默认拒绝匿名读**：必须设置 bucket policy，否则返回的任何 `fileUrl` 都是 403。
    这是 v2 验收里最容易漏的一条。
20. **Windows 终端的 curl 会按 GBK 发送表单字段**：文件名有 `decodeUploadFilename`
    的 GBK 兜底，但普通字段（`tags` / `remark`）被 busboy 按 UTF-8 解码后已经变成
    `�`，服务端无法还原。浏览器 / Node `FormData` 联调时正常；用 curl 验收中文元数据时，
    建议把字段值写进 UTF-8 文件再 `-F "tags=<tags.txt"`，或只测 ASCII 字段。

## 5. 对照参考实现的时机

老规矩：**先自己写完并按验收跑过，再看参考实现**。卡住超过 20 分钟可以看思路。

参考实现和学习实现在同一个 git 仓库的两个 worktree，直接用 commit 看：

```bash
# 参考实现 v2 的完整 diff
git -C ../knowledge-hub-backend show 4e46100 --stat
git -C ../knowledge-hub-backend show 4e46100:src/storage/rustfs.service.ts
git -C ../knowledge-hub-backend show 4e46100:src/document/parser/file-parser.service.ts
git -C ../knowledge-hub-backend show 4e46100:src/document/parser/parsers/pdf.parser.ts
git -C ../knowledge-hub-backend show 4e46100:src/document/document.service.ts
```

注意参考实现是 **NestJS 11 + CommonJS**：

- 它的相对 import 没有 `.js` 后缀，我们的 ESM 项目必须加；
- 它用 `uuid`，我们用 `node:crypto` 的 `randomUUID` 等价；
- 它的部分写法（比如 `turndown-plugin-gfm` 的 require）在 ESM 下要按 T4-3 调整。

## 6. 完成标准

- [ ] 6 种格式都能上传并生成草稿，Mongo `content` 是合理 Markdown。
- [ ] 原文件在 RustFS 可访问（PDF 图片也在）。
- [ ] 6 类错误场景返回预期状态码与信息。
- [ ] 中文文件名不乱码。
- [ ] `pnpm build` / `pnpm lint` / `pnpm test` 全绿。
- [ ] v1 五个接口无回归。
- [ ] 临时自测脚本已删除，`git status` 只有预期改动。

完成后告诉我，我来 review diff、跑验收、抽查 PG / Mongo / RustFS 数据。
