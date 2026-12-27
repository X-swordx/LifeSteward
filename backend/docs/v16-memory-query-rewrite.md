# v16 · 短期 / 长期记忆 + 查询改写

> 目标：v15 已经让 `/rag/search`、`/ai/chat`、`/ai/chat/stream` 全链路带上
> ACL，但对话仍然「每一轮都是新问题」：
>
> 1. 追问（「那这个找谁？」）直接拿去检索，指代消不掉，容易查空或漂移；
> 2. 同一会话里模型看不到上一轮聊了什么，回答不连贯；
> 3. 换一个会话后，用户的身份 / 偏好 / 本轮任务上下文全部丢失。
>
> 本版补上三层对话上下文能力：
>
> - **短期记忆（Redis 热窗口）**：同一会话最近 N 条 human/ai 工作消息缓存在
>   Redis，miss 时从 Postgres 会话消息回填；普通 / 流式对话都维护；
> - **查询改写**：有历史时先让 LLM 把当前问题改写成独立短查询，并判断是否
>   需要检索（寒暄 / 致谢不检索）；失败或无 Key 回退原问题；
> - **长期记忆（Mem0 REST）**：LLM 分类本轮是否写入 user 层（跨会话身份 /
>   偏好 / 约束）或 session 层（当前会话任务 / 进度 / 待办）；写入与检索都
>   走 Mem0 REST；未配置 `MEM0_API_KEY` 时全部跳过；记忆只作背景，制度以
>   本轮检索资料为准。
>
> 参考提交是后端 `15d4a2d v16`。参考实现基于 LangChain + `mem0ai` SDK；
> 学习版沿用 v11 / v14 的做法，**全部用原生 `fetch` + 现有 `RedisService`，
> 不引入 LangChain / AI SDK / `mem0ai` 依赖**，行为契约与参考实现对齐。

## 0. 先理解：v15 之后还缺什么

### 0.1 三个缺口

```text
1. 没有对话上下文：
   - AiChatService.chat / AiStreamService.streamChat 只把「当前问题」拼进
     prompt；kh_ai_message 虽然落库了，但从不读取；
   - 追问「那这个找谁？」带着指代直接进 ES，检索结果会漂移或为空；
   - 同会话第二轮模型看不到第一轮，用户让它「先别展开 X」也记不住。
2. 没有跨会话记忆：
   - 用户说「我是成都研发中心后端，以后回答尽量短」只留在这一轮；
   - 新开会话后身份 / 偏好全部丢失；
   - 当前会话的临时任务（「这次只看差旅住宿上限」）又不应污染新会话。
3. 没有寒暄分流：
   - 「好的谢谢」也走检索；知识库无命中时非流式直接回
     「知识库里没有相关内容。」，体验突兀；
   - 需要先判断 needRetrieve，寒暄时可以跳过检索直接回应。
```

### 0.2 本版方案总览

```text
POST /ai/chat 或 POST /ai/chat/stream（已登录 + search 权限）
  ▼
ChatSessionService：拿到 / 创建 session（归属校验 404）
  ▼
loadWorkingHistory(userId, sessionId)
  ├─ ChatShortMemoryService.tryLoad → Redis key
  │    `${prefix}:${userId}:${sessionId}:messages`
  │    命中：返回 WorkingMessage[]（只含 user / assistant 原文）
  └─ miss：ChatSessionService.listRecentMessages(userId, sessionId, windowSize)
       → dbRowsToMessages(rows) → ChatShortMemoryService.save 回填 Redis
  ▼
ChatQueryRewriteService.rewrite(question, history)
  ├─ 无历史 / 无 LLM Key / 失败 → { query: question, needRetrieve: true }
  └─ LLM JSON：{ standalone_query, need_retrieve }
       → { query: standalone_query, needRetrieve: need_retrieve }
  ▼
Promise.all([
  needRetrieve ? HybridRetrievalService.retrieve(plan.query, topK, user) : [],
  ChatLongMemoryService.search(userId, sessionId, plan.query)
])
   ├─ 检索失败（仅流式）：warn → []
   └─ Mem0 失败：warn → { user: [], session: [] }
  ▼
组装 LLM messages：
  system（更新后的助手提示词）
  [system 长期记忆块（buildSystemMessage）]
  ...history（WorkingMessage[] → user / assistant）
  user（有检索资料：资料 + 用户问题；需要检索但无命中：无召回 + 用户问题；
        不需要检索：仅 用户问题）
  ▼
非流式 /ai/chat：
  - needRetrieve && 无命中 → 固定「知识库里没有相关内容。」（仍落库 / 写记忆）
  - 否则调 LLM
流式 /ai/chat/stream：
  - 有历史时先发 data-status { stage: 'rewrite', text: '正在理解问题…' }
  - needRetrieve 时发 data-status { stage: 'retrieve', text: '正在检索知识库…' }
  - data-retrieve.query 使用改写后的 plan.query
  - 始终走模型（是否调用 web_search 由工具循环决定）
  ▼
收尾（有 user 且 session 时）：
  sessions.appendTurn(...)
  shortMemory.appendTurn(userId, sessionId, history, question, finalAnswer)
  void longMemory.rememberTurn(userId, sessionId, question, finalAnswer)
  ▼
删除会话 DELETE /ai/sessions/:id：
  DB 删消息 / 会话 + shortMemory.clear + longMemory.clearSession
```

### 0.3 关键契约与边界

1. **短期记忆只存工作消息**：只保存 `user` / `assistant` 原文，不保存检索资料、
   思考内容、长期记忆系统消息；Redis value 是 JSON 数组
   `[{"role":"user","content":"..."}, ...]`，顺序为时间正序。
2. **Redis 只是热窗口**：key 为
   `${CHAT_SHORT_MEMORY_KEY_PREFIX}:${userId}:${sessionId}:messages`，
   默认前缀 `kh:chat`、TTL 86400s、最多 20 条（只保留最后 N 条）。
   `tryLoad` 在 key 不存在 / 非数组 / Redis 异常时返回 `null`（异常只 warn），
   调用方回退 Postgres `listRecentMessages` 并在有历史时 `save` 回填；
   `save` / `clear` 失败也只 warn，不影响对话。
3. **Postgres 仍是历史真相源**：`listRecentMessages` 先 `getOwned` 校验归属
   （别人的 / 不存在的会话 404），按 `createdAt DESC, id DESC` 取最近 `limit`
   条再 `reverse()` 成时间正序。
4. **改写是增强不是依赖**：没有历史、没有 LLM Key、请求失败、返回非 JSON、
   字段缺失 / 类型不对，都回退 `{ query: question, needRetrieve: true }`，
   绝不阻断检索与问答。改写后的 query 仍必须带同一个 `user` 调
   `retrieve(query, topK, user)`，不能绕过 v15 ACL。
5. **寒暄分流只在 `needRetrieve=false` 时生效**：
   - 非流式：跳过检索；`hits=[]` 且 `needRetrieve=false` 时不走
     「知识库里没有相关内容。」固定话术，继续调 LLM 回应；
   - 流式：跳过检索但不跳过模型；prompt 用 `用户问题：<q>`，不出现
     「知识库没有召回到相关内容」。
6. **长期记忆（Mem0 REST，原生 fetch）**：
   - 未配置 `MEM0_API_KEY` 时全部跳过（启动 warn 一次「未配置 MEM0_API_KEY，
     跳过长期记忆」），chat 流程不发任何 Mem0 请求；
   - 写入分类需要同时有 Mem0 Key 与 LLM Key（分类器也是 LLM）；分类失败 /
     写入失败只 warn；
   - 写入只抽取**用户说的话**（assistant 回答只给分类器判断，不作为记忆
     内容），`custom_instructions` 明确禁止保存制度条文 / 流程 / 负责人 /
     系统名 / 引用编号；
   - user 层 filter `{ user_id: userId }`，session 层 filter
     `{ AND: [{ user_id: userId }, { run_id: sessionId }] }`；
   - `buildSystemMessage` 把命中拼成 `【用户长期记忆】` / `【当前会话记忆】`
     两块，并带固定尾注
     「以上仅作背景，制度/流程以本轮检索资料为准，不要用记忆替代文档。」；
   - `rememberTurn` 是异步补充：调用方不等待（`void`），失败不影响本轮回答；
   - 删除会话时清 session 层记忆（`run_id = sessionId`），不动 user 层。
7. **LLM 结构化输出用 JSON 文本**：学习版不引入 LangChain structured output，
   改写器 / 分类器都走 OpenAI 兼容 `/chat/completions`，
   `response_format: { type: 'json_object' }`，prompt 写明 JSON 字段，解析时
   用 `zod` 校验；支持去掉 ```json 代码围栏。
8. **不改数据库、不新增依赖、不改既有接口形状**：沿用 `kh_ai_session` /
   `kh_ai_message`；`package.json` 不改（`zod` 已在依赖中）；`/ai/chat` /
   `/ai/chat/stream` 请求与响应形状不变（新增的是可选 `data-status` rewrite
   事件与 `data-retrieve.query` 为改写后 query）；`.env.example` 新增 v16
   配置项。

---

## 1. 交付范围与目录

```text
.env.example                               # 修改：短期记忆 / 改写 / Mem0 配置
src/
├── ai/
│   ├── chat-memory.util.ts                # 新增：WorkingMessage、DB 行转换、改写上下文压缩
│   ├── chat-json.util.ts                  # 新增：提取 completion content、解析 JSON 对象
│   ├── chat-short-memory.service.ts       # 新增：Redis 热窗口
│   ├── chat-query-rewrite.service.ts      # 新增：追问改写 + needRetrieve
│   ├── chat-long-memory.service.ts        # 新增：Mem0 REST + 记忆分类 / 检索 / 清理
│   ├── chat-session.service.ts            # 修改：listRecentMessages；remove 清短期 + 会话层长期记忆
│   ├── ai-chat.service.ts                 # 修改：历史 / 改写 / 长期记忆 / 新 system prompt / 落记忆
│   ├── ai-stream.service.ts               # 修改：同上 + rewrite 状态事件 / messages 历史 / 落记忆
│   └── ai.module.ts                       # 修改：注册三个新 provider

单测（新增 / 扩展）：
├── src/ai/chat-memory.util.spec.ts        # 新增
├── src/ai/chat-json.util.spec.ts          # 新增（或并入 chat-memory.util.spec）
├── src/ai/chat-short-memory.service.spec.ts
├── src/ai/chat-query-rewrite.service.spec.ts
├── src/ai/chat-long-memory.service.spec.ts
├── src/ai/chat-session.service.spec.ts    # 扩展：构造依赖、listRecentMessages、remove 清理
├── src/ai/ai-chat.service.spec.ts         # 扩展：历史 / 改写 / 记忆 / 回落
└── src/ai/ai-stream.service.spec.ts       # 扩展：同上 + SSE 状态与消息顺序

文档（新增）：
└── docs/v16-memory-query-rewrite.md
```

不改 `init-scripts/postgresql/init.sql`，不改任何 DTO / Controller 路由，
不改 v11 / v13 / v14 / v15 既有响应字段含义。

---

## 2. T1 配置 + 工作消息 / JSON 工具

### 2.1 `.env.example`

把 Redis 区块注释改为「密码重置验证码、对话短期记忆热窗口」，并新增：

```dotenv
# 对话短期记忆：Redis 热窗口，miss 时从 Postgres 回填。TTL 到期不丢历史，只是下次从库加载。
CHAT_SHORT_MEMORY_TTL_SECONDS=86400
CHAT_SHORT_MEMORY_MAX_MESSAGES=20
# CHAT_SHORT_MEMORY_KEY_PREFIX=kh:chat

# 检索改写：追问消解指代后再搜。超时或失败回退原问题。
# AI_QUERY_REWRITE_TIMEOUT_MS=15000

# 对话长期记忆（Mem0 REST，原生 fetch）。不配则跳过，不影响问答。记忆不是知识库，制度仍以检索为准。
# MEM0_API_KEY=
# MEM0_HOST=https://api.mem0.ai
MEM0_TOP_K=5
```

（不需要 LangSmith 配置；学习版不接 LangChain 追踪。）

### 2.2 `src/ai/chat-memory.util.ts`

不依赖 LangChain 的消息类型，定义：

```ts
import type { AiMessageEntity } from './entities/ai-message.entity.js';

export type WorkingRole = 'user' | 'assistant';

/** 进入工作记忆与上下文的最小消息结构（只含原文） */
export interface WorkingMessage {
  role: WorkingRole;
  content: string;
}

export function isWorkingMessage(value: unknown): value is WorkingMessage
export function normalizeWorkingMessages(value: unknown): WorkingMessage[] | null
export function dbRowsToMessages(
  rows: Array<Pick<AiMessageEntity, 'role' | 'content'>>,
): WorkingMessage[]
export function compactRewriteContext(history: WorkingMessage[]): string
```

约定：

- `isWorkingMessage`：对象、`role` 为 `'user' | 'assistant'`、`content` 是
  非空字符串（`trim()` 后非空）；
- `normalizeWorkingMessages`：非数组返回 `null`（与参考
  `mapStoredMessagesToChatMessages` 抛错 / 非数组语义对齐）；数组内过滤掉
  非法项并 `trim()` content；
- `dbRowsToMessages`：只收 `role` 为 user / assistant 且 content trim 后非空
  的行，输出 `{ role, content }`；
- `compactRewriteContext`：取 `history.slice(-4)`，跳过空文本；
  user 行截断 200 字、assistant 行截断 120 字，输出
  `用户：...` / `助手：...` 用 `\n` 连接；空历史返回 `''`。

### 2.3 `src/ai/chat-json.util.ts`

```ts
/** OpenAI 兼容接口的 content 通常是 string；部分模型返回分段数组 */
export function extractCompletionContent(data: unknown): string

/** 解析 LLM 返回的 JSON 对象；容忍 ```json 代码围栏，要求非数组对象 */
export function parseJsonObject(content: string): Record<string, unknown>
```

- `extractCompletionContent` 读取 `choices[0].message.content`：
  - string → 原样返回；
  - 数组 → 拼接 string 项与 `{ text: string }` 的 `text`；
  - 其他 / 缺字段 → 抛错 `LLM 返回缺少 choices[0].message.content`。
- `parseJsonObject`：
  - trim 后若被 ```` ```json ... ``` ```` 或 ```` ``` ... ``` ```` 包裹，剥掉围栏；
  - `JSON.parse` 失败抛错；结果必须是普通对象（非 null / 非数组），否则抛错。

### 2.4 自测点

- `dbRowsToMessages` 跳过空 content、忽略未知 role；
- `normalizeWorkingMessages` 对非数组返回 `null`，对数组过滤脏数据；
- `compactRewriteContext` 只取最后 4 条，user 200 / assistant 120 截断；
- `extractCompletionContent` 支持 string 与分段数组，缺失抛错；
- `parseJsonObject` 支持代码围栏，数组 / 非 JSON 抛错。

---

## 3. T2 `ChatShortMemoryService`：Redis 热窗口

文件：`src/ai/chat-short-memory.service.ts`

### 3.1 构造与配置

```ts
@Injectable()
export class ChatShortMemoryService {
  private readonly logger = new Logger(ChatShortMemoryService.name);
  private readonly ttlSeconds: number;
  private readonly maxMessages: number;
  private readonly keyPrefix: string;

  constructor(
    config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const ttl = Number(config.get('CHAT_SHORT_MEMORY_TTL_SECONDS', 86400));
    this.ttlSeconds = Number.isFinite(ttl) && ttl > 0 ? Math.trunc(ttl) : 86400;
    const max = Number(config.get('CHAT_SHORT_MEMORY_MAX_MESSAGES', 20));
    this.maxMessages = Number.isFinite(max) && max > 0 ? Math.trunc(max) : 20;
    this.keyPrefix =
      config.get<string>('CHAT_SHORT_MEMORY_KEY_PREFIX')?.trim() || 'kh:chat';
  }

  get windowSize(): number {
    return this.maxMessages;
  }
```

`RedisService` 来自全局 `RedisModule`，无需在 `AiModule` import。

### 3.2 方法

```ts
private key(userId: string, sessionId: string): string {
  return `${this.keyPrefix}:${userId}:${sessionId}:messages`;
}

async tryLoad(userId: string, sessionId: string): Promise<WorkingMessage[] | null>
async save(userId: string, sessionId: string, messages: WorkingMessage[]): Promise<void>
async appendTurn(
  userId: string,
  sessionId: string,
  history: WorkingMessage[],
  question: string,
  answer: string,
): Promise<void>
async clear(userId: string, sessionId: string): Promise<void>
```

行为：

- `tryLoad`：
  ```ts
  try {
    const raw = await this.redis.get(this.key(userId, sessionId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return normalizeWorkingMessages(parsed);
  } catch (error) {
    this.logger.warn(
      `短期记忆 Redis 读取失败，改走数据库：${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
  ```
- `save`：
  ```ts
  const working = messages
    .filter(isWorkingMessage)
    .slice(-this.maxMessages)
    .map((message) => ({
      role: message.role,
      content: message.content.trim(),
    }));
  try {
    await this.redis.set(
      this.key(userId, sessionId),
      JSON.stringify(working),
      this.ttlSeconds,
    );
  } catch (error) {
    this.logger.warn(
      `短期记忆 Redis 写入失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  ```
- `appendTurn`：`save(userId, sessionId, [...history, { role: 'user', content: question }, { role: 'assistant', content: answer }])`；
- `clear`：`redis.del(key)`，异常 warn `短期记忆 Redis 删除失败：...`。

注意：

- `history` 是调用方本轮开始前加载到的工作窗口（可能来自 Redis 或 DB
  回填）；`appendTurn` 在它后面接本轮一问一答，再统一 `slice(-maxMessages)`；
- Redis 异常全部吞掉只 warn，绝不抛出影响对话。

### 3.3 自测点

- 默认 key `kh:chat:u-1:s-1:messages`，自定义 prefix 生效；
- `tryLoad` 命中解析为 `WorkingMessage[]`；空串 / 非法 JSON / 非数组 / Redis
  抛错均返回 `null`（异常有 warn）；
- `save` 只保留最后 `maxMessages` 条，JSON 形状 `[{role,content}]`，带 TTL；
- `appendTurn` 在历史后追加 user + assistant 并截断窗口；
- `clear` 调 `redis.del`；`clear` / `save` 异常不抛出；
- 配置非法（0 / 负数 / NaN）回退默认 86400 / 20。

---

## 4. T3 `ChatQueryRewriteService`：查询改写

文件：`src/ai/chat-query-rewrite.service.ts`

### 4.1 配置与类型

```ts
export type RetrieveQueryPlan = {
  query: string;
  needRetrieve: boolean;
};
```

构造读取与 `AiChatService` 相同的 LLM 配置（`OPENAI_API_KEY` → `LLM_API_KEY`
→ `DASHSCOPE_API_KEY`、`OPENAI_BASE_URL` → `LLM_BASE_URL` → 默认 DashScope、
`MODEL_NAME` → `LLM_MODEL` → `qwen-plus`），超时读
`AI_QUERY_REWRITE_TIMEOUT_MS`，默认 15000（非法 / <=0 回退 15000）。
`apiKey` 为空时 `rewrite` 直接回退，不创建任何 LLM 能力。

zod schema：

```ts
const rewriteSchema = z.object({
  standalone_query: z.string(),
  need_retrieve: z.boolean(),
});
```

`REWRITE_PROMPT`：

```ts
const REWRITE_PROMPT =
  '你是企业知识库的检索改写器。根据对话把当前问题改写成一条可独立检索的短查询。\n' +
  '\n' +
  '## 要求\n' +
  '- 消解「这个 / 那个 / 谁负责 / 怎么办」等指代，补全省略的主题\n' +
  '- 只保留检索需要的实体、事项、动作，一句中文，尽量不超过 40 字\n' +
  '- 不要编造上文没出现的专有名词、条款号、系统名\n' +
  '- 不要复述助手给出的制度条文、时限、流程细节\n' +
  '- 当前问题已经完整、不依赖上文时，standalone_query 用原问题略作精炼即可\n' +
  '- 寒暄、致谢、与知识库无关 → need_retrieve=false，standalone_query 仍给原问题\n' +
  '- 只输出 JSON：{"standalone_query":"...","need_retrieve":true}，不要输出解释或其他文字';
```

### 4.2 `rewrite(question, history)`

```ts
async rewrite(
  question: string,
  history: WorkingMessage[],
): Promise<RetrieveQueryPlan> {
  const fallback: RetrieveQueryPlan = { query: question, needRetrieve: true };
  if (!history.length || !this.apiKey) return fallback;

  const context = compactRewriteContext(history);
  if (!context) return fallback;

  try {
    const response = await fetch(
      `${this.baseUrl.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: REWRITE_PROMPT },
            { role: 'user', content: `对话：\n${context}\n\n当前问题：${question}` },
          ],
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`status=${response.status} body=${detail}`);
    }
    const data: unknown = await response.json();
    const parsed = rewriteSchema.parse(
      parseJsonObject(extractCompletionContent(data)),
    );
    const query = parsed.standalone_query.trim() || question;
    this.logger.log(
      `检索改写：needRetrieve=${parsed.need_retrieve} query=${query.slice(0, 80)}`,
    );
    return { query, needRetrieve: parsed.need_retrieve };
  } catch (error) {
    this.logger.warn(
      `检索改写失败，使用原问题：${error instanceof Error ? error.message : String(error)}`,
    );
    return fallback;
  }
}
```

要点：

- 没有历史时**不发 LLM 请求**（首轮问题直接原样检索）；
- 有历史时即使返回 `need_retrieve=false`，`query` 仍取
  `standalone_query.trim() || question`（沿用参考行为）；
- 响应非 2xx / 网络异常 / JSON 异常 / zod 校验失败都回退原问题并 warn；
- 成功日志格式固定，方便 E2E 抓日志断言短查询。

### 4.3 自测点

- 无历史：返回 `{ query: question, needRetrieve: true }` 且不调 fetch；
- 无 LLM Key：同上且不调 fetch；
- 成功：请求 URL / `temperature: 0` / `response_format` / system + user 消息
  正确（user 内容包含压缩后的最近 4 条）；返回改写 query 与 needRetrieve；
  日志包含 `检索改写：needRetrieve=`；
- `standalone_query` 空白回退原问题；
- 非 2xx、fetch reject、非 JSON、缺字段、类型错误 → 回退并 warn；
- 返回 `need_retrieve: false` 时 `needRetrieve=false`。

---

## 5. T4 `ChatLongMemoryService`：Mem0 REST 长期记忆

文件：`src/ai/chat-long-memory.service.ts`

学习版用原生 `fetch` 调 Mem0 REST，不引入 `mem0ai`。接口契约：

```text
鉴权：Authorization: Token <MEM0_API_KEY>；Content-Type: application/json
检索（user）：   POST ${MEM0_HOST}/v3/memories/search/
  body { query, filters: { user_id: userId }, top_k }
检索（session）：POST ${MEM0_HOST}/v3/memories/search/
  body { query, filters: { AND: [{ user_id: userId }, { run_id: sessionId }] }, top_k }
写入：           POST ${MEM0_HOST}/v3/memories/add/
  body { messages: [{ role: 'user', content: question }], user_id, run_id?, custom_instructions, infer: true }
删除会话层：     DELETE ${MEM0_HOST}/v1/memories/?user_id=<userId>&run_id=<sessionId>
响应兼容：search 返回 { results: [{ memory: string }] } 或直接数组；add/delete 响应体不消费
```

`MEM0_HOST` 默认 `https://api.mem0.ai`（去尾部 `/`）；`MEM0_TOP_K` 默认 5
（非法 / <=0 回退 5）；HTTP 超时沿用 `AI_CHAT_TIMEOUT_MS` 默认 60000。
E2E 把 `MEM0_HOST` 指向本地 stub 验证整个协议。

### 5.1 分类器 schema 与 prompt

```ts
const memorySchema = z.object({
  write_user: z.boolean(),
  write_session: z.boolean(),
  reason: z.string(),
});

const CLASSIFIER_PROMPT =
  '你是企业知识库助手的记忆分类器。判断本轮是否有「新事实」要写入 Mem0。\n' +
  '\n' +
  '## user 层（跨会话）\n' +
  '- 用户身份、岗位、所在团队自称\n' +
  '- 长期偏好：答短一点、只要本团队制度、技术回答带示例\n' +
  '- 持久约束：过敏、语言、称呼\n' +
  '\n' +
  '## session 层（仅当前会话）\n' +
  '- 正在排查的问题、本次要写的文档、已确认的下一步\n' +
  '- 用户说「这次」「本轮」的工作上下文\n' +
  '\n' +
  '## 均不写入\n' +
  '- 寒暄、致谢、纯确认\n' +
  '- 助手根据知识库/检索资料说出的制度、流程、负责人、系统名（那是文档事实，不是用户记忆）\n' +
  '- 联网搜索结果、引用编号 [n]\n' +
  '- 无信息增量的复述\n' +
  '\n' +
  '## 原则\n' +
  '1. 知识库内容永远不要写成 user 记忆\n' +
  '2. 「这次先看差旅制度第三节」→ session，不要标成 user\n' +
  '3. user 与 session 可同时为 true\n' +
  '4. 一次性提问且未产生需跨轮记住的约定 → 均为 false\n' +
  '\n' +
  '只输出 JSON：{"write_user":true|false,"write_session":true|false,"reason":"一句话分类理由"}，不要输出解释或其他文字';

const ADD_INSTRUCTIONS =
  '只用用户说的话抽取记忆，一句完整中文。' +
  '只保存身份、岗位、偏好、约束，或用户声明的本轮任务。' +
  '不要保存制度条文、流程、时限、负责人、系统名、引用编号。' +
  '不要译成英文。';
```

### 5.2 构造

- 读 `MEM0_API_KEY`（trim）；为空时 `this.logger.warn('未配置 MEM0_API_KEY，跳过长期记忆')`，
  `enabled` 为 false；
- `Mem0` 与 LLM 两套配置分别保存：Mem0 只需 key + host；分类器还需 LLM
  key / baseUrl / model（与 `AiChatService` 同一套环境变量回退链）。
  只有两者都有时才启用 `rememberTurn` 的分类写入；`search` 只要 Mem0 key；
- `get enabled(): boolean` 返回是否配置了 Mem0 Key。

### 5.3 方法

```ts
async search(
  userId: string,
  sessionId: string | undefined,
  query: string,
): Promise<LongMemoryHits> // { user: string[]; session: string[] }

buildSystemMessage(hits: LongMemoryHits): string | null

async rememberTurn(
  userId: string,
  sessionId: string,
  question: string,
  answer: string,
): Promise<void>

async clearSession(userId: string, sessionId: string): Promise<void>
```

行为：

- `search`：
  - 未启用 → 返回空 `{ user: [], session: [] }`，不发请求；
  - 并行发 user 与 session 两次搜索（无 sessionId 时 session 直接
    `{ results: [] }` 且不发请求）；
  - `memoryTexts(payload)` 兼容数组 / `{ results }`，取每项字符串
    `memory` 并过滤空值；
  - 任一请求异常 → warn `Mem0 检索失败：...`，整体返回空（与参考 try/catch
    包两次搜索一致）；
- `buildSystemMessage`：
  ```ts
  const blocks: string[] = [];
  if (hits.user.length) {
    blocks.push(`【用户长期记忆】\n${hits.user.map((line) => `- ${line}`).join('\n')}`);
  }
  if (hits.session.length) {
    blocks.push(`【当前会话记忆】\n${hits.session.map((line) => `- ${line}`).join('\n')}`);
  }
  if (!blocks.length) return null;
  return `${blocks.join('\n\n')}\n\n以上仅作背景，制度/流程以本轮检索资料为准，不要用记忆替代文档。`;
  ```
- `rememberTurn`：
  - 未配置 Mem0 Key 或 LLM Key → 直接返回，不发请求；
  - 调分类器 LLM（见下），`parseJsonObject` + `memorySchema.parse`；
  - `messages = [{ role: 'user', content: question }]`；
  - `write_user` → `add` 带 `user_id`；`write_session` → `add` 带
    `user_id` + `run_id: sessionId`；两者都带 `custom_instructions` 与
    `infer: true`；
  - 日志 `Mem0 分类：${reason}；写入=${written.join(',') || '无'}`；
  - 分类 / 写入任何异常 warn `Mem0 写入失败：...`，不抛出；
  - 分类器请求体：`{ model, temperature: 0, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: CLASSIFIER_PROMPT }, { role: 'user', content: `用户：${question}\n助手（仅供判断，不要当作用户事实）：${answer.slice(0, 300)}` }] }`；
- `clearSession`：未启用直接返回；`DELETE /v1/memories/?user_id=...&run_id=...`
  用 `URLSearchParams` 编码；异常 warn `Mem0 会话层清理失败：...`。
- 内部 `mem0Request(path, method, body?, query?)`：拼 URL、带 Token 头、
  `AbortSignal.timeout(timeoutMs)`；非 2xx 抛 `status=...`；响应文本为空返回
  `null`，否则 `JSON.parse`（解析失败抛错，由调用方 catch）。

### 5.4 自测点

- 无 `MEM0_API_KEY`：`enabled=false`，`search` 返回空且不 fetch，
  `rememberTurn` / `clearSession` 不 fetch；
- `search`：发两次请求（user filter / session AND filter），URL、Token 头、
  `top_k` 正确；无 sessionId 只发 user 一次；响应是数组或 `{results}` 都能
  解析；异常返回空并 warn；
- `buildSystemMessage`：空返回 null；只有 user / 只有 session / 两者都有
  的块顺序与尾注正确；
- `rememberTurn`：分类 LLM 请求体正确（temperature 0、response_format、
  用户答案截断 300）；`write_user` / `write_session` / 同时 true / 都 false
  的 add 次数与 `user_id` / `run_id` / `custom_instructions` / `infer` 正确；
  messages 只含用户的 question（不含 assistant 内容）；日志含 `Mem0 分类：`；
- 分类失败 / JSON 非法 / 非 2xx / add 失败：warn 不抛出，已成功的写入保留；
- `clearSession`：DELETE URL 带编码后的 `user_id` 与 `run_id`；异常 warn。

---

## 6. T5 `ChatSessionService`：最近消息 + 删除清理

文件：`src/ai/chat-session.service.ts`

### 6.1 构造注入

```ts
constructor(
  @InjectEntityManager() private readonly em: EntityManager,
  private readonly shortMemory: ChatShortMemoryService,
  private readonly longMemory: ChatLongMemoryService,
) {}
```

（`ChatShortMemoryService` 与 `ChatLongMemoryService` 都只依赖
`ConfigService` / `RedisService`，无循环依赖。）

### 6.2 `remove`

在 `em.delete(AiMessageEntity)`、`em.delete(AiSessionEntity)` 之后追加：

```ts
await this.shortMemory.clear(userId, id);
await this.longMemory.clearSession(userId, id);
```

顺序保持「先校验归属 → 删库 → 清缓存 / 会话层长期记忆」；两个清理内部都
吞异常只 warn，不会让删除接口失败。

### 6.3 新增 `listRecentMessages`

在 `listMessages` 之后新增：

```ts
/** 最近 N 条，时间正序，供 Redis miss 时回填工作窗口 */
async listRecentMessages(userId: string, sessionId: string, limit: number) {
  await this.getOwned(userId, sessionId);
  const rows = await this.em.find(AiMessageEntity, {
    where: { sessionId },
    order: { createdAt: 'DESC', id: 'DESC' },
    take: Math.max(limit, 1),
  });
  return rows.reverse();
}
```

- 先 `getOwned`：别人的 / 不存在的会话抛 404；
- 查询倒序取最近 `limit` 条后 `reverse()` 成时间正序；
- 不新增接口 / DTO。

### 6.4 自测点

- 构造 helper 传入 mock `shortMemory` / `longMemory`；
- `remove` 在删库后调用 `shortMemory.clear('u-1','s-1')` 与
  `longMemory.clearSession('u-1','s-1')`；404 时不调用任何清理；
- `listRecentMessages`：
  - 校验归属 + `order: { createdAt: 'DESC', id: 'DESC' }` + `take: limit`；
  - 返回结果被反转成时间正序；
  - `limit < 1` 时 `take: 1`；
  - 别人的会话 404 且不查消息。

---

## 7. T6 `AiChatService`：非流式接入

文件：`src/ai/ai-chat.service.ts`

### 7.1 注入与常量

构造追加：

```ts
private readonly shortMemory: ChatShortMemoryService,
private readonly longMemory: ChatLongMemoryService,
private readonly queryRewrite: ChatQueryRewriteService,
```

system prompt 更新为：

```ts
const CHAT_SYSTEM_PROMPT =
  '你是企业知识库助手。有检索资料时只根据资料回答用户问题。' +
  '结合对话历史和记忆里的用户背景，但制度/流程以本轮资料为准，不要用记忆替代文档。' +
  '没有检索资料时，可回应寒暄或对话，不要编造制度。' +
  '若资料不足以回答制度问题，明确说不知道，不要编造。' +
  '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
  '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。' +
  '回答简洁，必要时列出条目。';
```

### 7.2 `chat` 主流程

```ts
const trimmed = question.trim();
if (!trimmed) { /* 原样返回「请输入问题。」，不读历史 / 不检索 / 不调 LLM */ }

const history = user
  ? await this.loadWorkingHistory(user.userId, sessionId)
  : [];
const plan = await this.queryRewrite.rewrite(trimmed, history);
const [hits, memHits] = await Promise.all([
  plan.needRetrieve
    ? this.retrieval.retrieve(plan.query, topK, user)
    : Promise.resolve([] as ChunkHit[]),
  user
    ? this.longMemory.search(user.userId, sessionId, plan.query)
    : Promise.resolve({ user: [] as string[], session: [] as string[] }),
]);

if (plan.needRetrieve && !hits.length) {
  const answer = '知识库里没有相关内容。';
  const sources: ChatSource[] = [];
  const session = user
    ? await this.sessions.appendTurn(
        user.userId,
        sessionId,
        trimmed,
        answer,
        sources,
      )
    : null;
  if (user && session) {
    await this.shortMemory.appendTurn(
      user.userId,
      session.id,
      history,
      trimmed,
      answer,
    );
    void this.longMemory.rememberTurn(
      user.userId,
      session.id,
      trimmed,
      answer,
    );
  }
  return { sessionId: session?.id ?? sessionId ?? null, answer, sources };
}

if (!this.apiKey) { /* 原样 503 */ }

const memoryMsg = this.longMemory.buildSystemMessage(memHits);
const userTurn = hits.length
  ? `检索到的资料：\n${this.buildContext(hits)}\n\n用户问题：${trimmed}`
  : `用户问题：${trimmed}`;
const answer = await this.invokeLlm([
  { role: 'system', content: CHAT_SYSTEM_PROMPT },
  ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
  ...history.map((message) => ({
    role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
    content: message.content,
  })),
  { role: 'user', content: userTurn },
]);
const sources = this.toCitedSources(answer, hits);
const session = user
  ? await this.sessions.appendTurn(
      user.userId,
      sessionId,
      trimmed,
      answer,
      sources,
    )
  : null;

if (user && session) {
  await this.shortMemory.appendTurn(
    user.userId,
    session.id,
    history,
    trimmed,
    answer,
  );
  void this.longMemory.rememberTurn(
    user.userId,
    session.id,
    trimmed,
    answer,
  );
}

this.logger.log(
  `RAG 对话完成：hits=${hits.length}, cited=${sources.length}, answerLength=${answer.length}`,
);
return { sessionId: session?.id ?? sessionId ?? null, answer, sources };
```

要点：

- `invokeLlm` 改为接收完整的 `messages` 数组（不再自己拼 system /
  user），HTTP 调用与错误处理（fetch 异常 / 非 2xx / 缺 content → 503）
  保持 v11 语义；temperature 0.2 不变；
- 提示词消息顺序：`system` → `[system 记忆]` → `...history` → `user`；
- 无检索资料（含 `needRetrieve=false` 寒暄）时 userTurn 只有
  `用户问题：<trimmed>`；
- 固定话术只发生在 `needRetrieve && !hits.length`；`needRetrieve=false`
  时即使无命中也不回固定话术，继续 LLM；
- 落库仍用 `appendTurn`，返回 `sessionId` 形状不变；短记忆使用
  `session.id`（无 sessionId 时是新建会话的 id），写入内容为
  `history + 本轮 question/answer`；
- `rememberTurn` 不 await（内部已 catch），不阻塞响应；
- 删除旧的私有 `invokeLlm(question, context)` 拼接逻辑。

### 7.3 `loadWorkingHistory`（私有）

```ts
private async loadWorkingHistory(
  userId: string,
  sessionId: string | undefined,
): Promise<WorkingMessage[]> {
  if (!sessionId) return [];
  const cached = await this.shortMemory.tryLoad(userId, sessionId);
  if (cached) return cached;
  const rows = await this.sessions.listRecentMessages(
    userId,
    sessionId,
    this.shortMemory.windowSize,
  );
  const history = dbRowsToMessages(rows);
  if (history.length) {
    await this.shortMemory.save(userId, sessionId, history);
  }
  return history;
}
```

- 无 `sessionId`：返回 `[]`，不读 Redis / 不回填；
- Redis 命中（包括空数组）直接返回；miss 时从 DB 读最近窗口，有历史则
  回填 Redis；
- 非法 / 别人的 sessionId：`listRecentMessages` 抛 404，原样向上抛
  （Controller 返回 404）。

### 7.4 自测点

- 已有用例保持通过：mock 中 `queryRewrite.rewrite` 默认返回
  `{ query: q, needRetrieve: true }`、`longMemory.search` 返回空、
  `buildSystemMessage` 返回 null、`shortMemory.tryLoad` 返回 null；
- 无 user 不读历史 / 不写短记忆 / 不查长期记忆；
- 有 sessionId：Redis 命中 → 不进 DB；miss → `listRecentMessages` →
  `dbRowsToMessages` → `save` 回填；历史进入 LLM messages；
- 改写 query 传给 `retrieve(plan.query, topK, user)`；
- `needRetrieve=false`：不调 retrieve；userTurn 为
  `用户问题：...`；不返回固定话术；LLM 正常调用；
- 长期记忆命中：LLM messages 为 `system → system(记忆块) → ...history →
  user`；
- 无命中固定话术分支：已登录时落库、短记忆追加、`rememberTurn` 被调用；
- 有命中但无 Key：仍 503 且不落库 / 不写记忆；
- 成功回答已登录：`appendTurn`、`shortMemory.appendTurn`、
  `rememberTurn` 参数正确（question 用 trim 后文本、answer 为模型回答）。

---

## 8. T7 `AiStreamService`：流式接入 + 模块注册

文件：`src/ai/ai-stream.service.ts`、`src/ai/ai.module.ts`

### 8.1 注入与 system prompt

构造追加（放在 `webSearch` 之后）：

```ts
private readonly shortMemory: ChatShortMemoryService,
private readonly longMemory: ChatLongMemoryService,
private readonly queryRewrite: ChatQueryRewriteService,
```

`SYSTEM_PROMPT` 更新为：

```ts
const SYSTEM_PROMPT =
  '你是企业知识库助手。优先根据「检索到的资料」回答。' +
  '结合对话历史和记忆里的用户背景，但制度/流程以本轮资料为准，不要用记忆替代文档。' +
  '没有检索资料且是寒暄时，直接回应，不必调用 web_search。' +
  '资料不足、需要时效性或外部公开信息时，调用 web_search。' +
  '依据资料的陈述句末标 [n]，与资料编号一致。' +
  '联网结果用标题+链接说明，不要编造。资料不够就明确说不知道。';
```

### 8.2 `streamChat` 流程

在 `data-session` 事件之后：

```ts
const history = await this.loadWorkingHistory(user.userId, session.id);
persistHistory = history;

if (history.length) {
  this.writeEvent(res, {
    type: 'data-status',
    data: { stage: 'rewrite', text: '正在理解问题…' },
  });
}
const plan = await this.queryRewrite.rewrite(question, history);

if (plan.needRetrieve) {
  this.writeEvent(res, {
    type: 'data-status',
    data: { stage: 'retrieve', text: '正在检索知识库…' },
  });
}

const [hits, memHits] = await Promise.all([
  plan.needRetrieve
    ? this.retrieval.retrieve(plan.query, dto.topK ?? 5, user).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(`RAG 检索失败：${message}`);
        return [] as ChunkHit[];
      })
    : Promise.resolve([] as ChunkHit[]),
  this.longMemory.search(user.userId, session.id, plan.query),
]);
```

（`persistHistory` 在 `streamChat` 顶部声明为 `WorkingMessage[] = []`。）

之后：

- `data-retrieve` 的 `query` 改为 `plan.query`；
- prompt 构造：

  ```ts
  const prompt = hits.length
    ? `检索到的资料：\n${this.buildContext(hits)}\n\n用户问题：${question}`
    : plan.needRetrieve
      ? `知识库没有召回到相关内容。\n\n用户问题：${question}`
      : `用户问题：${question}`;
  ```
- 初始 messages：

  ```ts
  const memoryMsg = this.longMemory.buildSystemMessage(memHits);
  const messages: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
    ...history.map((message) => ({
      role: message.role === 'user' ? ('user' as const) : ('assistant' as const),
      content: message.content,
    })),
    { role: 'user', content: prompt },
  ];
  ```
- 结束落库：

  ```ts
  const answer = answerText.trim();
  const citedSources = citedSourcesFor(answer, sources);
  const finalAnswer = answer || '未能生成回答。';
  try {
    await this.sessions.appendTurn(
      user.userId,
      session.id,
      question,
      finalAnswer,
      citedSources,
    );
    await this.shortMemory.appendTurn(
      user.userId,
      session.id,
      persistHistory,
      question,
      finalAnswer,
    );
  } catch (error) {
    this.logger.warn(
      `流式对话落库失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  void this.longMemory.rememberTurn(
    user.userId,
    session.id,
    question,
    finalAnswer,
  );
  ```

- 新增 `loadWorkingHistory(userId, sessionId)` 私有方法，逻辑与
  `AiChatService` 相同，但 miss 回填成功时 `logger.log('短期记忆从库回填：sessionId=..., n=...')`。

要点：

- 无历史时不会出现 `stage: 'rewrite'` 事件；有历史时 rewrite 状态在
  retrieve 状态之前（`needRetrieve=false` 时只有 rewrite 状态，无 retrieve
  状态）；
- 即使 `needRetrieve=false` 也照常写 `data-retrieve`（items 空）/
  `data-sources`（空）/ `source-document`（无），事件协议与 v14 兼容；
- 检索失败仍降级空结果；LLM 拒答 / 工具循环 / 上游错误 / `[DONE]` 语义
  不变；
- 上游失败时不走落库与记忆写入（与 v14 一致，错误分支在 catch 结束）；
- `appendTurn` 失败时短记忆也不更新，但 `rememberTurn` 仍会触发（与参考
  实现一致，且内部吞错）。

### 8.3 `ai.module.ts`

providers 追加：

```ts
ChatShortMemoryService,
ChatQueryRewriteService,
ChatLongMemoryService,
```

导入三个 `./chat-*.service.js`。`RedisModule` 是 `@Global()`，无需 import。

### 8.4 自测点

- 现有 17 条 stream 用例保持通过（mock 默认：rewrite 原样返回且
  needRetrieve=true、search 空、buildSystemMessage null、tryLoad null）；
- 有历史：SSE 事件顺序包含
  `data-status{stage:'rewrite'}` → `data-status{stage:'retrieve'}`；
  `data-retrieve.query` 为改写 query；`retrieval.retrieve` 收到
  `(plan.query, topK, user)`；LLM 请求 messages 含历史；
- `needRetrieve=false`：无 retrieve 状态、不调 retrieve、user prompt 仅
  `用户问题：...`（不含「没有召回」）；`data-retrieve.items` 为空；
- 长期记忆命中：LLM messages 顺序
  `system → system(记忆块) → history → user`；
- 成功结束：`shortMemory.appendTurn` 收到 `persistHistory`、question、
  `finalAnswer`；`rememberTurn` 被调用；
- Redis miss：`listRecentMessages` 返回 DB 行 → 转换 → `save` 回填并进入
  LLM messages；
- 落库抛错：仍发 `finish` + `[DONE]`、短记忆不调用、`rememberTurn` 仍调用
  （或按实现断言只 warn 不抛出）；
- 消息顺序、tools / web_search 循环、空白问题、无 Key 503、404 全部回归。

---

## 9. T8 单元测试 + build / lint / test

沿用 vitest，不引入新依赖。除各新服务 spec 外，注意既有 spec 的 mock 更新：

1. `chat-session.service.spec.ts`：构造 helper 增加 mock short/long memory；
   新增 `listRecentMessages` 3–4 条、`remove` 清理断言。
2. `ai-chat.service.spec.ts`：`createService` 增加 3 个 mock（rewrite 默认
   返回原问题 / needRetrieve true，tryLoad null，search 空，
   buildSystemMessage null，windowSize 20，listRecentMessages []），新增
   历史 / 改写 / 记忆 / 回落用例。
3. `ai-stream.service.spec.ts`：`createDeps` 增加同样 3 个 mock（sessions
   mock 增加 listRecentMessages），新增 SSE 状态 / 历史 / 记忆用例。
4. 新 spec：
   - `chat-memory.util.spec.ts`：isWorkingMessage / normalize /
     dbRowsToMessages / compactRewriteContext；
   - `chat-json.util.spec.ts`：extractCompletionContent / parseJsonObject；
   - `chat-short-memory.service.spec.ts`：T2 列出的全部自测点；
   - `chat-query-rewrite.service.spec.ts`：T3 列出的全部自测点；
   - `chat-long-memory.service.spec.ts`：T4 列出的全部自测点。

命令与验收：

```bash
pnpm build
pnpm lint
pnpm test
```

- `pnpm build` 通过；
- `pnpm test` 全绿（v15 基线 31 文件 / 344 条，本版新增后 ≥ 344 且旧用例
  零回归）；
- `pnpm lint` 仅剩 `document.service.ts` 既有 5 条 type-aware 告警，
  新增代码 0 告警。

---

## 10. T9 端到端验收 + 清理 + 文档 / 画布

### 10.1 环境

沿用 v14 / v15：临时目录脚本 + 本地 stub，**不读取仓库 `.env`**，通过显式
环境变量启动 `dist/main.js`，基础设施复用 Docker（PG / Mongo / ES(IK) /
Neo4j / RabbitMQ / **Redis**）：

- 主服务 3100（完整能力）：`OPENAI_API_KEY=stub-key`、
  `OPENAI_BASE_URL=http://127.0.0.1:4011/v1`、`MODEL_NAME=stub-model`；
  `MEM0_API_KEY=stub-mem0-key`、`MEM0_HOST=http://127.0.0.1:4012`、
  `MEM0_TOP_K=5`；
  `CHAT_SHORT_MEMORY_TTL_SECONDS=86400`、
  `CHAT_SHORT_MEMORY_MAX_MESSAGES=6`、
  `CHAT_SHORT_MEMORY_KEY_PREFIX=kh:chat:v16e2e`（测试隔离，便于清理）、
  `AI_QUERY_REWRITE_TIMEOUT_MS=5000`；
  `EMBEDDING_PROVIDER=mock`、`RAG_RERANK_ENABLED=false`、
  `DOCUMENT_REQUIRE_APPROVAL=false`、`BOCHA_API_KEY` 留空、`JWT_SECRET`
  测试专用；
- 降级服务 3101（有 LLM stub、**无 `MEM0_API_KEY`**）：验证跳过长期记忆，
  chat 正常且不发 Mem0 请求；
- 降级服务 3102（**无 LLM Key**，有 MEM0 配置）：验证有命中 `/ai/chat`
  仍 503；
- Redis：主服务使用真实 Docker Redis，但只读写测试前缀；启动前记录基线
  并清理/核对无残留；
- stub 4011（LLM）：同时支持
  - `stream: true`：输出正文（含 `[n]` 引用，如根据问题返回
    `按照资料回答 [1]。`）；
  - 非流式普通对话（system 为知识库助手）：返回普通文本；
  - 改写请求（system 含 `检索改写器` / body 带 `response_format` 且
    system 含改写器）：返回 JSON
    `{ standalone_query, need_retrieve }`，按当前问题预设：
    - 「那这个找谁？」+ 上下文含出差 / 五千 → 短查询
      「出差预估费用超过五千找谁加签」+ `need_retrieve: true`；
    - 「报销进度要问张敏还是周宁？」→「报销进度找张敏还是周宁」；
    - 「好的谢谢」→ `standalone_query: '好的谢谢'`, `need_retrieve: false`；
    - 其他 → 原问题 + `need_retrieve: true`；
  - 记忆分类请求（system 含 `记忆分类器`）：按问题预设：
    - 「我是成都研发中心后端。以后回答尽量短…」→
      `{ write_user: true, write_session: false, reason: '用户自述身份与回答偏好' }`；
    - 「这次只看差旅住宿上限…」→
      `{ write_user: false, write_session: true, reason: '本轮临时任务' }`；
    - 普通业务提问 / 寒暄 → 均为 false；
  - 记录所有请求体供断言（便于检查 messages 顺序、历史、记忆块、
    `/chat/completions` 调用次数）；
- stub 4012（Mem0，内存存储）：
  - `POST /v3/memories/search/`：按 `filters.user_id` 或
    `filters.AND` 里的 `user_id` + `run_id` 过滤返回
    `{ results: [{ memory }] }`；
  - `POST /v3/memories/add/`：保存 `{ user_id, run_id: run_id ?? null,
    memory: messages 文本, custom_instructions }`，返回
    `{ event_id, status: 'PENDING' }`；
  - `DELETE /v1/memories/?user_id=&run_id=`：删除该 user + run 的记忆；
  - 记录请求日志供清理 / 断言。

测试文档：复用 v14 / v15 的上传 / 创建 + 发布 + 等待 ES 索引流程，发布
1–2 篇带唯一检索词的文档（如差旅制度：出差预估费用超过五千需总监加签、
报销进度找财务张敏、考勤找周宁；发布 SOP：知识库发布窗口李明 / CRM
王芳）。账号用种子 `user`（有 `search` 权限），结束时删除其会话。

### 10.2 断言矩阵（至少覆盖）

1. **启动 / 基线**：三个服务健康；基线 PG 用户 / 团队 / 成员 / 活跃文档 /
   会话 / 消息、ES、Neo4j；Redis 无测试前缀残留。
2. **非流式 `/ai/chat` 回归与无命中**（发布文档前或清理后，检索必为空）：
   - 新会话提问 → 固定「知识库里没有相关内容。」；返回 `sessionId`；
   - DB 落库一问一答；Redis 测试前缀 key 写入 2 条消息且 `TTL > 0`；
   - Mem0 stub 收到分类请求（无写入）且日志出现 `Mem0 分类：`；
   - 有命中且无 Key 的服务 3102 返回 503 且不落库。
3. **查询改写（流式，同一会话按顺序问）**：
   - 第 1 轮「出差预估费用超过五千谁还要加签？」：无 rewrite 状态事件
     （无历史）；`data-retrieve.query` 为原问题；LLM messages 只有
     system + user；落库 + 短记忆 2 条；
   - 第 2 轮「那这个找谁？」：Redis 已命中（2 条历史）；SSE 出现
     `data-status{stage:'rewrite'}` 再 `stage:'retrieve'`；
     `data-retrieve.query` 为「出差预估费用超过五千找谁加签」；
     `data-sources` 非空；LLM 请求 messages 顺序为 system +
     （历史 user + assistant）+ user，且 user prompt 含检索资料；
     应用日志含 `检索改写：needRetrieve=true query=出差预估费用超过五千找谁加签`；
     Mem0 search 收到改写后的 query；
   - 第 3 轮「好的谢谢」：出现 rewrite 状态但**无** retrieve 状态；
     `data-retrieve.query = '好的谢谢'`、items 为空；不调用检索；
     LLM user prompt 为 `用户问题：好的谢谢`（不含「没有召回到相关内容」）；
     文本正常转发；短记忆窗口保持最多 6 条（配置 max=6）。
4. **短期记忆**：
   - 新会话「我接下来要写一篇给研发看的差旅报销 FAQ，先别展开生产发布。」：
     Redis key 出现且值为 `[{role:'user',...},{role:'assistant',...}]`，
     `TTL` 接近 86400；`CHAT_SHORT_MEMORY_MAX_MESSAGES=6` 生效（再问 2 轮后
     Redis 数组长度仍为 6，且是最后 6 条）；
   - 同会话下一轮「我刚才说要写什么？先别写什么？」：LLM messages 含上一轮
     user/assistant 原文（不依赖 Mem0）；
   - **Redis miss 回填**：手动 `DEL` 该会话 key 后再问一轮 → DB
     `listRecentMessages` 回填：Redis key 重新出现且包含最近 6 条 / 当时
     已有消息；LLM messages 仍带历史；日志出现
     `短期记忆从库回填：sessionId=..., n=...`；
   - **删除会话清理**：`DELETE /ai/sessions/:id` 后 Redis key 消失；Mem0
     stub 记录到 `DELETE /v1/memories/?user_id=...&run_id=...`，该会话层
     记忆被删，user 层记忆保留。
5. **长期记忆 · user 层（跨会话）**：
   - 新会话 A 提问「我是成都研发中心后端。以后回答尽量短，只要本团队能
     落地的制度，不要展开别的部门流程。」：日志出现
     `Mem0 分类：用户自述身份与回答偏好；写入=user`；
     stub 中新增一条 `run_id=null` 的用户记忆，内容来自用户原话（不含
     assistant 回答），`custom_instructions` 存在；
   - 新开会话 B 问「按我的偏好，出差报销最需要注意哪三件事？」：Mem0
     user 层搜索命中；LLM messages 含 `system` 记忆块
     `【用户长期记忆】` + 记忆原文 + 尾注
     「以上仅作背景，制度/流程以本轮检索资料为准，不要用记忆替代文档。」；
     本轮分类为 false/false，user 记忆条数不增加；
   - 再问「知识库发布窗口默认审批人是谁？」（assistant 引用李明）：分类
     仍不写 user；stub 中不存在包含「李明」的用户记忆（知识库人名不进入
     用户画像）；
   - 第 4 级 log 断言（如果读取服务日志）：无 `写入=user` 针对该轮。
6. **长期记忆 · session 层（仅当前会话）**：
   - 会话 C 提问「这次只看差旅住宿上限，先不要讲发布封网和请假。」：日志
     含 `写入=session`；stub 中新增 `run_id=C`、`user_id=user` 的记忆；
   - 会话 C 下一轮「下一步我该看哪？」：search 带
     `{ AND: [{ user_id }, { run_id: C }] }` 命中；LLM messages 同时含
     `【用户长期记忆】` 与 `【当前会话记忆】`；
   - 新开会话 D 问「我现在该优先处理什么？」：session 搜索按 `run_id=D`
     返回空；LLM messages 含 `【用户长期记忆】` 但**不含**
     `【当前会话记忆】`（user 画像保留，本轮任务不跨会话）。
7. **降级路径**：
   - 服务 3101（无 `MEM0_API_KEY`）：聊天正常、SSE 正常；日志含
     「未配置 MEM0_API_KEY，跳过长期记忆」；Mem0 stub 请求计数不增加；
   - 改写 / 记忆失败兜底（可用 stub 临时返回 500 或由单测覆盖，E2E
     至少验一次改写失败回退原文：请求仍能正常检索问答）；
   - `needRetrieve=false` 不调用 `retrieval.retrieve`（可由日志 / 来源为空
     与 stub 断言）。
8. **回归**：
   - v14 空白问题 SSE（`请输入问题。`、不建会话）、上游失败 SSE 不落库、
     工具循环、`data-retrieve` / `data-sources` / `source-document` /
     `[DONE]` 形状；
   - v15 ACL：`/ai/chat`、`/ai/chat/stream` 的 sources 仍只含当前用户可见
     文档（至少验证一次普通 user 不会拿到他人私有文档；可复用 v15 思路
     或抽测）；
   - DTO 校验与权限矩阵不回归；
   - v13 会话 CRUD / 跨用户 404 回归。
9. **清理与基线**：
   - 通过 API 删除所有测试会话（触发短记忆 + session 层 Mem0 清理），
     删除测试文档（软删，等待 ES `kh_chunk` / `kh_document`、Neo4j 节点
     归零）；
   - Redis 测试前缀 key 归零（`KEYS kh:chat:v16e2e:*` 为空），或直接
     DEL 清理并校验；
   - PG 活跃文档 0、会话 0、消息 0，用户 3 活跃、团队 2、成员 3、
     `kh_user_role` 4、权限 17、`kh_role_permission` 11；
   - 结束 3100 / 3101 / 3102 / 4011 / 4012 进程，确认端口释放；临时目录
     删除；Mem0 stub 随进程销毁（若有残留也记录）。

### 10.3 文档 / 画布 / 收尾

- 把实际断言分布与结果写入本任务卡 §11.1（E2E 结果）；
- 更新 `PROGRESS.md`：路线图 v16 勾选、新增 v16 完成小节（T1–T9、
  规划要点、已知限制、commit 待提交占位）；
- 更新画布「从0开发知识库」：新增 v16 区块（放在 v15 下方），阶段 D
  版本行标记 v16 完成；按画布规范测宽 0 溢出后推送、重拉验证；
- 与 v14 / v15 一致：**等用户说「v16 完成了」后再 commit + tag
  `learn-v16` + docs commit**；不 push 远端。

---

## 11. 验收清单

- [x] `.env.example` 新增 `CHAT_SHORT_MEMORY_*` / `AI_QUERY_REWRITE_TIMEOUT_MS` /
      `MEM0_*`，未引入新依赖；
- [x] `chat-memory.util.ts`：WorkingMessage / 序列化解析 / DB 行转换 /
      改写上下文压缩（最后 4 条，user 200 / assistant 120）；
- [x] `chat-json.util.ts`：OpenAI 兼容 content 提取 + JSON 对象解析
      （支持代码围栏）；
- [x] `ChatShortMemoryService`：Redis key
      `${prefix}:${userId}:${sessionId}:messages`；TTL / 窗口配置化；
      tryLoad miss / 异常返回 null；save / appendTurn / clear 只 warn；
- [x] `ChatQueryRewriteService`：有历史才调 LLM；JSON
      `{ standalone_query, need_retrieve }`；失败 / 无 Key / 无历史回退
      `{ query: question, needRetrieve: true }`；日志格式正确；
- [x] `ChatLongMemoryService`：未配 `MEM0_API_KEY` 全部跳过；Mem0 REST
      search（user / session filter）/ add（仅用户问题 + custom_instructions）/
      clearSession；分类器 JSON
      `{ write_user, write_session, reason }`；buildSystemMessage 两块 +
      尾注；所有失败只 warn；
- [x] `ChatSessionService.listRecentMessages` 归属校验 404 + 倒序取 +
      reverse；`remove` 清短记忆与会话层长期记忆；
- [x] `AiChatService`：历史加载（Redis 命中 / DB 回填）→ 改写 → Promise.all
      (检索 / 长期记忆搜索) → 新 system prompt + 记忆块 + 历史 + userTurn；
      `needRetrieve=false` 不检索不返回固定无命中话术；固定话术分支 /
      成功分支都写短记忆与 `rememberTurn`；无 Key 503 语义不变；
- [x] `AiStreamService`：同上 + rewrite / retrieve 状态事件顺序、
      `data-retrieve.query` 用改写 query、检索失败降级、成功收尾写记忆、
      上游失败不写；
- [x] `AiModule` 注册新 provider；Controller / DTO 不变；
- [x] 单测全绿（≥344，新增覆盖 T1–T7），`pnpm build` 通过，`pnpm lint`
      仅剩既有 5 条 `document.service.ts` 告警；
- [x] E2E 全矩阵通过（改写 / 短期 / 长期 user / 长期 session / 降级 /
      回归），日志断言命中，清理后 PG / Mongo / ES / Neo4j / Redis 回到
      基线，端口释放，临时文件删除；
- [x] `PROGRESS.md`、本任务卡、画布已同步（commit / tag 待用户确认
      「v16 完成了」）。

### 11.1 E2E 结果（2026-12-20）

- 环境：临时目录脚本 + 本地 LLM stub（4011）+ 本地 Mem0 REST stub
  （4012），不读取仓库 `.env`；`dist/main.js` 以 3100（完整能力）、
  3101（无 `MEM0_API_KEY`）、3102（无 LLM Key）三个端口启动，cwd 为临时
  目录；`EMBEDDING_PROVIDER=mock`、`RAG_RERANK_ENABLED=false`、
  `DOCUMENT_REQUIRE_APPROVAL=false`、`KG_EXTRACTION_PROVIDER=mock`、
  `CHAT_SHORT_MEMORY_MAX_MESSAGES=6`、`CHAT_SHORT_MEMORY_KEY_PREFIX=kh:chat:v16e2e`；
  复用 Docker PG / Mongo / ES / Neo4j / RabbitMQ / Redis / RustFS。
- 结果：**258 条断言全部通过，0 失败**。各段断言分布：
  baseline 6、startup 3、login 8、no-hit 13、docs 8、rewrite 58、
  short-memory 32、long-user 27、long-session 27、degraded 21、
  regression 38、cleanup 17。
- 覆盖要点：
  1. 基线 / 启动：PG 基线（用户 3 / 团队 2 / 成员 3 / 活跃文档 0 /
     会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 / `kh_role_permission` 11）、
     ES / Neo4j / Redis 前缀；三个服务健康；3101 启动日志出现
     `未配置 MEM0_API_KEY，跳过长期记忆`，3100 不出现；admin / user /
     reviewer 登录与 `/auth/me` teamIds。
  2. 非流式无命中：发布前 `/ai/chat` 返回「知识库里没有相关内容。」、
     生成 `sessionId`、`sources=[]`；DB 落 2 条消息；Redis key 写入 2 条
     且 TTL `>0`；Mem0 仅收到分类请求无 add，日志出现 `Mem0 分类：`。
  3. 测试文档：A（公开差旅报销制度）、B（公开知识库发布 SOP）、C（私有
     内部机密制度）创建并发布，ES `kh_chunk` / `kh_document` 就绪。
  4. 流式改写（同一会话 3 轮）：
     - 第 1 轮无 rewrite 状态、有 retrieve 状态；`data-retrieve.query` 为
       原问题、items / `data-sources` / `source-document` 形状齐全且
       普通 user 不含私有文档 C；LLM messages 为 `system + user`；
       文本正常拼接，DB / Redis 各 2 条；
     - 第 2 轮 `rewrite` 状态先于 `retrieve`；`data-retrieve.query` 为
       `出差预估费用超过五千找谁加签`；LLM messages 顺序
       `system + user + assistant + user`；日志命中
       `检索改写：needRetrieve=true query=出差预估费用超过五千找谁加签`；
       Mem0 两次 search 均用改写后 query；Redis 4 条；
     - 第 3 轮「好的谢谢」仅有 rewrite 状态、无 retrieve 状态；
       `data-retrieve.query='好的谢谢'` 且 items 空、`data-sources` 空；
       LLM user prompt 为 `用户问题：好的谢谢`；文本 `不客气。`；
       Redis 窗口保持 6 条，DB 6 条。
  5. 短期记忆：新会话首轮 Redis 2 条、TTL 接近 86400；下一轮 LLM
     messages 带上一轮 user / assistant 原文；4 轮后 DB 8 条而 Redis
     窗口为最后 6 条；手动 DEL 后改走流式提问触发
     `短期记忆从库回填：sessionId=..., n=6`，Redis 重新出现且 LLM 带
     最后 6 条历史；`DELETE /ai/sessions/:id` 后 Redis key 消失、
     Mem0 收到 DELETE 且该会话 DB 会话 / 消息清零。
  6. 长期记忆 user 层：会话 A 自述身份偏好 → 日志
     `Mem0 分类：用户自述身份与回答偏好；写入=user`，Mem0 add 仅含用户
     原话、无 `run_id`、`infer=true`、带 `custom_instructions`，鉴权头
     `Token stub-mem0-key`；新会话 B 搜索命中 `run_id=null` 用户记忆，
     LLM messages 为 `system + system(【用户长期记忆】+ 原文 + 尾注) + user`，
     无 `【当前会话记忆】`；普通问题及引用李明回答的轮次分类均为
     false/false，不新增记忆且无包含「李明」的记忆。
  7. 长期记忆 session 层：会话 C 首轮写入 `run_id=C` 的会话记忆；下一轮
     search 带 `AND:[{user_id},{run_id:C}]`，LLM 同时含用户层与会话层
     两块；新会话 D 只带用户层；删除会话 C 后 Redis 与 Mem0 会话层清理，
     用户层保留。
  8. 降级：3101 非流式与流式问答均不产生 Mem0 请求、只调用问答 LLM；
     3100 改写 stub 返回 500 时日志 `检索改写失败，使用原问题` 且仍用原
     问题检索并正常回答；3102 在文档已发布有命中时返回 503
     （消息含 `未配置 OPENAI_API_KEY`），DB 会话 / 消息数不变、无 Mem0 add。
  9. 回归：`/rag/search` admin 可见私有文档 C 而 user 不可见；空白问题
     SSE 返回 `请输入问题。` 且不建会话 / 不调 LLM；上游 500 时 SSE 发
     `error + finish + [DONE]` 且不写消息 / 短记忆 / 长期记忆；工具循环
     事件与二次 LLM tool message 正常，Bocha 缺失时工具输出含
     `未配置 BOCHA_API_KEY` 并落库最终回答；v13 会话 CRUD / 跨用户 404 /
     匿名 401 / DTO 400 回归。
  10. 清理：删除全部测试会话与测试文档；Redis 测试前缀为空；PG 回到
      基线（活跃用户 3、团队 2、成员 3、活跃文档 0、会话 0、消息 0、
      `kh_user_role` 4、权限 17、`kh_role_permission` 11）；ES
      `kh_chunk` / `kh_document` 0；Neo4j 节点 0；Mongo 活跃内容回到
      基线 1（测试文档软删）；3100 / 3101 / 3102 / 4011 / 4012 端口释放，
      临时目录删除。Mem0 stub 为进程内内存实现，进程退出即销毁（运行末
      尚有 1 条 user 层记忆仅为校验删除会话不误删用户层，随 stub 销毁）。
- 配套验证：单测 36 个测试文件 / 392 条用例全部通过；`pnpm build` 通过；
  `pnpm lint` 仅剩既有 5 条 `document.service.ts` 告警，无新增告警。

---

## 12. 已知限制与 v17 交接

1. **短期记忆窗口按消息条数截断**：`slice(-maxMessages)` 在窗口边界可能
   丢掉某一轮的一半（user 或 assistant 单条），改写上下文时仍能工作，但
   要严格按轮裁剪需按 turn 对齐。
2. **短期记忆是缓存一致性妥协**：Redis 写入失败或进程崩溃时 Redis 可能
   落后于 Postgres；下次 Redis 命中会直接使用旧窗口直到 TTL 到期。要求
   强一致时应在读取时与 DB 版本对比，或改为写穿后校验。
3. **Redis 故障降级依赖 get/set 抛错**：`RedisService` 的 ioredis
   `maxRetriesPerRequest: 3`，极端情况下一次读取可能等待重试；对话会变慢
   但最终回退数据库。若需严格超时，可在 `RedisService` 加 `commandTimeout`。
4. **改写只看最近 4 条**：长对话早期主题不再参与改写；`history` 只取
   最后 4 条压缩（user 200 / assistant 120 字）用于改写，传给 LLM 的完整
   历史仍是整个工作窗口（默认 20 条）。
5. **改写可能改变检索粒度**：模型可能把问题改写得更窄或更宽，导致召回
   变化；失败时会回退原问题，但成功时若改写质量差不会自动二次检索
   （后续可在召回为空时用原问题重试）。
6. **长期记忆写入异步且依赖 LLM 分类**：`rememberTurn` fire-and-forget，
   分类器延迟或误判会导致记忆漏写 / 错层；写错后目前没有编辑 / 删除单个
   user 记忆的管理接口，只能清 Mem0 或删会话层。
7. **Mem0 REST 版本兼容**：学习版按 v3 search/add + v1 delete 实现，并
   兼容 search 数组 / `{results}` 两种返回；如果目标 Mem0 实例是旧版本
   （v1/v2 路径）或自建 OSS 版本，需要改路径常量或加配置。`add` 在 v3 是
   异步的，E2E stub 是同步内存实现；真实环境写完马上开新会话可能还没
   落库（参考自测文档也建议等待约 30 秒）。
8. **记忆只作背景**：system 明确「制度/流程以本轮检索资料为准」，但模型
   仍可能受长期记忆措辞影响；不做引用校验以外的强约束（如禁止用记忆
   回答制度问题）。
9. **没有跨会话记忆管理接口**：用户看不到 / 改不了被记住的偏好，后续
   可加 `/ai/memories` 查询与删除。
10. **v17 交接**：v17 的 Agentic RAG 工具循环会复用 v16 的
    `WorkingMessage[]` 历史窗口、改写后的 query 与长期记忆 system 块；
    新增检索工具时仍需沿用 `retrieve(query, topK, user)` 的 ACL 参数，
    不要把改写 / 记忆层做成绕过用户 scope 的旁路。
