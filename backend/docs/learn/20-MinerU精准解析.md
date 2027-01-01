# 第 20 章 · MinerU 精准解析

> 对应分支：**v20**（commit `b4dc6b2`，上一章 `66bce3f`）
> 预计学时：2 小时
> 前置：[第 19 章 · RAG 评测与 Langfuse 可观测](19-RAG评测与Langfuse可观测.md)
> 学完你能：说清本地解析库和云端文档理解 API 的差别；照着 MinerU 的异步协议完成"申请上传 URL → PUT 文件 → 轮询任务 → 下载 zip"；把 zip 里的 `full.md` 和 `images/` 变成一篇图片链接已指向 RustFS 的 Markdown 草稿；知道第 20 章起哪些格式必须有 `MINERU_API_TOKEN`、哪些格式仍然可以离线本地解析。

---

## 1. 本章地图

### 1.1 第 02 章留下的那个"正常限制"

第 02 章我们用一组本地库做文件解析：

- `pdf-parse` 抽 PDF 文本和图片；
- `mammoth` + `turndown` 把 DOCX 转 Markdown；
- 自研 ZIP/XML + `officeparser` 解析 PPTX；
- `exceljs` + `officeparser` 解析 XLSX；
- `parsePlainText` 原样读 TXT / MD。

当时第 02 章第 7 节明确写了一句：

> PDF 是扫描件（纯图片）：pdf-parse 抽不出文字，会报"解析结果为空"——这属于正常限制（OCR 才能解决，不在课程范围）。

第 20 章就是回来补这一刀的。v19 结束时，系统能解析的格式只有：

```text
pdf / docx / xlsx / pptx / txt / md
```

v20 把"需要理解版面、OCR、公式、表格"的格式交给 **MinerU 精准解析**，只把纯文本留给本地：

| 能力 | v19（本地库） | v20（MinerU） |
|---|---|---|
| PDF | `pdf-parse` 抽文本 | MinerU 云端文档理解 |
| 图片（png/jpg/jpeg/jp2/webp/gif/bmp） | 不支持 | MinerU（`is_ocr: true`） |
| Office（doc/docx/ppt/pptx/xls/xlsx） | 只支持 docx/pptx/xlsx | MinerU（新增旧版 doc/ppt/xls） |
| TXT / MD | 本地 `parsePlainText` | **仍然本地** `parsePlainText` |
| 上传大小上限 | 50MB（Multer） | 200MB（Multer + parser 双重校验） |
| 扫描件 / 公式 / 表格 | 抽不到或丢结构 | 交给 MinerU 的版面分析与 OCR |
| 解析结果 | Markdown 字符串 | Markdown 字符串（图片链接已重写到 RustFS） |

解析结果的去向**没有变**：`FileParserService.parse()` 仍然返回一个 Markdown 字符串，`DocumentService` 把它写进 Mongo 的 `document_content.content`，创建一篇草稿；之后发布、审核、分块、Embedding、写 `kh_chunk` / `kh_document` / Neo4j，全部沿用第 03 章之后的流水线。所以本章不是"新开一条链路"，而是**把解析这一步换了一个更强的实现**。

### 1.2 改动清单

本章共改动 **13 个文件，+409 / −96 行**（`git diff 66bce3f b4dc6b2 --stat`）。只列本章相关文件：

```text
.env.example                                   # 改：+11 行 MinerU 配置（全部以 # 注释）
curl.md                                        # 改：支持格式与 MinerU 说明
src/
├── ai/
│   ├── ai-chat.service.ts                     # 改：去掉 800 字上下文截断
│   ├── ai-stream.service.ts                   # 改：去掉 800 字上下文截断
│   └── chat-query-rewrite.service.ts          # 改：去掉 180 字摘要截断；提示词"摘录"→"正文"
└── document/
    ├── document.controller.ts                 # 改：Multer 文件上限 50MB → 200MB
    ├── document.module.ts                     # 改：providers 注册 MineruParser
    ├── document.service.ts                    # 改：注释补一句 + 日志移到 return 前（行为不变）
    └── parser/
        ├── mineru.parser.ts                   # 【新】345 行，四步协议 + zip 回填（本章核心）
        ├── file-parser.service.ts             # 改：MINERU_EXTENSIONS / LOCAL_TEXT_EXTENSIONS 分流
        └── parsers/                           # 旧解析器文件仍在仓库，但已不被 FileParserService 引用
test-files/
├── example.pdf                                # 【新】13 页英文论文（含 8 张图）
├── scanned-1page.pdf                          # 【新】1 页扫描件（无文本层，纯图片）
└── 员工手册.pdf                               # 【新】24 页员工手册
```

> 📌 **本章没有新增 HTTP 接口、没有新增数据库表、没有新增 npm 依赖**。`jszip` 在第 02 章解析 PPTX 时就已在 `package.json` 里；`fetch`、`AbortSignal.timeout` 是 Node 运行时自带的。新增的只有一个**外部依赖**：MinerU 云端 API 和它的 Token。

### 1.3 格式分流表

`FileParserService` 用两个 Set 决定一份文件走哪条路：

| 扩展名 | 分流 | 代码里的判断 | 说明 |
|---|---|---|---|
| `pdf` | MinerU | `MINERU_EXTENSIONS.has('pdf')` | 包括扫描版 PDF；由 MinerU 做版面理解 / OCR |
| `png` `jpg` `jpeg` `jp2` `webp` `gif` `bmp` | MinerU | `MINERU_EXTENSIONS.has(ext)` | 请求里 `is_ocr: true` |
| `doc` `docx` `ppt` `pptx` `xls` `xlsx` | MinerU | `MINERU_EXTENSIONS.has(ext)` | 旧版 Office 格式也由 MinerU 统一处理 |
| `txt` `md` | 本地 | 不在 MinerU 集合 → `parsePlainText(buffer)` | UTF-8 原样读，不走网络、不耗 Token |

支持列表在错误提示里的输出顺序就是 Set 的展开顺序：

```text
pdf, png, jpg, jpeg, jp2, webp, gif, bmp, doc, docx, ppt, pptx, xls, xlsx, txt, md
```

> ⚠️ **第 20 章起的硬边界**：PDF / 图片 / Office 上传**必须有 `MINERU_API_TOKEN`**。没有 Token 时，这几类格式会在 `MineruParser.token()` 处直接抛 400；`txt` / `md` 仍然本地可用。代码**没有**实现"MinerU 失败自动回退旧本地解析器"。

### 1.4 本章涉及的接口

| 方法 | 路径 | 调用方 | 说明 |
|---|---|---|---|
| `POST` | `/documents/upload/parse` | 前端 / curl | 课程原有接口，未变；内部按扩展名分流 |
| `POST` | `${MINERU_API_BASE}/api/v4/file-urls/batch` | 后端 → MinerU | 申请批量上传 URL；本章每次只放 1 个文件 |
| `PUT` | MinerU 返回的 `file_urls[0]` | 后端 → MinerU 签名链接 | 上传文件字节，**不带 `Content-Type`** |
| `GET` | `${MINERU_API_BASE}/api/v4/extract-results/batch/{batch_id}` | 后端 → MinerU | 轮询解析状态，直到 `done` / `failed` / 超时 |
| `GET` | MinerU 返回的 `full_zip_url` | 后端 → MinerU | 下载结果 zip（`full.md` + `images/`） |

`MINERU_API_BASE` 默认 `https://mineru.net`。Token 的创建地址写在 `.env.example` 的注释里：`https://mineru.net/apiManage/token`。

### 1.5 读前须知：计划与代码的三处差异

核对计划（Task 24）与 `git diff 66bce3f b4dc6b2`，有三处以**代码事实**为准：

1. **`full.md` 不会上传到 RustFS。** `markdownFromZip()` 只把 zip 里的**图片**上传 RustFS（前缀 `document-images`）；`full.md` 读出后作为正文写入 MongoDB（`document_content.content`）。RustFS 里只有**原文件**（前缀 `documents`）和**被引用图片**；要核对 `full.md` 内容，用 `GET /documents/:id` 看 `content` 或查 Mongo。
2. **测试文件名是 `员工手册.pdf`，不是 `2025年员工手册.pdf`。** `git diff --name-status` 显示新增的是 `test-files/员工手册.pdf`（463,641 字节，24 页）；本章命令按实际文件名写。
3. **计划的关键文件清单没提 `src/ai/` 三个文件，但它们在 diff 里。** v20 顺带去掉了 AI 上下文的 800 字截断、查询改写摘要的 180 字截断，并改了一处提示词措辞；原因是 MinerU 输出的块更"厚"，继续截断会切掉表格、公式、图片链接（3.7 与 4.6 节）。

---

## 2. 概念课

### 2.1 本地库解析 vs 云端文档理解 API

先把"解析"这件事拆成两层：

1. **文本抽取**：从文件格式里把字符读出来。PDF 有文本层、DOCX 是 XML、XLSX 是表格 XML——这些本地库都能做，而且做得快、免费、离线。
2. **文档理解**：知道这页是几栏排版、哪块是标题、哪块是表格、哪个是公式、扫描图片里的字是什么、阅读顺序是什么。这一层需要模型，本地规则库很难覆盖。

v19 的本地库只做了第 1 层。v20 的 MinerU 做的是第 1 + 第 2 层，并且把结果统一成 **Markdown + 图片**。

```mermaid
flowchart LR
  subgraph LOCAL["本地库解析（v19）"]
    direction TB
    F1["PDF / DOCX / PPTX / XLSX<br/>字节流"] --> P1["pdf-parse / mammoth /<br/>officeparser / exceljs"]
    P1 --> T1["能抽出的文本 / 简单表格"]
    P1 -.->|扫描件没有文本层| E1["空字符串 → 400 解析结果为空"]
  end

  subgraph CLOUD["MinerU 云端文档理解（v20）"]
    direction TB
    F2["PDF / 图片 / Office<br/>上传到 MinerU"] --> P2["版面分析 + OCR +<br/>公式 / 表格识别"]
    P2 --> T2["full.md + images/"]
    T2 --> T3["图片转存 RustFS<br/>重写 Markdown 图片链接"]
  end

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef err fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class F1,F2 input
  class P1,P2 proc
  class T1,T2 store
  class E1 err
  class T3 out
```

> 🎓 **知识点 · 本地库解析与云端文档理解 API 的边界**
>
> **本地库**（`pdf-parse`、`mammoth`、`exceljs`）读的是文件格式本身：PDF 里的文本指令、DOCX 里的 XML。它们快、免费、确定性强，但**看不懂版面**，也**不会 OCR**。
>
> **云端文档理解 API**（MinerU）收到文件后，用模型做版面分析、OCR、公式识别、表格识别，再输出一份结构化的 Markdown。代价是需要 Token、需要网络、需要等异步任务，结果也会随模型版本变化。
>
> **前端类比**：自己写 `DOMParser` + 正则解析富文本，和调用一个云端文档解析 SDK，是两件事。前者可控但能力有限；后者能力强但引入外部依赖。课程的选择是**按格式分流**：纯文本自己能读，继续本地；需要"看懂版面"的，交给云端。
>
> 所以不要把这章理解成"本地库没用"——`txt` / `md` 仍然走本地 `parsePlainText`，因为对纯文本调云端既慢又费 Token，而且没有任何收益。

为什么扫描件、公式、表格本地库做不好？

- **扫描件**：PDF 不是"图片格式"，而是"绘制指令"。扫描版 PDF 里只有一张大图，没有文本层；`pdf-parse` 的 `getText()` 自然拿到空字符串，于是第 02 章会报"解析结果为空"。这不是库的 bug，是输入里根本没有可抽的字符。要拿到文字，必须先做 OCR（图像 → 文字），这需要视觉模型。
- **公式**：公式在 PDF 里往往是特殊字体、上下标、分式线、根号线的组合，抽出来是零散字符或乱码；要还原成 LaTeX / 可读文本，需要识别结构。
- **表格**：PDF 里表格是线条 + 绝对坐标的文字，没有"单元格"概念；简单表格还能靠 `pdf-parse` 的表格提取碰运气，复杂合并单元格、跨页表格就会散架。MinerU 会按版面把表格还原成 Markdown 表格。
- **图片**：本地库只能把图片抠出来；MinerU 的 zip 里会给出 `images/` 并在 `full.md` 中按阅读顺序插入引用，图片和正文的相对位置更接近原文。

### 2.2 异步任务的"申请上传 → PUT → 轮询 → 取产物"协议

这里有一个容易误解的点：**MinerU 侧是异步任务，但本课程的上传接口对前端仍然是同步的**。

- 对前端：`POST /documents/upload/parse` 发出后，请求会一直等到解析完成才返回（`document.service.ts` 的注释明确写了"请求在解析完成前不返回"）；
- 对 MinerU：后端内部不是"一个请求把文件发过去就拿到结果"，而是先申请上传链接、再 PUT、再轮询、最后下载 zip。

MinerU 的批量上传协议分四步：

| 步骤 | 谁发起 | 请求 | 关键返回 |
|---|---|---|---|
| 1. 申请上传 URL | 后端 → MinerU | `POST /api/v4/file-urls/batch`，`Authorization: Bearer <token>`，JSON body | `batch_id`、`file_urls[]` |
| 2. 上传文件 | 后端 → 签名 URL | `PUT file_urls[0]`，body 是文件字节，**不设置 `Content-Type`** | HTTP 2xx；服务端自动开始解析 |
| 3. 轮询任务 | 后端 → MinerU | `GET /api/v4/extract-results/batch/{batch_id}`，同样带 Bearer Token | `extract_result[0].state`、`full_zip_url`、`err_msg`、`extract_progress` |
| 4. 取产物 | 后端 → `full_zip_url` | `GET full_zip_url` | zip 字节流（`full.md` + `images/`） |

```mermaid
flowchart LR
  A["1. 申请上传 URL<br/>POST /api/v4/file-urls/batch"] --> B["2. PUT 文件到签名 URL<br/>不带 Content-Type"]
  B --> C["3. 轮询 batch 结果<br/>GET /api/v4/extract-results/batch/{batch_id}"]
  C -->|state=done| D["4. 下载 full_zip_url<br/>得到 zip"]
  C -->|state=failed| E["400 MinerU 解析失败<br/>err_msg"]
  C -->|超过超时上限| F["400 MinerU 解析超时"]
  D --> G["解压 full.md + images/<br/>图片转存 RustFS + 重写链接"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef err fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class A input
  class B,C proc
  class D store
  class E,F err
  class G out
```

> 🎓 **知识点 · 为什么是"签名 URL + 异步轮询"，而不是一个 POST 传文件**
>
> 这是对象存储 / 大文件处理里非常常见的一套协议，前端同学大概率见过：
>
> 1. **申请上传 URL**：业务后端拿着密钥向云服务换一个**临时签名 URL**（或上传凭证），同时创建任务；
> 2. **PUT 文件**：浏览器或服务端把文件直接 PUT 到签名 URL，不经过业务后端的转发，避免大文件把业务服务器带宽和内存打满；
> 3. **轮询任务**：解析/转码是耗时任务，云服务不会让 HTTP 连接一直挂着；客户端用任务 ID 轮询状态；
> 4. **取产物**：状态变成 `done` 后，拿结果 URL 下载 zip。
>
> 前端类比：大文件直传 OSS / COS 时也是"先拿签名 URL → PUT → 轮询转码任务 → 拿结果"。`data_id` 就像前端给这次上传生成的 `requestId`，用来在云服务侧关联和排查，不是业务主键。
>
> 两个细节：
> - **为什么用 batch 接口却只传一个文件？** 接口本身按"批量"设计，`files` 是数组；本章一次上传一个文件，所以 `files: [ {...} ]`，返回的 `file_urls[0]` 和轮询结果 `extract_result[0]` 都是第一个。以后要做批量解析，协议不用换。
> - **为什么 PUT 不设 `Content-Type`？** 代码注释写得很直白："官方要求上传时不要带 Content-Type，否则签名链接可能拒绝"。签名 URL 的签名可能包含请求头，擅自加 `Content-Type` 会导致签名不匹配。用 `fetch` 传 `Uint8Array` 时，默认不会自动加 JSON 头，正好符合要求。

### 2.3 轮询：间隔、上限、状态机

解析不是瞬间完成的。24 页的员工手册可能需要几十秒；代码用轮询等待：

```text
deadline = Date.now() + MINERU_POLL_TIMEOUT_MS
while (Date.now() < deadline):
    GET /api/v4/extract-results/batch/{batch_id}
    state = extract_result[0].state ?? 'waiting'
    只在 state 变化时打日志（带页数进度）
    if state == 'done':   返回 full_zip_url（没有就 400）
    if state == 'failed': 抛 400，带 err_msg
    sleep(MINERU_POLL_INTERVAL_MS)
超时：抛 400 "MinerU 解析超时（xxx s），请稍后重试"
```

默认值来自 `.env`（代码里也有兜底）：

| 变量 | 代码默认值 | 作用 |
|---|---|---|
| `MINERU_POLL_INTERVAL_MS` | `3000` | 每次轮询之间等多久 |
| `MINERU_POLL_TIMEOUT_MS` | `600000`（600 秒） | 整个解析任务最多等多久 |

> 🎓 **知识点 · 轮询不是"死循环"：间隔、上限、状态机、可重试错误**
>
> 前端轮询订单状态时，至少要有四样东西，MinerU 这里也一样：
>
> 1. **间隔**：`sleep(interval)`，不能紧循环把对方接口打爆；
> 2. **总上限**：`deadline`，到点必须退出并报错，不能让用户请求无限挂着；
> 3. **状态机**：`done` 返回结果、`failed` 带原因失败、其他状态继续等；只有状态变化时才打日志，避免每 3 秒刷一行；
> 4. **可重试错误**：轮询时的网络抖动（`fetch` 抛出的 `TypeError` / 超时）记一条 `warn` 后继续下一轮；但接口明确返回的业务失败（`requestJson` 抛出的 `BadRequestException`，比如 HTTP 401/500、`code != 0`）会立刻中断。
>
> 前端类比：`setInterval` 轮询任务状态，必须配 `clearInterval` 和最大次数；否则页面关了定时器还在跑，或者任务失败后一直转圈。
>
> 注意一个实现细节：`requestJson()` 对**所有** HTTP 非 2xx、`code !== 0`、`data == null` 都抛 `BadRequestException`；而 `submitAndWait()` 的 `catch` 里写的是 `if (err instanceof BadRequestException) throw err;`。所以"轮询失败，稍后重试"这条 `warn` 实际只覆盖 **`fetch` 层的网络异常/超时**，不覆盖 MinerU 返回的 401/403/5xx。读代码时不要被日志文案误导。

### 2.4 zip 产物回填：`full.md` + `images/` 如何变成可检索的正文

MinerU 下载下来的 zip 里，典型包含：

- `full.md`（解析后的 Markdown 正文）
- `images/abc123.jpg`、`images/def456.png`（正文引用的图片）

`full.md` 里引用图片用的是**相对路径**，例如：

```markdown
![图 1](images/abc123.jpg)

| 项目 | 说明 |
| --- | --- |
| ... | ... |
```

如果直接把这段 Markdown 存进数据库，`images/abc123.jpg` 在浏览器里是打不开的：它既不在前端目录里，也不在 RustFS 里。所以 `markdownFromZip()` 做了三件事：

1. 从 zip 里找出 `full.md`，读出字符串；
2. 找出**被 Markdown 引用**的 `images/` 图片，逐张上传到 RustFS（前缀 `document-images`）；
3. 把 Markdown 里的 `images/xxx` / `./images/xxx` 全部替换成 RustFS 的公开 URL，再做 `cleanMarkdown()` 规范化换行。

```mermaid
flowchart TD
  Z["MinerU 结果 zip"] --> MD["full.md<br/>（任意层级，正则匹配）"]
  Z --> IMG["images/ 下的图片<br/>（只认直接子文件）"]
  Z --> JUNK["__MACOSX/、.DS_Store<br/>（忽略）"]
  MD --> READ["mdEntry.async('string')"]
  IMG --> FILTER["过滤：isZipImage +<br/>Markdown 确实引用了它"]
  FILTER --> HAS{"imageEntries.length === 0？"}
  HAS -- 是 --> CLEAN["cleanMarkdown(markdown)<br/>不需要 RustFS"]
  HAS -- 否 --> RFS{"rustfs.isEnabled()？"}
  RFS -- 否 --> ERR["400 解析结果包含图片，<br/>但 RustFS 未启用"]
  RFS -- 是 --> UP["rustfs.uploadBytes<br/>prefix=document-images<br/>按扩展名设 Content-Type"]
  UP --> MAP["urlByPath: rel → RustFS URL"]
  MAP --> REWRITE["rewriteImageUrls<br/>./rel 与 rel 都替换<br/>长串优先"]
  REWRITE --> CLEAN2["cleanMarkdown(rewritten)"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef err fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class Z input
  class MD,IMG,READ,FILTER,UP,MAP proc
  class JUNK warn
  class HAS,RFS,CLEAN,REWRITE third
  class ERR err
  class CLEAN2 out
```

> 🎓 **知识点 · 对象存储回填：为什么必须重写 Markdown 里的相对路径**
>
> 富文本编辑器里粘贴一张本地图片，`<img src="C:/Users/me/1.png">` 在别人的浏览器里一定裂图；正确做法是先把图片上传到 CDN / 对象存储，再把 `src` 换成公开 URL。MinerU 的 zip 是同样的道理：`images/abc.jpg` 只在 zip 内部有意义，离开 zip 就是坏链接。
>
> 这里的"CDN"就是 RustFS。上传后得到：
>
> ```text
> http://localhost:9000/knowledge-hub/document-images/2026/12/24/abc-<uuid>.jpg
> ```
>
> 然后 `rewriteImageUrls()` 把 Markdown 里的相对路径替换成这个 URL。这样存进 Mongo 的正文、切出来的 `kh_chunk`、发给模型的上下文里，图片都是**可访问的绝对地址**，而不是一段只能在 zip 里成立的相对路径。
>
> 两个取舍：
> - **只上传被引用的图片**：zip 里可能有多余图片（或 `__MACOSX/` 元数据），代码只上传 `markdown.includes(rel)` 或 `markdown.includes('./' + rel)` 的条目，避免无意义对象。
> - **没有图片就不需要 RustFS**：如果 `imageEntries.length === 0`，直接 `cleanMarkdown(markdown)` 返回；只有"有图片且 RustFS 未启用"时才报错 `解析结果包含图片，但 RustFS 未启用，无法替换图片地址`。

### 2.5 外部依赖不可用时的降级边界

第 02 章的设计是"解析全在本地，没有网络依赖"；第 20 章引入了 MinerU，就必须把边界说清楚。按代码事实：

| 场景 | 实际行为 | 用户看到 |
|---|---|---|
| 未配置 `MINERU_API_TOKEN`，上传 PDF / 图片 / Office | `MineruParser.token()` 直接抛 `BadRequestException`，不会发任何网络请求 | 400，`未配置 MINERU_API_TOKEN，无法解析文件` |
| 未配置 `MINERU_API_TOKEN`，上传 `txt` / `md` | 不进入 `MineruParser`，本地 `parsePlainText` 正常解析 | 200，正常创建草稿 |
| Token 过期 / 无效 / 无权限 | MinerU 返回非 2xx 或 `code != 0`，`requestJson()` 抛 400 | `MinerU 接口失败（401）: ...`（状态码与 msg 以 MinerU 实际返回为准） |
| 申请 URL / PUT / 下载阶段的网络异常或超时 | `fetch` 异常冒泡；`DocumentService` 包装成 400 | `文件解析失败: ...`（轮询阶段网络异常会重试，直到超时报 `MinerU 解析超时`） |
| 轮询超过 `MINERU_POLL_TIMEOUT_MS` | 循环退出，抛 400 | `MinerU 解析超时（600s），请稍后重试` |
| MinerU 返回 `state=failed` | 抛 400，带 `err_msg` | `MinerU 解析失败: ...` |
| RustFS 未启用（`RUSTFS_ENABLED=false`），结果无图片 | 解析成功；原文件上传被跳过 | 200，`fileUrl: null` |
| RustFS 未启用，结果有被引用图片 | `markdownFromZip()` 抛 400 | `解析结果包含图片，但 RustFS 未启用，无法替换图片地址` |
| 旧本地解析器（pdf/docx/pptx/xlsx） | 文件仍在仓库，但 `FileParserService` 不再 import，**不会自动回退** | 不参与 v20 运行时 |

> 🎓 **知识点 · 降级边界：外部依赖不是"锦上添花"**
>
> 引入一个外部服务时，要明确回答三个问题：**它挂了哪些功能不可用？哪些功能还能用？有没有自动回退？**
>
> 本章的答案是：
>
> 1. **不可用**：PDF、图片、Office 的**上传解析**（不是搜索、不是问答，已发布文档的索引和对话不受影响）；
> 2. **仍可用**：`txt` / `md` 本地解析；已经解析并入库的文档照常检索、问答、看图；
> 3. **没有自动回退**：代码没有写"MinerU 失败就调用旧 `parsePdf` / `parseDocx`"。这是有意的取舍——旧库对扫描件本来就会失败，对公式/表格质量也差；悄悄回退会让用户以为"解析成功了"，其实拿到的是降级文本。需要回退的话，应该由产品明确提示（见课后练习 3）。
>
> 前端类比：地图 / 支付 SDK 不可用时，是隐藏入口、禁用按钮，还是静默降级？没有标准答案，但必须**明确写出来**，而不是让用户在 500 里猜。
>
> 另外注意：**本章不调用火山方舟模型**。MinerU 是独立的第三方解析服务，不是方舟；`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL_NAME` 保持原样即可。发布后的 Embedding 仍然沿用第 03 章的方舟配置。

---

## 3. 设计讲解

### 3.1 模块依赖：解析器只多了一个"外包商"

v20 没有新增模块，也没有改 Controller 路由。变化集中在 `DocumentModule` 内部：

```mermaid
flowchart TD
  C["DocumentController<br/>POST /documents/upload/parse"] --> S["DocumentService<br/>uploadAndCreateDocument"]
  S --> FP["FileParserService<br/>parse()"]
  S --> R["RustfsService<br/>原文件 documents/"]
  FP --> MP["MineruParser<br/>parse()"]
  FP --> PT["parsePlainText<br/>txt / md"]
  MP --> CFG["ConfigService<br/>MINERU_*"]
  MP --> R
  MP --> ZIP["JSZip<br/>解 full.md + images/"]
  MP --> MU["MinerU 云端 API<br/>四步协议"]
  S --> P["DocumentPipelinePublisher<br/>发布后投递"]
  P --> MQ["RabbitMQ"]
  MQ --> O["PipelineOrchestrator"]
  O --> ES[("Elasticsearch<br/>kh_chunk / kh_document")]
  O --> NEO[("Neo4j")]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef err fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class C input
  class S,FP,MP,PT,P,O proc
  class R,ES,NEO store
  class MQ,ZIP warn
  class CFG third
  class MU out
```

几个事实：

1. **`MineruParser` 只注册在 `DocumentModule.providers` 里**，没有被其他模块直接使用。`FileParserService` 的构造函数从 `RustfsService` 换成了 `MineruParser`，由它负责"云端解析 + 图片回填"。
2. **`MineruParser` 仍能注入 `ConfigService` 和 `RustfsService`**：`ConfigModule.forRoot({ isGlobal: true })` 和 `StorageModule` 都是全局的，不需要在 `DocumentModule` 里重复 import。
3. **原文件上传仍然由 `DocumentService` 负责**，前缀是 `documents`；MinerU 只负责解析，并把 zip 里的图片上传到 `document-images`。两条上传路径不要混淆。
4. **`DocumentService` 的顺序是"先解析、再传原文件、最后建草稿"**。解析失败时不会上传原文件，也不会在 PG / Mongo 里留下半截文档。
5. **流水线完全没变**：`FileParserService.parse()` 返回的 Markdown 字符串照旧进入 `create()` → Mongo 正文；发布后的分块、Embedding、ES、Neo4j 都是第 03 章之后的老逻辑。

### 3.2 解析分发流程

```mermaid
flowchart TD
  A["POST /documents/upload/parse<br/>multipart file + 元数据"] --> B["DocumentController<br/>FileInterceptor limits 200MB"]
  B --> C["DocumentService.uploadAndCreateDocument"]
  C --> D["FileParserService.parse<br/>getExtension 已转小写"]
  D --> E{"isSupported(ext)？"}
  E -- 否 --> E1["400 不支持的文件格式<br/>supportedList() 列出全部扩展名"]
  E -- 是 --> F{"file.buffer 为空？"}
  F -- 是 --> F1["400 文件内容为空，无法解析"]
  F -- 否 --> G{"MINERU_EXTENSIONS.has(ext)？"}
  G -- 是 --> H["MineruParser.parse<br/>PDF / 图片 / Office"]
  G -- 否 --> I["parsePlainText<br/>txt / md 本地 UTF-8 直读"]
  H --> J["返回 Markdown 字符串"]
  I --> J
  J --> K{"result.trim() 为空？"}
  K -- 是 --> K1["400 文件解析结果为空<br/>请确认文件包含可提取的文本内容"]
  K -- 否 --> L["DocumentService<br/>原文件上传 RustFS documents/"]
  L --> M["create()<br/>写 Mongo 正文 + PG 草稿"]
  M --> N["返回 documentId / title / fileUrl /<br/>fileSize / fileExtension /<br/>contentLength / contentPreview / status=0"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef err fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class A input
  class B,C,D,H,I,J,L,M proc
  class N out
  class E,F,G,K third
  class E1,F1,K1 err
```

把顺序记住，排查错误时很有用：

- **先看扩展名，再看空文件，再分流**。所以上传 `.zip` 会在 `FileParserService` 就被拒；上传一个 0 字节的 `.pdf` 会报"文件内容为空"，不会走到 MinerU。
- **MinerU 集合的扩展名即使没配 Token 也算"支持"**。所以无 Token 上传 PDF 的错误不是"不支持格式"，而是 `MineruParser.token()` 的"未配置 MINERU_API_TOKEN"。
- **`MineruParser.parse()` 内部先校验 200MB，再取 Token**。如果既超过 200MB 又没 Token，先看到的是大小错误（不过 Multer 通常会更早拦截）。
- **空结果校验在 `FileParserService` 最后**。MinerU 正常返回但 `full.md` 是空字符串时，会报"文件解析结果为空"。

### 3.3 MinerU 四步时序

下面这张图把 `MineruParser` 的一次完整解析画出来。注意第 3 步是循环，第 4 步之后还有"解压 + 图片转存"：

```mermaid
sequenceDiagram
  autonumber
  participant C as DocumentService
  participant F as FileParserService
  participant M as MineruParser
  participant MU as MinerU API
  participant R as RustFS

  rect rgb(255, 224, 178)
    Note over C,MU: 第 1 步：申请上传 URL
    C->>F: parse({ originalname, buffer })
    F->>M: parse(file)
    M->>M: 200MB 校验 + token()
    M->>MU: POST /api/v4/file-urls/batch（Bearer token）
    MU-->>M: code=0, data: batch_id + file_urls[0]
  end

  rect rgb(187, 222, 251)
    Note over M,MU: 第 2 步：PUT 文件（不设置 Content-Type）
    M->>MU: PUT file_urls[0]（Buffer 转 Uint8Array）
    MU-->>M: HTTP 2xx，服务端开始解析
  end

  rect rgb(255, 249, 196)
    Note over M,MU: 第 3 步：轮询 batch 结果
    loop 每 MINERU_POLL_INTERVAL_MS 毫秒，直到 MINERU_POLL_TIMEOUT_MS
      M->>MU: GET /api/v4/extract-results/batch/{batch_id}
      MU-->>M: extract_result[0]: state / full_zip_url / err_msg / extract_progress
      Note over M: state=done 返回 full_zip_url；state=failed 抛 400
    end
  end

  rect rgb(200, 230, 201)
    Note over M,MU: 第 4 步：下载 zip
    M->>MU: GET full_zip_url
    MU-->>M: zip 字节流（full.md + images/）
  end

  rect rgb(225, 190, 231)
    Note over M,R: zip 产物回填
    M->>M: JSZip 读取 full.md，筛选被引用的 images/*
    M->>R: uploadBytes(图片, prefix=document-images)
    R-->>M: 图片公开 URL
    M->>M: rewriteImageUrls + cleanMarkdown
    M-->>F: Markdown 字符串
    F-->>C: Markdown 字符串
  end
```

#### 3.3.1 申请上传的请求体

代码实际发出的 JSON body（`files` 只放一个元素）：

```json
{
  "files": [
    {
      "name": "scanned-1page.pdf",
      "data_id": "b7c1...-uuid",
      "is_ocr": false
    }
  ],
  "model_version": "vlm",
  "enable_formula": true,
  "enable_table": true,
  "language": "ch"
}
```

| 字段 | 代码取值 | 来源 / 默认值 | 说明 |
|---|---|---|---|
| `files[0].name` | `path.posix.basename(originalname)`，空则 `file.<ext>` | 上传文件名 | 保留扩展名，MinerU 据此识别格式 |
| `files[0].data_id` | `randomUUID()` | 每次上传新生成 | 关联/排查用；代码不复用它做幂等 |
| `files[0].is_ocr` | `isImageExtension(extension)` | 图片扩展名 → `true`，PDF/Office → `false` | **只有图片会置 `true`**；PDF 的扫描件识别由 MinerU 的模型解析路径处理 |
| `model_version` | `MINERU_MODEL_VERSION` | 默认 `vlm` | 解析模型版本 |
| `enable_formula` | `boolConfig('MINERU_ENABLE_FORMULA', true)` | 默认 `true` | 是否启用公式识别 |
| `enable_table` | `boolConfig('MINERU_ENABLE_TABLE', true)` | 默认 `true` | 是否启用表格识别 |
| `language` | `MINERU_LANGUAGE` | 默认 `ch` | 文档语言 |

响应按统一信封解析：

```json
{
  "code": 0,
  "msg": "ok",
  "data": {
    "batch_id": "xxxx",
    "file_urls": ["https://...signed-upload-url..."]
  }
}
```

`requestJson<T>()` 只有在 **HTTP 2xx、响应体可解析为 JSON、`code === 0`、`data != null`** 时才返回 `data`；否则抛：

```text
MinerU 接口失败（HTTP 状态码）: msg 或响应文本前 180 字
```

#### 3.3.2 轮询返回的字段

```json
{
  "code": 0,
  "msg": "ok",
  "data": {
    "extract_result": [
      {
        "file_name": "scanned-1page.pdf",
        "state": "done",
        "full_zip_url": "https://...zip...",
        "err_msg": "",
        "extract_progress": {
          "extracted_pages": 1,
          "total_pages": 1
        }
      }
    ]
  }
}
```

代码只读 `extract_result[0]`：

| 字段 | 代码用途 |
|---|---|
| `state` | `done` → 取 `full_zip_url`；`failed` → 抛 `MinerU 解析失败: err_msg`；其他/缺失 → 默认 `waiting`，继续轮询 |
| `full_zip_url` | `done` 时必须有，否则抛 `MinerU 解析完成但未返回结果压缩包` |
| `err_msg` | `failed` 时的失败原因；为空则用"未知错误" |
| `extract_progress.extracted_pages` / `total_pages` | 仅用于日志展示 `x/y` 页进度；`total_pages == null` 时不显示页数 |

#### 3.3.3 每一步的超时

| 操作 | 超时 | 代码位置 |
|---|---|---|
| 申请上传 URL / 轮询单次请求 | 30 秒 | `requestJson()` 的 `AbortSignal.timeout(30_000)` |
| PUT 上传文件 | 120 秒 | `uploadFile()` 的 `AbortSignal.timeout(120_000)` |
| 下载 zip | 120 秒 | `downloadZip()` 的 `AbortSignal.timeout(120_000)` |
| 整个轮询阶段 | `MINERU_POLL_TIMEOUT_MS`，默认 600 秒 | `submitAndWait()` 的 `deadline` |

> 注意：`requestJson()` 的 30 秒是**单次** HTTP 请求超时；整个任务能等多久由 `MINERU_POLL_TIMEOUT_MS` 决定。两者不要混。

### 3.4 zip 产物回填

`markdownFromZip()` 是本章最值得逐行读的方法之一。它处理 zip 的规则如下：

| zip 里的条目 | 代码行为 |
|---|---|
| 任意层级的 `full.md`（大小写不敏感） | 用正则找到后，`async('string')` 读出 |
| `images/<文件名>`（直接子文件） | 进入候选；扩展名必须在 `IMAGE_CONTENT_TYPES` 里 |
| Markdown 中**没有引用**的图片 | 跳过，不上传 |
| `__MACOSX/`、`.DS_Store` | `isZipImage()` 显式忽略 |
| 其他目录 / 其他文件名 | 忽略 |
| 没有 `full.md` | 抛 `MinerU 结果中没有 full.md` |
| 有 `full.md` 但没有被引用图片 | `cleanMarkdown(markdown)` 直接返回，不要求 RustFS |
| 有被引用图片但 RustFS 未启用 | 抛 `解析结果包含图片，但 RustFS 未启用，无法替换图片地址` |
| 有被引用图片且 RustFS 可用 | 逐张 `uploadBytes`，得到 `rel → URL` 映射，重写链接后返回 |

图片上传到 RustFS 的 key 由 `RustfsService.uploadBytes()` 生成：

```text
document-images/YYYY/MM/DD/<原图片文件名去掉扩展名>-<uuid>.<扩展名>
```

返回的 URL 形如：

```text
{RUSTFS_PUBLIC_URL 或 RUSTFS_ENDPOINT}/{RUSTFS_BUCKET}/document-images/YYYY/MM/DD/xxx-uuid.png
```

例如本地默认配置下：

```text
http://localhost:9000/knowledge-hub/document-images/2026/12/24/abc-uuid.jpg
```

`Content-Type` 由 `IMAGE_CONTENT_TYPES[ext]` 决定；不在表里的扩展名虽然不会进入候选，但兜底仍是 `application/octet-stream`。

#### 3.4.1 为什么只上传"被引用"的图片

MinerU 的 zip 里可能包含：

- 正文真正引用的图；
- 页面截图、装饰图、未被 `full.md` 引用的中间产物；
- macOS 压缩工具留下的 `__MACOSX/` 和 `.DS_Store`。

代码先过滤出 `images/` 下扩展名合法的文件，再用：

```ts
const rel = relativeImagePath(mdEntry.name, entry.name);
return markdown.includes(rel) || markdown.includes(`./${rel}`);
```

只保留 Markdown 里确实出现过的相对路径。这样既不往 RustFS 塞垃圾对象，也避免"上传了一堆图但正文根本没用到"。

#### 3.4.2 链接重写的顺序为什么重要

`rewriteImageUrls()` 为每个 `rel` 生成两个待替换串：

```text
./images/abc.jpg
images/abc.jpg
```

然后按**字符串长度从长到短**排序，再逐个 `split/join` 替换。为什么？

- 如果先替换短的 `images/abc.jpg`，那么 `./images/abc.jpg` 会变成 `./http://...`，前面多一个 `./`；
- 先替换长的 `./images/abc.jpg`，再替换短的 `images/abc.jpg`，两种情况都能得到干净的 URL；
- 长串优先也能避免一个路径是另一个路径前缀时被提前截断（例如 `images/a.png` 与 `images/a.png.webp` 这种命名）。

替换用的是 `split(from).join(url)`，不是正则，所以：

- 会替换**所有**出现位置（正文、HTML `<img src="images/...">` 里只要包含这个子串也会被替换）；
- 不需要转义正则特殊字符（文件名里可能有 `(`、`[`、`+` 等）；
- 替换的是普通字符串，如果某个文件名恰好是另一个 URL 的子串，理论上可能误伤——课程场景下图片路径带 `images/` 前缀，冲突概率极低。

#### 3.4.3 `full.md` 去哪了

再强调一次代码事实：**`full.md` 不会上传 RustFS**。它被读出后先经过 `rewriteImageUrls()` 再 `cleanMarkdown()`，作为字符串返回给 `FileParserService`，最终由 `DocumentService.create()` 写入 MongoDB 的 `document_content.content`，同时 PG 的 `kh_document` 保存元数据。要查看解析后的完整 Markdown：

```bash
curl -s "$BASE/documents/${DOC_ID}" \
  -H "Authorization: Bearer $TOKEN" | jq -r '.content'
```

### 3.5 失败行为矩阵（代码级）

| 触发条件 | 抛出位置 | 异常消息（逐字） |
|---|---|---|
| 文件 > 200MB | `MineruParser.parse()` | `文件超过 MinerU 限制（200MB）` |
| 未配置 `MINERU_API_TOKEN` | `MineruParser.token()` | `未配置 MINERU_API_TOKEN，无法解析文件` |
| 申请上传响应缺少 `batch_id` / `file_urls[0]` | `submitAndWait()` | `MinerU 未返回上传链接` |
| PUT 返回非 2xx | `uploadFile()` | `MinerU 文件上传失败（状态码）响应前 180 字` |
| 接口 HTTP 非 2xx / `code != 0` / `data == null` | `requestJson()` | `MinerU 接口失败（状态码）: 原因` |
| `state=done` 但没有 `full_zip_url` | `submitAndWait()` | `MinerU 解析完成但未返回结果压缩包` |
| `state=failed` | `submitAndWait()` | `MinerU 解析失败: err_msg 或 未知错误` |
| 轮询超过总超时 | `submitAndWait()` | `MinerU 解析超时（600s），请稍后重试`（秒数随配置） |
| 下载 zip 返回非 2xx | `downloadZip()` | `下载 MinerU 解析结果失败（状态码）` |
| 下载到的 zip 为空 | `downloadZip()` | `MinerU 解析结果压缩包为空` |
| zip 里没有 `full.md` | `markdownFromZip()` | `MinerU 结果中没有 full.md` |
| 有被引用图片但 RustFS 未启用 | `markdownFromZip()` | `解析结果包含图片，但 RustFS 未启用，无法替换图片地址` |
| 文件格式不支持 | `FileParserService.parse()` | `不支持的文件格式: ext，支持的格式: pdf, png, ...` |
| 上传空文件 | `FileParserService.parse()` | `文件内容为空，无法解析` |
| 解析结果为空 | `FileParserService.parse()` | `文件解析结果为空，请确认文件包含可提取的文本内容` |
| zip 损坏 / JSZip 解析失败等非 `BadRequestException` | `DocumentService.uploadAndCreateDocument()` | `文件解析失败: 原始错误消息` |

> 表中写出的业务校验与接口失败基本都是 `BadRequestException`，`DocumentService` 会原样抛出，HTTP 返回 400；但 `fetch` 网络异常、JSZip 解析异常等**非** `BadRequestException` 会被 `DocumentService` 包一层 `文件解析失败: ...`。排查时先看 message 里有没有这层前缀。

### 3.6 200MB 上限与内存 buffer 的取舍

v20 把两处限制都改了：

1. `document.controller.ts` 的 `FileInterceptor('file', { limits: { fileSize: 200 * 1024 * 1024 } })`：从 50MB 提到 200MB；
2. `mineru.parser.ts` 的 `MAX_FILE_BYTES = 200 * 1024 * 1024`，在 `parse()` 开头再校验一次。

为什么要有两道？Multer 的 `limits` 是 HTTP 层的"入口拦截"，防止超大请求进入业务；`MineruParser.parse()` 的校验是"能力层兜底"，以后如果从队列、脚本或单测直接调用 parser，也能保证不会把超过 MinerU 限制的文件发出去。

代价是**内存**。第 02 章起 `FileInterceptor` 没有配置磁盘存储，Multer 默认把文件读进内存，`file.buffer` 就是整个文件字节。200MB 单文件意味着一次上传可能占用 200MB 内存、并发几个大文件就可能 OOM、解析期间（可能几十秒）这份 buffer 一直持有。课程为了聚焦"解析协议"选择了同步内存方案；生产环境更稳妥的做法是：流式直传对象存储 / 临时磁盘、解析任务进队列、接口返回任务 ID 后由前端轮询。这也是本章 7.5 要展开的坑。

另外，上传接口是**同步等待**的：`uploadAndCreateDocument()` 在解析完成前不返回。默认轮询超时 600 秒，但实际部署中反向代理 / 网关可能 60 秒就断开连接。本地学习不受影响，上线前要把网关超时和异步任务设计一起考虑。

### 3.7 顺带改动：AI 上下文不再截断 800 字

v20 的 diff 里还有三个 AI 文件的小改动，和 MinerU 是配套关系：

| 文件 | 改动 | 原因 |
|---|---|---|
| `src/ai/ai-chat.service.ts` | `buildContext()` 去掉 `content.length > 800 ? slice(0, 800) + '...' : content`，直接用完整 `src.content` | MinerU 输出的块更"厚"，800 字会切掉表格、公式、图片链接的后半段 |
| `src/ai/ai-stream.service.ts` | `packRetrieveResult()` 同样去掉 800 字截断 | 流式对话与普通对话的上下文保持一致 |
| `src/ai/chat-query-rewrite.service.ts` | `summarizeHits()` 去掉 `replace(/\s+/g, ' ').trim().slice(0, 180)`，直接用 `hit.content.trim()`；`GRADE_PROMPT` 里"摘录"改为"正文" | 180 字摘要不足以判断切题，尤其是表格/条款类内容 |

为什么说和 MinerU 有关？第 03 章的分块参数默认 `RAG_CHUNK_SIZE=512`（token），按 `CHARS_PER_TOKEN=2` 约等于 1024 字符。也就是说，**一个块本来就只有 1000 字左右**，再截到 800 字，几乎每个块的尾部都会被切掉。以前本地解析的内容大多是纯文本，切掉一点影响不大；MinerU 解析出来的表格、公式、图片引用往往就在块的尾部，截断的损失就明显了。

代价是上下文 token 变多。因为块大小和 `topK` 本身有上限（默认 `topK=5`），增量是可控的；如果你把 `RAG_CHUNK_SIZE` 调得很大，要自己评估模型上下文窗口。

### 3.8 旧解析器与依赖：还在仓库，但不在运行路径上

`src/document/parser/parsers/` 下的 `pdf.parser.ts`、`docx.parser.ts`、`pptx.parser.ts`、`xlsx.parser.ts` 在 v20 **没有被删除**，`package.json` 里的 `pdf-parse`、`mammoth`、`officeparser`、`exceljs` 也还在；但 `file-parser.service.ts` 已不再 import 它们，只有 `plain-text.parser.ts` 还在用。运行时上传 PDF / Office 不会走旧解析器；读代码时看到它们不要困惑，它们是 v19 的历史实现。想做"MinerU 失败回退本地"的实验可以直接复用（见课后练习 3）。

---

## 4. 动手实现

> 说明：本章的 🟢 核心代码块是**教程注释版**——方法名、字段名、默认值、控制流与 `git show b4dc6b2:<path>` 逐字一致，行内中文注释是为了讲清"为什么"而额外加的。你对照源码时会发现原注释更少，这是正常的。

### 4.1 依赖与环境变量

**不需要安装新包。** `jszip` 在第 02 章解析 PPTX 时就已经是依赖；`fetch` / `AbortSignal.timeout` 是 Node 自带。v20 的 `package.json` 没有任何 diff。

`.env` 追加（与 `.env.example` 逐字一致，注意 `.env.example` 里整段是注释掉的，你要自己取消注释并填 Token）：

```bash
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

| 变量 | 代码读取方式 | 默认值 | 说明 |
|---|---|---|---|
| `MINERU_API_TOKEN` | `config.get('MINERU_API_TOKEN')?.trim()` | 无（空则 400） | 必填；前后空白会被 trim |
| `MINERU_API_BASE` | `config.get('MINERU_API_BASE')`，缺省 `https://mineru.net` | `https://mineru.net` | 末尾 `/` 会被去掉 |
| `MINERU_MODEL_VERSION` | `config.get('MINERU_MODEL_VERSION', 'vlm')` | `vlm` | 透传给 MinerU |
| `MINERU_LANGUAGE` | `config.get('MINERU_LANGUAGE', 'ch')` | `ch` | 透传给 MinerU |
| `MINERU_ENABLE_FORMULA` | `boolConfig(..., true)` | `true` | 只有字符串 `false`（大小写不敏感）会关闭 |
| `MINERU_ENABLE_TABLE` | `boolConfig(..., true)` | `true` | 同上 |
| `MINERU_POLL_INTERVAL_MS` | `numberConfig(..., 3000)` | `3000` | 必须是有限正数，否则回退默认值 |
| `MINERU_POLL_TIMEOUT_MS` | `numberConfig(..., 600000)` | `600000` | 必须是有限正数，否则回退默认值 |

> ⚠️ 三个容易踩的默认值：
>
> 1. `.env.example` 里整段 `MINERU_*` 都是注释，**照抄到 `.env` 不会生效**；至少取消 `MINERU_API_TOKEN=` 的注释并填上 Token。其他变量不填也会用代码默认值。
> 2. `boolConfig` 只把 `'false'` 当关闭；写 `MINERU_ENABLE_TABLE=0` 仍然是 **开启**。要关闭请写 `false`。
> 3. `numberConfig` 对 `0`、负数、`NaN` 都回退默认值；不要指望 `MINERU_POLL_TIMEOUT_MS=0` 能"立即超时"。
> 4. 改完 `.env` 要**重启** `pnpm start:dev`；`ConfigService` 在启动时读取环境变量。

### 4.2 数据形状与常量

先看 `mineru.parser.ts` 顶部的导入、常量与接口。这些类型只是"描述 MinerU 的响应形状"，不是数据库实体。

**🟢 `src/document/parser/mineru.parser.ts`（第 1~51 行）**

```ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import JSZip from 'jszip';
import path from 'path';
import { randomUUID } from 'crypto';
import { RustfsService } from '../../storage/rustfs.service';
import { cleanMarkdown, getExtension } from './utils/markdown.util';

// 调用方只传文件名和字节；size 不从 Multer 取，用 buffer.length 自己量
export interface MineruParseInput {
  originalname: string;
  buffer: Buffer;
}

/** MinerU 精准解析单文件上限（文档：200MB） */
const MAX_FILE_BYTES = 200 * 1024 * 1024;

// 一张表干两件事：
// 1) isImageExtension() 判断扩展名是不是图片（决定 is_ocr）
// 2) markdownFromZip() 给 RustFS 上传设置正确的 Content-Type
const IMAGE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jp2: 'image/jp2',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

// MinerU 的 JSON 响应统一套一层 { code, msg, data }。
// 注意：HTTP 200 不代表成功，必须再看 code === 0 且 data 非空。
interface MineruEnvelope<T> {
  code?: number;
  msg?: string;
  data?: T;
}

// POST /api/v4/file-urls/batch 返回的 data。
// 接口按批量设计，但本章 files 只放 1 个，所以只读 file_urls[0]。
interface BatchCreated {
  batch_id?: string;
  file_urls?: string[];
}

// 轮询结果里的单个文件项；本章只读 extract_result[0]。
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
```

为什么 `originalname` 和 `buffer` 是必填，而 `size` 不在输入里？因为 200MB 校验用的是 `file.buffer.length`，不依赖 Multer 的 `file.size`；这样即使调用方不是 HTTP 上传，也能正确校验。

### 4.3 `FileParserService`：两条路径的分流

这是本章改写的分发器。它比 v19 的 `switch` 短了很多：现在只有"MinerU"和"本地纯文本"两条路。

**🟢 `src/document/parser/file-parser.service.ts`（全文，100 行）**

```ts
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { MineruParser } from './mineru.parser';
import { parsePlainText } from './parsers/plain-text.parser';
import { getExtension } from './utils/markdown.util';

/**
 * MinerU 精准解析支持的扩展名。
 * 见 https://mineru.net/apiManage/docs ：PDF、图片、Doc/Docx、Ppt/PPTx、Xls/Xlsx。
 */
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

/** txt / md 本地直读，不走 MinerU */
const LOCAL_TEXT_EXTENSIONS = new Set(['txt', 'md']);

// 对外支持列表 = 两条路径的并集。
// Set 的展开顺序就是 supportedList() 的输出顺序，也是错误提示里的顺序。
const SUPPORTED_EXTENSIONS = new Set([
  ...MINERU_EXTENSIONS,
  ...LOCAL_TEXT_EXTENSIONS,
]);

export interface ParseInput {
  originalname: string;
  buffer: Buffer;
  size?: number;
}

/**
 * 文件 → Markdown 解析服务。
 *
 * PDF / 图片 / Office 走 MinerU，结果 zip 里的图片上传 RustFS 并回写 Markdown。
 * txt / md 按 UTF-8 原样读出。
 */
@Injectable()
export class FileParserService {
  private readonly logger = new Logger(FileParserService.name);

  // v19 这里注入的是 RustfsService；v20 只注入 MineruParser。
  // 原文件上传仍由 DocumentService 自己用 RustfsService 完成，不经过这里。
  constructor(private readonly mineru: MineruParser) {}

  /** 是否为已支持的扩展名（大小写不敏感） */
  isSupported(extension: string): boolean {
    return SUPPORTED_EXTENSIONS.has(extension?.toLowerCase());
  }

  /** 逗号分隔的支持格式列表，用于错误提示 */
  supportedList(): string {
    return [...SUPPORTED_EXTENSIONS].join(', ');
  }

  /**
   * 将上传文件解析为 Markdown 字符串。
   *
   * - pdf / 图片 / doc(x) / ppt(x) / xls(x)：MinerU 精准解析
   * - txt / md：本地读取
   */
  async parse(file: ParseInput): Promise<string> {
    // getExtension 内部已转小写；后面直接用 extension 做 Set 判断即可
    const extension = getExtension(file.originalname);

    // 先挡不支持的格式：错误信息里把完整支持列表带上，方便前端提示
    if (!this.isSupported(extension)) {
      throw new BadRequestException(
        `不支持的文件格式: ${extension || '(无扩展名)'}，支持的格式: ${this.supportedList()}`,
      );
    }

    // 0 字节文件在本地/MinerU 都没有意义，提前拒绝，避免发起无谓的网络请求
    if (!file.buffer?.length) {
      throw new BadRequestException('文件内容为空，无法解析');
    }

    const start = Date.now();
    // 两条路径的二分：
    // - 命中 MINERU_EXTENSIONS → 云端 MinerU（PDF/图片/Office）
    // - 否则只可能是 LOCAL_TEXT_EXTENSIONS（前面已校验支持）→ 本地 UTF-8 直读
    // 为什么 txt/md 不送 MinerU？本地读零延迟、零 Token、结果确定，送云端没有收益。
    const result = MINERU_EXTENSIONS.has(extension)
      ? await this.mineru.parse(file)
      : parsePlainText(file.buffer);

    const elapsed = Date.now() - start;
    this.logger.log(
      `文件解析完成: name=${file.originalname}, format=${extension}, chars=${result.length}, elapsed=${elapsed}ms`,
    );

    // 空结果兜底：MinerU 正常返回但 full.md 为空、或 txt 只有空白时，给用户明确提示
    if (!result?.trim()) {
      throw new BadRequestException(
        '文件解析结果为空，请确认文件包含可提取的文本内容',
      );
    }

    return result;
  }
}
```

对照 v19 的 `switch`，这里少了 `docx` / `pdf` / `pptx` / `xlsx` 四个分支，也少了 `parseXlsxWithFallback()` 的 exceljs → officeparser 降级。不是降级没了，而是这些格式整体外包给了 MinerU；本地只保留 `parsePlainText`。

> 注意：`SUPPORTED_EXTENSIONS` 包含 `MINERU_EXTENSIONS` 的全部扩展名，**即使没有配置 Token**。所以 `isSupported('pdf')` 返回 `true`，请求会进入 `MineruParser.parse()`，最终在 `token()` 处报"未配置 MINERU_API_TOKEN"，而不是"不支持的文件格式"。

### 4.4 `MineruParser`：四步协议 + zip 回填

下面按逻辑分段贴出 `mineru.parser.ts` 的完整实现（345 行）。四段拼起来就是完整文件，注释为教程版。

#### 4.4.1 `parse()` 与 `submitAndWait()`：申请上传 → PUT → 轮询

**🟢 `src/document/parser/mineru.parser.ts`（第 53~170 行）**

```ts
/**
 * MinerU 精准解析（本地文件上传）。
 *
 * 流程对齐官方 `/api/v4/file-urls/batch`：
 * 1. 申请上传链接；
 * 2. PUT 文件（不设置 Content-Type），服务端自动开始解析；
 * 3. 轮询 batch 结果，拿到 `full_zip_url`；
 * 4. 下载 zip，读 `full.md`，把 `images/` 上传到 RustFS 并替换 Markdown 中的相对路径。
 */
@Injectable()
export class MineruParser {
  private readonly logger = new Logger(MineruParser.name);

  // ConfigService 读 MINERU_*；RustfsService 负责把 zip 里的图片转存出去
  constructor(
    private readonly config: ConfigService,
    private readonly rustfs: RustfsService,
  ) {}

  /** 对外入口：校验大小 → 提交并等待 → 下载 zip → 转 Markdown */
  async parse(file: MineruParseInput): Promise<string> {
    // 第一道是 HTTP 层的 Multer limit，这里是能力层兜底（非 HTTP 调用也能保护）
    if (file.buffer.length > MAX_FILE_BYTES) {
      throw new BadRequestException('文件超过 MinerU 限制（200MB）');
    }

    // 前三步：申请 URL → PUT → 轮询，拿到结果 zip 的下载地址
    const zipUrl = await this.submitAndWait(file);
    // 第四步：下载 zip 字节
    const zipBytes = await this.downloadZip(zipUrl);
    // 解压 full.md、上传图片、重写链接，返回最终 Markdown
    return this.markdownFromZip(zipBytes);
  }

  /** 申请上传链接 → PUT 文件 → 轮询到 done/failed/超时，返回 full_zip_url */
  private async submitAndWait(file: MineruParseInput): Promise<string> {
    // 先取 Token：没配置就在这里抛 400，不会发起任何网络请求
    const token = this.token();
    const base = this.baseUrl();
    // 只取文件名部分；如果原始文件名为空，用 file.<扩展名> 兜底
    const fileName =
      path.posix.basename(file.originalname) ||
      `file.${getExtension(file.originalname)}`;
    const extension = getExtension(fileName);
    // 每次上传生成一个新的 data_id；它只用于 MinerU 侧关联，不用于本地幂等/去重
    const dataId = randomUUID();

    // 第 1 步：申请批量上传 URL。
    // 用 requestJson 统一处理 HTTP 状态 + 业务信封 { code, msg, data }。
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
              // 只有图片扩展名才置 true；PDF/Office 不传 is_ocr=true
              is_ocr: isImageExtension(extension),
            },
          ],
          // 以下四项都透传给 MinerU，代码里有默认值
          model_version: this.config.get<string>('MINERU_MODEL_VERSION', 'vlm'),
          enable_formula: this.boolConfig('MINERU_ENABLE_FORMULA', true),
          enable_table: this.boolConfig('MINERU_ENABLE_TABLE', true),
          language: this.config.get<string>('MINERU_LANGUAGE', 'ch'),
        }),
      },
    );

    const batchId = created.batch_id;
    const uploadUrl = created.file_urls?.[0];
    // 两个字段缺一不可：没有 batchId 无法轮询，没有 uploadUrl 无法上传
    if (!batchId || !uploadUrl) {
      throw new BadRequestException('MinerU 未返回上传链接');
    }

    this.logger.log(`MinerU 已申请上传: batch=${batchId}, name=${fileName}`);
    // 第 2 步：PUT 文件到签名 URL
    await this.uploadFile(uploadUrl, file.buffer);

    // 第 3 步：轮询。
    // interval 是两次轮询的间隔；timeout 是整个轮询阶段的总预算
    const interval = this.numberConfig('MINERU_POLL_INTERVAL_MS', 3000);
    const timeout = this.numberConfig('MINERU_POLL_TIMEOUT_MS', 600_000);
    const deadline = Date.now() + timeout;
    // 记住上一次状态，只在状态变化时打日志，避免每 3 秒刷屏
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
        // 注意：requestJson 对 HTTP 非 2xx / code!=0 抛的是 BadRequestException，
        // 这类"接口明确失败"直接向上抛；只有 fetch 层的网络异常/超时才会走到下面重试。
        if (err instanceof BadRequestException) throw err;
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`MinerU 轮询失败，稍后重试: ${message}`);
      }

      // 本章只传了一个文件，所以只看第一项；缺省 state 视为 waiting
      const item = items[0];
      const state = item?.state ?? 'waiting';
      if (state !== lastState) {
        const progress = item?.extract_progress;
        // 有 total_pages 才显示页数进度，例如 " 3/24"
        const pages =
          progress?.total_pages != null
            ? ` ${progress.extracted_pages ?? 0}/${progress.total_pages}`
            : '';
        this.logger.log(
          `MinerU 解析状态: batch=${batchId}, state=${state}${pages}`,
        );
        lastState = state;
      }

      if (item?.state === 'done') {
        // done 但没给 zip 地址，属于异常响应，明确报错
        if (!item.full_zip_url) {
          throw new BadRequestException('MinerU 解析完成但未返回结果压缩包');
        }
        return item.full_zip_url;
      }
      if (item?.state === 'failed') {
        // 把 MinerU 的 err_msg 带出来，方便定位是文件问题还是服务问题
        throw new BadRequestException(
          `MinerU 解析失败: ${item.err_msg || '未知错误'}`,
        );
      }

      // 其他状态（waiting / 处理中等）：等一个间隔再查
      await sleep(interval);
    }

    // 超过总预算：给用户明确的"稍后重试"，不要把请求无限挂住
    throw new BadRequestException(
      `MinerU 解析超时（${Math.round(timeout / 1000)}s），请稍后重试`,
    );
  }
```

几个容易忽略的细节：

- **`data_id` 用 `randomUUID()`**，不是文档 ID，也不是文件哈希。每次上传都是新值，所以重复上传同一文件会被 MinerU 当成两次独立任务。
- **`is_ocr` 只对图片为 `true`**。扫描版 PDF 不会因为这个字段变成 `true`；PDF 的识别由 `model_version`（默认 `vlm`）对应的解析路径处理。不要以为"扫描 PDF 没设 is_ocr 就不会 OCR"。
- **`items[0]`**：因为 `files` 只有一个元素，轮询结果也只取第一项。如果以后做批量上传，这里要按 `file_name` 或 `data_id` 匹配。
- **轮询异常的重试边界**：`requestJson` 抛 `BadRequestException` 会立即中断；只有 `fetch` 抛出的网络错误（如连接重置、`AbortSignal.timeout` 超时）才会 `warn` 后继续下一轮。这是代码事实，和第 2.3 节讲的一致。

#### 4.4.2 `uploadFile()`、`downloadZip()`、`requestJson()`：三个 HTTP 细节

**🟢 `src/document/parser/mineru.parser.ts`（第 172~267 行）**

```ts
  /** 官方要求上传时不要带 Content-Type，否则签名链接可能拒绝 */
  private async uploadFile(uploadUrl: string, bytes: Buffer): Promise<void> {
    const response = await fetch(uploadUrl, {
      method: 'PUT',
      // Buffer 转 Uint8Array：fetch 的 BodyInit 类型更接受标准二进制视图
      body: new Uint8Array(bytes),
      // 上传大文件单独给 120s，不用 requestJson 的 30s
      signal: AbortSignal.timeout(120_000),
      // 注意：这里没有设置 headers，也没有带 Authorization。
      // uploadUrl 是 MinerU 返回的签名链接，凭签名访问；多带头可能破坏签名。
    });
    if (!response.ok) {
      // 读响应文本前 180 字作为诊断信息，避免把整页 HTML 塞进错误消息
      const detail = await response.text().catch(() => '');
      throw new BadRequestException(
        `MinerU 文件上传失败（${response.status}）${detail.slice(0, 180)}`,
      );
    }
  }

  /** 下载结果 zip；full_zip_url 同样是 MinerU 返回的可访问地址 */
  private async downloadZip(zipUrl: string): Promise<Buffer> {
    const response = await fetch(zipUrl, {
      // 下载 zip 也给 120s；大文档的结果 zip 可能不小
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) {
      throw new BadRequestException(
        `下载 MinerU 解析结果失败（${response.status}）`,
      );
    }
    // 整个 zip 读进内存（后续 JSZip 需要 Buffer）
    const bytes = Buffer.from(await response.arrayBuffer());
    // 0 字节 zip 没有意义，提前报错，避免 JSZip 给出难以理解的解析错误
    if (!bytes.length) {
      throw new BadRequestException('MinerU 解析结果压缩包为空');
    }
    this.logger.log(`MinerU 结果已下载: bytes=${bytes.length}`);
    return bytes;
  }

  /**
   * 发 JSON 请求并拆 MinerU 的统一信封。
   * 默认 30s 超时；调用方可以传自己的 signal 覆盖。
   */
  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
    });
    // 先读文本再手动 JSON.parse：响应可能不是 JSON（网关错误页、HTML），
    // 直接 response.json() 会抛更难懂的解析异常。
    const text = await response.text();
    let body: MineruEnvelope<T> | null = null;
    try {
      body = text ? (JSON.parse(text) as MineruEnvelope<T>) : null;
    } catch {
      body = null;
    }

    // 四个条件任一不满足都算失败：HTTP 非 2xx、非 JSON、code != 0、data 为空
    if (!response.ok || !body || body.code !== 0 || body.data == null) {
      const reason = body?.msg || text.slice(0, 180) || response.statusText;
      throw new BadRequestException(
        `MinerU 接口失败（${response.status}）: ${reason}`,
      );
    }
    return body.data;
  }
```

为什么 `requestJson()` 要手动 `text()` + `JSON.parse`？因为 MinerU 前面的网关/代理在 502/504 时可能返回 HTML 错误页；`response.json()` 会抛 `Unexpected token <`，而这里会把响应文本前 180 字带进错误消息，排查更快。

#### 4.4.3 `markdownFromZip()`：找 `full.md`、传图片、改链接

**🟢 `src/document/parser/mineru.parser.ts`（第 204~245 行）**

```ts
  /** 从结果 zip 中取 full.md，上传被引用的图片并重写 Markdown 链接 */
  private async markdownFromZip(zipBytes: Buffer): Promise<string> {
    // JSZip 在内存中建立 zip 目录；损坏的 zip 会在这里抛错（被 DocumentService 包装）
    const zip = await JSZip.loadAsync(zipBytes);
    // full.md 可能在根目录，也可能在某个子目录；正则允许任意层级，大小写不敏感
    const mdEntry = Object.values(zip.files).find(
      (entry) => !entry.dir && /(^|\/)full\.md$/i.test(entry.name),
    );
    if (!mdEntry) {
      throw new BadRequestException('MinerU 结果中没有 full.md');
    }

    // 读出 Markdown 字符串；图片路径的匹配要基于这份字符串
    const markdown = await mdEntry.async('string');

    // 只收集"是图片 + 被 Markdown 引用"的条目：
    // - isZipImage：排除目录、__MACOSX、.DS_Store、非 images/ 直接子文件、非法扩展名
    // - includes：排除 zip 里存在但正文没用到的图片
    const imageEntries = Object.values(zip.files).filter((entry) => {
      if (!isZipImage(entry.name, entry.dir)) return false;
      const rel = relativeImagePath(mdEntry.name, entry.name);
      return markdown.includes(rel) || markdown.includes(`./${rel}`);
    });

    // 没有引用图片：不需要 RustFS，直接规范化换行/空行返回
    if (!imageEntries.length) {
      return cleanMarkdown(markdown);
    }

    // 有图片但 RustFS 不可用：不能把 images/... 相对路径原样存进数据库，
    // 否则正文里的图片会全部裂掉；明确报错比悄悄返回坏链接好
    if (!this.rustfs.isEnabled()) {
      throw new BadRequestException(
        '解析结果包含图片，但 RustFS 未启用，无法替换图片地址',
      );
    }

    // rel -> RustFS 公开 URL 的映射；rel 是相对 full.md 的路径（如 images/a.png）
    const urlByPath = new Map<string, string>();
    for (const entry of imageEntries) {
      const rel = relativeImagePath(mdEntry.name, entry.name);
      // async('nodebuffer') 得到 Buffer，直接交给 RustFS SDK
      const bytes = await entry.async('nodebuffer');
      const ext = getExtension(entry.name);
      const url = await this.rustfs.uploadBytes(bytes, {
        // 只取图片文件名做对象名；RustFS 会自动追加 uuid，避免重名覆盖
        fileName: path.posix.basename(entry.name),
        contentType: IMAGE_CONTENT_TYPES[ext] ?? 'application/octet-stream',
        // 与第 02 章的 documents/、pdf-images/ 区分开
        prefix: 'document-images',
      });
      urlByPath.set(rel, url);
    }

    this.logger.log(`MinerU 图片已上传 RustFS: count=${urlByPath.size}`);
    // 先替换链接，再规范化换行/空行
    return cleanMarkdown(rewriteImageUrls(markdown, urlByPath));
  }
```

这里的顺序很重要：

1. 先 `JSZip.loadAsync`，再找 `full.md`；
2. 读 `full.md` 字符串，再决定哪些图片"被引用"；
3. 没有图片直接返回，**不检查 RustFS**；
4. 有图片才检查 `rustfs.isEnabled()`，再逐张上传；
5. 上传完再 `rewriteImageUrls`，最后 `cleanMarkdown`。

如果第 4 步某张图片上传失败（RustFS 挂了、网络错误），异常会直接抛出，不会返回半成品 Markdown；`DocumentService` 会把它包装成 `文件解析失败: ...`，也不会创建草稿。

#### 4.4.4 配置读取与纯函数工具

**🟢 `src/document/parser/mineru.parser.ts`（第 269~345 行）**

```ts
  /** 取 Token；空白串也算未配置 */
  private token(): string {
    const token = this.config.get<string>('MINERU_API_TOKEN')?.trim();
    if (!token) {
      throw new BadRequestException('未配置 MINERU_API_TOKEN，无法解析文件');
    }
    return token;
  }

  /** API 根地址；去掉末尾 /，避免拼出 //api/v4/... */
  private baseUrl(): string {
    return (
      this.config.get<string>('MINERU_API_BASE') || 'https://mineru.net'
    ).replace(/\/$/, '');
  }

  /** 数值配置：只有有限正数才采用，否则回退默认值（0 / 负数 / NaN 都回退） */
  private numberConfig(key: string, fallback: number): number {
    const raw = this.config.get<string | number>(key);
    const value = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  }

  /**
   * 布尔配置：null / '' 回退默认值；boolean 直接用；
   * 字符串只有 'false'（大小写不敏感）为 false，其他一律 true。
   * 所以 MINERU_ENABLE_TABLE=0 仍然是 true，要关闭请写 false。
   */
  private boolConfig(key: string, fallback: boolean): boolean {
    const raw = this.config.get<string | boolean>(key);
    if (raw == null || raw === '') return fallback;
    if (typeof raw === 'boolean') return raw;
    return raw.toLowerCase() !== 'false';
  }
}

/** 扩展名是否在图片表里（用 hasOwnProperty 避免命中原型链属性） */
function isImageExtension(extension: string): boolean {
  return Object.prototype.hasOwnProperty.call(IMAGE_CONTENT_TYPES, extension);
}

/**
 * 判断 zip 条目是不是一张"可能被引用"的图片：
 * - 不是目录；
 * - 不是 __MACOSX/ 或 .DS_Store；
 * - 必须是 images/ 的直接子文件（不允许 images/sub/a.png）；
 * - 扩展名必须在 IMAGE_CONTENT_TYPES 里。
 */
function isZipImage(name: string, dir: boolean): boolean {
  if (dir) return false;
  const normalized = name.replace(/\\/g, '/');
  if (normalized.includes('__MACOSX/') || normalized.endsWith('.DS_Store')) {
    return false;
  }
  if (!/(^|\/)images\/[^/]+$/i.test(normalized)) return false;
  return isImageExtension(getExtension(normalized));
}

/** 相对 full.md 所在目录的路径，与 Markdown 里的 `images/...` 对齐 */
function relativeImagePath(mdEntryName: string, imageEntryName: string): string {
  const mdPath = mdEntryName.replace(/\\/g, '/');
  const imagePath = imageEntryName.replace(/\\/g, '/');
  const mdDir = path.posix.dirname(mdPath);
  // 正常情况：full.md 在 foo/ 下，图片在 foo/images/a.png → rel = images/a.png
  const rel = path.posix.relative(mdDir === '.' ? '' : mdDir, imagePath);
  if (rel && !rel.startsWith('..')) return rel;
  // 兜底：如果相对路径跑出了 full.md 目录（..），退回到最后一个 images/ 段或文件名
  const idx = imagePath.toLowerCase().lastIndexOf('images/');
  return idx >= 0 ? imagePath.slice(idx) : path.posix.basename(imagePath);
}

/** 把 Markdown / HTML 中的 `images/xxx` 换成 RustFS 地址 */
export function rewriteImageUrls(
  markdown: string,
  urlByPath: Map<string, string>,
): string {
  const replacements: Array<[string, string]> = [];
  for (const [rel, url] of urlByPath) {
    const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    // 同时准备 `./images/x` 和 `images/x` 两种写法
    replacements.push([`./${normalized}`, url], [normalized, url]);
  }
  // 长串优先：先替换 `./images/x`，避免留下 `./http://...`
  replacements.sort((a, b) => b[0].length - a[0].length);

  let result = markdown;
  for (const [from, url] of replacements) {
    // 先 includes 再 split/join：没有出现过的路径不做无谓的字符串扫描
    if (result.includes(from)) {
      result = result.split(from).join(url);
    }
  }
  return result;
}

/** 简单 sleep：轮询间隔用 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
```

`rewriteImageUrls` 被 `export` 出来，方便单测（它不依赖 Nest 上下文）。`relativeImagePath`、`isZipImage` 没有 export，只能通过 `markdownFromZip` 间接测试；如果你想给它们写单测，可以自行导出（见课后练习 1）。

### 4.5 接线：Module / Controller / Service 的小改

这一节是普通接线，给骨架即可。所有改动都在 `src/document/` 下。

**✏️ `src/document/document.module.ts`**

```ts
import { FileParserService } from './parser/file-parser.service';
import { MineruParser } from './parser/mineru.parser'; // 新增

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: DocumentContent.name, schema: DocumentContentSchema },
    ]),
    PipelineModule,
  ],
  controllers: [DocumentController],
  providers: [
    DocumentService,
    DocumentReviewService,
    FileParserService,
    MineruParser, // 新增：FileParserService 依赖它
  ],
  exports: [DocumentService, DocumentReviewService, FileParserService],
})
export class DocumentModule {}
```

为什么不需要在 `DocumentModule` 里 import `StorageModule` / `ConfigModule`？因为 `StorageModule` 标了 `@Global()`，`ConfigModule.forRoot({ isGlobal: true })` 也是全局的；`MineruParser` 可以直接注入 `RustfsService` 和 `ConfigService`。

**✏️ `src/document/document.controller.ts`（只改一行）**

```ts
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 200 * 1024 * 1024 }, // v19: 50 * 1024 * 1024
    }),
  )
  uploadAndParse(
    @UploadedFile() file: Express.Multer.File,
    @Body() meta: UploadParseDto,
    @CurrentUser() user: AuthUser,
  ) {
    if (!file) {
      throw new BadRequestException('请上传文件（form-data 字段名: file）');
    }
    return this.documentService.uploadAndCreateDocument(file, meta, user);
  }
```

**✏️ `src/document/document.service.ts`（注释与日志位置微调，行为不变）**

```ts
  /** 上传并解析文件 → 创建草稿文档。请求在解析完成前不返回。 */
  async uploadAndCreateDocument(
    file: Express.Multer.File,
    meta: UploadParseDto = {},
    actor: AuthUser,
  ) {
    // 1) 校验扩展名 / 空文件
    // 2) parsedContent = await this.fileParserService.parse({ originalname, buffer, size })
    //    失败：BadRequestException 原样抛；其他异常包成 400「文件解析失败: ...」
    // 3) RustFS 启用时上传原文件，prefix: 'documents'
    // 4) this.create({ title, content: parsedContent, ..., status: DocumentStatus.Draft }, actor)
    // 5) 返回 { documentId, title, fileUrl, fileSize, fileExtension,
    //         contentLength, contentPreview, status }
  }
```

源码里这一步唯一显眼的 diff 是把成功日志从 `result` 变量后面挪到了 `return` 前面，并补了"请求在解析完成前不返回"的注释；没有改变任何字段或顺序。

### 4.6 顺带改动：AI 三处截断移除

这部分不是 MinerU 解析器本身，但属于 v20 的 diff。改动都很小，给出关键代码骨架即可。

**✏️ `src/ai/ai-chat.service.ts`（`buildContext` 内）**

```ts
// v19：
// const snippet =
//   src.content.length > 800 ? `${src.content.slice(0, 800)}...` : src.content;
// return `[${i + 1}] ${src.documentTitle}${heading}\n${snippet}`;
//
// v20：
return `[${i + 1}] ${src.documentTitle}${heading}\n${src.content}`;
```

**✏️ `src/ai/ai-stream.service.ts`（`packRetrieveResult` 内）**

```ts
// v19 有 800 字截断；v20 直接使用完整 hit.content
return `[${src.index}] ${hit.documentTitle}${heading}\n${hit.content}`;
```

**✏️ `src/ai/chat-query-rewrite.service.ts`（两处）**

```ts
// 1) GRADE_PROMPT：
// v19：'- 只根据给定标题和摘录判断，不要假设库里还有别的文档\n'
// v20：'- 只根据给定标题和正文判断，不要假设库里还有别的文档\n'

// 2) summarizeHits()：
// v19：const snippet = hit.content.replace(/\s+/g, ' ').trim().slice(0, 180);
//      return `${i + 1}. ${hit.documentTitle}${heading}（分=${score}）\n${snippet}`;
// v20：return `${i + 1}. ${hit.documentTitle}${heading}（分=${score}）\n${hit.content.trim()}`;
```

### 4.7 `curl.md` 的说明更新

`curl.md` 第 0 节把支持格式和依赖说明改成了 v20 的事实（逐字）：

```markdown
支持格式：`pdf` / 图片（`png` `jpg` `jpeg` `jp2` `webp` `gif` `bmp`）/ `doc` `docx` / `ppt` `pptx` / `xls` `xlsx` / `txt` / `md`。单文件最大 200MB。

Office、PDF、图片走 MinerU 精准解析。结果 zip 里的图片会上传到 RustFS，并替换正文中的 `images/...` 地址；原文件也会上传，返回 `fileUrl`。需配置 `MINERU_API_TOKEN` 与 RustFS。
```

注意最后一句"需配置 `MINERU_API_TOKEN` 与 RustFS"要结合代码理解：**Token 是 PDF/图片/Office 的必需项**；RustFS 只有在结果 zip 里**有被引用图片**时才是必需项，纯文本结果不要求 RustFS。

---

## 5. 运行验证

本章的验收分三段：

1. **无 Token 对照**：确认 `txt` / `md` 仍本地可用，PDF 明确报"未配置 Token"；
2. **配 Token 上传**：`scanned-1page.pdf`（扫描件）、`员工手册.pdf`（24 页）、`example.pdf`（13 页英文论文，含图），在 RustFS 看到原文件与图片；
3. **继续走流水线**：发布 → 审核 → 分块 → 写 `kh_chunk` / `kh_document`，确认 MinerU 产出的正文和图片链接被后续索引接住。

> 所有命令都在 Git Bash 下执行；JSON 一律用单引号包裹。没有 `jq` 的话，把 `| jq ...` 去掉直接看原始 JSON 即可。

### 5.1 启动前检查

```bash
# 1) 本章至少需要 RustFS；走完整流水线还需要 PG / Mongo / RabbitMQ / ES
docker compose ps

# 2) RustFS 健康（compose 里的 healthcheck 也是这个地址）
curl -s http://localhost:9000/health
```

应用 `.env` 里确认：

```bash
RUSTFS_ENABLED=true
RUSTFS_ENDPOINT=http://localhost:9000
RUSTFS_BUCKET=knowledge-hub
# 先留空做 5.3 的对照实验；5.4 再填
# MINERU_API_TOKEN=
```

启动应用：

```bash
pnpm start:dev
```

启动日志里应能看到：

```text
RustFS 已配置: endpoint=http://localhost:9000, bucket=knowledge-hub, public=http://localhost:9000
```

`MineruParser` 没有 `onModuleInit`，启动时不会打 MinerU 相关日志；它的配置是每次解析时通过 `ConfigService` 读取的。但 `.env` 本身是启动时加载的，**改完 `.env` 仍要重启应用**。

### 5.2 登录拿 Token

```bash
export BASE=http://localhost:3000

TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq -r '.accessToken')

REVIEWER_TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"reviewer","password":"123456"}' | jq -r '.accessToken')

echo "${TOKEN:0:20}... ${REVIEWER_TOKEN:0:20}..."
```

`user` 有 `document:create` / `document:edit` / `document:list` / `search` 权限，够上传和查询；审核通过需要 `reviewer`（或 `admin`）。

### 5.3 无 Token 对照：txt/md 仍本地可用，PDF 明确报错

先把 `.env` 里的 `MINERU_API_TOKEN` 注释掉或留空，重启 `pnpm start:dev`。

#### 5.3.1 上传 Markdown / TXT

```bash
printf '# 本地文本测试\n\n这是一段不经过 MinerU 的正文。\n' > ./local-test.md
printf 'local txt line\n' > ./local-test.txt

curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./local-test.md' \
  -F 'tags=本地解析' | jq '{documentId,title,fileExtension,contentLength,contentPreview,status}'
```

期望：

- HTTP 200，`status` 为 `0`（草稿）；
- `fileExtension` 为 `"md"`，`title` 为 `"local-test"`；
- `contentLength` 为正数，`contentPreview` 是刚写入的中文正文，不是乱码；
- 后端日志有：

```text
文件解析完成: name=local-test.md, format=md, chars=..., elapsed=...ms
文件解析并创建文档成功：documentId=..., title=local-test, ext=md, chars=..., fileUrl=...
```

`.txt` 同理，把 `-F 'file=@./local-test.md'` 换成 `-F 'file=@./local-test.txt'` 即可。

#### 5.3.2 上传 PDF（无 Token）

```bash
curl -s -o ./no-token-resp.json -w 'HTTP %{http_code}\n' \
  -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/scanned-1page.pdf'

cat ./no-token-resp.json
```

期望：

```text
HTTP 400
```

```json
{
  "statusCode": 400,
  "message": "未配置 MINERU_API_TOKEN，无法解析文件",
  "error": "Bad Request"
}
```

说明：

- 错误来自 `MineruParser.token()`，发生在任何 MinerU 网络请求之前；
- 因为解析在"上传原文件 + 创建草稿"之前，所以**不会**产生草稿，也不会有 `documents/` 下的原文件；
- 图片和 Office 格式（如 `.png`、`.docx`）在无 Token 时也是同一句错误；
- `txt` / `md` 不受影响，因为它们在 `FileParserService` 就分流到 `parsePlainText`，根本没进 `MineruParser`。

### 5.4 配 Token 上传 `scanned-1page.pdf`

在 `.env` 里取消注释并填入 Token（Token 在 `https://mineru.net/apiManage/token` 创建）：

```bash
MINERU_API_TOKEN=你的Token
# 其他变量可不填，代码有默认值；想显式写就照 .env.example 取消注释
```

重启 `pnpm start:dev`。然后上传扫描件：

```bash
RESP=$(curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/scanned-1page.pdf' \
  -F 'tags=MinerU,扫描件')

echo "$RESP" | jq
DOC_ID=$(echo "$RESP" | jq -r '.documentId')
echo "DOC_ID=$DOC_ID"
```

期望返回字段（ID、URL、数字因环境而异）：

```json
{
  "documentId": "1859...",
  "title": "scanned-1page",
  "fileUrl": "http://localhost:9000/knowledge-hub/documents/2026/12/24/scanned-1page-<uuid>.pdf",
  "fileSize": 107030,
  "fileExtension": "pdf",
  "contentLength": 1234,
  "contentPreview": "（OCR 出来的正文前 200 字，内容以 MinerU 实际识别为准）",
  "status": 0
}
```

后端日志按顺序应出现（batch、字节数、耗时因环境而异）：

```text
上传并解析文件：name=scanned-1page.pdf, size=107030, ext=pdf
MinerU 已申请上传: batch=..., name=scanned-1page.pdf
MinerU 解析状态: batch=..., state=waiting
MinerU 解析状态: batch=..., state=done 1/1
MinerU 结果已下载: bytes=...
MinerU 图片已上传 RustFS: count=...
文件解析完成: name=scanned-1page.pdf, format=pdf, chars=..., elapsed=...ms
RustFS 上传成功: key=documents/2026/12/24/scanned-1page-<uuid>.pdf, size=107030, url=...
文件解析并创建文档成功：documentId=..., title=scanned-1page, ext=pdf, chars=..., fileUrl=...
```

要点：

- `state=waiting` 之后可能还有中间状态（以 MinerU 实际返回为准）；最终必须出现 `state=done`。`1/1` 来自 `extract_progress`，如果 MinerU 没返回 `total_pages`，日志不会带页数。
- `scanned-1page.pdf` 是纯扫描图片、没有文本层（用 `pdftotext` 抽是空的）。如果它走第 02 章的 `pdf-parse`，会得到空字符串并报"文件解析结果为空"；现在 `contentLength` 应该为正数，`contentPreview` 能看到 OCR 文本。无论有没有图片，原文件都会在解析成功后上传到 RustFS 的 `documents/` 前缀，并返回 `fileUrl`（`RUSTFS_ENABLED=true` 时）。
- `MinerU 图片已上传 RustFS: count=...` **只有 zip 的 `full.md` 引用了 `images/` 图片时才会出现**。单页扫描件可能只被 MinerU 识别成纯文本、`full.md` 不引用图片，此时不会出现这一行；想稳定观察图片回填，用 5.5 的 `example.pdf`（13 页、含 8 张图）或 `员工手册.pdf`。

查看完整正文（不要只看 `contentPreview`，它只有前 200 字）：

```bash
curl -s "$BASE/documents/${DOC_ID}" \
  -H "Authorization: Bearer $TOKEN" \
  | jq '{id,title,status,contentLength:(.content|length), head:(.content[0:300])}'
```

期望 `status` 为 `0`，`contentLength` 明显大于 200，`head` 是可读的 OCR 文本（不是空串或乱码）。

### 5.5 上传 `员工手册.pdf` 与 `example.pdf`

#### 5.5.1 24 页员工手册

> 文件名以仓库为准：`test-files/员工手册.pdf`（24 页，463,641 字节）。计划里写的 `2025年员工手册.pdf` 在 `b4dc6b2` 中不存在。

```bash
DOC_ID2=$(curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/员工手册.pdf' \
  -F 'tags=MinerU,员工手册' | jq -r '.documentId')
echo "DOC_ID2=$DOC_ID2"
```

这份文档页数多，解析时间会更长；如果 MinerU 返回页数进度，日志会看到 `x/24` 状态行（如 `state=done 24/24`）。期望：`contentLength` 明显大于 `scanned-1page.pdf`；`GET /documents/${DOC_ID2}` 的 `content` 里有 Markdown 结构（标题 `#`、列表、表格 `|` 等）以及（若 `full.md` 引用图片）`document-images/...` 链接；RustFS 控制台 `http://localhost:9001`（账号 `rustfsadmin`，密码 `rustfsadmin`，来自 `docker-compose.yml`）的 `knowledge-hub` 桶里能看到 `documents/年/月/日/员工手册-<uuid>.pdf` 与 `document-images/年/月/日/...`。

#### 5.5.2 `example.pdf`：专门验证图片回填

`example.pdf` 是 13 页英文论文，含 8 张图，适合观察 `images/` → RustFS → 链接重写：

```bash
DOC_ID3=$(curl -s -X POST "$BASE/documents/upload/parse" \
  -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./test-files/example.pdf' \
  -F 'tags=MinerU,论文' | jq -r '.documentId')
echo "DOC_ID3=$DOC_ID3"
```

解析完成后检查：

```bash
CONTENT=$(curl -s "$BASE/documents/${DOC_ID3}" \
  -H "Authorization: Bearer $TOKEN" | jq -r '.content')

# 1) 正文里应出现 RustFS 图片 URL
echo "$CONTENT" | grep -o 'http://localhost:9000/knowledge-hub/document-images/[^)]*' | head -5

# 2) 不应再残留相对路径 images/...；期望输出 0
echo "$CONTENT" | grep -c '](images/'

# 3) 挑一张图验证可访问；期望 HTTP 200
IMG_URL=$(echo "$CONTENT" | grep -o 'http://localhost:9000/knowledge-hub/document-images/[^)]*' | head -1)
echo "$IMG_URL"
curl -s -o /dev/null -w 'HTTP %{http_code}\n' "$IMG_URL"
```

日志里对应 `MinerU 图片已上传 RustFS: count=N`。RustFS 控制台进入 `knowledge-hub` 桶 → `document-images/年/月/日/`，应能看到 `N` 张图片，文件名形如 `image-<uuid>.jpg` / `<原名>-<uuid>.png`。

> 📌 再次提醒：`full.md` **不在 RustFS**。它被读成字符串后存进了 Mongo 的 `document_content.content`；RustFS 里只有原文件和图片。要核对 `full.md` 内容，用上面的 `GET /documents/:id` 或查 Mongo。

### 5.6 继续走流水线：发布 → 审核 → 分块 → 检索

#### 5.6.1 发布并审核通过

默认 `DOCUMENT_REQUIRE_APPROVAL=true`，草稿 `publish` 后进入待审核（`status=3`）：

```bash
curl -s -X PUT "$BASE/documents/${DOC_ID}/publish" \
  -H "Authorization: Bearer $TOKEN" | jq '{id,status}'
# 期望 status=3（PendingReview）
```

拿待审任务并用审核员通过：

```bash
TASK_ID=$(curl -s "$BASE/documents/${DOC_ID}/reviews/current" \
  -H "Authorization: Bearer $TOKEN" | jq -r '.id')
echo "TASK_ID=$TASK_ID"

curl -s -X POST "$BASE/documents/reviews/tasks/${TASK_ID}/approve" \
  -H "Authorization: Bearer $REVIEWER_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"reviewComment":"MinerU 解析结果确认无误，准予发布"}' \
  | jq '{id,status,publishTime}'
# 期望 status=1（Published）
```

如果你在 `.env` 里把 `DOCUMENT_REQUIRE_APPROVAL=false` 并重启过，`publish` 会直接返回 `status=1`，不需要审核员这一步。

#### 5.6.2 等 MQ 消费，检查 `kh_chunk` 与 `kh_document`

审核通过后，`DocumentReviewService.safePublish()` 会投递 RAG / Search / KG 消息。等 15～30 秒（文档越长越久），后端日志应出现：

```text
[RAG] type=BY_DOC_IDS, taskId=..., documentIds=["..."]
[Search] type=INDEX, taskId=..., documentId=...
ES 批量索引成功：N chunks → kh_chunk
搜索索引已写入 ES：documentId=...
```

直接查 `kh_chunk` 里这篇文档的块：

```bash
curl -s -X POST "http://localhost:9200/kh_chunk/_search" \
  -H 'Content-Type: application/json' \
  -d "{\"query\":{\"term\":{\"document_id\":\"${DOC_ID}\"}},\"size\":3}" \
  | jq '.hits.hits[]._source | {chunk_index, heading, content}'
```

期望：

- 返回若干块（`N > 0`），`content` 是 MinerU 解析出的正文；
- 如果文档有 Markdown 标题，`heading` 会出现对应标题；
- 对 `example.pdf`，`content` 里的图片链接已经是 `http://localhost:9000/knowledge-hub/document-images/...`，不是 `images/...`；
- 如果文档只有文本、没有图片，也能正常分块。

再验证检索接口。`query` 换成你在 `content` 里看到的任意词：

```bash
KEYWORD='替换成正文里出现的一个词'
curl -s -X POST "$BASE/rag/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"query\":\"${KEYWORD}\",\"topK\":5}" \
  | jq '[.[] | {documentTitle, heading, score}]'
```

期望结果里出现这篇文档的 `documentTitle`（`title` 来自文件名去掉扩展名：`scanned-1page` / `员工手册` / `example`），说明 MinerU 的正文已经进入向量 / 关键词索引，后续 RAG 问答可以正常召回。

### 5.7 边界小测

```bash
# 1) 不支持的扩展名：400，且 supportedList 包含 v20 新增格式
curl -s -X POST "$BASE/documents/upload/parse" -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./package.json' | jq

# 2) 空文件：400「文件内容为空，无法解析」
printf '' > ./empty.md
curl -s -X POST "$BASE/documents/upload/parse" -H "Authorization: Bearer $TOKEN" \
  -F 'file=@./empty.md' | jq
```

另外两个可选实验：

- **错误 Token**：把 `.env` 的 `MINERU_API_TOKEN` 改成 `bad-token` 重启，再传 PDF；期望 400，message 形如 `MinerU 接口失败（401）: ...`（状态码和 msg 以 MinerU 实际返回为准）。
- **轮询超时**：把 `MINERU_POLL_TIMEOUT_MS=5000` 写进 `.env` 重启，上传 `员工手册.pdf`；若 5 秒内没解析完，会得到 `MinerU 解析超时（5s），请稍后重试`。验证完把变量改回。

---

## 6. 对照答案

```bash
# 本章全部改动（13 个文件，+409 / −96）
git diff 66bce3f b4dc6b2 --stat

# 新增的核心解析器（345 行）
git show b4dc6b2:src/document/parser/mineru.parser.ts

# 分发器改写
git diff 66bce3f b4dc6b2 -- src/document/parser/file-parser.service.ts
git show b4dc6b2:src/document/parser/file-parser.service.ts

# 接线与上限
git diff 66bce3f b4dc6b2 -- \
  src/document/document.module.ts \
  src/document/document.controller.ts \
  src/document/document.service.ts

# 顺带改动：AI 三处截断移除
git diff 66bce3f b4dc6b2 -- \
  src/ai/ai-chat.service.ts \
  src/ai/ai-stream.service.ts \
  src/ai/chat-query-rewrite.service.ts

# 配置、文档、测试文件
git diff 66bce3f b4dc6b2 -- .env.example curl.md
git -c core.quotepath=false diff 66bce3f b4dc6b2 --name-status -- test-files/
```

对照时重点看五处：

1. `mineru.parser.ts` 的 `submitAndWait()`：四步协议、`is_ocr` 只对图片为 true、轮询 `catch` 里 `BadRequestException` 直接抛；
2. `uploadFile()` 为什么不设 `Content-Type`，以及 `downloadZip()` 为什么不带 Authorization；
3. `markdownFromZip()`：只上传被引用图片、无图片不要求 RustFS、有图片且 RustFS 未启用时报错；
4. `rewriteImageUrls()`：`./rel` 与 `rel` 两个替换串、按长度降序；
5. `file-parser.service.ts` 的两个 Set 与三元分流，以及 `document.controller.ts` 的 200MB、`document.module.ts` 的 `MineruParser` 注册。

### 6.1 计划与代码差异汇总

| 计划 / 任务描述 | 代码事实 | 本章处理 |
|---|---|---|
| "在 RustFS 看到 `full.md` 与图片" | `full.md` 只从 zip 读出，写入 Mongo 正文；RustFS 只有原文件 `documents/` 与图片 `document-images/` | 按代码写；第 1.5、5.5 节明确说明 |
| 测试文件 `2025年员工手册.pdf` | 仓库实际文件是 `test-files/员工手册.pdf` | 命令按实际文件名写 |
| 关键文件清单未列 `src/ai/` | diff 里包含三个 AI 文件，去掉 800/180 字截断与一处提示词措辞 | 3.7、4.6 节补充说明 |
| `document.service.ts` "小改" | 仅注释补一句、成功日志移到 `return` 前，行为不变 | 4.5 节说明 |
| 计划说 13 文件 +409/−96 | `git diff 66bce3f b4dc6b2 --stat` 完全一致 | 无冲突 |

---

## 7. 踩坑点 & 方舟适配

### 7.1 Token 缺失 / 过期 / 写错位置

**缺失**：上传 PDF / 图片 / Office 返回 400，message 逐字为 `未配置 MINERU_API_TOKEN，无法解析文件`。常见原因：`.env.example` 里 `MINERU_*` 整段是注释，只复制配置块到 `.env` 而不取消注释；变量名拼错（如 `MINERU_TOKEN`）；Token 中间有换行/引号；改完 `.env` 没重启。

**过期 / 无效**：错误来自 `requestJson()`，形如 `MinerU 接口失败（401）: ...`（或 403 / 其他状态码，具体看 MinerU 返回的 `msg`）。到 `https://mineru.net/apiManage/token` 重新生成，更新 `.env` 并重启。

**只影响 MinerU 格式**：`txt` / `md` 不读 Token，无 Token 也能上传；已发布的文档检索、问答也不依赖 Token。

### 7.2 网络超时与轮询上限

四种超时：申请 URL / 单次轮询 30s（`requestJson`）；PUT 上传 120s；下载 zip 120s；轮询总预算 `MINERU_POLL_TIMEOUT_MS`（默认 600s，超时返回 400 `MinerU 解析超时（600s），请稍后重试`）。前三种由 `AbortSignal.timeout` 控制，最后一种由 `deadline` 控制。

容易误解的点：

- **不是所有轮询错误都会重试**。`requestJson()` 对 HTTP 非 2xx / `code != 0` 抛的是 `BadRequestException`，`submitAndWait()` 的 `catch` 里会立刻 `throw`；只有 `fetch` 层的网络异常/超时才会走 `warn` 后继续下一轮。所以看到 401/500 时，不要以为它会"重试到超时"。
- **`MINERU_POLL_TIMEOUT_MS=0` 不会立即超时**：`numberConfig` 对非正数回退默认值 600000。想快速验证超时分支，填一个正数如 `5000`。
- **默认 600 秒远大于常见网关超时**。本地 curl 能等，但线上 Nginx / SLB 往往 60 秒就断开；要么调网关，要么把上传解析改成异步任务（见 3.6、7.5）。网络抖动期间状态可能一直显示 `waiting`（`items` 为空时 `state` 默认 `'waiting'`），不代表任务丢了。

### 7.3 zip 结构差异

代码假设：`full.md` 可以在任意层级（大小写不敏感，`/(^|\/)full\.md$/i`）；图片必须在 `images/` 的**直接子文件**（`/(^|\/)images\/[^/]+$/i`）且扩展名在 `IMAGE_CONTENT_TYPES` 中；`__MACOSX/`、`.DS_Store` 被忽略；未被 Markdown 引用的图片不上传。

| 现象 | 原因 | 处理 |
|---|---|---|
| `MinerU 结果中没有 full.md` | zip 里没有 `full.md`，或文件名不是 `full.md` | 解压看实际结构；按需改正则/查找逻辑 |
| 正文里仍有 `images/...` 相对路径 | 图片不在 `images/` 直接子目录（如 `images/sub/a.png`），或扩展名不在表里，或 Markdown 用了别的写法（反斜杠、绝对路径） | 检查 `isZipImage` / `relativeImagePath` / `rewriteImageUrls` |
| 图片没上传但解析成功 | `full.md` 没有引用图片，`imageEntries.length === 0` | 正常，不是 bug |
| `解析结果包含图片，但 RustFS 未启用...` | `full.md` 引用了图片，但 `RUSTFS_ENABLED=false` | 打开 RustFS，或接受无图解析（需改代码） |
| 形如 `文件解析失败: Can't find end of central directory...` | 下载到的不是合法 zip（网络中断、网关错误页） | 看 `MinerU 结果已下载: bytes=...` 是否异常小；检查下载 URL |

另外：**`full.md` 不在 RustFS**；控制台找不到它是代码设计，不是上传失败，去 Mongo / `GET /documents/:id` 看正文。

### 7.4 图片 URL 重写

- **只重写相对路径**：`rewriteImageUrls` 处理 `./images/x` 和 `images/x`。如果 MinerU 写成 `../images/x`、`/images/x`、`http://...`，不会被替换；需要扩展 `relativeImagePath` / `rewriteImageUrls`。
- **长串优先**：`replacements.sort((a, b) => b[0].length - a[0].length)` 是为了先替换 `./images/x`，避免变成 `./http://...`，不要删。
- **`split/join` 不是正则**：文件名里的 `(`、`+`、`[` 不需要转义；但它是子串替换，一个文件名是另一个 URL 子串时理论上可能误伤。HTML `<img src="images/...">` 也会被替换。
- **图片上传失败会中断整篇解析**：`markdownFromZip` 没有逐张 `try/catch`；RustFS 不可用或某张图上传失败，整个请求 400，不创建草稿。好处是不会存半成品；代价是一张坏图拖垮整篇（课后练习 6）。
- **验证方法**：`GET /documents/:id` 的 `content` 里 `grep -c '](images/'` 应为 0；`grep -o 'document-images/[^)]*'` 应有值；再 `curl` 图片 URL 应 200。

### 7.5 200MB 限制与内存

- 两道限制：Multer `limits.fileSize = 200 * 1024 * 1024`，以及 `MineruParser.parse()` 的 `MAX_FILE_BYTES`。超过时 Multer 抛 `File too large`（`MulterError`），具体 HTTP 状态取决于 Nest 异常层；parser 内的错误才是 400 `文件超过 MinerU 限制（200MB）`。
- 文件是**内存 buffer**：`FileInterceptor` 没配磁盘存储，200MB 文件整体进内存；并发上传多个大文件可能 OOM；上传接口同步等待解析完成，大文档可能几十秒到几分钟；解析期间同时持有原文件 buffer、zip 与图片字节，峰值高于单文件大小。生产应改成流式直传 / 临时文件 / 队列任务，并结合 600s 轮询上限和网关超时一起考虑。

### 7.6 缓存 / 重复上传

代码**没有**任何缓存或去重：每次上传都会调用一次 MinerU；`data_id = randomUUID()` 每次都是新值；原文件每次都会生成新的 RustFS key（带 uuid）；同一份 PDF 上传两次会得到两篇草稿、两套图片对象、两次 MinerU 调用。影响：重复点击/网络重试可能产生重复文档和费用；轮询超时后重试，MinerU 侧可能已有任务在跑，但代码不会认领旧任务。要做幂等，需要业务层按"文件哈希 + 用户/标题"去重，或缓存 `文件哈希 → 解析结果`（见课后练习 5）。

### 7.7 扫描件 OCR 与 `is_ocr` 的代码事实

- 请求体里 `is_ocr: isImageExtension(extension)`，**只有图片扩展名会得到 `true`**；PDF / Office 都是 `false`。这不代表扫描版 PDF 不 OCR：PDF 走 `model_version`（默认 `vlm`）对应的解析路径，`scanned-1page.pdf` 没有文本层但仍应得到 OCR 文本。
- 如果扫描件解析结果为空：先看日志 `MinerU 解析状态` 是否 `done`、`MinerU 解析失败: err_msg` 是否有原因；再检查 `MINERU_LANGUAGE`（默认 `ch`）和 `model_version`。不要只看 `is_ocr`。
- 第 02 章用 `pdf-parse` 解析 `scanned-1page.pdf` 会得到空字符串；现在如果还看到"文件解析结果为空"，说明 MinerU 返回的 `full.md` 本身为空，或上传的是空文件。

### 7.8 环境变量解析的小坑

- `boolConfig` 只认 `'false'` 为关闭：`MINERU_ENABLE_FORMULA=0`、`MINERU_ENABLE_TABLE=no` 都是 **开启**；要关写 `false`。
- `numberConfig` 只接受有限正数：`0`、`-1`、`abc` 都回退默认值；`MINERU_POLL_INTERVAL_MS=0` 不是"不等待"，而是 3000。
- `MINERU_API_BASE` 末尾 `/` 会被去掉；带路径的代理地址会直接拼 `/api/v4/...`，确认代理路径匹配。`MINERU_API_TOKEN` 会 `trim()`，复制时不要带 `Bearer ` 前缀，代码会自己加。改 `.env` 后重启。

### 7.9 RustFS 未启用 / 不可用

- `RUSTFS_ENABLED=false`：解析结果**没有图片**时正常返回 Markdown，`DocumentService` 跳过原文件上传，`fileUrl` 为 `null`；**有被引用图片**时 `markdownFromZip` 抛 400 `解析结果包含图片，但 RustFS 未启用，无法替换图片地址`。
- `RUSTFS_ENABLED=true` 但服务挂了：`isEnabled()` 仍为 `true`（client 已创建），`uploadBytes` 抛网络错误；图片上传失败 → `markdownFromZip` 异常 → `DocumentService` 包成 400 `文件解析失败: ...`；原文件上传失败 → `原文件上传失败: ...`。
- RustFS 控制台：`http://localhost:9001`，账号/密码 `rustfsadmin` / `rustfsadmin`（`docker-compose.yml`）；桶名默认 `knowledge-hub`，首次上传会自动建桶。
- 图片 URL 用 `RUSTFS_PUBLIC_URL || RUSTFS_ENDPOINT`；在 Docker 里把 endpoint 写成 `http://rustfs:9000` 时浏览器可能打不开，本地开发保持 `http://localhost:9000` 或单独设 `RUSTFS_PUBLIC_URL`。

### 7.10 方舟适配：本章无需改动

本章**不调用火山方舟 / LLM 对话模型**；MinerU 是独立的文档解析服务，和火山方舟无关。`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL_NAME` 保持第 05 章 / 附录 A 的配置即可；解析后的发布流水线仍会用第 03 章的 Embedding 配置（方舟或 DashScope 兼容接口），那是既有链路，不是本章新增。如果发布后 `kh_chunk` 没数据，先按第 11 章 7.1 查 Embedding / ES / MQ，不要怀疑 MinerU——MinerU 只负责把正文解析出来，不负责向量化。

---

## 8. 课后练习

### 练习 1：给 zip 工具函数写单测

`rewriteImageUrls` 已经 export；把 `isZipImage`、`relativeImagePath` 也导出，写 Jest 单测覆盖：`full.md` 在根目录 / `result/` 子目录两种结构；Markdown 同时出现 `images/a.png` 与 `./images/a.png` 时替换后不残留 `./http://...`；`__MACOSX/`、`.DS_Store`、`images/sub/a.png`、未知扩展名被过滤；两个路径互为前缀（如 `images/a.png` 与 `images/a.png.webp`）时长串优先生效。提示：不需要起 Nest，纯函数直接 import 即可。

### 练习 2：让 RustFS 也能看到 `full.md`

计划里期望"在 RustFS 看到 `full.md`"，但代码只上传了图片。在 `markdownFromZip()` 里把 `full.md`（或重写后的 Markdown）上传到 RustFS，前缀用 `document-markdown`，`contentType: 'text/markdown; charset=utf-8'`。思考：上传原文还是重写后的版本？上传失败应该中断解析还是只 warn？验收：`knowledge-hub/document-markdown/...` 能看到 `.md`，且 `GET /documents/:id` 的 `content` 不受影响。

### 练习 3：MinerU 失败时回退旧本地解析器

加环境变量 `MINERU_FALLBACK_LOCAL=false`（默认关闭，保持本章行为）；当它为 `true` 且 `MineruParser` 抛错（网络/超时/服务失败，不含"未配置 Token"）时，对 `pdf` / `docx` / `pptx` / `xlsx` 调用旧 `parsePdf` / `parseDocx` / `parsePptx` / `parseXlsx`，并在返回值或日志里标明"已降级为本地解析"。思考：扫描件 PDF 回退到 `parsePdf` 会得到什么？图片 / `doc` / `ppt` / `xls` 旧解析器不支持怎么办？验收：断网或填错 Token 时，开启开关上传普通文本 PDF 能拿到正文并看到降级提示；关闭开关仍是 400。

### 练习 4：轮询重试策略

当前轮询只在 `fetch` 网络异常时重试，HTTP 429 / 5xx 会立即失败。请你：让 `requestJson()` 保留状态码（例如抛带 `status` 的自定义错误）；对 429 / 502 / 503 / 504 做有限次递增间隔重试（如最多 3 次），对 401 / 403 / 400 不重试；总时长仍受 `MINERU_POLL_TIMEOUT_MS` 约束；日志区分"网络抖动重试"与"服务端限流重试"。

### 练习 5：按文件哈希做幂等 / 缓存

同一份文件重复上传会重复调用 MinerU。请你用 `sha256(buffer)` 做文件指纹，缓存 `指纹 → 解析结果 Markdown`（内存 Map / Redis / Mongo 均可），命中时直接返回。思考：缓存键要不要包含 `MINERU_MODEL_VERSION` / `MINERU_LANGUAGE` / `MINERU_ENABLE_FORMULA` / `MINERU_ENABLE_TABLE`？缓存的是重写后的 Markdown 还是 `full.md` 原文？如果 RustFS 对象被清理了怎么办？验收：连续上传两次 `example.pdf`，第二次日志里不出现 `MinerU 已申请上传`。

### 练习 6：图片上传的部分失败处理

现在任意一张图片上传失败都会让整篇解析失败。请改成"尽力而为"并比较两种策略：A）单张失败时保留相对路径 `images/x`，继续上传其他图片，最后 warn 失败数量；B）单张失败就删掉对应图片引用，保证正文不出现坏链接。分别思考对 RAG 检索、前端展示、后续重试的影响，选一种实现并给出"失败图片清单"字段。

### 练习 7：观察公式 / 表格开关的效果

用 `example.pdf` 或 `员工手册.pdf` 对比 `MINERU_ENABLE_FORMULA` / `MINERU_ENABLE_TABLE` 开关前后的 `contentLength`、表格数量（`grep -c '^|'`）、公式片段与解析耗时，写一段结论：你的文档类型下这两个开关值不值得开？提示：改 `.env` 后要重启；每次上传都会创建新文档，用不同 `tags` 区分。

---

> 下一章：[第 21 章 · 分类·互动·分享·版本与通知](21-分类互动分享版本与通知.md)。本章把"文档怎么被精准解析"补齐了；下一章会转向产品化能力：分类树、点赞 / 收藏 / 评论、带密码的分享链接、版本快照与站内通知。

