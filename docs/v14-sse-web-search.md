# v14 · SSE 流式 + 联网搜索

> 目标：v13 的 `POST /ai/chat` 是一次性 JSON——检索、调用 LLM、落库全部完成后
> 才把完整回答返回，用户只能干等；同时检索只依赖知识库，资料不足时模型无法
> 查公开信息。
>
> 本版补齐：
>
> **`POST /ai/chat/stream` 原生 SSE 流式输出（状态 / 会话 / 检索来源 / 思考 /
> 正文增量 / web_search 工具调用）→ `RAG_MIN_SCORE` 过滤低相关块 →
> `WebSearchService`（Bocha）→ 流结束后一次性落库会话与消息**
>
> 参考提交是后端 `fd96291 v14`。参考实现用 LangChain Agent + `ai` SDK 的
> UI Message Stream 组织流式与工具调用；学习版延续 v11/v13 的约定，
> **不引入 LangChain / AI SDK / 新依赖**，用原生 `fetch` 读取 OpenAI 兼容
> 接口的 SSE，并手写同语义的 SSE 事件协议（见 §0.3）。

## 0. 先理解：v13 之后还缺什么

### 0.1 五个缺口

```text
1. 回答一次性返回：/ai/chat 要等 LLM 全部生成完才响应，首字等待长，
   前端无法展示「正在检索 / 正在思考 / 逐字输出」
2. 检索结果没有相关性下限：rerank 返回的块按分数排序后直接取 topK，
   即使最高分只有 0.1（完全不相关）也会塞进上下文和 sources
3. rerank 返回体兼容性：DashScope 不同接口版本的 results 可能在
   output.results，也可能直接在顶层 results
4. 知识库外的问题无法回答：没有联网搜索工具，模型只能回答「不知道」
5. 流式请求没有落库链路：v13 的 appendTurn 只在非流式 chat 里调用；
   流式需要复用会话归属校验、自动标题、消息落库，并且失败时不写半截
```

### 0.2 本版方案总览

```text
浏览器
  │  POST /ai/chat/stream { messages, sessionId?, topK? }
  ▼
JwtAuthGuard → PermissionsGuard（search 权限）→ ValidationPipe(ChatStreamDto)
  ▼
AiController.streamChat → AiStreamService.streamChat(dto, user, res)
  │
  ├─ lastUserText(messages) 为空
  │    └─ SSE: start → text «请输入问题。» → finish → [DONE]（不落库、不检索）
  ├─ 没配 LLM Key → 503（在 SSE 开始前抛错，不建会话）
  ├─ sessionId 存在 → sessions.touchTitle(userId, sessionId, question)
  │    └─ 不存在 / 别人的 → 404（在 SSE 开始前抛出）
  │   不存在 sessionId → sessions.create(userId, { title: fromQuestion })
  │
  ├─ 写 SSE 响应头 → start / data-session / data-status(retrieve)
  ├─ HybridRetrievalService.retrieve(question, topK)（失败降级 []）
  ├─ data-retrieve / data-sources / source-document × N
  │
  ├─ 工具循环（最多调用 4 次模型）
  │    1. fetch {LLM_BASE_URL}/chat/completions  { stream: true, tools:[web_search] }
  │    2. 解析上游 SSE：reasoning_content → reasoning-*；content → text-*；
  │       tool_calls 增量 → tool-input-* / tool-output-*
  │    3. 若模型请求 tool_calls：
  │         WebSearchService.search(query, count) → 结果 JSON 回填为 role=tool
  │         继续下一轮模型调用
  │    4. 没有 tool_calls → 结束循环
  │
  ├─ 按回答里的 [n] 过滤 RAG sources → sessions.appendTurn(...)
  ├─ SSE: finish → [DONE] → res.end()
  │
  └─ 上游异常 → SSE: error { errorText } → finish → [DONE]（不落库）
```

### 0.3 关键设计

**1. SSE 响应格式（原生 `text/event-stream`）**

成功开始流式响应后：

```http
HTTP/1.1 200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

每个事件一行 JSON，事件之间空一行；流末尾发送 `data: [DONE]`：

```text
data: {"type":"start"}

data: {"type":"data-session","data":{"sessionId":"200..."}}

data: {"type":"data-status","data":{"stage":"retrieve","text":"正在检索知识库…"}}

data: {"type":"data-retrieve","data":{"query":"年假","items":[{"index":1,"documentId":"...","documentTitle":"...","heading":null}]}}

data: {"type":"data-sources","data":[{"index":1,"documentId":"...","documentTitle":"...","heading":null,"excerpt":"...","score":0.9}]}

data: {"type":"source-document","sourceId":"...","mediaType":"text/markdown","title":"[1] 员工手册"}

data: {"type":"reasoning-start","id":"reasoning-1"}

data: {"type":"reasoning-delta","id":"reasoning-1","delta":"先看资料，"}

data: {"type":"reasoning-end","id":"reasoning-1"}

data: {"type":"text-start","id":"text-1"}

data: {"type":"text-delta","id":"text-1","delta":"根据资料，"}

data: {"type":"text-delta","id":"text-1","delta":"年假 5 天 [1]。"}

data: {"type":"text-end","id":"text-1"}

data: {"type":"tool-input-start","toolCallId":"call_1","toolName":"web_search"}

data: {"type":"tool-input-delta","toolCallId":"call_1","inputTextDelta":"{\"query\":\"..."}

data: {"type":"tool-input-available","toolCallId":"call_1","toolName":"web_search","input":{"query":"...","count":2}}

data: {"type":"tool-output-available","toolCallId":"call_1","output":{"query":"...","items":[...]}}

data: {"type":"error","errorText":"LLM 流式调用失败：status=500"}

data: {"type":"finish"}

data: [DONE]
```

说明：

- 事件名称对齐参考实现（AI SDK UI Message Stream 的子集），方便以后换回
  AI SDK 前端；本版不引入任何 SDK；
- 思考内容来自 DashScope 兼容接口的 `delta.reasoning_content`；正文来自
  `delta.content`。两者可能交替出现，打开新类型前先关闭上一个仍打开的块；
- 文本 / 思考的 id 每轮模型调用递增（`text-1`、`text-2`…），同一轮内所有
  增量共享同一个 id；
- `data-status` 当前只有 `retrieve` 阶段；`data-retrieve.items` 只放轻量
  字段（不重复放 excerpt / score），`data-sources` 才放完整 `ChatSource`；
- 工具调用事件由后端自己发，不依赖 SDK。

**2. 会话归属与标题：复用 v13，新增 `touchTitle`**

- `sessionId` 有值：进入 SSE 之前调用
  `ChatSessionService.touchTitle(userId, sessionId, question)`；
  - 内部复用 `getOwned`，不存在 / 别人的会话直接抛 `NotFoundException`（404），
    此时还没写 SSE 响应头，Nest 会返回正常 JSON 404；
  - 标题仍为「新对话」时用问题生成标题（空白折叠、>30 字加 `…`），自定义
    标题不覆盖；
- `sessionId` 为空：`sessions.create(userId, { title: titleFromQuestion(question) })`，
  在 SSE 开始前建会话；
- 流结束后统一调用 `sessions.appendTurn(userId, sessionId, question, answer, sources)`：
  - 写 1 条 user 消息 + 1 条 assistant 消息；
  - `updatedAt` 刷新；
  - 与 v13 的落库格式完全一致，不需要改动 `appendTurn`。

**3. 落库边界（流式版）**

| 场景 | HTTP / SSE | 是否落库 | 说明 |
|------|------------|----------|------|
| 空白问题（没有 user 文本） | 200 SSE | 否 | 不建会话、不检索、不调 LLM；输出「请输入问题。」 |
| 未配置 LLM Key（问题非空） | **503 JSON** | 否 | 在 SSE 开始前抛 `ServiceUnavailableException`，与 v13 一致 |
| sessionId 不存在 / 别人的 | **404 JSON** | 否 | 在 SSE 开始前抛出，不泄露会话是否存在 |
| 检索抛错 | 200 SSE | 继续 | 降级为 `hits=[]`、`sources=[]`，仍让 LLM / 联网回答 |
| 检索无命中 | 200 SSE | **是** | prompt 写明知识库没有召回，模型可调用 web_search，结束后正常落库 |
| 上游 LLM 非 2xx / 网络异常 / 流解析异常 | 200 SSE + `error` 事件 | 否 | 写 error 后 finish / `[DONE]`，不调用 `appendTurn` |
| 正常完成（含工具循环） | 200 SSE | **是** | 回答文本 trim 后落库；为空时落「未能生成回答。」 |
| 落库本身抛错 | 不影响已输出流 | 否 | 只记录 warn，仍发送 finish / `[DONE]` |

**4. 流式回答的 sources 过滤规则**

- 检索阶段发出全部 `sources`（`data-sources`）供前端展示检索过程；
- 流结束后对完整回答按 `\[(\d+)\]` 提取引用编号：
  - 有引用 → 只落库被引用的 `persistSources`（按 index 匹配，保持原顺序）；
  - 没有任何合法引用（或只有越界编号）→ 落库 `[]`；
- 注意与 v13 非流式的区别：v13 没有引用时回退「全部召回」；参考实现的
  流式 `onFinish` 没有引用时落库空数组。本版对齐参考流式行为，任务卡中
  明确记录；
- 联网搜索结果不属于 `ChatSource`，不写入消息 `sources` JSONB（模型回答里
  用标题 + 链接说明即可）。

**5. 工具循环：原生 function calling**

- 工具只有一个：`web_search(query: string, count?: 1..10)`；
- 每轮请求体带 `tools: [{ type: 'function', function: { name, description,
  parameters } }]` 与 `tool_choice: 'auto'`；
- 模型响应可能是：
  - 纯 `reasoning_content` / `content` 增量 → 转发事件，结束；
  - `tool_calls` 增量（`index`、`id`、`function.name`、`function.arguments`
    都可能分片）→ 按 index 累积，流结束后发 `tool-input-*`，执行
    `WebSearchService.search`，发 `tool-output-available`；
- 把 assistant 的 `tool_calls` 消息与对应 `role: 'tool'` 结果追加到
  `messages`，再次请求模型；
- **最多调用 4 次模型**（对齐参考 `modelCallLimitMiddleware({ runLimit: 4,
  exitBehavior: 'end' })`）：第 4 次仍返回 tool_calls 时执行/记录后不再
  发起第 5 次请求，直接结束流；
- 工具参数 JSON 可能不合法：降级为 `{}` 并把 error 作为工具输出，不抛异常；
- 未知工具名：返回 `{ error: '未知工具：<name>' }`，同样回填给模型；
- 工具执行异常：捕获并返回 `{ query, items: [], error: message }`。

**6. `RAG_MIN_SCORE`：在 topK 之前按相关性过滤**

修改 `HybridRetrievalService`：

```text
fused = searchHybrid(...)
reranked = reranker.rerank(query, fused, fused.length)   // 注意不是 topK
  ├─ reranked 非空：
  │    minScore > 0 ? filter(hit.score >= minScore) : reranked
  │    └─ slice(0, topK)
  └─ reranked 为 null（未启用 / 失败 / 空结果）→ fused.slice(0, topK)
                                             （RRF 顺序，不应用 minScore）
```

- 环境变量 `RAG_MIN_SCORE` 默认 `0.4`；`0` 表示不过滤；
- 为什么 rerank 要传 `fused.length`：如果只传 `topK`，低分但排在前面的块
  会把真正相关的块挤出候选，再过滤就没人了；
- 日志至少打印 `rerank 总数 / minScore / best / kept / return`，方便排查
  「为什么检索没结果」；
- rerank 返回 null 时是降级路径，不应用阈值（RRF 分数没有 0–1 含义）；
- 同时兼容 rerank 返回体：`body.output?.results ?? body.results ?? []`。

**7. `WebSearchService`（Bocha）**

- 配置：`BOCHA_API_KEY`（缺失时不发请求，返回
  `{ query, items: [], error: '未配置 BOCHA_API_KEY，无法联网搜索' }`）；
- 学习版新增可选 `BOCHA_BASE_URL`（默认 `https://api.bochaai.com`）：
  请求 `${base}/v1/web-search`。参考实现写死域名，学习版留出 base URL 便于
  本地 stub 做 E2E，不配置时与参考完全一致；
- 请求：`POST`，`Authorization: Bearer <key>`，`Content-Type: application/json`，
  body `{ query, freshness: 'noLimit', summary: true, count }`，
  `count` clamp 到 1–10（默认 5）；
- 响应：`code === 200` 且 `data` 存在才算成功；从
  `data.webPages.value` 取 `name` / `url` / `summary` / `snippet` / `siteName`；
  `url` 或 `name` 缺失的条目过滤掉；`snippet = (summary || snippet || '').trim()`；
- 失败不抛异常，统一返回 `{ query, items: [], error }`：
  - 非 2xx：`搜索失败（status）` + 响应文本前 120 字；
  - `code !== 200` 或 `data` 缺失：`msg` 或「搜索接口返回异常」；
  - 网络异常 / JSON 解析失败：错误 message（学习版补充，避免工具调用把
    整条流打挂）；
- 注意日志不要打印 API Key 或完整响应正文。

**8. 权限与 DTO**

- 新路由 `POST /ai/chat/stream` 沿用 `@RequirePermission(PermissionCode.search)`，
  不新增权限种子；
- `ChatStreamDto` 对齐参考实现，兼容 useChat 的 UI Message 格式：

```ts
export class ChatStreamDto {
  @IsArray()
  messages: Array<{
    role?: string;
    parts?: Array<{ type?: string; text?: string }>;
  }>;

  @IsOptional() @IsString()
  sessionId?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10)
  topK?: number;

  @IsOptional() @IsString()
  id?: string;

  @IsOptional() @Allow()
  trigger?: unknown;

  @IsOptional() @Allow()
  messageId?: unknown;
}
```

- 只取**最后一条 role === 'user' 的消息**里 `parts` 中 `type === 'text'` 的
  `text` 拼接后 `trim()`；没有 user 消息 / parts 为空 → 视为空白问题；
- `id` / `trigger` / `messageId` 是 useChat 会随请求发的附加字段，必须用
  `@Allow()` 放行，否则全局 `forbidNonWhitelisted` 会 400；
- 注意 `messages` 是必填数组，缺省 / 非数组 → 400。

### 0.4 与参考实现的关系

| 项目 | 参考实现 `fd96291` | 学习版 v14 |
|------|---------------------|------------|
| 流式协议 | LangChain + `ai` SDK `createUIMessageStream` / `toUIMessageStream` | **原生 `fetch` 读上游 SSE + 手写同名 SSE 事件子集**，不新增依赖 |
| Agent / 工具 | `createAgent` + `tool` + `modelCallLimitMiddleware` | 手写最多 4 轮 function calling 循环，语义一致 |
| 思考内容 | `ChatOpenAI` + 适配包 `reasoning_content` 转换 | 直接解析上游 `delta.reasoning_content`，发 `reasoning-*` 事件 |
| 上游请求体 | `modelKwargs: enable_thinking` | 请求体顶层带 `enable_thinking`；`LLM_ENABLE_THINKING=false` 时不带 |
| `POST /ai/chat/stream` DTO | `messages + sessionId + topK + id + trigger + messageId` | 一致 |
| 无 Key / 会话 404 | 流内 error 事件 / 流内异常 | **开始 SSE 前检查**：无 Key 503、会话不存在 404，避免建立半截会话 |
| 流式失败落库 | `onFinish` 中 `answer \\|\\| '未能生成回答。'` | 上游失败不落库；正常完成但回答为空时落「未能生成回答。」 |
| 引用来源落库 | 有 `[n]` 按引用过滤，否则 `[]` | 一致（注意与 v13 非流式「无引用回退全部」不同） |
| Web 搜索 | Bocha，域名写死 | 同接口；额外支持可选 `BOCHA_BASE_URL`（默认仍为官方域名）用于 E2E stub；网络异常也转成 error 字段 |
| `RAG_MIN_SCORE` | 默认 0.4，rerank 全量后过滤再 topK | 一致；另外对非法数字兜底回 0.4 |
| Rerank 返回体 | `output.results ?? results` | 一致 |
| `touchTitle` | `ChatSessionService.touchTitle` | 一致 |
| 会话列表 / `appendTurn` | 复用 | 不变 |

### 0.5 五条工程原则

1. **流开始前做能返回 HTTP 错误的校验**：空白问题之外的 DTO / 权限 /
   会话归属 / 无 Key，能在写响应头之前处理的就不要变成 SSE error 事件；
2. **上游流解析要容错**：分片可能把一行 JSON 拆成多块，也可能一行里有多个
   `data:` 事件；按行缓冲，空行 / 注释行跳过，`[DONE]` 结束；
3. **事件顺序确定**：`text-start` 必须先于 `text-delta`，`text-end` 后不再
   发同 id 的 delta；工具事件在一次模型调用结束后按 index 顺序发；
4. **失败不落半截**：只有完整拿到回答（或模型正常结束且回答为空）才
   `appendTurn`；任何异常都只记录 warn，不写 user + assistant 半截消息；
5. **密钥不外泄**：日志只打印 status / 长度 / 数量，不打印 API Key、请求头
   或完整上游正文。

---

## 1. 交付范围与目录

```text
.env.example                         # 修改：RAG_MIN_SCORE / LLM_ENABLE_THINKING / BOCHA_*
src/
└── ai/
    ├── ai-stream.service.ts         # 新增：SSE 流式 + 原生 function calling
    ├── web-search.service.ts        # 新增：Bocha 联网搜索
    ├── ai.controller.ts             # 修改：新增 POST /ai/chat/stream
    ├── ai.module.ts                 # 修改：注册两个新 provider
    ├── chat-session.service.ts      # 修改：新增 touchTitle
    ├── hybrid-retrieval.service.ts  # 修改：RAG_MIN_SCORE 过滤
    ├── reranker.service.ts          # 修改：兼容顶层 results
    ├── dto/chat-stream.dto.ts       # 新增：流式请求 DTO
    ├── ai-stream.service.spec.ts    # 新增：流式 / 工具循环单测
    ├── web-search.service.spec.ts   # 新增：Bocha 单测
    ├── hybrid-retrieval.service.spec.ts  # 扩展：阈值 / 全量 rerank
    ├── reranker.service.spec.ts     # 扩展：顶层 results
    └── chat-session.service.spec.ts # 扩展：touchTitle
```

不改数据库表结构（`init.sql` 无变化），不新增权限种子，不改 v13 非流式
`POST /ai/chat` 行为。

---

## 2. T1 配置 + `ChatSessionService.touchTitle`

### 2.1 `.env.example` 追加

在 `RAG_RERANK_MODEL=qwen3-rerank` 后追加：

```dotenv
# rerank 相关度低于此值的块丢掉（0–1）。0 表示不过滤。RRF 降级时不生效。
RAG_MIN_SCORE=0.4
```

在 `AI_CHAT_TIMEOUT_MS` 附近追加：

```dotenv
# 问答流式开启模型思考（qwen-plus 兼容接口 extra enable_thinking）
# LLM_ENABLE_THINKING=true
```

在 `KG_*` 之前或 LLM 配置后追加：

```dotenv
# 联网搜索（Bocha）；不配 Key 时 web_search 返回提示
# BOCHA_API_KEY=
# 学习版可选：自定义 Bocha base URL（本地 stub 验收用），默认 https://api.bochaai.com
# BOCHA_BASE_URL=
```

### 2.2 `ChatSessionService.touchTitle`

在 `appendTurn` 之前新增公共方法：

```ts
/** 仍为默认标题时，用首问覆盖 */
async touchTitle(userId: string, id: string, question: string) {
  const session = await this.getOwned(userId, id);
  if (session.title === DEFAULT_TITLE) {
    session.title = this.titleFromQuestion(question);
  }
  return this.em.save(session);
}
```

要点：

- 第一行就 `getOwned`，别人的 / 不存在的会话统一 404；
- 只有标题仍等于 `DEFAULT_TITLE`（`新对话`）才覆盖；
- 即使标题不需要改也调用一次 `em.save`（与参考实现一致），返回 session。

### 2.3 自测

- 默认标题会话 → 标题变成问题标题（空白折叠 / >30 截断）；
- 自定义标题会话 → 标题不变；
- `findOne` 返回 null → `NotFoundException`，不调用 `save`。

---

## 3. T2 `RAG_MIN_SCORE` + Rerank 兼容

### 3.1 `HybridRetrievalService`

增加字段并在构造函数读取：

```ts
/** rerank relevance_score 下限（0–1）。 */
private readonly minScore: number;

// constructor
const minScore = Number(config.get('RAG_MIN_SCORE', 0.4));
this.minScore = Number.isFinite(minScore) ? minScore : 0.4;
```

修改 `retrieve` 的 rerank 段：

```ts
const reranked = await this.reranker.rerank(trimmed, fused, fused.length);
if (reranked?.length) {
  const kept =
    this.minScore > 0
      ? reranked.filter((hit) => hit.score >= this.minScore)
      : reranked;
  const top = kept.slice(0, topK);
  this.logger.log(
    `检索过滤：rerank=${reranked.length}, minScore=${this.minScore}, ` +
      `best=${reranked[0]?.score?.toFixed(3) ?? '-'}, kept=${kept.length}, return=${top.length}`,
  );
  return top;
}

return fused.slice(0, topK);
```

检查点：

- rerank 第三个参数从 `topK` 改为 `fused.length`；
- 过滤发生在 `slice(0, topK)` 之前；
- `kept` 为空时返回 `[]`（**不要**回退 fused——已有 rerank 结果说明
  阈值判断生效）；
- `reranked` 为 `null` 才走 RRF 降级，降级不应用 minScore；
- `RAG_MIN_SCORE` 配置为 `0` 时不过滤。

### 3.2 `RerankerService`

把 `body.output?.results ?? []` 改为：

```ts
const results = body.output?.results ?? body.results ?? [];
```

其中 `DashScopeRerankResponse` 可补充顶层 `results?: Array<{ index: number;
relevance_score: number }>`（或交叉类型，参考实现写法均可）。

### 3.3 自测

- 默认 0.4：rerank 返回 0.9 / 0.5 / 0.39 / 0.1，topK=2 → 保留 0.9、0.5；
- 全部低于阈值 → 返回 `[]`，不回退 RRF；
- `RAG_MIN_SCORE=0` → 不过滤，按 topK 截断；
- rerank 传参第三个参数为 `fused.length`；
- rerank 返回 null → RRF 结果不受阈值影响；
- rerank 返回体顶层 `results` 也能解析。

---

## 4. T3 `WebSearchService`

新建 `src/ai/web-search.service.ts`，导出：

```ts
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
```

实现步骤：

1. 读取 `BOCHA_API_KEY`，为空直接返回 `error: '未配置 BOCHA_API_KEY，无法联网搜索'`；
2. 读取可选 `BOCHA_BASE_URL`，默认 `https://api.bochaai.com`，拼 `/v1/web-search`；
3. `fetch` POST，带 `Authorization: Bearer key`、`Content-Type: application/json`，
   body `{ query, freshness: 'noLimit', summary: true, count: clamp(count, 1, 10) }`；
   可加 `AbortSignal.timeout(15_000)` 防止外部接口卡死；
4. 非 2xx：读 text（catch 成空串），warn status，返回
   `error: `搜索失败（${response.status}）${detail.slice(0, 120)}``；
5. 解析 JSON，定义最小响应类型：
   `code?: number; msg?: string; data?: { webPages?: { value?: Array<{
   name?: string; url?: string; summary?: string; snippet?: string;
   siteName?: string }> } }`；
6. `code !== 200 || !data` → 返回 `error: json.msg ?? '搜索接口返回异常'`；
7. 遍历 `data.webPages?.value ?? []`，过滤 `url && name`，映射为
   `{ title: name, url, snippet: (summary || snippet || '').trim(), siteName }`；
8. 任意外层异常（网络 / JSON 解析）：warn 错误 message，返回
   `error: message`，不抛出。

自测点：无 Key 不 fetch；请求 URL / Header / body（含 count clamp）正确；
成功解析并过滤缺字段项；非 2xx 截断 120 字；业务 code 异常；网络异常返回
error；不打印 Key。

---

## 5. T4 `ChatStreamDto`

新建 `src/ai/dto/chat-stream.dto.ts`，内容如 §0.3 第 8 条。验收：

- `messages` 缺失 / 不是数组 → 400；
- `topK` 省略 / 1 / 10 通过；0 / 11 / `"abc"` → 400；`"5"` 被
  `@Type(() => Number)` 转成 5 通过；
- `sessionId` 非字符串 → 400；
- `id` 字符串通过、非字符串 → 400；
- `trigger` / `messageId` 任意类型通过（`@Allow()`）；
- 其它未知字段 → 400。

---

## 6. T5 `AiStreamService`（核心业务逻辑，按步骤完成）

> 这是本版最主要的业务逻辑。建议按 6.1 → 6.9 的顺序实现，每完成一段先
> 用 `pnpm build` 检查类型，再写对应单测。

### 6.1 依赖、配置与常量

新建 `src/ai/ai-stream.service.ts`：

```ts
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { HybridRetrievalService } from './hybrid-retrieval.service.js';
import { ChatSessionService } from './chat-session.service.js';
import { WebSearchService } from './web-search.service.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { ChatSource } from './chat.types.js';
import type { ChatStreamDto } from './dto/chat-stream.dto.js';
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

const EXCERPT_LEN = 200;
const MAX_MODEL_CALLS = 4;
const SYSTEM_PROMPT = '...'; // 逐字见下文
```

配置（与 `AiChatService` 同样的 Key 回退顺序与默认值）：

- `apiKey`: `OPENAI_API_KEY` || `LLM_API_KEY` || `DASHSCOPE_API_KEY`，trim 后为空
  表示未配置；
- `baseUrl`: `OPENAI_BASE_URL` || `LLM_BASE_URL` || 默认 DashScope 兼容地址；
- `model`: `MODEL_NAME` || `LLM_MODEL` || `qwen-plus`；
- `timeoutMs`: `AI_CHAT_TIMEOUT_MS`，非法 / ≤0 回 60000；
- `enableThinking`: `config.get('LLM_ENABLE_THINKING') !== 'false'`（默认开）。

系统提示词（对齐参考实现）：

```text
你是企业知识库助手。优先根据「检索到的资料」回答。资料不足、需要时效性或外部公开信息时，调用 web_search。依据资料的陈述句末标 [n]，与资料编号一致。联网结果用标题+链接说明，不要编造。资料不够就明确说不知道。
```

### 6.2 纯函数 / 私有 helper（先写这些，最好独立测）

1. `lastUserText(messages)`：从后往前找 `role === 'user'`，把 `parts` 中
   `type === 'text'` 且 `text` 非空的 text 拼接后 trim 返回；找不到返回 `''`；
2. `titleFromQuestion(question)`：空白折叠、>30 字截断加 `…`（与
   `ChatSessionService` 规则一致；无问题时返回 `新对话` 或调用方已拦截）；
3. `excerpt(content)`：空白折叠，>200 字截断加 `...`；
4. `toSources(hits)`：映射 `ChatSource`（index 从 1 开始，score 用 hit.score）；
5. `buildContext(hits)`：每条 `[n] 标题 / heading\n正文`，正文 >800 字截断加
   `...`，段落之间空两行；
6. `buildPrompt(question, hits)`：
   - 有 hits：`检索到的资料：\n${context}\n\n用户问题：${question}`
   - 无 hits：`知识库没有召回到相关内容。\n\n用户问题：${question}`。

### 6.3 SSE 响应工具

```ts
private writeEvent(res: Response, event: unknown): void {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

private initSse(res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  // express 的 flushHeaders 可能存在，测试 mock 里可选
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
}
```

结束时 `writeEvent(res, { type: 'finish' }); if (!res.writableEnded) res.write('data: [DONE]\n\n'); res.end();`。

### 6.4 入口骨架：校验顺序

```ts
async streamChat(dto: ChatStreamDto, user: AuthUser, res: Response) {
  const question = lastUserText(dto.messages);
  if (!question) {
    this.initSse(res);
    this.writeEvent(res, { type: 'start' });
    this.writeEvent(res, { type: 'text-start', id: 'empty' });
    this.writeEvent(res, { type: 'text-delta', id: 'empty', delta: '请输入问题。' });
    this.writeEvent(res, { type: 'text-end', id: 'empty' });
    this.writeEvent(res, { type: 'finish' });
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  if (!this.apiKey) {
    throw new ServiceUnavailableException(
      '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
    );
  }

  const session = dto.sessionId
    ? await this.sessions.touchTitle(user.userId, dto.sessionId, question)
    : await this.sessions.create(user.userId, { title: titleFromQuestion(question) });

  // 进入 SSE 后任何异常都不能再抛 HTTP 错误，转成 error 事件
  ...
}
```

关键点：

- 空白问题**先于**无 Key 检查：没配 Key 时空白问题仍返回 SSE 提示；
- 无 Key 先于建会话，避免无 Key 时创建空会话；
- sessionId 归属检查在 SSE 头之前，才能返回 HTTP 404；
- 标题 `titleFromQuestion` 用 `dto.sessionId ? touchTitle : create` 保证新旧
  会话都有正确标题。

### 6.5 事件发送顺序（RAG 阶段）

```ts
this.initSse(res);
this.writeEvent(res, { type: 'start' });
this.writeEvent(res, { type: 'data-session', data: { sessionId: session.id } });
this.writeEvent(res, {
  type: 'data-status',
  data: { stage: 'retrieve', text: '正在检索知识库…' },
});

let hits: ChunkHit[] = [];
try {
  hits = await this.retrieval.retrieve(question, dto.topK ?? 5);
} catch (error) {
  this.logger.warn(`RAG 检索失败：${message}`);
}

const sources = this.toSources(hits);
this.writeEvent(res, {
  type: 'data-retrieve',
  data: {
    query: question,
    items: sources.map((s) => ({
      index: s.index,
      documentId: s.documentId,
      documentTitle: s.documentTitle,
      heading: s.heading,
    })),
  },
});
this.writeEvent(res, { type: 'data-sources', data: sources });
for (const src of sources) {
  this.writeEvent(res, {
    type: 'source-document',
    sourceId: src.documentId,
    mediaType: 'text/markdown',
    title: `[${src.index}] ${src.documentTitle}`,
  });
}
```

### 6.6 上游请求体与工具定义

```ts
const WEB_SEARCH_TOOL = {
  type: 'function',
  function: {
    name: 'web_search',
    description:
      '联网搜索（Bocha）。知识库不足、需要最新公开信息或外部资料时再调用。不要用它替代知识库已有内容。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '条数，默认 5',
        },
      },
      required: ['query'],
    },
  },
};
```

请求体：

```ts
{
  model: this.model,
  temperature: 0.2,
  stream: true,
  ...(this.enableThinking ? { enable_thinking: true } : {}),
  messages,
  tools: [WEB_SEARCH_TOOL],
  tool_choice: 'auto',
}
```

`messages` 初始为：

```ts
[
  { role: 'system', content: SYSTEM_PROMPT },
  { role: 'user', content: buildPrompt(question, hits) },
]
```

### 6.7 读上游 SSE：`callModelStream(messages, emit)`

这一步是核心，建议拆成独立私有方法：

1. `fetch(`${baseUrl}/chat/completions`, { method:'POST', headers, body,
   signal: AbortSignal.timeout(timeoutMs) })`；网络异常 / 非 2xx（读 text 前
   200 字用于日志）都抛普通 `Error`，由上层转 error 事件；
2. `response.body` 为空也抛错；
3. 用 `getReader()` + `TextDecoder` 读流，维护 `buffer`：
   - 每次 `decoder.decode(value, { stream: true })` 追加到 buffer；
   - 按 `\n` 切行，保留最后一段不完整行在 buffer；
   - 去掉行尾 `\r`；跳过空行、以 `:` 开头的注释行、非 `data:` 行；
   - `data` 去掉 `data:` 前缀并 trim；等于 `[DONE]` 时结束读取；
   - `JSON.parse` 失败只 warn 并跳过该行（不要中断整条流）；
4. 对每个 chunk 的 `choices[0].delta`：
   - `reasoning_content` 非空 → 确保 `reasoning-start` 已发（id 如
     `reasoning-${callNo}`），发 `reasoning-delta { id, delta }`；如果之前有
     打开的 text 块，先发 `text-end`；
   - `content` 非空 → 确保 `text-start` 已发（id 如 `text-${callNo}`），
     发 `text-delta { id, delta }`；如果之前打开的 reasoning 未关，先发
     `reasoning-end`；同时把 delta 累加到本轮 `contentText`；
   - `tool_calls` 数组 → 按 `tc.index ?? i` 累积到 Map：
     - `id` 首次出现时记录（后续分片一般不带 id，不要覆盖成空串）；
     - `function.name` 直接拼接（可能分片）；
     - `function.arguments` 拼接字符串；
     - 如果当前有打开的 reasoning / text 块，先关闭；
5. 流结束后（含 `[DONE]` 或 reader done），关闭仍打开的 reasoning / text 块；
6. 返回 `{ contentText, toolCalls: Array<{ id, name, arguments }> }`（按 index
   排序；id 缺失时兜底 `call_${index}`）。

常见坑：

- 上游可能把一行 JSON 拆在多个 TCP/SSE 分片，**不能**对每次 read 单独
  `split('\n')` 后丢弃半行；
- 有的实现会发送 `data:{...}`（冒号后无空格），用 `startsWith('data:')` 后
  `slice(5).trim()`；
- `reasoning_content` 与 `content` 的顺序：先思考后正文是常态，但不要假设
  一定不会交替；
- `tool_calls` 的 `index` 可能省略，用数组下标兜底。

### 6.8 工具执行与循环

```ts
let answer = '';
let modelCalls = 0;

while (modelCalls < MAX_MODEL_CALLS) {
  modelCalls += 1;
  const round = await this.callModelStream(messages, (event) => this.writeEvent(res, event));
  answer += round.contentText;
  if (!round.toolCalls.length) break;

  // 组装 assistant tool_calls 消息
  messages.push({
    role: 'assistant',
    content: round.contentText || null,
    tool_calls: round.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.arguments },
    })),
  });

  for (const tc of round.toolCalls) {
    this.writeEvent(res, {
      type: 'tool-input-start',
      toolCallId: tc.id,
      toolName: tc.name,
    });
    this.writeEvent(res, {
      type: 'tool-input-delta',
      toolCallId: tc.id,
      inputTextDelta: tc.arguments,
    });

    let parsed: Record<string, unknown> = {};
    let parseError: string | undefined;
    try {
      const raw = JSON.parse(tc.arguments || '{}') as unknown;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as Record<string, unknown>;
      } else {
        parseError = '工具参数必须是 JSON 对象';
      }
    } catch {
      parseError = '工具参数不是合法 JSON';
    }

    this.writeEvent(res, {
      type: 'tool-input-available',
      toolCallId: tc.id,
      toolName: tc.name,
      input: parsed,
    });

    const output = parseError
      ? { query: '', items: [], error: parseError }
      : await this.runTool(tc.name, parsed);

    this.writeEvent(res, {
      type: 'tool-output-available',
      toolCallId: tc.id,
      output,
    });

    messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: JSON.stringify(output),
    });
  }
  // 第 4 次仍要调工具时，本循环自然结束，不再发起第 5 次模型请求
}
```

`runTool` 要点：

- `name === 'web_search'`：取 `parsed.query` 转字符串 trim；空 query 返回
  `{ query: '', items: [], error: '缺少搜索关键词 query' }`；
- `count`：若提供且能转成有限数字 → clamp 1–10；否则默认 5（或直接调用
  `webSearch.search(query, count)`，服务内部再 clamp）；
- 调用 `this.webSearch.search(query, count)`，捕获异常转为
  `{ query, items: [], error: message }`；
- 其它工具名返回 `{ error: `未知工具：${name}` }`；
- 注意 JSON 序列化 tool 输出，tool 消息 content 必须是字符串。

### 6.9 收尾：落库、finish 与错误处理

正常结束：

```ts
const trimmedAnswer = answer.trim();
const used = new Set(
  [...trimmedAnswer.matchAll(/\[(\d+)\]/g)].map((m) => Number(m[1])),
);
const citedSources = used.size
  ? sources.filter((s) => used.has(s.index))
  : [];

try {
  await this.sessions.appendTurn(
    user.userId,
    session.id,
    question,
    trimmedAnswer || '未能生成回答。',
    citedSources,
  );
} catch (error) {
  this.logger.warn(`流式对话落库失败：${message}`);
}

this.writeEvent(res, { type: 'finish' });
res.write('data: [DONE]\n\n');
res.end();
```

异常处理（进入 SSE 之后）：

```ts
try {
  // 6.5 ~ 6.9
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  this.logger.warn(`流式回答失败：${message}`);
  this.writeEvent(res, { type: 'error', errorText: message });
  this.writeEvent(res, { type: 'finish' });
  if (!res.writableEnded) res.write('data: [DONE]\n\n');
  res.end();
}
```

思考题：

- 为什么 `appendTurn` 放在 `finish` 之前？——客户端收到 `finish` / `[DONE]`
  后马上查历史消息，应该能读到这一轮；放前面代价只是结束前多一次 DB 写入。
- 为什么不用把 web 搜索结果放进 `persistSources`？——`ChatSource` 是知识库
  文档来源形状（documentId / heading / excerpt / score），联网结果是 url，
  形状不同；前端从 tool-output 事件渲染，历史消息只保留知识库引用。
- 如果客户端中途断开连接，会怎样？——`res.write` 不再有效，但上游 fetch
  仍可能继续读到结束并落库；本版不做 AbortController 级联（见 §12）。

### 6.10 T5 自测与思考题

至少验证：

1. 空白 messages → 只有 start / text（请输入问题。）/ finish，不建会话、不
   检索、不 fetch；
2. 无 API Key → 抛 503，不建会话、不检索、不 fetch；
3. 用别人的 sessionId → 抛 404（由 `touchTitle`），不写 SSE 头；
4. 正常 RAG：事件顺序 start → data-session → data-status → data-retrieve →
   data-sources → source-document → reasoning-start/delta/end →
   text-start/delta/end → finish → [DONE]；
5. 上游分片把一行拆开、或一行里有多个 data（按你的实现契约）能正确解析；
6. 回答 `[2]` → appendTurn sources 只含 index 2；回答无 `[n]` → sources=[]；
7. 上游非 2xx / fetch reject → error 事件 + finish + [DONE]，不 appendTurn；
8. tool_calls 分片累积 → 工具执行 → 第二次模型请求 messages 含 assistant
   tool_calls 与 role=tool；最终回答落库；
9. 工具始终返回 tool_calls → 最多 4 次 fetch，无死循环；
10. `LLM_ENABLE_THINKING=false` 时请求体没有 `enable_thinking`，默认时有且
    为 true。

---

## 7. T6 Controller 与 Module

### 7.1 `AiController`

- 引入 `Res` 与 `type { Response } from 'express'`；
- 注入 `private readonly aiStream: AiStreamService`；
- 新增路由（放在 `chat` 附近）：

```ts
/** SSE 流式作答：RAG + 原生 function calling（web_search） */
@Post('ai/chat/stream')
@RequirePermission(PermissionCode.search)
streamChat(
  @Body() dto: ChatStreamDto,
  @CurrentUser() user: AuthUser,
  @Res() res: Response,
) {
  return this.aiStream.streamChat(dto, user, res);
}
```

注意 `@Res()` 后 Nest 不会自动发送响应，由 Service 负责 `res.end()`；但在
`@Res()` 之前抛出的异常仍由 Nest 异常层处理。

### 7.2 `AiModule`

providers 增加 `AiStreamService`、`WebSearchService`。

### 7.3 验收

```bash
pnpm build
```

- 路由存在、权限守卫生效；
- 流式请求不被 Nest 默认 JSON 序列化拦截。

---

## 8. T7 单元测试 + build / lint / test

### 8.1 新增 `web-search.service.spec.ts`

至少覆盖（≥ 8 条）：

1. 无 Key 返回 error 且不 fetch；
2. 请求 URL（含自定义 `BOCHA_BASE_URL`）/ Authorization / body 正确，count
   默认与 clamp（0→1、20→10）；
3. 成功解析 items、过滤缺 url/name、summary 优先于 snippet、trim；
4. `siteName` 透传；
5. 非 2xx 返回 `搜索失败（status）` 且 detail 截断 120；
6. `code !== 200` 返回 `msg`；`code=200` 但无 data 返回默认 error；
7. fetch reject 返回 error，不抛异常；
8. 响应 JSON 解析失败返回 error。

### 8.2 新增 `ai-stream.service.spec.ts`

需要构造一个假的 `Response` mock（记录 `status` / `setHeader` / `write` /
`end` / `writableEnded`，从 `write` 参数解析 SSE 事件），以及一个返回
`ReadableStream` 的 fetch mock。至少覆盖（≥ 12 条）：

1. 空白问题：输出提示文本；不调 sessions / retrieval / fetch；
2. 没有 user 消息（只有 assistant）也按空白处理；
3. lastUserText 取最后一条 user、合并多个 text part、忽略非 text part；
4. 无 Key 抛 503，不建会话、不检索、不 fetch；
5. 新会话：create 标题来自问题（含 >30 截断 / 空白折叠），事件含
   data-session + data-retrieve + data-sources + source-document；
6. 已有 sessionId：调用 touchTitle；不存在时异常向上抛（不写 SSE）；
7. 正常流：content 分片拼接为完整 answer；reasoning_content 输出 reasoning
   事件；finish / [DONE] 顺序；appendTurn 参数正确；
8. 引用过滤：回答 `[2]` → 只落 index 2；无引用 / 越界 → `[]`；
9. 检索异常：降级无 hits，prompt 含「知识库没有召回到相关内容」；
10. 上游非 2xx / 网络错误：error 事件 + finish，不 appendTurn；
11. 工具调用：第一轮 tool_calls 分片 → tool-input-start/delta/available +
    tool-output-available；第二轮请求 messages 含 assistant tool_calls 和
    role=tool；最终回答累积并落库；
12. 工具参数非法 JSON / 未知工具名 / webSearch 抛错：输出对应 error，循环
    仍能结束；
13. 循环上限：连续 tool_calls 最多发起 4 次 fetch；
14. enable_thinking 默认请求体含 true，`LLM_ENABLE_THINKING=false` 时不含；
15. 落库抛错：仍发送 finish / [DONE]。

### 8.3 扩展既有 spec

- `chat-session.service.spec.ts`：touchTitle 3 条（默认标题覆盖、自定义保留、
  404 不保存）；
- `hybrid-retrieval.service.spec.ts`：更新「reranker 返回重排结果」断言
  （第三个参数改为候选总数），新增默认阈值过滤、全低于阈值返回空、
  minScore=0 不过滤、minScore 非法值兜底、rerank null 仍 RRF 等；
- `reranker.service.spec.ts`：新增顶层 `results` 返回体解析。

> 目标：全量测试从基线 **299 条 / 29 个文件** 增加到 **≥ 330 条 / 31 个文件**。

### 8.4 全量检查

```bash
cd /d/AI-agent/knowledge-hub-learning
pnpm build
pnpm lint
pnpm test
```

验收：build 通过；lint 只允许既有 5 条 `document.service.ts` 告警；新文件
0 告警；test 全绿且数量达标。

---

## 9. T8 端到端验收 + 清理 + 文档 / 画布

### 9.1 准备（全部使用进程环境变量，不读 / 不打印 `.env`）

启动三个本地 stub（Node 脚本，临时目录，验收后删除）：

1. **LLM stub（4011）**，`POST /v1/chat/completions`：
   - `stream !== true`：返回 JSON `这是 stub 回答 [1]。`；
   - `stream === true`：
     - 请求 messages 最后一条是 `role: 'tool'`：根据 tool content 是否含
       `测试网页` / `未配置 BOCHA_API_KEY` 返回相应最终回答（也走 SSE 分片）；
     - 否则问题 prompt 含「联网」：返回分片 `tool_calls`（`web_search`，
       arguments 拆成两段）；
     - 否则：先发 `reasoning_content` 分片，再发 `content` 分片
       （如 `根据资料，` + `答案如下 [1]。`）；
   - 同时提供调用计数重置接口，用于断言无 Key / 空白问题不调 LLM。
2. **Bocha stub（4012）**，`POST /v1/web-search`：
   - 校验并记录 `Authorization` / body；
   - 返回 `{ code: 200, data: { webPages: { value: [
     { name: '测试网页', url: 'https://example.com/a', summary: '网页摘要',
       siteName: '示例站' },
     { name: '缺少链接的条目' } ] } } }`。
3. **Rerank stub（4013）**，`POST /api/v1/services/rerank/text-rerank/text-rerank`：
   - 记录请求 body（尤其 `parameters.top_n` 与 `input.documents.length`）；
   - 返回**顶层** `{ results: documents.map((_, i) => ({ index: i,
     relevance_score: i === 0 ? 0.95 : i === 1 ? 0.85 : 0.1 })) }`，同时验证
     `RAG_MIN_SCORE=0.4` 过滤与顶层 results 兼容。

启动应用：

```bash
# 主应用 3100：LLM / Bocha / rerank 都指向 stub
OPENAI_API_KEY=test-key \
OPENAI_BASE_URL=http://127.0.0.1:4011/v1 \
MODEL_NAME=stub-model \
BOCHA_API_KEY=test-bocha \
BOCHA_BASE_URL=http://127.0.0.1:4012 \
RAG_RERANK_ENABLED=true \
RERANK_API_KEY=test-rerank \
RERANK_BASE_URL=http://127.0.0.1:4013 \
RAG_MIN_SCORE=0.4 \
PORT=3100 \
DOCUMENT_REQUIRE_APPROVAL=false \
EMBEDDING_PROVIDER=mock \
KG_EXTRACTION_PROVIDER=mock \
node dist/main.js

# 无 LLM Key 变体 3101
OPENAI_API_KEY= LLM_API_KEY= DASHSCOPE_API_KEY= \
BOCHA_API_KEY=test-bocha BOCHA_BASE_URL=http://127.0.0.1:4012 \
RAG_RERANK_ENABLED=false PORT=3101 \
DOCUMENT_REQUIRE_APPROVAL=false EMBEDDING_PROVIDER=mock KG_EXTRACTION_PROVIDER=mock \
node dist/main.js

# 有 LLM Key 但无 Bocha Key 变体 3102
OPENAI_API_KEY=test-key OPENAI_BASE_URL=http://127.0.0.1:4011/v1 \
MODEL_NAME=stub-model \
BOCHA_API_KEY= BOCHA_BASE_URL=http://127.0.0.1:4012 \
RAG_RERANK_ENABLED=false PORT=3102 \
DOCUMENT_REQUIRE_APPROVAL=false EMBEDDING_PROVIDER=mock KG_EXTRACTION_PROVIDER=mock \
node dist/main.js
```

登录基线账号 `admin` / `reviewer` / `user`（密码 `123456`），创建并发布
公开测试文档（可复用 `test-files/rag-onboarding.json`），等待 MQ 完成、
`kh_chunk` 有该文档分块。

### 9.2 用例矩阵（目标 ≥ 110 项断言）

```text
鉴权与权限（≥ 10）
  - 无 token POST /ai/chat/stream → 401
  - admin / reviewer / user → 200 text/event-stream
  - 临时回收 user 的 search 权限（按 role_id + permission_id 动态查实际绑定 id，当前库为雪花 id）→
    POST /ai/chat/stream → 403；恢复后 → 200，角色绑定数回到 11
  - 恢复后会话列表 / 非流式 chat / /rag/search 仍正常

DTO 校验（≥ 10）
  - 缺 messages / messages 非数组 → 400
  - topK=0 / 11 / "abc" → 400；"5" 通过
  - sessionId=123 → 400；id=123 → 400
  - 未知字段 foo → 400
  - trigger / messageId 任意类型通过（例如 null / 对象）

SSE 主链路与落库（≥ 30）
  - 响应头 Content-Type 含 text/event-stream；Cache-Control 含 no-cache
  - 原始 SSE 文本包含 data: [DONE]，每行 data: 均可 JSON.parse（除 [DONE]）
  - 事件顺序：start → data-session → data-status(retrieve) →
    data-retrieve → data-sources → source-document × N →
    reasoning-start/delta/end → text-start/delta/end → finish
  - data-retrieve.items 每项字段 = index/documentId/documentTitle/heading；
    data-sources 每项 = index/documentId/documentTitle/heading/excerpt/score；
  - source-document 的 sourceId 与文档 id 一致、title=[n] 标题；
  - 文本增量拼接 = 「根据资料，答案如下 [1]。」（思考内容不混入正文）
  - 自动建会话：kh_ai_session 新增 1 条，title 来自问题（>30 字 / 空白折叠）；
    浏览器返回的 data-session.sessionId 与 DB 一致
  - kh_ai_message 正好 2 条：user(content=trim 问题, sources IS NULL) +
    assistant(content=完整回答, sources JSONB 数组)；
    assistant.sources 与响应 data-sources 被引用项一致（[1] 只留 index 1）
  - 同 sessionId 再发一轮（回答改成不含 [n] 或新问题）→ 同一 sessionId，
    消息变 4 条、顺序 user/assistant 交替、updatedAt 刷新、列表排最前；
    回答无 [n] 时第二轮 assistant.sources 为 NULL
  - 已有默认标题会话 touchTitle 覆盖；自定义标题保留
  - 空白问题（messages 无 user / parts 都是非 text / 只有空白）→
    SSE 提示「请输入问题。」，不建会话、不增消息、LLM 调用数不变
  - 用别人的 sessionId（admin 的给 user / reviewer 互相）→ 404 JSON，
    SSE 头不出现，无新会话 / 消息；不存在的 sessionId → 404
  - 会话历史消息接口能读到流式落库的 2 / 4 条消息

联网搜索工具循环（≥ 20）
  - 问题含「联网」→ 事件流出现 tool-input-start / tool-input-delta /
    tool-input-available / tool-output-available
  - tool-input-available.input 为 { query, count: 2 }（分片 JSON 正确拼回）
  - Bocha stub 收到 1 次请求：URL /v1/web-search、Authorization
    Bearer test-bocha、body.query / freshness=noLimit / summary=true / count=2
  - tool-output-available.output.items 只含「测试网页」一条（缺 url 的过滤），
    字段 title/url/snippet/siteName 正确
  - 第二次 LLM 请求 messages 包含 assistant.tool_calls 与 role=tool 消息
  - 最终正文来自第二轮模型输出，正确落库（user + assistant 2 条）
  - 主应用一轮最终回答含 [1] 时 sources 落库按引用过滤
  - 3102（无 BOCHA Key）：tool-output-available.output.error 含
    「未配置 BOCHA_API_KEY」，Bocha stub 未被调用，模型仍产出最终回答并落库
  - 同一轮不重复 / 无限调用：LLM 请求次数符合预期（含工具轮 = 2 次）

无 Key / 异常变体（≥ 10）
  - 3101 非空问题 → 503 JSON（非 SSE），不建会话、不增消息、LLM 调用数不变
  - 3101 空白问题 → SSE 请输入问题。（空白检查先于 Key 检查）
  - 3101 v13 会话 CRUD / 非流式无命中话术仍正常
  - 主应用问题含「触发失败」→ 上游 LLM 500 → SSE error 事件 + finish +
    [DONE]，不落库（会话 / 消息数不变）
  - 检索无命中（删除测试文档、ES 清空后）：prompt 含
    「知识库没有召回到相关内容」，仍正常生成回答并落库，sources 为空
  - Rerank / minScore：/rag/search 只返回分数 ≥ 0.4 的块；rerank stub
    收到 top_n = documents.length；返回顶层 results 被正确解析

回归（≥ 15）
  - v13：POST /ai/chat 非流式返回 { sessionId, answer, sources }，
    引用与落库正常
  - v13：GET/POST /ai/sessions、GET messages、PATCH、DELETE 正常
  - v11：POST /rag/search 命中；v10：GET /documents、/graph/nodes、
    /graph/edges；v12：GET /graph/overview；v7：GET /auth/me 与无 token 401
  - v11 hybrid：检索有命中时 /rag/search 仍返回合法 [n] 与摘录截断

清理与基线（≥ 10）
  - 删除全部本次测试会话；kh_ai_session / kh_ai_message 归零
  - 软删测试文档并等待 MQ：PG 无活跃文档；ES kh_chunk / kh_document=0；
    Neo4j 节点数 0
  - 角色绑定 / 权限 / 用户 / 团队基线：11 / 17 / 3 活跃用户 / 2 团队 / 3 成员
  - 杀掉 3100 / 3101 / 3102 / 4011 / 4012 / 4013 进程，端口释放
  - 临时 E2E 脚本、日志、渲染图删除
```

### 9.3 清理清单

1. 删除测试会话（通过 DELETE 接口或按测试 ID 清理），确认两张表回到 0 行；
2. 软删测试文档，确认 PG 活跃文档 0、ES `kh_chunk` / `kh_document` 0、
   Neo4j 节点 0；
3. 角色绑定恢复 11，权限 17，活跃用户 3，团队 2，成员 3；
4. 杀掉全部应用与 stub 进程，确认端口释放；
5. 删除临时 E2E 脚本 / 日志；
6. 更新 `PROGRESS.md`：路线图 v14 `[x]`、当前任务 v14 完成、T1–T8 勾选、
   E2E 统计；
7. 更新画布：阶段 C 版本行 v14 标记 ✅，v14 区块放到 v13 下方（标题 /
   流程 / 规则 / 任务 / E2E / 页脚），真实换行、测量 0 溢出、推送后重拉验证；
8. 等用户说「v14 完成了」再 commit + tag `learn-v14` + docs commit
   （不要提前 commit，不 push 远端）。

---

## 10. 推荐实现顺序

```text
T1 .env.example + ChatSessionService.touchTitle → pnpm build
T2 HybridRetrievalService RAG_MIN_SCORE + Reranker 顶层 results → pnpm build
T3 WebSearchService → pnpm build（先写单测验证）
T4 ChatStreamDto → pnpm build
T5 AiStreamService（helper → SSE 工具 → 上游解析 → 工具循环 → 落库/异常）→ build
T6 Controller 新路由 + Module providers → pnpm build
T7 新增 web-search.spec / ai-stream.spec，扩展 session / retrieval / reranker spec → build/lint/test
T8 启动三个 stub + 3100 / 3101 / 3102 → E2E 矩阵 → 清理 → PROGRESS / 画布
```

每完成一个 T 先跑 `pnpm build`。**不要提前 commit**，等用户验收并说
「v14 完成了」再收尾提交。

---

## 11. 验收清单

- [x] `.env.example` 增加 `RAG_MIN_SCORE` / `LLM_ENABLE_THINKING` / `BOCHA_*`；
- [x] `ChatSessionService.touchTitle`：默认标题覆盖、自定义保留、归属 404；
- [x] `HybridRetrievalService` 对 rerank 全量结果按 `RAG_MIN_SCORE` 过滤后再
      topK；`0` 不过滤；rerank null 时 RRF 降级不受影响；
- [x] `RerankerService` 同时兼容 `output.results` 与顶层 `results`；
- [x] `WebSearchService` 实现 Bocha 搜索，缺失 Key / 非 2xx / 业务异常 /
      网络异常都返回 error 不抛出；支持可选 `BOCHA_BASE_URL`；
- [x] `ChatStreamDto` 校验 `messages` / `sessionId` / `topK` / `id`，放行
      `trigger` / `messageId`；
- [x] `AiStreamService` 原生 SSE 输出事件协议（start / data-* /
      source-document / reasoning-* / text-* / tool-* / error / finish /
      `[DONE]`），不引入 LangChain / AI SDK；
- [x] 流开始前完成空白问题、无 Key 503、会话归属 404 判断；空白不建会话，
      无 Key 不建会话；
- [x] 原生 function calling：web_search 工具、分片 tool_calls 累积、最多 4 轮
      模型调用、工具异常 / 非法参数 / 未知工具降级；
- [x] 流结束后复用 `appendTurn` 落库；引用 `[n]` 过滤 sources，无引用落 `[]`；
      上游失败不落库；
- [x] `POST /ai/chat/stream` 挂 `search` 权限；Module 注册新 provider；
- [x] 单元测试新增后全绿（总数 ≥ 330 / 文件 31）；build 通过；lint 仅剩既有
      5 条告警；
- [x] E2E ≥ 110 项断言通过（含权限、DTO、SSE 事件顺序、落库、工具循环、
      无 Key / 无 Bocha Key 变体、RAG_MIN_SCORE、v7/v10/v11/v12/v13 回归）；
- [x] 清理干净、数据库基线恢复、PROGRESS 与画布同步。

E2E 结果：327 项断言全部通过（失败 0）——基线 11、进程 4、登录 6、测试文档准备 14、鉴权与权限 20、DTO 12、SSE 主链路 41、同会话第二轮 15、touchTitle 8、超长标题 3、空白问题 17、跨用户/不存在会话 404 8、工具调用循环 27、无 Bocha Key 9、无 LLM Key 11、上游失败 6、Rerank/minScore 10、回归 40、删除后无命中 27、清理与基线 38。清理后：PG 活跃文档 0 / 会话 0 / 消息 0，ES kh_chunk 与 kh_document 0，Neo4j 节点 0，11 角色绑定 / 17 权限 / 3 活跃用户 / 2 团队 / 3 成员；3100/3101/3102/4011/4012/4013 端口全部释放；临时 E2E 脚本与日志已删除。

## 12. 已知限制与 v15 交接

1. **流式响应未接入 ACL**：v14 的 `HybridRetrievalService.retrieve` 仍只有
   `search` 功能权限门，没有 chunk 级 ACL；v15 会把 `user` / scope 传进
   `retrieve`，同时覆盖 `/rag/search`、`/ai/chat`、`/ai/chat/stream`。
2. **不处理多轮上下文**：流式 prompt 只用当前问题；历史消息不喂给 LLM，
   查询改写 / 短期记忆留给 v16。
3. **单轮检索，不是 Agent 循环**：本版只做「检索一次 + 可调用 web_search」，
   没有检索充分性评估、查询改写、多轮检索；这些留给 v16 / v17。
4. **客户端断开不取消上游**：`req.on('close')` / `AbortController` 未接入，
   浏览器关闭后上游 LLM 请求可能继续跑完并照常落库；后续可接
   `res.on('close')` 主动 abort 并在中断时跳过落库。
5. **工具循环上限固定 4**：硬编码 `MAX_MODEL_CALLS = 4`，没有配置项；第 4 次
   模型仍返回 tool_calls 时会执行工具但不再请求模型，最终回答可能为空，
   会落「未能生成回答。」。
6. **思考内容不落库**：`reasoning_content` 只作为 SSE 事件转发，不保存进
   消息表；历史消息只存最终正文和引用来源。
7. **联网结果不写入 `ChatSource`**：web_search 结果只通过
   `tool-output-available` 事件给前端，消息 `sources` 仅保留知识库引用；
   刷新历史消息不会恢复网页列表。
8. **Bocha 返回结构无分页 / 时效参数**：固定的 `freshness: 'noLimit'`、
   `summary: true`、count 1–10；没有结果去重、缓存和配额控制。
9. **SSE 协议是参考子集**：不是完整 AI SDK UI Message Stream（不含
   `start-step` / `finish-step` / `message-metadata` 等事件）；若以后前端
   直接接 AI SDK，需要补事件或改回 SDK。
10. **多实例 / 代理注意事项**：依赖 `X-Accel-Buffering: no` 与
    `Cache-Control: no-cache, no-transform`，部署在 Nginx 时仍需确认关闭
    响应缓冲；本版未做心跳事件（长检索期间可能被中间层判定空闲）。
11. **`appendTurn` 仍是两步写入**：v13 遗留的无事务问题在流式路径同样存在；
    会话 + 两条消息不是原子事务。
12. **v15 交接**：给 `retrieve` 增加 `user?: AuthUser` 并构造 scope 传入
    `searchHybrid`；`/ai/chat`、`/ai/chat/stream`、`/rag/search` 三个入口都
    要传 `@CurrentUser()`，并回归无权限 / 跨团队场景。
