# v17 · Agentic RAG 工具循环

> 目标：v16 已经补上短期 / 长期记忆与查询改写，但对话仍然是「一次检索 →
> 直接作答」：
>
> 1. 寒暄、个人偏好、内部制度、公开时效、先库后网这些意图没有分流；
> 2. 首轮召回不切题时（词沾边、主题不是同一件事）不会评估，也不会换词再查；
> 3. 是否联网完全交给模型在工具循环里自由决定，内部问题可能被网页带偏，
>    公开时效问题又可能被硬塞进知识库；
> 4. 非流式 `/ai/chat` 与流式 `/ai/chat/stream` 的检索策略不一致。
>
> 本版把对话升级为 **Agentic RAG 工具循环**：
>
> - **意图路由**：先识别本轮意图 `chitchat / profile / kb / web / kb_then_web`，
>   同时产出消解指代后的建议检索词 `query`，并决定本轮挂载哪些工具；
> - **检索切题评估**：知识库命中后先让 LLM 判断「是否切题」，不切题不当作
>   制度依据；无命中直接判 `empty`，不浪费一次评估调用；
> - **不足则改写再查**：首轮空或不切题时，LLM 换一种问法再查一次；知识库
>   每轮最多检索两次；
> - **按意图联网**：`web` 直接联网；`kb_then_web` 先走完知识库循环，仍不足
>   才联网；`kb` 两次后仍不足明确说没有、不联网；
> - **流式过程可见**：新增 `data-status(intent)` / `data-intent` / `data-eval`，
>   工具调用仍走 v14 的 `tool-*` 事件，命中通过 `data-sources` /
>   `source-document` 增量推送；非流式用等价的 `retrieveUntilRelevant` 环。
>
> 参考提交是后端 `8378dbd v17`（`agentic-rag.md` 是它的手工自测说明）。
> 参考实现基于 LangChain `createAgent` + 工具；学习版沿用 v11 / v14 / v16
> 的做法，**继续用原生 `fetch` + 手写工具循环，不引入 LangChain / AI SDK /
> 新依赖**，行为契约与参考实现对齐。

## 0. 先理解：v16 之后还缺什么

### 0.1 四个缺口

```text
1. 不区分意图：
   - 「你好」「好的谢谢」也走改写 + 检索，命中差时还可能回答「知识库里没有」；
   - 「以后回答短一点」「我是哪个部门」这类只关于用户自己的问题也查库；
   - 「今天人民币兑美元汇率」是公开时效问题，不该检索内部知识库。

2. 召回不等于切题：
   - 问「加班餐补怎么报」可能命中「差旅报销」——有「报销」二字但主题不同；
   - v16 只把 topK hits 直接塞给模型，模型容易顺着沾边资料编答案；
   - 没有命中时也没有「换个说法再查一次」的机会。

3. 联网时机不可控：
   - v14 / v16 把 web_search 一直挂在工具列表里，系统提示只说「资料不足时
     调用」，模型可能对内部制度问题也先搜网页，或寒暄时乱调工具；
   - 需要先确定本轮允许检索 / 允许联网，工具列表按意图挂载。

4. 非流式没有评估环：
   - v16 的 /ai/chat 只 retrieve 一次就作答；流式则完全交给模型；
   - v17 让非流式也走「查一次 → 评估 → 不足改写再查一次」，与流式同一套
     retrieveAndGrade 语义。
```

### 0.2 本版方案总览

```text
POST /ai/chat 或 POST /ai/chat/stream（已登录 + search 权限）
  ▼
ChatSessionService：拿到 / 创建 session（归属校验 404）
loadWorkingHistory(userId, sessionId)  （沿用 v16 Redis 热窗口 / PG 回填）
  ▼
ChatQueryRewriteService.classify(question, history)
  └─ 无 LLM Key / 失败 → 回退 kb 意图：{ intent:'kb', label:'知识库',
       query:question, allowRetrieve:true, allowWeb:false }

  意图 → 工具开关：
    chitchat   → 不检索、不联网（不挂工具）
    profile    → 不检索、不联网（不挂工具）
    kb         → allowRetrieve=true,  allowWeb=false
    web        → allowRetrieve=false, allowWeb=true
    kb_then_web→ allowRetrieve=true,  allowWeb=true
  ▼
非流式 /ai/chat：
  allowRetrieve → retrieveUntilRelevant：
      ① retrieveAndGrade(question, plan.query, topK, user)
           retrieve(query, topK, user) → gradeHits(question, rawHits)
      ② eval.ok 或 error → 停
      ③ 否则 rewriteAfterRetrieve(question, usedQuery, grade, rawHits)
         → 有新 query 才再跑一次 retrieveAndGrade(retried=true)
    allowWeb && (!allowRetrieve || kbInsufficient) → webSearch.search(searchQuery)
    intent==='kb' && kbInsufficient → 固定回答「知识库里没有相关内容。」（仍落记忆）
    ▼
    组装 messages：system（按意图 / 是否有 KB / 是否有 web 生成）
      [记忆块] + ...history
      user：知识库资料（如果有）+ 联网结果（如果有）+ 用户问题
    ▼
    invokeLlm → 引用过滤 sources → 落库 + 短记忆 + rememberTurn

流式 /ai/chat/stream：
  writeEvent start / data-session
  data-status { stage:'intent', text:'正在识别意图…' }
  plan = classify(question, history)
  data-intent { intent, label, query, allowRetrieve, allowWeb }
  memHits = longMemory.search(userId, sessionId, question)
  tools = plan.allowRetrieve ? [retrieve_knowledge, rewrite_query] : []
        + plan.allowWeb ? [web_search] : []
  system = systemForPlan(plan)
  user = （allowRetrieve 时「建议检索词：plan.query」+）「用户问题：question」
  ▼
  原生工具循环（最多 6 次模型调用）：
    模型流式返回 reasoning / content / tool_calls
    tool_calls → tool-input-start / tool-input-delta / tool-input-available
      retrieve_knowledge(input.query, input.topK?)
        ├─ 本轮第 3 次 → 返回 insufficient + error「本轮知识库最多检索两次…」
        ├─ retrieveAndGrade(...) → writeEvent data-eval result.eval
        ├─ eval.reason==='error' → warn 日志 + 返回 error/insufficient
        ├─ !eval.ok → 返回 items:[], insufficient:true（不把 rawHits 给模型）
        └─ eval.ok → packRetrieveResult(hits)：追加 persistSources（编号续接），
               writeEvent data-sources（累计列表）+ 每个 source-document，
               返回 { query, items, context, eval }
      rewrite_query(input.focus?)
        ├─ 未检索过 / 当前资料已切题 → 返回 error，不调改写
        ├─ writeEvent data-status { stage:'rewrite', text:'正在改写检索词…' }
        ├─ rewriteAfterRetrieve(...) → 新 query 或 error「无法改写出与上次不同的检索词」
        └─ 返回 { query, previousQuery, reason, focus }
      web_search(input.query, input.count?)
        └─ WebSearchService.search → 返回 { query, items, error? }
    tool-output-available（输出 JSON 回填 tool 消息）
    → 直到模型不再返回 tool_calls 或达到 6 次上限
  ▼
  answer = 累积 content.trim()
  citedSources = persistSources 中被回答 [n] 引用的条目
  finalAnswer = answer || '未能生成回答。'
  appendTurn + shortMemory.appendTurn（try 内）；void rememberTurn（try 外）
  finish / [DONE]
  ▼
  DELETE /ai/sessions/:id 清理逻辑沿用 v16（DB + 短记忆 + 会话层长期记忆）
```

### 0.3 关键契约与边界

1. **意图只决定「挂哪些工具」，不改写用户问题本身**：
   - `classify(question, history)` 在有 LLM Key 时**即使没有历史也会调用**
     LLM（与 v16 rewrite 不同），产出 `{ intent, standalone_query }`；
   - `standalone_query` 为空时回退原问题；失败 / 无 Key / 非法 JSON /
     字段类型错误都回退 `intent='kb'`、`query=question`，
     `allowRetrieve=true, allowWeb=false`，宁可多检索也不漏内部制度；
   - `label` 固定映射：`chitchat=闲聊`、`profile=个人偏好`、`kb=知识库`、
     `web=联网搜索`、`kb_then_web=知识库，不足则联网`；
   - 工具开关：`allowRetrieve = intent ∈ {kb, kb_then_web}`，
     `allowWeb = intent ∈ {web, kb_then_web}`。

2. **检索切题评估 `gradeHits(question, hits)`**：
   - `hits.length === 0` → `{ ok:false, reason:'empty', text:'未检索到资料' }`，
     不调用 LLM；
   - 未配置 LLM Key → `{ ok:true, reason:'relevant', text:'有召回（未配置评估模型）' }`；
   - 有 Key → 调 `/chat/completions` JSON `{ relevant, reason }`：
     切题 `{ ok:true, reason:'relevant' }`；不切题 `{ ok:false, reason:'irrelevant' }`；
     `reason` 为空时用 `资料切题` / `资料不切题` 兜底；日志
     `检索评估：切题|不切题 <text.slice(0,80)>`；
   - 评估请求失败 / 非 JSON / 字段错误 → warn 日志
     `检索评估失败，按有召回放行：...`，返回 `{ ok:true, reason:'relevant',
     text:'评估失败，按有召回处理' }`（避免误杀已有召回）。

3. **不足后改写 `rewriteAfterRetrieve(question, previousQuery, grade, hits)`**：
   - `fallback = distinctQuery(question, previousQuery)`（`question` 与
     `previousQuery` 去空白归一化后相同则返回空串，表示无法再查）；
   - 未配置 LLM Key → 直接返回 `fallback`；
   - 有 Key → prompt 带用户原问题、上次检索词、不足原因、上次命中摘要
     （若有；最多 3 条）；返回 `{ query }` 经 `distinctQuery` 归一化；
     与上次相同或为空时回退 `fallback`；成功日志
     `检索改写：<旧 query 前 40 字> → <新 query 前 40 字>`；
   - 失败 → warn 日志 `检索改写失败，回退原问题：...`，返回 `fallback`；
   - 永不抛出。

4. **`retrieveAndGrade` 是单次检索 + 评估的唯一入口**：
   - `usedQuery = opts.query.trim() || opts.question`；
   - `retried=true` 时 `eval.query = previousQuery || usedQuery`，
     `eval.retryQuery = usedQuery`；否则 `eval.query = usedQuery`，
     无 `retryQuery` 字段；
   - 检索 / 评估抛错（评估自身会吞错，主要是检索）→ 返回
     `rawHits:[], hits:[], grade:{ok:false,reason:'empty',text:'检索失败：<detail>'},
     eval:{ok:false,reason:'error', text: retried?'改写后再次检索失败':'检索失败', ...}`，
     并保留 `usedQuery`；
   - 切题（`grade.ok`）时 `hits = rawHits`，否则 `hits = []`；`rawHits`
     始终给改写器看，不切题时**不能**当制度依据。

5. **`eval` 枚举（推给前端 `data-eval`）**：
   - `reason`: `ok | retried_ok | empty | retried_empty | irrelevant |
     retried_irrelevant | error`；
   - `ok`：`ok` / `retried_ok` 为 true，其余 false；
   - 文案：`ok` 用 `grade.text`；`retried_ok` → `已改写再查，${grade.text}`；
     `empty` → `未检索到资料`；`retried_empty` → `改写后仍无结果`；
     `irrelevant` → `grade.text`；`retried_irrelevant` →
     `改写后仍不切题：${grade.text}`；`error` → `检索失败` /
     `改写后再次检索失败`；
   - `query` 始终是**首轮**检索词（再查时取 `previousQuery`），`retried`
     表示是否已经改写再查，`retryQuery` 仅再查时存在。

6. **非流式 `/ai/chat`**：
   - 有 `allowRetrieve` 时走 `retrieveUntilRelevant`：首轮评估 `ok` 或
     `error` 立即停；否则改写，改写为空不二查；`onEval` / `onRewrite`
     可选回调（非流式不传）；
   - `kbInsufficient = !eval.ok`（`allowRetrieve=false` 时保持 false）；
   - 联网条件：`plan.allowWeb && (!plan.allowRetrieve || kbInsufficient)`；
     联网查询词用 `retrieved.usedQuery || plan.query || question`；
   - 只有 `plan.intent === 'kb' && kbInsufficient` 才返回固定话术
     「知识库里没有相关内容。」；`kb_then_web` 即使库不足也继续（网上有结果
     就答，没有就由模型说不知道）；
   - LLM 无 Key 时：固定话术分支仍可返回（不 503）；其余情况抛 503，
     且不落库；
   - 长期记忆 search 用 `plan.query`；system 之后插入记忆块，再放 history，
     最后 userTurn；userTurn 段落顺序：`知识库资料：`（有 hits 时）、
     `联网结果：`（web 存在时，无论成功失败）、`用户问题：<trimmed>`，用
     `\n\n` 连接；
   - `buildWebContext(web)`：`web.error` 存在 → 返回 error 文案；
     `items` 为空 → `无结果。`；否则每项
     `${i+1}. ${title}\n${url}\n${snippet}`，项间 `\n\n`；
   - system prompt 按 `buildSystemPrompt(intent, hasKb, web)` 组装：有 KB 才
     要求 [n] 引用；`kb` / `kb_then_web` 且无 KB 时提示不要编造内部制度；
     web 有 items 时提示用标题+链接、不要写成公司内部规定；`chitchat` /
     `profile` 提示可回应寒暄或偏好、不编造制度；末尾统一「若资料不足以回答，
     明确说不知道。回答简洁，必要时列出条目。」；
   - 落库 / 短记忆 / `rememberTurn` 与 v16 一致（含固定话术分支）。

7. **流式 `/ai/chat/stream` 事件协议（v17 变更点）**：
   - 保留：`start`、`data-session`、`data-status`、`data-sources`、
     `source-document`、`reasoning-*`、`text-*`、`tool-*`、`error`、`finish`、
     `[DONE]`；
   - 新增：`data-status { stage:'intent', text:'正在识别意图…' }`（每次非空
     问题都发）、`data-intent { intent, label, query, allowRetrieve, allowWeb }`、
     `data-eval { ok, reason, text, retried, query, retryQuery? }`（每次
     `retrieve_knowledge` 后发）；
   - 移除 v14/v16 的一次性 `data-retrieve`：检索词与结果改由 `data-intent` +
     `data-eval` + 工具输出 / `data-sources` 表达；
   - 不再有 v16 开头的 `data-status { stage:'rewrite' }`（有历史时）；改写
     状态只在 `rewrite_query` 真正执行时发送
     `{ stage:'rewrite', text:'正在改写检索词…' }`；
   - `data-sources` 是**累计**列表（`persistSources`）；新命中编号从已有
     `persistSources.length + 1` 续接，每轮 `retrieve_knowledge` 都会追加并
     重发 `data-sources`，再为本次**新增** sources 发 `source-document`
     （`sourceId=documentId`，`title=[n] 文档标题`）；
   - `retrieve_knowledge` 工具输出：`{ query, items, context, eval,
     insufficient? }`；不切题 / 失败时 `items:[]`，`context` 为空串，
     `insufficient:true`（失败还带 `error`）；切题时 `item` 字段为
     `{ index, documentId, documentTitle, heading, excerpt }`，`context` 格式
     `[n] 标题 / heading\n正文前 800 字`；
   - `rewrite_query` 输出：成功 `{ query, previousQuery, reason, focus? }`；
     未先检索 `{ error:'请先调用 retrieve_knowledge' }`；已切题
     `{ error:'当前资料已切题，无需改写', query }`；改不出新词
     `{ error:'无法改写出与上次不同的检索词', previousQuery, reason }`；
   - `web_search` 输出沿用 `WebSearchService.search` 返回
     `{ query, items, error? }`；缺 query 参数时 `{ query:'', items:[],
     error:'缺少搜索关键词 query' }`；未知 / 未挂载工具
     `{ error:'未知工具：<name>' }`；
   - 模型请求 `tools` 只包含本轮挂载的工具；没有工具时**省略 `tools` 与
     `tool_choice`**（不能发空数组）；`MAX_MODEL_CALLS = 6`；
   - 知识库工具最多执行 2 次（`retrieveCount`），第 3 次直接返回
     `{ query, items:[], insufficient:true, error:'本轮知识库最多检索两次，
     请根据已有评估作答或联网' }`；
   - 人工消息：`allowRetrieve` 时
     `建议检索词（可按问题改写后再检索）：${plan.query}\n\n用户问题：${question}`，
     否则仅 `用户问题：${question}`；长期记忆 search 用**原问题**
     `question`（不是 plan.query）；
   - 收尾只按被引用的 `persistSources` 落 `sources`（没有 `[n]` 或全部越界
     → 空数组）；`finalAnswer = answer || '未能生成回答。'`；上游调用失败 /
     流异常发 `error` + `finish` + `[DONE]`，不写会话 / 短记忆 / 长期记忆；
     落库失败只 warn，仍发 finish，`rememberTurn` 照常触发（与 v16 相同）。

8. **提示词契约（学习版沿用参考实现）**：
   - 路由 prompt 说明五类 intent、易混（「我是哪个部门 / 以后回答短一点」→
     profile；「预算审核员属于哪个部门」→ kb；记忆里的用户部门不改变本题
     意图）、standalone_query 规则（消解指代、不超过 40 字、不编造专有名词、
     闲聊 / 偏好用原问题），要求只输出 JSON
     `{"intent":"kb","standalone_query":"..."}`；
   - 评估 prompt 要求区分同主题与词沾边、只看给定标题和摘录、不假设库里
     还有别的文档，只输出 JSON `{"relevant":true,"reason":"..."}`；
   - 再查改写 prompt 要求紧扣原问题、不重复上次检索词、可换同义 / 补全实体、
     不编造条款号，只输出 JSON `{"query":"..."}`；
   - `systemForPlan(plan)` 按意图写清循环规则（知识库最多两次、切题即停、
     不要第三次 retrieve、kb 两次后仍不足不联网、web 用标题+链接、
     kb_then_web 先库后网等）。

9. **不改数据库、不新增依赖、不改 DTO / Controller 路由**：
   - 沿用 v16 的 `kh_ai_session` / `kh_ai_message` / 短期 / 长期记忆表与 Redis；
   - `package.json` 不改（`zod` 已在依赖中）；
   - `/ai/chat` 响应形状不变（`sessionId / answer / sources`）；
   - `/ai/chat/stream` 请求形状不变，事件协议按上条演进；
   - `AiModule` 不用新增 provider（`WebSearchService` 已注册，
     `AiChatService` 构造多注入它即可；`agentic-retrieve.ts` 是纯函数模块）；
   - 无需新增 `.env.example` 配置（意图 / 评估 / 再查改写复用
     `AI_QUERY_REWRITE_TIMEOUT_MS` 与现有 LLM / Bocha 配置）。

---

## 1. 交付范围与目录

```text
src/
└── ai/
    ├── chat-query-rewrite.service.ts      # 修改：classify 五意图 + rewrite 兼容
    │                                      #   + gradeHits + rewriteAfterRetrieve
    ├── agentic-retrieve.ts                # 新增：retrieveAndGrade / retrieveUntilRelevant
    ├── ai-chat.service.ts                 # 修改：非流式 Agentic RAG（注入 WebSearchService）
    └── ai-stream.service.ts               # 修改：data-intent / data-eval、三工具循环

单测（新增 / 扩展）：
├── src/ai/agentic-retrieve.spec.ts        # 新增
├── src/ai/chat-query-rewrite.service.spec.ts  # 重写 / 扩展：意图、评估、再查改写
├── src/ai/ai-chat.service.spec.ts         # 扩展：意图分流、评估环、联网、固定话术
└── src/ai/ai-stream.service.spec.ts       # 扩展：data-intent / data-eval / 工具循环

文档（新增）：
└── docs/v17-agentic-rag.md

不改：init-scripts、DTO、Controller、ai.module.ts（provider 已齐）、
package.json、.env.example、v13–v16 既有会话 / 记忆语义。
```

---

## 2. T1 `ChatQueryRewriteService`：意图路由 + 切题评估 + 不足改写

### 2.1 导入、常量与类型

在现有 `chat-query-rewrite.service.ts` 上扩展（保留 `extractCompletionContent`
/ `parseJsonObject` / `compactRewriteContext` 的用法）：

```ts
import type { ChunkHit } from '../pipeline/types/pipeline.types.js';

export const CHAT_INTENTS = [
  'chitchat',   // 问好、致谢、与库无关的闲聊
  'profile',    // 只问 / 改用户自己的名字、部门、回答偏好
  'kb',         // 公司制度、流程、岗位、内部系统
  'web',        // 只要公开时效信息
  'kb_then_web' // 先查知识库，不够再联网
] as const;

export type ChatIntent = (typeof CHAT_INTENTS)[number];

export type ChatRoutePlan = {
  intent: ChatIntent;
  label: string;
  query: string;          // 消解指代后的独立短查询
  allowRetrieve: boolean; // kb / kb_then_web
  allowWeb: boolean;      // web / kb_then_web
};

// 兼容 v16 调用方 / 测试的精简形态
export type RetrieveQueryPlan = { query: string; needRetrieve: boolean };

export type HitGrade = {
  ok: boolean;
  reason: 'empty' | 'relevant' | 'irrelevant';
  text: string;
};
```

常量：

```ts
const INTENT_LABEL: Record<ChatIntent, string> = {
  chitchat: '闲聊',
  profile: '个人偏好',
  kb: '知识库',
  web: '联网搜索',
  kb_then_web: '知识库，不足则联网',
};
```

zod schema 与 prompt：

- `routeSchema = z.object({ intent: z.enum(CHAT_INTENTS), standalone_query: z.string() })`
- `gradeSchema = z.object({ relevant: z.boolean(), reason: z.string() })`
- `retryRewriteSchema = z.object({ query: z.string() })`
- `ROUTE_PROMPT`（五意图定义 + 易混 + standalone_query 规则 + 只输出 JSON）
- `GRADE_PROMPT`（切题 / 不切题判定标准 + 只输出 JSON）
- `RETRY_REWRITE_PROMPT`（换问法、不重复、不编造 + 只输出 JSON）

> 注意：学习版不用 LangChain structured output，仍走 OpenAI 兼容
> `/chat/completions`：`temperature: 0`、`response_format:{type:'json_object'}`、
> `model`、`messages:[system, user]`、`signal: AbortSignal.timeout(timeoutMs)`。
> 三个调用共用私有 `callJson<T>(schema, systemPrompt, userContent)`：非 2xx
> 抛 `status=... body=...`，解析 `extractCompletionContent` →
> `parseJsonObject` → `schema.parse`。

### 2.2 `classify(question, history)`

1. `const fallback = this.toPlan('kb', question);`
2. 无 `apiKey` → 直接返回 `fallback`（不调 LLM）。
3. `const context = compactRewriteContext(history);`
4. `callJson(routeSchema, ROUTE_PROMPT, context ? \`对话：\n${context}\n\n当前问题：${question}\` : \`当前问题：${question}\`)`；
   - 注意：**没有历史也会调用**（只要配置了 Key）。
5. `const query = result.standalone_query.trim() || question;`
6. `const plan = this.toPlan(result.intent, query);`
7. 日志：`this.logger.log(\`意图：${plan.intent} query=${plan.query.slice(0, 80)}\`)`；
8. 异常：`logger.warn(\`意图识别失败，按知识库处理：${message}\`)` → 返回 `fallback`。

### 2.3 `rewrite(question, history)` 兼容方法

```ts
async rewrite(question: string, history: WorkingMessage[]): Promise<RetrieveQueryPlan> {
  const plan = await this.classify(question, history);
  return { query: plan.query, needRetrieve: plan.allowRetrieve };
}
```

保留它只是为了兼容可能的旧调用 / 单测；v17 的 `AiChatService` /
`AiStreamService` 改调 `classify`。

### 2.4 `gradeHits(question, hits)`

```ts
async gradeHits(question: string, hits: ChunkHit[]): Promise<HitGrade>
```

- 空数组 → `{ ok:false, reason:'empty', text:'未检索到资料' }`（不调 LLM）。
- 无 `apiKey` → `{ ok:true, reason:'relevant', text:'有召回（未配置评估模型）' }`。
- 有 Key：
  - user 内容：`用户问题：${question}\n\n命中资料：\n${summarizeHits(hits)}`；
  - `summarizeHits(hits, limit = 5)`：每项
    `${i + 1}. ${hit.documentTitle}${heading ? ` / ${heading}` : ''}（分=${score}）\n${snippet}`
    - `snippet = hit.content.replace(/\s+/g, ' ').trim().slice(0, 180)`
    - `score = Number.isFinite(hit.score) ? hit.score.toFixed(2) : '-'`
    - 项间 `\n`；
  - `ok = parsed.relevant`；
  - `text = parsed.reason.trim() || (ok ? '资料切题' : '资料不切题')`；
  - 日志 `检索评估：${ok ? '切题' : '不切题'} ${text.slice(0, 80)}`；
  - 返回 `{ ok, reason: ok ? 'relevant' : 'irrelevant', text }`。
- 异常：warn `检索评估失败，按有召回放行：...`，返回
  `{ ok:true, reason:'relevant', text:'评估失败，按有召回处理' }`。

### 2.5 `rewriteAfterRetrieve(question, previousQuery, grade, hits)`

```ts
async rewriteAfterRetrieve(
  question: string,
  previousQuery: string,
  grade: HitGrade,
  hits: ChunkHit[],
): Promise<string>
```

1. `const fallback = distinctQuery(question, previousQuery);`
2. 无 `apiKey` → 返回 `fallback`。
3. `hitBlock = hits.length ? \`\n上次命中（不切题）：\n${summarizeHits(hits, 3)}\` : '\n上次无命中。'`
4. user 内容：`用户问题：${question}\n上次检索词：${previousQuery}\n不足原因：${grade.text}${hitBlock}`。
5. `callJson(retryRewriteSchema, RETRY_REWRITE_PROMPT, userContent)`。
6. `const query = distinctQuery(result.query.trim(), previousQuery);`
   - 有值：日志 `检索改写：${previousQuery.slice(0,40)} → ${query.slice(0,40)}`，返回 `query`；
   - 空串：返回 `fallback`。
7. 异常：warn `检索改写失败，回退原问题：...`，返回 `fallback`。

`distinctQuery(next, previous)`：

```ts
function distinctQuery(next: string, previous: string): string {
  const query = next.replace(/\s+/g, ' ').trim();
  if (!query) return '';
  if (query === previous.replace(/\s+/g, ' ').trim()) return '';
  return query;
}
```

### 2.6 私有 `toPlan`

```ts
private toPlan(intent: ChatIntent, query: string): ChatRoutePlan {
  const kb = intent === 'kb' || intent === 'kb_then_web';
  return {
    intent,
    label: INTENT_LABEL[intent],
    query,
    allowRetrieve: kb,
    allowWeb: intent === 'web' || intent === 'kb_then_web',
  };
}
```

### 2.7 自测点

- `classify`：无 Key 回退 kb 且不 fetch；有 Key 无历史也 fetch；五意图
  的 `allowRetrieve` / `allowWeb` / `label` 映射正确；`standalone_query`
  空白回退原问题；代码围栏 JSON 可解析；非 2xx / 网络异常 / 非 JSON /
  非法 intent / 字段类型错误都回退 kb。
- `rewrite`：把 classify 结果映射成 `{query, needRetrieve: allowRetrieve}`。
- `gradeHits`：空命中不 fetch；无 Key 放行；相关 / 不相关 / reason 空白兜底；
  请求体 `temperature:0` + `json_object` + 命中摘要格式；异常放行并 warn。
- `rewriteAfterRetrieve`：无 Key 回退原问题；返回新 query；返回与上次相同
  或空白回退原问题；原问题与上次相同返回空串；请求体包含上次命中摘要
  （最多 3 条）/ 无命中提示；异常回退。

---

## 3. T2 `src/ai/agentic-retrieve.ts`：单次检索评估 + 非流式等价环

### 3.1 导出类型

```ts
export type RetrieveEvalReason =
  | 'ok' | 'retried_ok'
  | 'empty' | 'retried_empty'
  | 'irrelevant' | 'retried_irrelevant'
  | 'error';

export type RetrieveEval = {
  ok: boolean;
  reason: RetrieveEvalReason;
  text: string;
  retried: boolean;
  query: string;       // 首轮检索词
  retryQuery?: string; // 仅再查时有
};

export type GradedRetrieve = {
  rawHits: ChunkHit[]; // 给改写器看；不切题时不能当依据
  hits: ChunkHit[];    // 仅切题时有
  grade: HitGrade;
  eval: RetrieveEval;
  usedQuery: string;
};
```

常量：

```ts
const EMPTY_GRADE: HitGrade = { ok:false, reason:'empty', text:'未检索到资料' };
```

### 3.2 `retrieveAndGrade(opts)`

参数：`{ question, query, topK, user?, retrieval, rewrite, retried?, previousQuery? }`。

1. `usedQuery = opts.query.trim() || opts.question`
2. `retried = Boolean(opts.retried)`
3. `displayQuery = retried ? (opts.previousQuery || usedQuery) : usedQuery`
4. `retryQuery = retried ? usedQuery : undefined`
5. try：
   - `rawHits = await retrieval.retrieve(usedQuery, topK, user)`（必须传 user）
   - `grade = await rewrite.gradeHits(question, rawHits)`
   - 返回 `{ rawHits, hits: grade.ok ? rawHits : [], grade, eval: toEval(grade, displayQuery, retried, retryQuery), usedQuery }`
6. catch：
   - `detail = error instanceof Error ? error.message : String(error)`
   - 返回 `{ rawHits: [], hits: [], grade: { ...EMPTY_GRADE, text:`检索失败：${detail}` }, eval: { ok:false, reason:'error', text: retried ? '改写后再次检索失败' : '检索失败', retried, query: displayQuery, retryQuery }, usedQuery }`

### 3.3 `retrieveUntilRelevant(opts)`

参数：`{ question, query, topK, user?, retrieval, rewrite, onEval?, onRewrite? }`；
返回 `{ hits, eval, usedQuery }`。

1. `first = await retrieveAndGrade({... 不传 retried/previousQuery })`
2. `onEval?.(first.eval)`
3. 若 `first.eval.ok || first.eval.reason === 'error'` → 返回 `{ hits: first.hits, eval: first.eval, usedQuery: first.usedQuery }`
4. `retryQuery = await rewrite.rewriteAfterRetrieve(question, first.usedQuery, first.grade, first.rawHits)`
5. 若 `!retryQuery` → 返回 `{ hits: [], eval: first.eval, usedQuery: first.usedQuery }`（注意 hits 强制空：首轮不切题，`first.hits` 也是空；但显式写空更稳）
6. `onRewrite?.(retryQuery)`
7. `second = await retrieveAndGrade({ question, query: retryQuery, topK, user, retrieval, rewrite, retried: true, previousQuery: first.usedQuery })`
8. `onEval?.(second.eval)`
9. 返回 `{ hits: second.hits, eval: second.eval, usedQuery: second.usedQuery }`

### 3.4 `toEval(grade, query, retried, retryQuery?)`

- `grade.reason === 'relevant'` →
  `{ ok:true, reason: retried ? 'retried_ok' : 'ok', text: retried ? \`已改写再查，${grade.text}\` : grade.text, retried, query, ...(retryQuery ? { retryQuery } : {}) }`
- `grade.reason === 'empty'` →
  `{ ok:false, reason: retried ? 'retried_empty' : 'empty', text: retried ? '改写后仍无结果' : grade.text, retried, query, ...(retryQuery ? { retryQuery } : {}) }`
- 其他（`irrelevant`）→
  `{ ok:false, reason: retried ? 'retried_irrelevant' : 'irrelevant', text: retried ? \`改写后仍不切题：${grade.text}\` : grade.text, retried, query, ...(retryQuery ? { retryQuery } : {}) }`

> 注意 `retryQuery` 仅在有值时出现在对象里（避免 JSON 里出现 `undefined`，
> 也方便测试 `toEqual` 精确断言）。

### 3.5 自测点

- 首轮切题：retrieve 收到 usedQuery / topK / user；`eval.reason='ok'`、`hits=rawHits`。
- 首轮无命中：不调 retrieve？仍然调 retrieve；gradeHits 返回 empty →
  `hits=[]`，`retrieveUntilRelevant` 会调 `rewriteAfterRetrieve` 并再查一次。
- 首轮不切题、改写成功 → 第二次 `retried_ok`，`eval.query=首轮`，
  `eval.retryQuery=新词`，`onEval` 两次、`onRewrite` 一次。
- 第二次仍空 / 仍不切题 → `retried_empty` / `retried_irrelevant`。
- 改写返回空串 → 不二查，返回首轮 eval 且 hits 为空。
- 首轮检索抛错 → `eval.reason='error'`，不调 grade/rewrite，不再查。
- 第二次检索抛错 → `reason='error'`，`text='改写后再次检索失败'`，保留 retryQuery。

---

## 4. T3 `AiChatService`：非流式 Agentic RAG

### 4.1 注入与依赖

构造函数新增第 7 个参数：

```ts
private readonly webSearch: WebSearchService,
```

import `retrieveUntilRelevant`、`WebSearchService` 类型、`ChatIntent`、
`WebSearchResult`。`AiModule` 已注册 `WebSearchService`，无需改动。

### 4.2 `chat` 主流程（替换 v16 的 rewrite + 单次 retrieve）

```ts
const history = user
  ? await this.loadWorkingHistory(user.userId, sessionId)
  : [];
const plan = await this.queryRewrite.classify(trimmed, history);
const memHitsP = user
  ? this.longMemory.search(user.userId, sessionId, plan.query)
  : Promise.resolve({ user: [] as string[], session: [] as string[] });

let hits: ChunkHit[] = [];
let kbInsufficient = false;
let searchQuery = plan.query || trimmed;
if (plan.allowRetrieve) {
  const retrieved = await retrieveUntilRelevant({
    question: trimmed,
    query: plan.query,
    topK,
    user,
    retrieval: this.retrieval,
    rewrite: this.queryRewrite,
  });
  hits = retrieved.hits;
  kbInsufficient = !retrieved.eval.ok;
  searchQuery = retrieved.usedQuery || searchQuery;
}

const web =
  plan.allowWeb && (!plan.allowRetrieve || kbInsufficient)
    ? await this.webSearch.search(searchQuery)
    : undefined;
const memHits = await memHitsP;

if (plan.intent === 'kb' && kbInsufficient) {
  // 固定话术分支：与 v16 相同，仍 appendTurn + shortMemory + rememberTurn
  ...
}

if (!this.apiKey) throw new ServiceUnavailableException(...);

const memoryMsg = this.longMemory.buildSystemMessage(memHits);
const parts: string[] = [];
if (hits.length) parts.push(`知识库资料：\n${this.buildContext(hits)}`);
if (web) parts.push(`联网结果：\n${this.buildWebContext(web)}`);
parts.push(`用户问题：${trimmed}`);
const userTurn = parts.join('\n\n');

const answer = await this.invokeLlm([
  { role: 'system', content: this.buildSystemPrompt(plan.intent, hits.length > 0, web) },
  ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
  ...history.map(...),
  { role: 'user', content: userTurn },
]);
```

要点：
- `memHitsP` 并发发起，在检索 / 联网都结束后再 `await`（不阻塞检索流程，
  也避免未处理 rejection）。
- `web` 只在条件成立时请求一次；请求失败由 `WebSearchService` 返回
  `{ query, items:[], error }`，不抛出。
- `plan.intent === 'kb'` 且 `kbInsufficient` 才固定话术；其他意图（含
  `kb_then_web`）继续调 LLM。
- 固定话术分支中 `history` 已加载，`shortMemory.appendTurn(..., history, ...)`
  和 `rememberTurn` 与成功分支一致；`memHits` 不参与固定话术但 search 已发起
  （可与参考实现一样先 await 再判断；Promise 已启动）。
- 成功分支 `sources = this.toCitedSources(answer, hits)`（web 不进 sources），
  落库 / 短记忆 / `rememberTurn` / 日志与 v16 一致；日志仍为
  `RAG 对话完成：hits=..., cited=..., answerLength=...`。

### 4.3 私有 prompt 辅助

新增：

```ts
private buildWebContext(web: WebSearchResult): string {
  if (web.error) return web.error;
  if (!web.items.length) return '无结果。';
  return web.items
    .map((hit, i) => `${i + 1}. ${hit.title}\n${hit.url}\n${hit.snippet}`)
    .join('\n\n');
}

private buildSystemPrompt(
  intent: ChatIntent,
  hasKb: boolean,
  web?: WebSearchResult,
): string {
  let prompt =
    '你是企业知识库助手。结合对话历史和记忆里的用户背景回答。' +
    '制度/流程以本轮知识库资料为准，不要用记忆替代文档。';
  if (hasKb) {
    prompt +=
      '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
      '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。';
  } else if (intent === 'kb' || intent === 'kb_then_web') {
    prompt += '知识库没有切题资料，不要编造内部制度。';
  }
  if (web?.items.length) {
    prompt += '联网结果只作公开信息补充，用标题+链接说明，不要写成公司内部规定。';
  }
  if (intent === 'chitchat' || intent === 'profile') {
    prompt += '可回应寒暄或个人偏好，不要编造制度。';
  }
  prompt += '若资料不足以回答，明确说不知道。回答简洁，必要时列出条目。';
  return prompt;
}
```

删除旧的 `CHAT_SYSTEM_PROMPT` 常量（改由 `buildSystemPrompt` 生成）。

### 4.4 自测点

- 空白问题：不调 classify / retrieval / LLM（沿用）。
- 意图 `chitchat` / `profile`：不检索、不联网；system prompt 含对应提示；
  userTurn 只有 `用户问题：...`；落记忆正常。
- 意图 `web`：不检索；`webSearch.search(plan.query || trimmed)` 被调；
  userTurn 含 `联网结果：`；`sources=[]`。
- `kb` 切题：retrieve 走 `retrieveAndGrade` + `gradeHits`；sources 引用过滤；
  userTurn 含 `知识库资料：`；不联网。
- `kb` 首轮不切题 → `rewriteAfterRetrieve` → 第二次切题：最终用第二次 hits；
  LLM 看到的是第二次命中资料；`kbInsufficient=false`。
- `kb` 两次仍不足：固定话术「知识库里没有相关内容。」，不调 LLM、不联网，
  仍落库 / 短记忆 / rememberTurn；即使没 Key 也不 503。
- `kb_then_web`：库不足时调 `webSearch.search(usedQuery)`；不返回固定话术；
  userTurn 同时可能有 `联网结果：`（库无 hits 时只有联网 + 用户问题）；
  web 无结果 / 报错时仍调 LLM，`buildWebContext` 文案进 userTurn。
- `kb_then_web` 库切题：不联网。
- 无 Key + 需要 LLM 的分支（例如有 hits / web 意图）→ 503，不落库。
- 长期记忆 search 用 `plan.query`；记忆块位置仍是 system 之后、history 之前。
- 检索 / 评估 / 改写异常：`retrieveUntilRelevant` 降级结果（`error` →
  对 kb 走固定话术；对 kb_then_web 继续 LLM）不抛出。

---

## 5. T4 `AiStreamService`：工具定义 + 回合状态 + 原生工具循环

### 5.1 常量与工具 schema

- `MAX_MODEL_CALLS = 6`（v16 是 4）。
- 新增三个工具定义（OpenAI function 格式）：

```ts
const RETRIEVE_KNOWLEDGE_TOOL = {
  type: 'function',
  function: {
    name: 'retrieve_knowledge',
    description:
      '检索企业知识库一次（仅当前用户可见文档）并评估是否切题。不会自动再查。eval.ok 为 false 时先 rewrite_query，再用新词再调本工具。本轮最多两次。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '适合检索的关键词或短句' },
        topK: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: '条数，默认与请求一致',
        },
      },
      required: ['query'],
    },
  },
};

const REWRITE_QUERY_TOOL = {
  type: 'function',
  function: {
    name: 'rewrite_query',
    description:
      '根据上次检索评估改写检索词。仅在 retrieve_knowledge 返回 insufficient 后调用，再把返回的 query 交给 retrieve_knowledge。',
    parameters: {
      type: 'object',
      properties: {
        focus: { type: 'string', description: '希望改写时强调的缺口，可空' },
      },
    },
  },
};
```

`WEB_SEARCH_TOOL` 沿用 v14，但 description 更新为 v17：

```text
联网搜索公开信息（Bocha）。仅在知识库循环结束后仍 insufficient，或本轮只需公开时效信息时调用。不要用网页替代已切题的知识库资料。
```

### 5.2 `systemForPlan(plan)`（模块级函数）

按 `ChatRoutePlan` 生成系统提示词：

- 基础：`你是企业知识库助手，必须按 Agentic RAG 循环作答，不要跳步。结合对话历史和记忆里的用户背景，但制度/流程以本轮检索资料为准。本轮意图：${plan.label}。`
- `plan.allowRetrieve`：
  `建议检索词「${plan.query}」，可改写成更准的 query。循环：① retrieve_knowledge；② 若 eval.ok 则用 context 作答并标 [n]；③ 若 insufficient，先 rewrite_query，再用返回的新词再次 retrieve_knowledge（知识库最多两次）；④ 两次后仍不足再考虑联网。eval.ok 后不要再检索、不要改写。不要第三次 retrieve_knowledge。不要用记忆替代文档。`
  否则：`不要调用 retrieve_knowledge 或 rewrite_query。`
- `chitchat`：`这是闲聊，直接回应，不要调用任何工具。`
- `profile`：`这是个人偏好或身份问题，根据记忆回答，不要检索知识库。`
- `kb`：`两次检索后仍 insufficient：明确说知识库没有相关内容，禁止编造制度，不要联网。`
- `web`：`用 web_search 查公开信息，用标题+链接说明，不要编造。`
- `kb_then_web`：`先走完知识库循环；两次后仍 insufficient 再 web_search。联网结果用标题+链接说明，不要把网页写成内部制度。`
- `!plan.allowWeb`：`不要调用 web_search。`
- 结尾：`资料不够就明确说不知道。`

### 5.3 `packRetrieveResult`（模块级函数）

```ts
function packRetrieveResult(
  hits: ChunkHit[],
  query: string,
  persistSources: ChatSource[],
  writeEvent: (event: unknown) => void,
  extra: Record<string, unknown> = {},
): unknown
```

1. `offset = persistSources.length`;
2. `sources = hits.map((hit, i) => ({ index: offset + i + 1, documentId,
   documentTitle, heading, excerpt: excerpt(hit.content), score: hit.score }))`;
3. `persistSources.push(...sources)`;
4. `writeEvent({ type:'data-sources', data: persistSources })`（累计列表）；
5. 对每个新增 `src`：
   `writeEvent({ type:'source-document', sourceId: src.documentId,
   mediaType:'text/markdown', title: \`[${src.index}] ${src.documentTitle}\` })`；
6. 返回：
   ```ts
   {
     query,
     items: sources.map((src) => ({
       index: src.index,
       documentId: src.documentId,
       documentTitle: src.documentTitle,
       heading: src.heading,
       excerpt: src.excerpt,
     })),
     context: hits
       .map((hit, i) => {
         const src = sources[i];
         const heading = hit.heading ? ` / ${hit.heading}` : '';
         const snippet =
           hit.content.length > 800
             ? `${hit.content.slice(0, 800)}...`
             : hit.content;
         return `[${src.index}] ${hit.documentTitle}${heading}\n${snippet}`;
       })
       .join('\n\n'),
     ...extra,
   }
   ```
   注意：即使 `hits=[]` 也会写 `data-sources`（发送当前累计列表，可能为 `[]`），
   不写 `source-document`；`extra` 里可带 `eval`、`insufficient:true`、`error`。

### 5.4 回合状态与工具执行

在 `streamChat` 的一次问答内维护：

```ts
const persistSources: ChatSource[] = []; // 本回合累计引用（跨两次检索续号）
let retrieveCount = 0;                  // 本轮已执行知识库检索次数
let lastRetrieve: GradedRetrieve | undefined; // 最近一次 retrieveAndGrade 结果
```

把 v14 的 `runTool(name, input)` 升级为能访问上述状态（可做成闭包或带上下文
参数的私有方法），按 `allowedTools` 校验：

- **`retrieve_knowledge`**：
  1. 校验 `input.query` 为 string 且 trim 非空；否则返回
     `{ query: '', items: [], error: '缺少检索词 query', insufficient: true }`；
  2. `retrieveCount >= 2` → 返回
     `{ query: queryText, items: [], insufficient: true, error: '本轮知识库最多检索两次，请根据已有评估作答或联网' }`；
  3. `retrieveCount += 1;`
  4. `result = await retrieveAndGrade({ question, query: queryText,
     topK: parsed topK ?? 请求 topK, user, retrieval: this.retrieval,
     rewrite: this.queryRewrite, retried: retrieveCount > 1,
     previousQuery: lastRetrieve?.usedQuery })`；
  5. `lastRetrieve = result; writeEvent({ type:'data-eval', data: result.eval })`；
  6. 若 `result.eval.reason === 'error'`：
     `logger.warn(\`RAG 检索失败：${result.eval.text}\`)`，返回
     `{ query: result.usedQuery, items: [], error: result.eval.text,
     insufficient: true, eval: result.eval }`；
  7. 若 `!result.eval.ok`：
     `return packRetrieveResult([], result.usedQuery, persistSources, writeEvent, { insufficient: true, eval: result.eval })`；
  8. 切题：
     `return packRetrieveResult(result.hits, result.usedQuery, persistSources, writeEvent, { eval: result.eval })`。
  - `topK` 解析：数字且有限 → `Math.min(Math.max(Math.trunc(v), 1), 10)`；
    字符串数字同理；否则用请求的 `topK`。
- **`rewrite_query`**：
  1. `lastRetrieve` 为空 → `{ error: '请先调用 retrieve_knowledge' }`；
  2. `lastRetrieve.eval.ok` → `{ error: '当前资料已切题，无需改写', query: lastRetrieve.usedQuery }`；
  3. `writeEvent({ type:'data-status', data:{ stage:'rewrite', text:'正在改写检索词…' } })`；
  4. `retryQuery = await this.queryRewrite.rewriteAfterRetrieve(question,
     lastRetrieve.usedQuery, lastRetrieve.grade, lastRetrieve.rawHits)`；
  5. 空串 → `{ error: '无法改写出与上次不同的检索词',
     previousQuery: lastRetrieve.usedQuery, reason: lastRetrieve.eval.text }`；
  6. 成功 → `{ query: retryQuery, previousQuery: lastRetrieve.usedQuery,
     reason: lastRetrieve.eval.text, focus: typeof input.focus === 'string' ? input.focus : undefined }`
     （`focus` 为空时可省略）。
- **`web_search`**：沿用 v14 的 query / count 解析与 `WebSearchService.search`
  调用，catch 返回 `{ query, items: [], error: message }`。
- **其他 / 未挂载工具**：`{ error: \`未知工具：${name}\` }`。

> 工具参数非法 JSON 时沿用 v14：`tool-output-available` 输出
> `{ query:'', items:[], error:'工具参数不是合法 JSON' }` / `工具参数必须是 JSON 对象`，
> 不执行工具。

### 5.5 模型调用 `callModelStream` 扩展

签名增加 `tools: unknown[]`：

```ts
private async callModelStream(
  messages: ChatMessage[],
  callNo: number,
  tools: unknown[],
  onEvent: (event: unknown) => void,
)
```

- 请求体：有 tools 时带 `tools` 与 `tool_choice:'auto'`；**tools 为空数组时
  不发送这两个字段**。
- 其余 SSE 解析逻辑（reasoning / content / tool_calls 分片累积、`[DONE]`、
  非法 JSON 跳过、reasoning/text end 收尾、tool id 兜底 `call_<index>`）沿用
  v14。

### 5.6 自测点

- 工具 schema 名称 / 描述 / 参数：`retrieve_knowledge`（query 必填、topK
  1–10 可选）、`rewrite_query`（focus 可选）、`web_search`（query 必填、count 1–10）。
- `retrieve_knowledge` 首次：调用 `retrieveAndGrade` 传 `retried:false`、
  `previousQuery:undefined`；`data-eval` 先于 `tool-output-available`；
  切题时 `data-sources` / `source-document` 及输出 items/context 正确；
  不切题时 `items:[]`、`insufficient:true`，`data-sources` 保持累计列表。
- 第二次 `retrieve_knowledge`：`retried:true`、`previousQuery` 为上次
  `usedQuery`，source 编号从上次 persistSources 之后续接。
- 第 3 次：不调用检索服务，返回上限错误。
- `rewrite_query`：未检索 / 已切题 / 改写成功 / 改不出新词 / 失败回退；
  只有真正执行改写时才发 `data-status rewrite`。
- `web_search`：正常 / 空 query / 抛错 / 未知工具 / 非法 JSON。
- 无工具（chitchat/profile）：请求体不含 `tools` 和 `tool_choice`。

---

## 6. T5 `AiStreamService`：`streamChat` 事件协议 + 收尾

### 6.1 请求前校验（沿用 v16）

1. `question = lastUserText(dto.messages)`；空白 → `writeEmptyStream(res)`
   （start / text-start / text-delta「请输入问题。」/ text-end / finish / [DONE]），
   不建会话、不调 LLM。
2. 无 `apiKey` → 抛 `ServiceUnavailableException`（503），不建会话、不写 SSE。
3. `session = dto.sessionId ? touchTitle(...) : create(...)`；404 原样抛出
   （不写 SSE 头，与 v16 一致）。

### 6.2 `streamChat` 内流程（v17 版）

```ts
this.initSse(res);
let persistHistory: WorkingMessage[] = [];
try {
  writeEvent({ type: 'start' });
  writeEvent({ type: 'data-session', data: { sessionId: session.id } });

  const history = await this.loadWorkingHistory(user.userId, session.id);
  persistHistory = history;

  writeEvent({
    type: 'data-status',
    data: { stage: 'intent', text: '正在识别意图…' },
  });
  const plan = await this.queryRewrite.classify(question, history);
  writeEvent({
    type: 'data-intent',
    data: {
      intent: plan.intent,
      label: plan.label,
      query: plan.query,
      allowRetrieve: plan.allowRetrieve,
      allowWeb: plan.allowWeb,
    },
  });

  const memHits = await this.longMemory.search(user.userId, session.id, question);

  const tools = this.buildToolsForPlan(plan); // 顺序：retrieve, rewrite, web
  const allowedNames = new Set(tools.map((tool) => tool.function.name));
  const persistSources: ChatSource[] = [];
  const state = { retrieveCount: 0, lastRetrieve: undefined as GradedRetrieve | undefined };

  const memoryMsg = this.longMemory.buildSystemMessage(memHits);
  const humanParts = [
    plan.allowRetrieve
      ? `建议检索词（可按问题改写后再检索）：${plan.query}`
      : '',
    `用户问题：${question}`,
  ].filter(Boolean);
  const messages: ChatMessage[] = [
    { role: 'system', content: systemForPlan(plan) },
    ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
    ...history.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content })),
    { role: 'user', content: humanParts.join('\n\n') },
  ];

  let answerText = '';
  let modelCalls = 0;
  while (modelCalls < MAX_MODEL_CALLS) {
    modelCalls += 1;
    const round = await this.callModelStream(messages, modelCalls, tools, (event) =>
      writeEvent(event),
    );
    answerText += round.contentText;
    if (!round.toolCalls.length) break;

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
      writeEvent({ type: 'tool-input-start', toolCallId: tc.id, toolName: tc.name });
      writeEvent({
        type: 'tool-input-delta',
        toolCallId: tc.id,
        inputTextDelta: tc.arguments,
      });
      const parsed = parseToolArguments(tc.arguments);
      writeEvent({
        type: 'tool-input-available',
        toolCallId: tc.id,
        toolName: tc.name,
        input: parsed.input,
      });
      const output = parsed.error
        ? { query: '', items: [], error: parsed.error }
        : allowedNames.has(tc.name)
          ? await this.runTurnTool(tc.name, parsed.input, {
              question,
              topK: dto.topK ?? 5,
              user,
              plan,
              res,
              history,
              persistSources,
              state,
            })
          : { error: `未知工具：${tc.name}` };
      writeEvent({ type: 'tool-output-available', toolCallId: tc.id, output });
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(output),
      });
    }
  }

  const answer = answerText.trim();
  const citedSources = citedSourcesFor(answer, persistSources);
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
  void this.longMemory.rememberTurn(user.userId, session.id, question, finalAnswer);

  writeEvent({ type: 'finish' });
  this.endStream(res);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  this.logger.warn(`流式回答失败：${message}`);
  writeEvent({ type: 'error', errorText: message });
  writeEvent({ type: 'finish' });
  this.endStream(res);
}
```

（上面为结构示意：实际实现可把 `runTurnTool` 用闭包或上下文对象组织，
但事件顺序与字段必须一致；`runTurnTool` 内部调用 `writeEvent` 推
`data-eval` / `data-status(rewrite)` / `data-sources` / `source-document`。）

### 6.3 事件顺序样例

- 正常 `kb` 切题（无工具调用由模型直接答，模型被提示应先调 retrieve，
  实际由模型决定；若模型按提示调用）：

```text
start
data-session
data-status { stage:'intent', text:'正在识别意图…' }
data-intent { intent:'kb', label:'知识库', query:'...', allowRetrieve:true, allowWeb:false }
tool-input-start
tool-input-delta
tool-input-available
data-eval { ok:true, reason:'ok', text:'资料切题', retried:false, query:'...' }
data-sources [...]
source-document ...
tool-output-available
[text-start, text-delta..., text-end]
finish
[DONE]
```

- 首轮不切题 → 改写 → 再查：

```text
... data-eval { ok:false, reason:'irrelevant', retried:false, query:'首轮' }
data-sources []
tool-output-available
tool-input-start/... rewrite_query
data-status { stage:'rewrite', text:'正在改写检索词…' }
tool-output-available { query:'新词', previousQuery:'首轮', ... }
tool-input-start/... retrieve_knowledge
data-eval { ok:true, reason:'retried_ok', retried:true, query:'首轮', retryQuery:'新词' }
data-sources [...]
source-document ...
tool-output-available
...
```

- `chitchat`：`start / data-session / data-status(intent) / data-intent
  { intent:'chitchat', allowRetrieve:false, allowWeb:false } / text-* / finish / [DONE]`
  （无 tool-*、无 data-eval、无 data-sources）。

### 6.4 删除旧代码

- 删除 `buildPrompt`、`buildContext`、`toSources`（流式不再预检索一次；
  context 由 `packRetrieveResult` 生成）。
- 删除 v16 开头的 rewrite/retrieve data-status 与 data-retrieve 发送逻辑。
- `citedSourcesFor`、`excerpt`、`parseToolArguments`、`lastUserText`、
  `titleFromQuestion` 保留。

### 6.5 收尾与错误边界

- 上游非 2xx / fetch 异常 / 流异常：外层 catch 发 `error` + `finish` +
  `[DONE]`，不写会话 / 短记忆 / 长期记忆；
- 工具内部错误（检索失败 / 工具参数非法 / web_search 失败）不抛到外层，
  以工具输出 error 返回给模型继续；
- `appendTurn` 抛错只 warn，短记忆不写（与 v16 一致），
  `rememberTurn` 仍触发，流正常 finish；
- `answerText` 为空 → `finalAnswer='未能生成回答。'`，但仍落库；
- 引用过滤：只有 `persistSources` 中被 `[n]` 引用的保留；没有任何有效引用
  或被引用编号越界 → 落库 `sources=[]`。

### 6.6 自测点

- 空白 / 无 Key / session 404 / 已有 session touchTitle / 新会话标题截断：
  沿用 v16 断言，但正常流程开头改为 `data-status(intent)` + `data-intent`。
- `kb` 正常流：`systemForPlan` 内容；longMemory.search 收到原问题；
  human message 同时含建议检索词与用户问题；模型若直接作答也能落库。
- `kb` 工具循环：模型返回 retrieve_knowledge → data-eval / data-sources /
  source-document / tool-output；第二轮模型返回 answer 并引用 [1] →
  appendTurn sources 只含被引用项；shortMemory / rememberTurn 正确。
- 两次 retrieve：第一次 irrelevant、rewrite_query、第二次 retried_ok；
  source 编号若第一次未切题（无 sources）从 1 开始；若第一次切题后模型又
  强制调用第二次，编号继续。
- 第三次 retrieve：返回上限 error，不再调用 retrieval。
- `web` 意图：tools 只有 web_search；无 retrieve_knowledge / rewrite_query；
  human message 无建议检索词；模型调用 web_search 后输出 items。
- `kb_then_web`：tools 三个都有；模型可先 retrieve（不足）→ rewrite →
  retrieve（仍不足）→ web_search。
- `chitchat` / `profile`：tools 为空 → 请求体无 tools / tool_choice；
  无 data-eval / data-sources；回答只走 text-*。
- 模型调用 6 次循环上限。
- LLM_ENABLE_THINKING=false 请求体不带 enable_thinking（沿用）。
- 上游失败不写短记忆 / 长期记忆；落库失败仍 finish / rememberTurn。

---

## 7. T6 单元测试 + build / lint / test

- 新增 `agentic-retrieve.spec.ts`（覆盖 §3.5）。
- 重写 / 扩展 `chat-query-rewrite.service.spec.ts`（覆盖 §2.7）。
- 更新 `ai-chat.service.spec.ts`：createService 的 queryRewrite mock 改为
  提供 `classify / gradeHits / rewriteAfterRetrieve`，新增 WebSearchService mock；
  更新 / 新增 §4.4 场景。
- 更新 `ai-stream.service.spec.ts`：queryRewrite mock 同样提供新方法；
  upstream stub 支持按调用顺序返回 tool_calls / text；更新事件顺序断言
  （data-intent / data-eval / 去掉 data-retrieve / 无 tools 字段等）；
  新增 §5.6 / §6.6 场景。
- 验收命令（工作目录 `D:/AI-agent/knowledge-hub-learning`）：
  - `pnpm test`：全绿（记录文件数 / 用例数，v16 基线 36 文件 / 392 条）；
  - `pnpm build`：通过（NestJS 12 ESM，导入带 `.js`）；
  - `pnpm lint`：仅允许既有 5 条 `document.service.ts` 告警。
- 不改数据库迁移、不加依赖。

---

## 8. T7 端到端验收 + 清理

### 8.1 环境

- 复用 v16 E2E 方式：在**临时目录**放脚本与 stub，工作目录设为临时目录，
  不读取仓库 `.env`；三个应用进程：
  - 3100：主应用（真实 LLM stub + Bocha stub + Mem0 stub，全部走配置注入）；
  - 3101：无 `MEM0_API_KEY` / 可选无 Bocha Key 的降级实例；
  - 3102：无 LLM Key 的实例（验证 503 语义）。
- 用 `EMBEDDING_PROVIDER=mock`、`RAG_RERANK_ENABLED=false`、
  `KG_EXTRACTION_PROVIDER=mock`、`DOCUMENT_REQUIRE_APPROVAL=false` 等已有开关
  降低外部依赖；`AI_QUERY_REWRITE_TIMEOUT_MS` 设小值以验证超时回退。
- **LLM stub（4011）**：OpenAI 兼容 `/chat/completions`，按请求特征区分：
  - 非流式 `response_format=json_object` + system 含路由关键词 → 返回意图 JSON；
  - system 含评估关键词 → 返回 `{relevant, reason}`；
  - system 含再查改写关键词 → 返回 `{query}`；
  - 流式 `/chat/completions`（`stream:true`）：按模型消息 / 工具结果决定下一轮
    返回 tool_calls（`retrieve_knowledge` / `rewrite_query` / `web_search`）
    或最终 text deltas；支持按问题场景编排脚本（如「先 irrelevant 再
    retried_ok」「第三次 retrieve」「chitchat 直接答」「web 意图直接
    web_search」「kb_then_web 两次不足后 web_search」）；
  - 记录每个请求的 body 供断言（messages / tools / tool_choice / 历史）。
- **Bocha stub（4012）**：实现 `/v1/web-search`，按 query 返回固定
  `data.webPages.value`；通过 `BOCHA_BASE_URL` 指到 stub；缺 Key 场景返回
  错误配置。
- **Mem0 stub（4013）**：沿用 v16 的 search / add / delete 内存实现（或至少
  search 返回可控记忆），验证流式/非流式仍正常写读记忆。
- 测试文档：沿用 v16 可用测试文档上传流程（A 公开差旅制度、B 公开发布 SOP、
  C 私有制度），或最小化仅准备必要文档；测完通过 API / 直接清理恢复基线。

### 8.2 断言矩阵（至少覆盖）

1. **基线 / 启动 / 登录**：PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 /
   会话 0 / 消息 0 / 角色绑定 4 / 权限 17 / 角色绑定 11；ES / Neo4j 0；
   Mongo 活跃内容 1；Redis 测试前缀为空；三应用健康检查；登录三个账号。
2. **测试文档准备与 ACL**：上传 / 发布 A、B 公开与 C 私有；admin / user 可见性
   仍按 v15 生效（私有文档检索不到）。
3. **意图路由（非流式）**：
   - `chitchat`（「你好」「好的谢谢」）：classify 被调；不检索不联网；
     回答正常落库；短记忆 / rememberTurn 正常。
   - `profile`（「以后回答短一点」）：不检索不联网；system prompt 含
     `可回应寒暄或个人偏好`。
   - `kb` 切题：retrieve → gradeHits 切题 → LLM 收到 `知识库资料：`；
     sources 按引用过滤；流式顺序对应 data-intent / data-eval ok。
   - `kb` 首轮不切题 → `rewriteAfterRetrieve` → 第二次切题：最终使用第二
     次 hits；LLM 的 user 含第二次资料；不联网。
   - `kb` 两次仍不足：返回固定「知识库里没有相关内容。」；不调 LLM；
     仍落库 / 写短记忆 / rememberTurn。
   - `kb_then_web` 库不足：调用 Bocha stub；user 含 `联网结果：`；
     回答可引用网页；sources 只含 KB hits（为空则 []）。
   - `web`：不检索；Bocha stub 被调；user 含 `联网结果：` 不含 `知识库资料：`。
   - 无 LLM Key（3102）+ 有 hits / web 意图 → 503 且不落库；`kb` 两次不足
     （或首轮无命中）→ 固定话术不 503（视 classify fallback kb）。
4. **流式协议与工具循环**：
   - `kb` 正常流：事件开头 `start / data-session / data-status(intent) /
     data-intent`；模型返回 retrieve_knowledge → 工具事件四件套 +
     `data-eval{reason:'ok'}` + `data-sources` + `source-document`；最终
     text-* / finish / `[DONE]`；无 `data-retrieve`。
   - 两轮检索：第一轮 `irrelevant` → `data-sources []` + `tool-output
     {insufficient:true}`；模型调用 `rewrite_query` → `data-status rewrite`
     + 新 query；第二轮 `retried_ok` → sources 编号 1 起 + data-eval 的
     `query=首轮` / `retryQuery=新词`；最终回答引用 [1] 落库。
   - 两次检索都切题时编号续接（若模型强制再查）：[1..k] + [k+1..]。
   - 第 3 次 retrieve_knowledge：输出含上限 error，retrieval 不再被调。
   - `rewrite_query` 未先检索 / 已切题 / 改不出新词：对应 error 输出，
     不发 data-status rewrite（后两种中已切题不发；未先检索不发；
     改不出新词时已发一次 status）。
   - `chitchat` / `profile`：请求体无 tools / tool_choice；无 data-eval /
     data-sources / source-document；text + finish。
   - `web`：tools 仅 web_search；模型调用后 Bocha stub 被调，输出 items。
   - `kb_then_web`：tools 含三个；库不足后可调 web_search；结果按工具输出。
   - `MAX_MODEL_CALLS=6`：持续返回 tool_calls 的 stub 下模型调用 6 次后结束，
     落库「未能生成回答。」（或空回答）。
   - 流式历史 / 长期记忆 / 短记忆：与 v16 相同（system → 记忆块 → history
     → user；human 含建议检索词 + 用户问题；longMemory.search 收原问题；
     成功后 appendTurn + shortMemory + rememberTurn；上游失败 / 503 不写）。
   - 引用过滤：回答无 [n] 或引用越界 → sources=[]；只引用 [2] → 仅第 2 条。
5. **降级 / 异常**：
   - classify 返回非 JSON / 超时 → 回退 kb，仍检索并作答（日志 warn）。
   - gradeHits 失败（stub 返回 500）→ 有召回放行，进入正常作答（日志 warn）。
   - rewriteAfterRetrieve 失败 → 回退原问题；若原问题与首轮不同则二查原问题；
     相同则不二查。
   - retrieve 抛错（模拟 ES down，例如配置关闭 ES 或 stub 使检索失败）→
     `data-eval{reason:'error'}` / 非流式 kb 固定话术；不崩。
   - Bocha 缺 Key / 返回非 200：web_search 返回 error 输出，仍可回答。
   - 流式上游 500 / fetch 异常 → error + finish + [DONE]，不落库 / 不写记忆。
   - 工具参数非法 JSON / 未知工具 → tool-output error，不崩。
6. **回归**：
   - ACL：私有文档 C 对普通 user 不可检索（KB 资料中不出现）；
   - 空白问题 SSE / 非流式提示；session 404 跨用户；匿名 401 / 无权限 403；
     DTO 400；
   - 删除会话清理 DB + 短记忆 + 会话层长期记忆（v16 行为不退化）。
7. **清理**：
   - 删除测试文档 / 会话 / 消息（或直接按基线清理），恢复 PG 基线；
     ES `kh_chunk` / `kh_document` 0；Neo4j 0；Mongo 活跃内容 1；Redis 测试
     前缀为空；三应用 + 三个 stub 进程结束、端口释放；临时目录删除。

### 8.3 实际结果落盘

- 断言分布（基线 / 启动 / 登录 / 文档 / 意图 / 非流式 / 流式 / 工具 /
  降级 / 回归 / 清理）与总数写入任务卡 §11.1；
- 记录单测文件数 / 用例数、build、lint 结果；
- 记录清理后的基线数字与端口释放；
- 把真实 E2E 运行日志（`node runner.js` 输出）生成终端截图，用
  `canvas-agents render` push 到进度画布 v17 区块下方（后续版本的 E2E
  验证都要把截图 push 到画布）。

---

## 9. T8 文档 / PROGRESS / 画布 / 收尾

- 更新 `PROGRESS.md`：
  - 阶段 D 路线图 v17 勾选，填 commit / tag；
  - 新增 `**v17 已完成**` 小节（目标、T1–T8 勾选、规划要点、已知限制），
    放在 v16 小节之前；
- 更新画布「从0开发知识库」：
  - 在 v16 区块下方新增 v17 区块（左对齐与 v15/v16 同一 x，约 120 间距），
    阶段 D 版本行 `v17 · Agentic RAG 工具循环 ✅`；
  - 按画布规范：先 pull → 编辑（保留已有元素 ID，新元素
    `<descriptive>_<6位随机>`，不手写 `index`）→ `--measure` 0 溢出 →
    渲染预览检查 → push → 重拉验证 ID / 文本；
  - 保存本次 pushed 元素列表到 `.canvasagents/v17-elements.json`；
  - 在 v17 区块下方新增「18 · v17 E2E 实测截图」区块：真实 E2E 日志生成
    3 张终端截图，先 push 标题 / 说明 / 页脚文字，再 `canvas-agents render`
    3 张图片，重拉验证 `wgt_` 元素并保存 `.canvasagents/v17-e2e-elements.json`；
- 等用户说「v17 完成了」后再：
  - feature commit `feat(v17): Agentic RAG 工具循环`（含
    `Co-Authored-By: Claude Code <anthropic@anthropic.com>`）；
  - annotated tag `learn-v17`；
  - docs commit `docs: mark v17 complete (<hash>, tag learn-v17)`，把
    PROGRESS / 画布占位替换成实际 hash / tag，再 push / 重拉画布；
  - 不 push 远端。

---

## 10. 验收清单

- [x] `ChatQueryRewriteService` 支持五意图 `classify`、`gradeHits`、
      `rewriteAfterRetrieve`，失败全部安全回退；
- [x] `agentic-retrieve.ts` 提供 `retrieveAndGrade` / `retrieveUntilRelevant`，
      eval 枚举与 `retried` / `query` / `retryQuery` 契约正确；
- [x] `AiChatService` 接入意图路由、检索评估环、按需联网、固定话术只在
      `intent==='kb' && kbInsufficient` 触发；
- [x] `AiStreamService` 按意图挂载工具、原生循环最多 6 次模型调用 /
      知识库最多 2 次检索、`data-intent` / `data-eval` / `data-sources` /
      `source-document` / 工具事件顺序正确，无 `data-retrieve`；
- [x] 长期 / 短期记忆、ACL、会话落库、删除清理不回归；
- [x] 新增 / 更新单测全绿，`pnpm build` 通过，`pnpm lint` 仅剩既有 5 条告警；
- [x] E2E 断言全过并清理恢复基线，临时目录删除、端口释放；
- [x] PROGRESS / 任务卡 §11.1 / 画布 v17 区块与 E2E 实测截图同步完成；
- [x] 未引入新依赖、未改数据库、未 push 远端。

---

## 11. E2E 实测结果

### 11.1 E2E 实测结果

- **环境**：真实 PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；三个
  应用实例 3100（完整配置）、3101（降级：`AI_QUERY_REWRITE_TIMEOUT_MS=300`、
  无 Mem0、无 Bocha）、3102（无 LLM / Mem0 / Bocha Key）；stub 4011 LLM /
  4012 Mem0 / 4013 Bocha；应用以临时目录为 CWD 并显式注入非密钥环境变量。
- **断言**：91 项全部通过（0 失败）：基线 3 / 启动 2 / 登录 1 / 无 Key 3102
  5 / 测试文档 7 / ACL 3 / 非流式意图 26 / 流式 33 / 回归 4 / 降级 3 /
  清理 4。
- **覆盖**：
  - 非流式：五意图路由（chitchat / profile / kb / web / kb_then_web）、
    kb 首轮切题 / 首轮不切题改写后再查 / 两次不足固定话术、kb_then_web
    库不足联网与库足够不联网、Bocha 500、gradeHits 500 放行、改写失败
    回退原问题（不同词二查 / 同词不二查）、classify 非 JSON 回退、上游
    500 返回 503 且不落库、无引用 / 越界引用 sources 回退、chitchat
    记忆查询用 `plan.query`、落库 + 短记忆 + rememberTurn；
  - 无 Key 3102：ES 空时首轮无命中固定话术落库 + 写短记忆；索引后命中
    走 503 且不落库；流式 503 且不写 SSE；
  - 流式：`start → data-session → data-status(intent) → data-intent →
    tool-* → data-eval → data-sources → source-document →
    tool-output-available → text-* → finish → [DONE]`，无 `data-retrieve`；
    工具按意图挂载（kb: retrieve+rewrite、web: web_search、
    kb_then_web: 三工具、chitchat/profile: 无 tools/tool_choice）；
    两轮检索 `irrelevant → retried_ok`、两次切题编号续接、第三次检索上限
    error 不再 eval、rewrite 未先检索 / 已切题 / 改不出新词错误、工具参数
    非法 JSON、未知工具、MAX_MODEL_CALLS=6 兜底「未能生成回答。」、上游
    500 发 error+finish 且不落库、引用过滤（越界 / 无引用为空）、长期记忆
    用原问题且消息顺序 system→记忆块→history→当前 user、删除会话清理
    DB / 短记忆 / Mem0；
  - 降级：3101 classify 超时回退 kb 仍检索作答、无 MEM0_API_KEY 不调
    Mem0、无 BOCHA_API_KEY 返回缺 Key 错误仍可回答。
- **实现相关说明**：
  - 检索抛错触发 `eval.reason='error'` 的分支未在 E2E 强制触发：
    `VectorIndexService` 吞掉 ES 异常返回 `[]`，E2E 中表现为 empty 降级；
    该分支由 `agentic-retrieve.spec.ts` 单测覆盖；
  - 非流式回答无有效引用标记时按实现回退全部召回 hits（仅流式严格按
    `[n]` 过滤），E2E 已按此断言；
  - 无 Key 首轮零命中场景在创建测试文档前（ES 为空）执行，避免 mock
    向量 kNN 对无关查询仍返回近邻导致的假命中。
- **单测 / 构建 / lint**：37 个测试文件 / 433 条用例全绿；`pnpm build`
  通过；`pnpm lint` 通过，仅剩既有 5 条 `document.service.ts`
  `no-misused-spread` 告警。
- **E2E 截图上画布**：真实 `node runner.js` 输出生成 3 张终端截图（基线 +
  全部分组 `ok` 断言 + 清理后基线与 summary），已 push 到进度画布 v17
  区块下方「18 · v17 E2E 实测截图」区块（文字标题 / 页码说明 / 页脚 +
  3 个 `canvas-agents render` 图片元素）；后续版本 E2E 验证都按此执行。
- **清理与基线**：三篇测试文档（含软删 API 回归）与会话 / 消息已硬清理；
  PG 活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 全部文档 159 / 会话 0 /
  消息 0 / `kh_user_role` 4 / 权限 17 / 角色绑定 11 / 角色 3 / 审核 0；
  Mongo `document_content` 总数 163、活跃 1；ES `kh_chunk` / `kh_document`
  0；Neo4j 0；Redis 测试前缀为空且 DBSIZE 0；3100 / 3101 / 3102 / 4011 /
  4012 / 4013 端口全部释放；临时目录已删除。

---

## 12. 已知限制与 v18 交接

- 意图识别与切题评估都是 LLM 调用，增加首轮延迟；`AI_QUERY_REWRITE_TIMEOUT_MS`
  统一兜底，stub / mock 下可测超时；
- 评估只看标题 + 前 180 字摘录（最多 5 条），长文档可能误判；
- 改写只重试一次、最多两次检索，复杂问题可能仍查不全；
- 流式工具循环由模型驱动，模型可能跳过 `retrieve_knowledge` 直接回答
  （系统提示约束，不做强制拦截）；
- 非流式 `retrieveUntilRelevant` 与流式工具循环语义等价但实现不同，存在
  细微差异风险（例如流式模型可多次改写但最多两次检索）；
- `data-retrieve` 在 v17 移除，前端需改用 `data-intent` + `data-eval` +
  工具事件 / `data-sources` 渲染过程条；
- 图谱仍不参与对话（沿用 v15/v16）；
- 交接 v18：图谱与检索调优（可能涉及图谱召回 / 融合排序 / 检索参数调优）。
