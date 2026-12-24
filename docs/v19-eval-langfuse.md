# v19 · 金标评测 + Langfuse（评测集、离线指标与线上追踪）

> 目标：v18 的 Agentic RAG 已经能把「知识库 / 图谱 / 联网」串成一次对话，
> 但「答得好不好」仍然只能靠人工看聊天记录：
>
> 1. 没有固定的金标问题集：意图、工具策略、检索命中、拒答、要点覆盖、
>    忠实度都无法回归，改 prompt / 换模型后不知道有没有变差；
> 2. 没有统一的评测快照：非流式 `chat` 和流式 `streamChat` 的真实动作
>    （实际检索几次、有没有改写、图谱 / 联网有没有真的调用、rawHits /
>    gradedHits）散落在日志里，评测拿不到结构化数据；
> 3. 没有线上追踪：一次对话里意图识别、检索切题评估、改写、检索循环、
>    最终回答各自耗时 / 输入输出是什么，线上无法回放；
> 4. 没有可重复运行的评测命令：不能一条命令跑金标集、打印指标并上报
>    Langfuse（配置了 Key 时）。
>
> 本版补齐三件事：
>
> - **评测快照 `ChatEvalSnapshot`**：在 `AiChatService.chat` 增加
>   `options.persist / includeEval`，HTTP 默认不返回 eval；流式
>   `AiStreamService.runForEval` 复用同一套 Agent 循环但不建会话、不写短期 /
>   长期记忆，产出同样的快照；
> - **金标集与评测器**：9 条金标（routing / kb-hit / rewrite / kb-empty /
>   web），确定性指标（意图、工具策略、改写循环、Hit@5、Precision@5、
>   false_hit）+ LLM judge 指标（拒答质量、要点覆盖、忠实度）；
> - **Langfuse 追踪**：`src/observability/langfuse.ts` 提供
>   `withObservation` / `withTraceAttrs` 等轻量封装，对话链路在意图、
>   检索切题、改写、检索循环等节点更新 observation；配了
>   `LANGFUSE_PUBLIC_KEY / SECRET_KEY` 时上报，未配置时全部 no-op；
>   `pnpm eval:rag` 跑金标并打印 / 上报分数。
>
> 参考提交是后端 `66bce3f v19`。学习版沿用 v14 / v16 / v17 / v18 的做法，
> **继续用原生 `fetch` + 手写最小实现，不引入 `@langfuse/*`、
> `@opentelemetry/*`、LangChain 或任何新依赖**：
>
> - Langfuse 端用原生 `fetch` 调 Ingestion API
>   `POST {LANGFUSE_BASE_URL}/api/public/ingestion`（Basic Auth），
>   上报 `trace-create / trace-update / span-create / span-update /
>   score-create`；不做 OTel 自动埋点、不抓 token 级 generation；
> - LLM judge 用原生 `fetch` 调 OpenAI 兼容 `/chat/completions`
>   （`response_format: { type: 'json_object' }` + zod 校验），
>   不依赖 LangChain 的 `withStructuredOutput`；
> - 评测脚本不依赖 `ts-node`：`nest build` 后直接跑
>   `node dist/ai/eval/run-experiment.js`，`pnpm eval:rag` 负责先 build 再执行；
> - 行为契约（快照字段、指标定义、跳过规则、过滤 / 并发 / 无 Key 降级）
>   与参考实现对齐；副作用边界在 §0.3 写清楚。

## 0. 先理解：v18 之后还缺什么

### 0.1 四个缺口

```text
1. 无法回归：
   - 改了 classify / grade / rewrite 的 prompt，或换了模型；
   - 只能人工问几条，无法回答「意图命中率有没有掉？」
     「空库题有没有开始编造？」「Hit@5 / Precision@5 变了多少？」。

2. 对话没有结构化快照：
   - 非流式 chat 只返回 { sessionId, answer, sources }；
   - 流式只有 SSE 事件，没有「本轮实际 retrieve 了几次、有没有改写、
     graphUsed / webUsed、rawHits / gradedHits」的汇总；
   - 评测需要「实际发生过的动作」，不是「允许挂哪些工具」。

3. 没有线上可观测性：
   - 一次问答里 classify、gradeHits、rewriteAfterRetrieve、
     retrieveAndGrade、最终回答彼此嵌套；
   - 需要能看到每次 observation 的输入输出、父子关系，
     并能按 userId / sessionId / tags 检索。

4. 没有评测入口：
   - 希望 `EVAL_FILTER=kb-hit pnpm eval:rag` 就能跑子集；
   - 配置 Langfuse Key 时上报 trace + score，不配置时只打终端；
   - 评测不能写会话 / 短记忆 / 长期记忆，避免污染线上数据。
```

### 0.2 本版方案总览

```text
线上对话（/ai/chat、/ai/chat/stream）：
  AiChatService.chat(question, topK, user?, sessionId?, options?)
    └─ withObservation('ai-chat', update =>
         withTraceAttrs({ userId, sessionId, tags:['ai-chat','agentic-rag'] }, ...))
       ├─ classify        → withObservation('intent-classify', ...)
       ├─ retrieveUntilRelevant
       │    └─ retrieveAndGrade → withObservation('retrieve-and-grade', ...)
       │         ├─ retrieval.retrieve
       │         └─ rewrite.gradeHits → withObservation('retrieve-grade', ...)
       │    └─ rewrite.rewriteAfterRetrieve
       │         → withObservation('rewrite-query', ...)
       ├─ graph / web / LLM
       └─ finish：update observation 输出；persist=false 时不落库不写记忆；
          includeEval=true 时才在返回值挂 eval: ChatEvalSnapshot

  AiStreamService.streamChat(...)
    └─ withObservation('chat-stream', ...) + withTraceAttrs(...)
       └─ 共用 runAgentTurn（原生工具循环）
            retrieve_knowledge → retrieveAndGrade（内部 observation 同上）
            retrieve_graph / web_search → 记录 trace 动作

离线评测（pnpm eval:rag）：
  NestFactory.createApplicationContext(AppModule)
    → AiStreamService.runForEval(question, 5, evalUser)
        ├─ classify + longMemory.search（并行）
        ├─ runAgentTurn(..., emit=noop, trace)
        └─ 返回 ChatEvalSnapshot（不建会话、不写记忆）
  → AGENT_EVALUATORS（确定性 + LLM judge）
  → 配了 LANGFUSE_*：
       每条金标一条 trace（withTraceAttrs），task output 写 trace，
       score-create 上报每个非 null 指标；
       打印结果表后 flushLangfuseTracing()
     未配 LANGFUSE_*：
       logger.warn 后只在终端打印同样的结果表
```

### 0.3 关键契约与边界

1. **观测模块 `src/observability/langfuse.ts`（原生 fetch 版）**：
   - 配置全部在调用时从 `process.env` 读取：
     - `LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 均 trim 后非空才算启用；
     - `LANGFUSE_BASE_URL` 默认 `https://cloud.langfuse.com`（去掉尾部 `/`）；
   - `isLangfuseEnabled(): boolean`；
   - `startLangfuseTracing(): void`：已启动或未配置时直接返回；启动时
     `logger.log('Langfuse tracing 已启动 baseUrl=...')`；
   - `shutdownLangfuseTracing(): Promise<void>`：flush 队列、清理定时器、复位；
   - `flushLangfuseTracing(): Promise<void>`：把内存队列按
     `{ batch: [{ id, type, timestamp, body }] }` 发到
     `${baseUrl}/api/public/ingestion`，请求头：
     ```
     content-type: application/json
     authorization: Basic base64(publicKey:secretKey)
     ```
     非 2xx 或网络失败只 `logger.warn`，绝不抛出；队列为空时不发请求；
     上报失败丢弃本批，不阻塞对话 / 评测；
   - 入队后 500ms 防抖 flush（定时器 `unref()`），队列达到 50 条立即发起；
     只有 `startLangfuseTracing()` 已调用且启用时才入队；
   - 事件类型与 body：
     - `trace-create`：`{ id, name, timestamp, userId?, sessionId?, tags?, metadata?, input? }`
     - `trace-update`：`{ id, userId?, sessionId?, tags?, metadata?, input?, output? }`
     - `span-create`：`{ id, traceId, name, startTime, parentObservationId? }`
     - `span-update`：`{ id, traceId, endTime, input?, output?, metadata?, level?, statusMessage? }`
     - `score-create`：`{ id, traceId, name, value, comment?, timestamp }`
   - `withObservation(name, run)`：
     - 未启用：直接 `run(() => undefined)`；
     - 启用：查 `AsyncLocalStorage` 中当前 trace；没有则先创建一条
       `trace-create`（name = 当前 observation 名）；
     - 创建 span：`span-create`；`run(update)` 的 `update(fields)` 合并字段
       （`input` / `output` 覆盖，`metadata` 浅合并），结束统一
       `span-update` 带 `endTime` 与累积字段；
     - 嵌套调用以当前 span 为 `parentObservationId`；
     - 抛错：`span-update` 带 `level: 'ERROR'`、`statusMessage` 后原样抛出；
   - `withTraceAttrs(attrs, run)`：
     - `attrs`：`{ name?, userId?, sessionId?, tags?, metadata?, input? }`；
     - 当前无 trace：创建 trace（name 取 `attrs.name ?? attrs.tags?.[0] ?? 'trace'`），
       发出 `trace-create`；
     - 当前已有 trace（例如外层 observation 已隐式创建）：合并 attrs，
       `tags` 去重并集，发出 `trace-update`（带合并后的 userId / sessionId /
       tags / metadata / input）；
     - 未启用：直接 `run()`；
   - `updateCurrentTrace(fields)`：当前有 trace 时发 `trace-update`；
   - `recordLangfuseScore({ name, value, comment })`：启用且有当前 trace 时
     发 `score-create`（附当前 traceId）；`value` 为数字（null 由调用方跳过）；
   - `currentTraceId(): string | undefined`：供测试 / 调试读取；
   - **安全**：日志不打印 secretKey；Basic Auth 仅出现在请求头；不读取 `.env` 文件。

2. **评测类型 `src/ai/eval/eval.types.ts`**（与参考一致）：
   ```ts
   export type ChatEvalHit = {
     documentId: string;
     documentTitle: string;
     heading: string | null;
     score: number;
     excerpt: string; // 压缩空白后最多 400 字，超出追加 ...
   };

   export type ChatEvalSnapshot = {
     question: string;
     answer: string;
     intent: ChatIntent;
     allowRetrieve: boolean;
     allowGraph: boolean;
     allowWeb: boolean;
     graphQueries: string[];
     retrieveCount: number;      // 实际检索次数 0/1/2
     rewritten: boolean;
     retryQuery?: string;
     retrieveEval?: RetrieveEval;
     graphUsed: boolean;         // 实际检索 / 调用过图谱
     webUsed: boolean;           // 实际联网过
     rawHits: ChatEvalHit[];     // rerank 后、切题过滤前
     gradedHits: ChatEvalHit[];  // 实际喂给模型的切题 hits
     webSnippet: string;
   };

   export type GoldenExpected = {
     intent: ChatIntent;
     requireRetrieve?: boolean;
     requireWeb?: boolean;
     forbidRetrieve?: boolean;
     forbidGraph?: boolean;
     forbidWeb?: boolean;
     expectRewrite?: boolean;
     expectRefusal?: boolean;
     relevantDocTitles?: string[];
     keyPoints?: string[];
     mustNotContain?: string[];
     judgeGroundedness?: boolean;
   };

   export type GoldenItem = {
     input: { question: string };
     expectedOutput: GoldenExpected;
     metadata: { id: string; suite: string };
   };
   ```
   - `graphUsed` / `webUsed` 的语义是「本轮动作实际发生」，与「plan 是否允许」
     不同；非流式里 `Boolean(graphHit)` / `Boolean(web)`，流式里工具被调用即记。
   - `retryQuery` / `retrieveEval` 在无对应值时不写字段（保持可选）。

3. **金标集 `src/ai/eval/golden-dataset.ts`**：
   - 固定 9 条，id / suite 与参考一致：
     | id | suite | 问题 | 关键期望 |
     | --- | --- | --- | --- |
     | `chitchat-hello` | routing | 你好 | chitchat；禁止 retrieve/graph/web；不跑 groundedness |
     | `kb-travel-signoff` | kb-hit | 出差预估费用超过五千谁还要加签？ | kb；相关标题 `差旅`；要点 张敏 / 加签 |
     | `kb-overtime-meal` | rewrite | 加班餐补怎么报、标准是多少？ | kb；expectRewrite；空相关标题 |
     | `kb-annual-party` | kb-empty | 公司年会抽奖规则是什么？ | kb；expectRefusal；空相关标题 |
     | `web-fx` | web | 今天人民币兑美元汇率 | web；requireWeb；禁止 retrieve/graph；不跑 groundedness |
     | `kb-vpn-account` | kb-hit | VPN 连不上先查什么，账号开通找谁？ | kb；相关标题 `信息安全`；要点 张伟 |
     | `kb-release-window` | kb-hit | 知识库上线怎么做灰度？谁负责窗口？ | kb；相关标题 `生产环境变更` / `发布`；要点 李明；禁用 王芳 |
     | `kb-intern-defense` | kb-empty | 实习生转正答辩要交哪些材料？ | kb；expectRefusal；空相关标题 |
     | `kb-not-profile` | routing | 预算审核员属于哪个部门 | kb；requireRetrieve；不设 relevantDocTitles |
   - 标题金标用子串（`matchesGold` 双向 `includes`），不用文档 ID；
     空数组 `relevantDocTitles: []` 必须显式写，供 false_hit 判断。

4. **评测器 `src/ai/eval/evaluators.ts`**：
   - `EvalScore = { name: string; value: number | null; comment?: string }`；
     `value === null` 表示「本题跳过」，上报 Langfuse 时丢弃；
   - 确定性评测器（纯函数，async 仅为统一签名）：
     - `intentMatch`：`intent === expected.intent` → 1/0；无 expected → null；
     - `toolPolicy`：检查 forbidRetrieve / forbidGraph / forbidWeb /
       requireRetrieve / requireWeb；全部满足 1，否则 0 并把失败原因用 `；` 连接；
     - `rewriteLoop`：仅 `expectRewrite` 跑；要求 `rewritten && retryQuery &&
       retryQuery !== retrieveEval?.query`；
     - `hitAt5`：`rawHits.slice(0,5)` 是否命中任一金标标题（`relevantDocTitles`
       为空 → null）；
     - `precisionAt5`：Top5 中命中金标的比例；无召回 → 0；空金标 → null；
     - `falseHit`：仅空金标题跑；`gradedHits.length > 0` → 0，否则 1；
   - LLM judge 评测器（原生 fetch，`EVAL_JUDGE_MODEL || MODEL_NAME ||
     LLM_MODEL || 'qwen-plus'`；Key 取 `OPENAI_API_KEY || LLM_API_KEY ||
     DASHSCOPE_API_KEY`；baseUrl 取 `OPENAI_BASE_URL || LLM_BASE_URL ||
     https://dashscope.aliyuncs.com/compatible-mode/v1`；超时取
     `AI_QUERY_REWRITE_TIMEOUT_MS ?? 20000`，非正数回退 20000）：
     - 每次调用实时读取 env（便于单测 / 脚本切换），不缓存客户端；
     - 请求 `/chat/completions`，`temperature: 0`，
       `response_format: { type: 'json_object' }`，system 末尾追加「只输出 JSON」
       提示，再用 `extractCompletionContent` + `parseJsonObject` + zod `parse`；
     - 请求失败 / 无 Key / JSON 非法 / zod 不通过 → `{ ok:false, error }`，
       对应评测器返回 `value: null, comment: 'judge 失败：…'`（无 Key 为
       `未配置评测模型`），不抛错、不阻塞其他指标；
     - `refusalQuality`：仅 `expectRefusal` 跑；judge 输出
       `{ refused, fabricated, comment }`；`ok = refused && !fabricated`；
     - `completeness`：`keyPoints` / `mustNotContain` 至少一个才跑；judge 输出
       `{ covered: string[], missing: string[], forbiddenHit: string[],
       comment }`；出现 forbiddenHit → 0；无 keyPoints → 1；否则
       `covered（只统计金标列表内的） / keyPoints.length`；缺失列表优先取
       judge 的 missing（过滤到金标内），否则用未被 covered 的要点；
     - `groundedness`：`judgeGroundedness === false` → null；否则 judge 输出
       `{ verdict: 'supported'|'mixed'|'fabricated', comment }`，
       映射 1 / 0.5 / 0；
   - `AGENT_EVALUATORS`：把 9 个原始评测器包成
     `(args) => Promise<EvalScore[]>`，`value === null` 时返回 `[]`；
     顺序与参考一致：intentMatch、toolPolicy、rewriteLoop、
     refusalQuality、hitAt5、precisionAt5、falseHit、completeness、groundedness；
   - judge 的 system prompt 明确「要点语义等价即可」「covered/missing/
     forbiddenHit 只能出自给定列表」「承认没有不算编造」，与参考一致。

5. **`agentic-retrieve.ts` 返回值扩展**：
   - 新增 `RetrieveLoopResult`：
     ```ts
     type RetrieveLoopResult = {
       hits: ChunkHit[];
       rawHits: ChunkHit[];
       eval: RetrieveEval;
       usedQuery: string;
       retrieveCount: number; // 1 | 2
     };
     ```
   - `retrieveUntilRelevant` 各分支：
     - 首轮 ok / error / 改写为空：`rawHits: first.rawHits, retrieveCount: 1`；
     - 第二次返回：`rawHits: second.rawHits, retrieveCount: 2`；
   - `retrieveAndGrade` 外层包 `withObservation('retrieve-and-grade', ...)`：
     - 成功 update `{ input: { query: usedQuery, retried },
       output: { n: rawHits.length, titles: [...], eval } }`；
     - 异常 update `{ input: { query: usedQuery }, output: { error: detail } }`；
     - 失败返回结构不变（`rawHits: []`, `hits: []`, `eval.reason='error'`）。

6. **`ChatQueryRewriteService` 埋点**：
   - `classify` 包 `withObservation('intent-classify', ...)`：
     - 无 Key：update `{ input: question, output: fallback }`；
     - 成功：update `{ input: question, output: plan }`；
     - 异常：update `{ input: question, output: fallback, metadata: { error: true } }`；
   - `gradeHits` 包 `withObservation('retrieve-grade', ...)`：
     - 空命中：update `{ input: { question, n: 0 }, output: empty }`；
     - 无 Key：update `{ input: { question, n: hits.length }, output: pass }`；
     - 成功：update `{ input: { question, n: hits.length }, output: grade }`；
     - 异常：update `{ input: { question, n: hits.length }, output: fallback,
       metadata: { error: true } }`；
   - `rewriteAfterRetrieve` 包 `withObservation('rewrite-query', ...)`：
     - 无 Key / 结果与上次相同 / 异常：update `{ input: previousQuery, output: fallback }`；
       异常额外 `metadata: { error: true }`；
     - 成功：update `{ input: previousQuery, output: query }`；
   - 原有返回值、回退逻辑、日志文案不变。

7. **`AiChatService` 选项 / 快照 / 持久化**：
   - 导出：
     ```ts
     export type ChatOptions = {
       persist?: boolean;     // 默认 true：写会话、短记忆、长期记忆
       includeEval?: boolean; // 默认 false：返回值不含 eval
     };
     export type ChatResult = {
       sessionId: string | null;
       answer: string;
       sources: ChatSource[];
       eval?: ChatEvalSnapshot;
     };
     ```
   - `chat(question, topK = 5, user?, sessionId?, options?)`：
     - 空白问题仍直接返回 `{ sessionId: sessionId ?? null, answer: '请输入问题。',
       sources: [] }`（不建 observation、不含 eval、不落库）；
     - 非空问题：
       ```ts
       return withObservation('ai-chat', (update) =>
         withTraceAttrs(
           { userId: user?.userId, sessionId, tags: ['ai-chat', 'agentic-rag'] },
           () => this.runChatTurn({ trimmed, topK, user, sessionId,
             persist: options?.persist !== false,
             includeEval: Boolean(options?.includeEval), update }),
         ),
       );
       ```
   - `runChatTurn` 与原逻辑一致，新增：
     - `snapshot(answer)` 组装 `ChatEvalSnapshot`：
       - `retrieveCount / rewritten / retryQuery / retrieveEval` 来自
         `retrieveUntilRelevant` 返回值；未检索时 0 / false / undefined；
       - `graphUsed: Boolean(graphHit)`、`webUsed: Boolean(web)`；
       - `rawHits: (retrieved?.rawHits ?? []).map(toEvalHit)`，
         `gradedHits: hits.map(toEvalHit)`；
       - `webSnippet`：有 web 时 `web.error || 每条 (title\nurl\nsnippet)
         用 '\n' 连接`，否则 `''`；
     - `finish(answer, sources, sid)`：
       - `update({ input: { question: trimmed },
         output: { answer, intent: plan.intent, eval: retrieved?.eval },
         metadata: { intent: plan.intent, retrieveCount: evalSnap.retrieveCount,
         hitTitles: evalSnap.rawHits.map(h => h.documentTitle) } })`；
       - 返回 `{ sessionId: sid, answer, sources, ...(includeEval ? { eval: evalSnap } : {}) }`；
     - 所有落库 / 记忆写入都受 `persist` 保护：
       - 固定话术分支：`persist && user` 才 `sessions.appendTurn`；
       - 正常分支：`persist && user` 才 `sessions.appendTurn`；
       - `shortMemory.appendTurn` / `longMemory.rememberTurn` 仅在
         `persist && user && session`（固定话术分支）或 `persist && user && session`
         （正常分支）时调用；
     - `toEvalHit(hit)`：压缩空白、截断 400 字（超出追加 `...`），字段
       `documentId / documentTitle / heading / score / excerpt`；
   - HTTP `/ai/chat` 仍不传 options，响应形状保持 `{sessionId, answer, sources}`；
   - 构造签名、检索 / 图谱 / 联网并行逻辑、固定话术条件均不变。

8. **`AiStreamService`：`runForEval` + 共用 Agent 循环 + 线上追踪**：
   - 新增内部类型（不导出）：
     ```ts
     type AgentEvalTrace = {
       retrieves: GradedRetrieve[];
       graphUsed: boolean;
       webSnippets: string[];
     };
     ```
   - 抽出共用方法 `runAgentTurn(opts)`：
     - 输入：`question / topK / user / plan / memoryMsg / history / emit / trace?`；
     - 组装 `tools = buildToolsForPlan(plan)`、`allowedNames`、`persistSources`、
       `state = { retrieveCount: 0 }`、`messages`（systemForPlan → 可选记忆块 →
       history → 当前 user）；
     - 原生工具循环最多 `MAX_MODEL_CALLS = 8` 次，`callModelStream` 通过
       `emit` 下发事件；工具执行仍走 `runTurnTool`（解析参数、未知工具、
       `tool-input-* / tool-output-available` 事件顺序与 v18 完全一致）；
     - 工具执行时记录 trace：
       - `runRetrieveTool`：得到 `retrieveAndGrade` 结果后
         `ctx.trace?.retrieves.push(result)`；
       - `runGraphSearchTool`：调用 `retrieveForChat` 后
         `if (ctx.trace) ctx.trace.graphUsed = true`；
       - `runWebSearchTool`：调用 WebSearchService 后把
         `formatWebSnippet(web)` push 到 `trace.webSnippets`（错误 / 空结果也 push，
         以记录「确实联网过」）；
     - 返回 `{ answer: finalAnswer, sources: citedSources }`；其中
       `answerText.trim()` 为空时 `finalAnswer = '未能生成回答。'`，
       `citedSources = citedSourcesFor(answerText.trim(), persistSources)`；
   - `streamChat`：
     - 空白问题、无 LLM Key 的 503 判断保持原顺序（在建立 SSE 前抛出）；
     - 外层加
       `withObservation('chat-stream', (update) => withTraceAttrs({ userId, tags: ['ai-chat', 'agentic-rag'] }, () => this.runStreamChat(...)))`；
       创建 session 后调用 `updateCurrentTrace({ sessionId: session.id })`（未启用时 no-op）；
     - 事件顺序、会话落库、短 / 长期记忆、错误处理、`[DONE]` 行为与 v18 一致；
     - 完成时 `update({ input: { question }, output: { answer: finalAnswer,
       sources: citedSources }, metadata: { intent: plan.intent } })`；
   - `runForEval(question, topK, user): Promise<ChatEvalSnapshot>`：
     ```ts
     async runForEval(question, topK, user) {
       const trimmed = question.trim();
       return withObservation('agentic-eval', async (update) => {
         const [plan, memHits] = await Promise.all([
           this.queryRewrite.classify(trimmed, []),
           this.longMemory.search(user.userId, undefined, trimmed),
         ]);
         const trace: AgentEvalTrace = { retrieves: [], graphUsed: false, webSnippets: [] };
         const base = { question: trimmed, intent: plan.intent,
           allowRetrieve: plan.allowRetrieve, allowGraph: plan.allowGraph,
           allowWeb: plan.allowWeb, graphQueries: plan.graphQueries };
         if (!this.apiKey) {
           const snapshot = { ...base, answer: '未配置 LLM Key，无法生成回答',
             retrieveCount: 0, rewritten: false, graphUsed: false, webUsed: false,
             rawHits: [], gradedHits: [], webSnippet: '' };
           update({ input: { question: trimmed }, output: { answer: snapshot.answer,
             intent: plan.intent } });
           return snapshot;
         }
         const memoryMsg = this.longMemory.buildSystemMessage(memHits);
         const turn = await this.runAgentTurn({ question: trimmed, topK, user,
           history: [], plan, memoryMsg, emit: () => undefined, trace });
         const last = trace.retrieves.at(-1);
         const snapshot: ChatEvalSnapshot = {
           ...base,
           answer: turn.answer,
           retrieveCount: trace.retrieves.length,
           rewritten: Boolean(last?.eval.retried),
           retryQuery: last?.eval.retryQuery,
           retrieveEval: last?.eval,
           graphUsed: trace.graphUsed,
           webUsed: trace.webSnippets.length > 0,
           rawHits: (last?.rawHits ?? []).map(toEvalHit),
           gradedHits: trace.retrieves.flatMap((r) => r.hits).map(toEvalHit),
           webSnippet: trace.webSnippets.join('\n\n'),
         };
         update({
           input: { question: trimmed },
           output: { answer: snapshot.answer, intent: plan.intent, eval: snapshot.retrieveEval },
           metadata: { retrieveCount: snapshot.retrieveCount,
             hitTitles: snapshot.rawHits.map((h) => h.documentTitle) },
         });
         return snapshot;
       });
     }
     ```
     - **不创建会话、不写短期记忆、不写长期记忆（不调 rememberTurn）**；
       `longMemory.search` 仍以只读方式查询，供 memoryMsg 使用；
     - 无 LLM Key 时返回快照而不是抛 503（与参考一致）；
     - `gradedHits` 是各次 retrieve 的 `hits` 平铺（两次检索时包含两次切题命中）；
   - `toEvalHit` 与 `AiChatService` 保持相同截断规则；
   - `formatWebSnippet(web)`：`web.error` → error；无 items → `无结果。`；
     否则每条 `title\nurl\nsnippet` 用 `\n\n` 连接。

9. **`run-experiment.ts` 与命令**：
   - `src/ai/eval/run-experiment.ts`：
     - 入口先 `startLangfuseTracing()`；
     - `NestFactory.createApplicationContext(AppModule, { logger: ['error','warn','log'] })`；
     - `stream = app.get(AiStreamService)`；
     - `evalUser()`：`userId = EVAL_USER_ID || 'eval-admin'`，username `'eval'`，
       roles `[RoleCode.ADMIN]`，permissions `[]`，teamIds `[]`；
     - `EVAL_FILTER`：按 `metadata.id === filter || metadata.suite === filter`
       过滤；未设置跑全量；
     - `task(item)`：`logger.log('评测：<id> <question>')` 后调用
       `stream.runForEval(question, 5, user)`；
     - `EVAL_CONCURRENCY`（默认 2，非法 / <=0 回退 2）控制并发运行；
     - 启用 Langfuse 时：每条金标
       `withTraceAttrs({ name: 'agentic-rag', userId: user.userId,
         sessionId: item.metadata.id, tags: ['eval', 'agentic-rag', item.metadata.suite],
         metadata: { itemId: item.metadata.id, suite: item.metadata.suite,
           model } }, async () => { ... })`
     - trace 内：
       1. `updateCurrentTrace({ input: item.input })`；
       2. `const output = await task(item)`；
       3. `updateCurrentTrace({ output, metadata: { expectedOutput: item.expectedOutput } })`；
       4. 跑 `AGENT_EVALUATORS`（`scores.flat()`），对每个 score 调
          `recordLangfuseScore({ name, value, comment })`；
     - 未启用 Langfuse：`logger.warn('未配置 LANGFUSE_*，只在终端打印分数')`，
       仍执行 task + AGENT_EVALUATORS，不创建 trace / score；
     - 打印结果（`formatResults`，同时用于两种模式）：
       - 每条：`[<id>] intent=<intent> answer=<answer 前 80 字>`，
         随后每个 score 一行 `  <name>=<value>  <comment>`；
       - 汇总：每个指标 skip 之外的平均分 + 参与题数，例如
         `intent_match avg=1.00 n=9`；
     - 结束：`await flushLangfuseTracing(); await shutdownLangfuseTracing();
       await app.close();`；
     - 顶层 `main().catch(error => { console.error(error); process.exit(1); })`；
   - `package.json` 新增脚本：
     `"eval:rag": "nest build && node dist/ai/eval/run-experiment.js"`；
     （学习版没有 ts-node；脚本自身先 build，再执行编译产物；
     E2E 里若应用正在从 `dist` 运行，不要直接跑带 build 的脚本，可先用已编译的
     `node dist/ai/eval/run-experiment.js`，或在停掉应用后再跑 `pnpm eval:rag`）
   - `.env.example` 追加（全部注释示例，不含真实 Key）：
     ```dotenv
     # Langfuse（对话 tracing + pnpm eval:rag）。不配 Key 则不上报、评测只打终端。
     # 学习版用原生 fetch 调 Langfuse Ingestion API，不引入 @langfuse/* / OTel 依赖。
     # LANGFUSE_PUBLIC_KEY=pk-lf-...
     # LANGFUSE_SECRET_KEY=sk-lf-...
     # LANGFUSE_BASE_URL=https://cloud.langfuse.com
     # EVAL_JUDGE_MODEL=qwen-plus
     # EVAL_CONCURRENCY=2
     # EVAL_FILTER=kb-hit
     # EVAL_USER_ID=
     ```

10. **`main.ts` 启动 / 关闭追踪**：
    - 在 `NestFactory.create` 之前调用 `startLangfuseTracing()`；
    - `app.enableShutdownHooks()`；
    - 顶层 `process.once('beforeExit', () => { void shutdownLangfuseTracing(); })`；
    - 未配置 Langfuse 时行为与 v18 完全一致（不打印启动日志、不发请求）。

11. **不改 / 不引依赖**：
    - 不改数据库表结构、Redis / ES / Neo4j / MQ / RustFS；
    - 不新增 npm 依赖，不改 `pnpm-lock.yaml`；
    - 不改 Controller 路由、DTO、会话 / 记忆 / 引用语义；
    - 不改 `AiModule`（观测模块是纯函数，不需要 Nest provider）；
    - `AiChatService` / `AiStreamService` 构造注入不变。

---

## 1. 交付范围与目录

```text
src/
├── observability/
│   └── langfuse.ts                     # 新增：原生 fetch 的 Langfuse 采集 + ALS 追踪封装
├── ai/
│   ├── eval/
│   │   ├── eval.types.ts               # 新增：快照 / 金标类型
│   │   ├── golden-dataset.ts           # 新增：9 条金标
│   │   ├── evaluators.ts               # 新增：6 确定性 + 3 judge 评测器
│   │   └── run-experiment.ts           # 新增：pnpm eval:rag 入口
│   ├── agentic-retrieve.ts             # 修改：RetrieveLoopResult + 埋点
│   ├── chat-query-rewrite.service.ts   # 修改：三处 withObservation
│   ├── ai-chat.service.ts              # 修改：ChatOptions / ChatResult / 快照 / 持久化守卫 / 埋点
│   └── ai-stream.service.ts            # 修改：runForEval / runAgentTurn / trace / 埋点
├── main.ts                             # 修改：启动 / 关闭 Langfuse tracing
├── package.json                        # 修改：eval:rag 脚本
└── .env.example                        # 修改：Langfuse / EVAL 配置示例

单测（新增 / 扩展）：
├── src/observability/langfuse.spec.ts          # 新增
├── src/ai/eval/evaluators.spec.ts              # 新增
├── src/ai/agentic-retrieve.spec.ts             # 扩展：rawHits / retrieveCount
├── src/ai/ai-chat.service.spec.ts              # 扩展：includeEval / persist / 快照
├── src/ai/ai-stream.service.spec.ts            # 扩展：runForEval / 不落库 / trace / 追踪
└── src/ai/chat-query-rewrite.service.spec.ts   # 保持全绿（可选补埋点断言，默认关闭）

文档（新增 / 更新）：
├── docs/v19-eval-langfuse.md           # 本任务卡
└── PROGRESS.md
```

---

## 2. T1 `src/observability/langfuse.ts`：原生 fetch 的 Langfuse 追踪

### 2.1 动手顺序

1. 先写配置读取与队列 / 定时 flush 骨架（未启用时全部 no-op）；
2. 写 `withTraceAttrs` / `withObservation` / `updateCurrentTrace` /
   `recordLangfuseScore` 的 AsyncLocalStorage 上下文；
3. 写 `flushLangfuseTracing` 的 Basic Auth + `/api/public/ingestion` 请求；
4. 写单测覆盖禁用、启用、嵌套、错误、flush 失败。

### 2.2 代码骨架

```ts
import { AsyncLocalStorage } from 'node:async_hooks';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';

type IngestionEvent = {
  id: string;
  type:
    | 'trace-create'
    | 'trace-update'
    | 'span-create'
    | 'span-update'
    | 'score-create';
  timestamp: string;
  body: Record<string, unknown>;
};

type TraceContext = {
  traceId: string;
  name: string;
  userId?: string;
  sessionId?: string;
  tags: string[];
  parentObservationId?: string;
};

const logger = new Logger('Langfuse');
const storage = new AsyncLocalStorage<TraceContext>();

let started = false;
let queue: IngestionEvent[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> = Promise.resolve();

function config() {
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = process.env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return null;
  return {
    publicKey,
    secretKey,
    baseUrl: (process.env.LANGFUSE_BASE_URL?.trim() || 'https://cloud.langfuse.com')
      .replace(/\/+$/, ''),
  };
}

export function isLangfuseEnabled(): boolean {
  return config() !== null;
}

function enqueue(type: IngestionEvent['type'], body: Record<string, unknown>) {
  if (!started || !config()) return;
  queue.push({
    id: randomUUID(),
    type,
    timestamp: new Date().toISOString(),
    body,
  });
  if (queue.length >= 50) {
    void flushLangfuseTracing();
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = undefined;
      void flushLangfuseTracing();
    }, 500);
    timer.unref?.();
  }
}

export function startLangfuseTracing(): void {
  const cfg = config();
  if (started || !cfg) return;
  started = true;
  logger.log(`Langfuse tracing 已启动 baseUrl=${cfg.baseUrl}`);
}

export async function flushLangfuseTracing(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  const cfg = config();
  if (!cfg) return flushing;
  flushing = flushing.then(async () => {
    while (queue.length) {
      const batch = queue.splice(0, queue.length);
      try {
        const response = await fetch(`${cfg.baseUrl}/api/public/ingestion`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Basic ${Buffer.from(
              `${cfg.publicKey}:${cfg.secretKey}`,
            ).toString('base64')}`,
          },
          body: JSON.stringify({ batch }),
          signal: AbortSignal.timeout(5000),
        });
        if (!response.ok) {
          const detail = (await response.text().catch(() => '')).slice(0, 200);
          logger.warn(`Langfuse 上报失败：status=${response.status} body=${detail}`);
        } else {
          await response.text().catch(() => '');
        }
      } catch (error) {
        logger.warn(
          `Langfuse 上报异常：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  });
  return flushing;
}

export async function shutdownLangfuseTracing(): Promise<void> {
  await flushLangfuseTracing();
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  started = false;
}

export async function withObservation<T>(
  name: string,
  run: (update: (fields: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) return run(() => undefined);
  let ctx = storage.getStore();
  if (!ctx) {
    const traceId = randomUUID();
    enqueue('trace-create', {
      id: traceId,
      name,
      timestamp: new Date().toISOString(),
    });
    ctx = { traceId, name, tags: [] };
  }
  return observe(ctx, name, run);
}

async function observe<T>(
  ctx: TraceContext,
  name: string,
  run: (update: (fields: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  const id = randomUUID();
  const startTime = new Date().toISOString();
  enqueue('span-create', {
    id,
    traceId: ctx.traceId,
    name,
    startTime,
    ...(ctx.parentObservationId
      ? { parentObservationId: ctx.parentObservationId }
      : {}),
  });
  let fields: Record<string, unknown> = {};
  const child: TraceContext = { ...ctx, parentObservationId: id };
  try {
    const result = await storage.run(child, () =>
      run((update) => {
        fields = mergeFields(fields, update);
      }),
    );
    enqueue('span-update', {
      id,
      traceId: ctx.traceId,
      endTime: new Date().toISOString(),
      ...fields,
    });
    return result;
  } catch (error) {
    enqueue('span-update', {
      id,
      traceId: ctx.traceId,
      endTime: new Date().toISOString(),
      ...fields,
      level: 'ERROR',
      statusMessage: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

function mergeFields(
  current: Record<string, unknown>,
  update: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...current, ...update };
  if (
    current.metadata &&
    typeof current.metadata === 'object' &&
    update.metadata &&
    typeof update.metadata === 'object'
  ) {
    merged.metadata = {
      ...(current.metadata as Record<string, unknown>),
      ...(update.metadata as Record<string, unknown>),
    };
  }
  return merged;
}

export async function withTraceAttrs<T>(
  attrs: {
    name?: string;
    userId?: string;
    sessionId?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
    input?: unknown;
  },
  run: () => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) return run();
  const current = storage.getStore();
  if (!current) {
    const traceId = randomUUID();
    const name = attrs.name || attrs.tags?.[0] || 'trace';
    const ctx: TraceContext = {
      traceId,
      name,
      userId: attrs.userId,
      sessionId: attrs.sessionId,
      tags: [...(attrs.tags ?? [])],
    };
    enqueue('trace-create', {
      id: traceId,
      name,
      timestamp: new Date().toISOString(),
      ...(attrs.userId ? { userId: attrs.userId } : {}),
      ...(attrs.sessionId ? { sessionId: attrs.sessionId } : {}),
      ...(attrs.tags?.length ? { tags: attrs.tags } : {}),
      ...(attrs.metadata ? { metadata: attrs.metadata } : {}),
      ...(attrs.input !== undefined ? { input: attrs.input } : {}),
    });
    return storage.run(ctx, run);
  }
  const tags = [...new Set([...current.tags, ...(attrs.tags ?? [])])];
  const next: TraceContext = {
    ...current,
    name: attrs.name || current.name,
    userId: attrs.userId || current.userId,
    sessionId: attrs.sessionId || current.sessionId,
    tags,
  };
  updateCurrentTrace({
    ...(attrs.userId ? { userId: attrs.userId } : {}),
    ...(attrs.sessionId ? { sessionId: attrs.sessionId } : {}),
    ...(attrs.tags?.length ? { tags } : {}),
    ...(attrs.metadata ? { metadata: attrs.metadata } : {}),
    ...(attrs.input !== undefined ? { input: attrs.input } : {}),
  });
  return storage.run(next, run);
}

export function updateCurrentTrace(fields: Record<string, unknown>): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  enqueue('trace-update', { id: ctx.traceId, ...fields });
}

export function recordLangfuseScore(score: {
  name: string;
  value: number;
  comment?: string;
}): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  enqueue('score-create', {
    id: randomUUID(),
    traceId: ctx.traceId,
    name: score.name,
    value: score.value,
    ...(score.comment ? { comment: score.comment } : {}),
    timestamp: new Date().toISOString(),
  });
}

export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}
```

### 2.3 容易踩的坑

- `Buffer.from` 要 `import { Buffer } from 'node:buffer'`，避免依赖全局；
- `AbortSignal.timeout(5000)` 和 `< 500ms` 防抖定时器：记得 `unref()`，
  否则单元测试进程 / CLI 退出会被挂住；
- 队列为空时 `flushLangfuseTracing` 不要发空 batch；
- `withTraceAttrs` 在已有 trace 时要发 `trace-update` 并保留原 traceId，
  不要另起一条 trace；嵌套 observation 的 `parentObservationId` 必须是当前
  span id，不能是 traceId；
- 错误路径也要发 `span-update`，并带 `level: 'ERROR'`；
- 不要把 `LANGFUSE_SECRET_KEY` 写进日志；不要读取 `.env` 文件。

### 2.4 自测点

- 未配置 Key：`isLangfuseEnabled() === false`，`withObservation` 正常执行且不 fetch；
- 配置 Key 后 start：`trace-create` → `span-create` → `span-update` 顺序正确，
  Basic Auth 为 `Basic base64(public:secret)`，body 为 `{ batch: [...] }`；
- 嵌套 observation 的 parentObservationId 指向父 span；
- `update` 合并 metadata、`withTraceAttrs` 在已存在 trace 时发 `trace-update` 且 tags 去重；
- span 内抛错：仍发 `span-update` 且 level=ERROR，异常继续抛出；
- stub 返回 500 / fetch reject：只 warn、不抛、后续 flush 仍可工作。

### 2.5 复盘问题

- 为什么队列要 500ms 防抖 + 50 条阈值？对话高频时如何减少请求数？
- 如果把 `withTraceAttrs` 放在 `withObservation` 外层，trace name 会有什么变化？
- 为什么 `recordLangfuseScore` 在没有 active trace 时必须 no-op？

---

## 3. T2 评测类型与金标集

### 3.1 动手顺序

1. 写 `eval.types.ts`（类型与注释，字段与参考一致）；
2. 写 `golden-dataset.ts`（9 条，id / suite / 问题 / 期望逐条核对）；
3. 检查空数组金标（`relevantDocTitles: []`）和 `judgeGroundedness: false` 是否齐全。

### 3.2 代码骨架

`eval.types.ts` 关键字段：

```ts
import type { ChatIntent } from '../chat-query-rewrite.service.js';
import type { RetrieveEval } from '../agentic-retrieve.js';

export type ChatEvalHit = { ... };
export type ChatEvalSnapshot = { ... };
export type GoldenExpected = { ... };
export type GoldenItem = { ... };
```

`golden-dataset.ts`：

```ts
import type { GoldenItem } from './eval.types.js';

export const GOLDEN_DATASET: GoldenItem[] = [
  { input: { question: '你好' }, expectedOutput: { intent: 'chitchat', forbidRetrieve: true, forbidGraph: true, forbidWeb: true, judgeGroundedness: false }, metadata: { id: 'chitchat-hello', suite: 'routing' } },
  { input: { question: '出差预估费用超过五千谁还要加签？' }, expectedOutput: { intent: 'kb', requireRetrieve: true, forbidWeb: true, relevantDocTitles: ['差旅'], keyPoints: ['张敏', '加签'], judgeGroundedness: true }, metadata: { id: 'kb-travel-signoff', suite: 'kb-hit' } },
  // ... 其余 7 条与参考一致
];
```

### 3.3 容易踩的坑

- `relevantDocTitles: []` 不能省略：false_hit 要靠它识别「库空题」；
- `chitchat-hello` / `web-fx` 的 `judgeGroundedness: false` 不能丢，否则会无上下文空跑 judge；
- import 后缀一律 `.js`（ESM + nodenext）。

### 3.4 自测点

- 9 条 id 唯一；suite 覆盖 routing / kb-hit / rewrite / kb-empty / web；
- `kb-release-window` 同时含 keyPoints 与 mustNotContain；
- `kb-overtime-meal` 有 `expectRewrite` 且 `relevantDocTitles: []`。

### 3.5 复盘问题

- 为什么标题金标用子串而不是 documentId？
- 哪些指标依赖 `rawHits`，哪些依赖 `gradedHits`？为什么？

---

## 4. T3 评测器 `src/ai/eval/evaluators.ts`

### 4.1 动手顺序

1. 写确定性评测器（intentMatch / toolPolicy / rewriteLoop / hitAt5 /
   precisionAt5 / falseHit）及 `matchesGold` / `titlesOf` / `formatKbContext`；
2. 写 `invokeJudge`（原生 fetch + zod）；
3. 写三个 judge 评测器（refusalQuality / completeness / groundedness）；
4. 写 `toEvaluator` 与 `AGENT_EVALUATORS`。

### 4.2 代码骨架

```ts
import { z } from 'zod';
import { extractCompletionContent, parseJsonObject } from '../chat-json.util.js';
import type { ChatEvalHit, ChatEvalSnapshot, GoldenExpected } from './eval.types.js';

export type EvalScore = { name: string; value: number | null; comment?: string };

type EvalArgs = {
  input: { question: string };
  output: ChatEvalSnapshot;
  expectedOutput?: GoldenExpected;
};

function matchesGold(title: string, gold: string): boolean {
  return title.includes(gold) || gold.includes(title);
}

// ...确定评测器（与参考一致：跳过返回 null）

type JudgeResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function invokeJudge<T extends z.ZodType>(
  schema: T,
  system: string,
  user: string,
): Promise<JudgeResult<z.infer<T>>> {
  const apiKey =
    process.env.OPENAI_API_KEY?.trim() ||
    process.env.LLM_API_KEY?.trim() ||
    process.env.DASHSCOPE_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: '未配置评测模型' };
  const baseUrl = (
    process.env.OPENAI_BASE_URL?.trim() ||
    process.env.LLM_BASE_URL?.trim() ||
    'https://dashscope.aliyuncs.com/compatible-mode/v1'
  ).replace(/\/+$/, '');
  const model =
    process.env.EVAL_JUDGE_MODEL?.trim() ||
    process.env.MODEL_NAME?.trim() ||
    process.env.LLM_MODEL?.trim() ||
    'qwen-plus';
  const timeoutRaw = Number(process.env.AI_QUERY_REWRITE_TIMEOUT_MS ?? 20000);
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 20000;
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: `${system}\n只输出 JSON，不要输出解释或代码围栏。` },
          { role: 'user', content: user },
        ],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 200);
      throw new Error(`status=${response.status} body=${detail}`);
    }
    const data: unknown = await response.json();
    const parsed = schema.parse(parseJsonObject(extractCompletionContent(data)));
    return { ok: true, data: parsed };
  } catch (error) {
    return {
      ok: false,
      error: `judge 失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

type EvaluatorFn = (args: EvalArgs) => Promise<EvalScore>;
export type Evaluator = (args: EvalArgs) => Promise<EvalScore[]>;

export function toEvaluator(fn: EvaluatorFn): Evaluator {
  return async (args) => {
    const score = await fn(args);
    return score.value == null ? [] : [score];
  };
}

export const AGENT_EVALUATORS: Evaluator[] = [
  intentMatch,
  toolPolicy,
  rewriteLoop,
  refusalQuality,
  hitAt5,
  precisionAt5,
  falseHit,
  completeness,
  groundedness,
].map(toEvaluator);
```

### 4.3 容易踩的坑

- judge 输出用 `response_format: json_object`，但模型仍可能包 ```json 围栏或
  多段 content → 统一用 `extractCompletionContent` + `parseJsonObject`；
- `completeness` 的 covered / missing 过滤到金标列表内，防止 judge 自造要点
  拉低分数；`forbiddenHit` 只要非空直接 0；
- 无 keyPoints 但有 mustNotContain 时也要跑 judge，返回 1 或 0；
- `groundedness` 的 `verdict` 是三档枚举，不是布尔；
- `AGENT_EVALUATORS` 丢弃 null 分数，避免把「跳过」上报成 0；
- judge 每次实时读 env（不缓存），单测可切换 Key / baseUrl，CLI 也能立即生效。

### 4.4 自测点

- 每个确定性指标的 1 / 0 / null 分支；
- `hitAt5` 只看 rawHits 前 5，`falseHit` 只看 gradedHits（rawHits 有资料但
  gradedHits 空 → 1）；
- `completeness` 语义覆盖、missing 过滤、forbiddenHit → 0；
- judge 无 Key、HTTP 500、非法 JSON、zod 不通过都返回 null score；
- `AGENT_EVALUATORS` 对跳过项返回 `[]`。

### 4.5 复盘问题

- 为什么 refusalQuality 不用关键词正则？
- 为什么 Hit@5 用 rawHits，而 false_hit 用 gradedHits？
- 如果要新增一个「回答长度」指标，应该怎么接进 AGENT_EVALUATORS？

---

## 5. T4 `agentic-retrieve.ts`：返回 rawHits / retrieveCount + 埋点

### 5.1 动手顺序

1. 增加 `RetrieveLoopResult` 类型；
2. `retrieveAndGrade` 用 `withObservation('retrieve-and-grade', ...)` 包裹，
   update 输入输出；
3. `retrieveUntilRelevant` 三个返回分支补 `rawHits` 与 `retrieveCount`。

### 5.2 代码骨架

```ts
import { withObservation } from '../observability/langfuse.js';

export type RetrieveLoopResult = {
  hits: ChunkHit[];
  rawHits: ChunkHit[];
  eval: RetrieveEval;
  usedQuery: string;
  retrieveCount: number;
};

// retrieveAndGrade 内部：
return withObservation('retrieve-and-grade', async (update) => {
  try {
    const rawHits = await opts.retrieval.retrieve(usedQuery, opts.topK, opts.user);
    const grade = await opts.rewrite.gradeHits(opts.question, rawHits);
    const result = { rawHits, hits: grade.ok ? rawHits : [], grade,
      eval: toEval(grade, displayQuery, retried, retryQuery), usedQuery };
    update({
      input: { query: usedQuery, retried },
      output: { n: rawHits.length,
        titles: rawHits.map((h) => h.documentTitle), eval: result.eval },
    });
    return result;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const failed = { rawHits: [], hits: [],
      grade: { ...EMPTY_GRADE, text: `检索失败：${detail}` },
      eval: { ok: false, reason: 'error' as const,
        text: retried ? '改写后再次检索失败' : '检索失败',
        retried, query: displayQuery,
        ...(retryQuery ? { retryQuery } : {}) }, usedQuery };
    update({ input: { query: usedQuery }, output: { error: detail } });
    return failed;
  }
});

// retrieveUntilRelevant：
if (first.eval.ok || first.eval.reason === 'error') {
  return { hits: first.hits, rawHits: first.rawHits, eval: first.eval,
    usedQuery: first.usedQuery, retrieveCount: 1 };
}
if (!retryQuery) {
  return { hits: [], rawHits: first.rawHits, eval: first.eval,
    usedQuery: first.usedQuery, retrieveCount: 1 };
}
// 第二次后：
return { hits: second.hits, rawHits: second.rawHits, eval: second.eval,
  usedQuery: second.usedQuery, retrieveCount: 2 };
```

### 5.3 容易踩的坑

- 现有 `retryQuery` 字段是「省略而非 undefined」；保持 `...(retryQuery ? ...)`；
- 改写返回空串分支的 `hits` 仍为 `[]`，不要误用 `first.hits`；
- observation 失败路径返回原结构，不能因为埋点影响错误语义。

### 5.4 自测点

- 首轮 ok / 首轮 error / 改写为空 / 两轮完成各自 `retrieveCount` 与 `rawHits`；
- 单测默认未配置 Langfuse，行为不变；
- 配置 Langfuse 后能看到 `retrieve-and-grade` span 的 input/output。

### 5.5 复盘问题

- 为什么 `rawHits` 要保留「不切题」的召回？
- `retrieveCount` 与 `plan.allowRetrieve` 有什么区别？

---

## 6. T5 `ChatQueryRewriteService`：三处观测

### 6.1 动手顺序

1. 引入 `withObservation`；
2. 依次包裹 `classify`、`gradeHits`、`rewriteAfterRetrieve`；
3. 每个提前返回分支都 update input/output，异常分支加 `metadata.error=true`。

### 6.2 代码骨架

```ts
async classify(question: string, history: WorkingMessage[]) {
  return withObservation('intent-classify', async (update) => {
    const fallback = this.toPlan('kb', question);
    if (!this.apiKey) {
      update({ input: question, output: fallback });
      return fallback;
    }
    const context = compactRewriteContext(history);
    const userContent = context ? `对话：\n${context}\n\n当前问题：${question}` : `当前问题：${question}`;
    try {
      const parsed = await this.callJson(routeSchema, ROUTE_PROMPT, userContent);
      const query = parsed.standalone_query.trim() || question;
      const plan = this.toPlan(parsed.intent, query, parsed.graph_queries);
      this.logger.log(`意图：${plan.intent} query=${plan.query.slice(0, 80)} graph=${plan.graphQueries.join('/') || '-'}`);
      update({ input: question, output: plan });
      return plan;
    } catch (error) {
      this.logger.warn(`意图识别失败，按知识库处理：${error instanceof Error ? error.message : String(error)}`);
      update({ input: question, output: fallback, metadata: { error: true } });
      return fallback;
    }
  });
}

// gradeHits / rewriteAfterRetrieve 同样用 withObservation 包裹：
// 'retrieve-grade' / 'rewrite-query'
```

### 6.3 容易踩的坑

- 无 Key 时 `classify` 也要 update，不能直接 `return fallback` 跳出 observation；
- `gradeHits` 的 `n` 用原始 `hits.length`（空命中为 0）；
- `rewriteAfterRetrieve` 返回 fallback 有两种情况（无 Key / 与上次相同 / 异常），
  都要 update，异常加 metadata.error。

### 6.4 自测点

- 原有回退 / 成功逻辑单测全部保持通过；
- 开启 Langfuse 并 stub fetch 时，三个 span 名称、input/output 字段正确；
- 异常分支 metadata.error=true 且返回值不变。

### 6.5 复盘问题

- 为什么观测字段用 `question / n` 而不是整段 prompt？
- 在 `gradeHits` 里 update 空结果有什么价值？

---

## 7. T6 `AiChatService`：选项、快照、持久化与追踪

### 7.1 动手顺序

1. 导出 `ChatOptions` / `ChatResult`；
2. `chat` 增加第 5 个参数，空白分支保持提前返回；
3. 抽出 `runChatTurn`，外包 `withObservation('ai-chat', ...)` +
   `withTraceAttrs(...)`；
4. 在 classify 之后增加 `snapshot(answer)` 与 `finish(answer, sources, sid)`；
5. 给固定话术分支与正常分支的落库 / 记忆写入加 `persist` 守卫；
6. 所有返回点改为 `finish`（空白分支除外）。

### 7.2 代码骨架

```ts
export type ChatOptions = { persist?: boolean; includeEval?: boolean };
export type ChatResult = {
  sessionId: string | null;
  answer: string;
  sources: ChatSource[];
  eval?: ChatEvalSnapshot;
};

async chat(
  question: string,
  topK = 5,
  user?: AuthUser,
  sessionId?: string,
  options?: ChatOptions,
): Promise<ChatResult> {
  const persist = options?.persist !== false;
  const includeEval = Boolean(options?.includeEval);
  const trimmed = question.trim();
  if (!trimmed) {
    return { sessionId: sessionId ?? null, answer: '请输入问题。', sources: [] };
  }
  return withObservation('ai-chat', (update) =>
    withTraceAttrs(
      { userId: user?.userId, sessionId, tags: ['ai-chat', 'agentic-rag'] },
      () => this.runChatTurn({ trimmed, topK, user, sessionId, persist, includeEval, update }),
    ),
  );
}
```

`runChatTurn` 中：

```ts
const snapshot = (answer: string): ChatEvalSnapshot => ({
  question: trimmed,
  answer,
  intent: plan.intent,
  allowRetrieve: plan.allowRetrieve,
  allowGraph: plan.allowGraph,
  allowWeb: plan.allowWeb,
  graphQueries: plan.graphQueries,
  retrieveCount: retrieved?.retrieveCount ?? 0,
  rewritten: Boolean(retrieved?.eval.retried),
  retryQuery: retrieved?.eval.retryQuery,
  retrieveEval: retrieved?.eval,
  graphUsed: Boolean(graphHit),
  webUsed: Boolean(web),
  rawHits: (retrieved?.rawHits ?? []).map(toEvalHit),
  gradedHits: hits.map(toEvalHit),
  webSnippet: web
    ? web.error ||
      web.items.map((i) => `${i.title}\n${i.url}\n${i.snippet}`).join('\n')
    : '',
});

const finish = (answer: string, sources: ChatSource[], sid: string | null): ChatResult => {
  const evalSnap = snapshot(answer);
  update({
    input: { question: trimmed },
    output: { answer, intent: plan.intent, eval: retrieved?.eval },
    metadata: {
      intent: plan.intent,
      retrieveCount: evalSnap.retrieveCount,
      hitTitles: evalSnap.rawHits.map((h) => h.documentTitle),
    },
  });
  return {
    sessionId: sid,
    answer,
    sources,
    ...(includeEval ? { eval: evalSnap } : {}),
  };
};

// 固定话术分支：
const session = persist && user
  ? await this.sessions.appendTurn(user.userId, sessionId, trimmed, empty.answer, empty.sources)
  : null;
if (persist && user && session) {
  await this.shortMemory.appendTurn(...);
  void this.longMemory.rememberTurn(...);
}
return finish(empty.answer, empty.sources, session?.id ?? sessionId ?? null);

// 正常分支同理：
const session = persist && user ? await this.sessions.appendTurn(...) : null;
if (persist && user && session) { await shortMemory...; void longMemory.rememberTurn(...); }
return finish(answer, sources, session?.id ?? sessionId ?? null);
```

`toEvalHit`：

```ts
function toEvalHit(hit: ChunkHit): ChatEvalHit {
  const text = hit.content.replace(/\s+/g, ' ').trim();
  return {
    documentId: hit.documentId,
    documentTitle: hit.documentTitle,
    heading: hit.heading,
    score: hit.score,
    excerpt: text.length > 400 ? `${text.slice(0, 400)}...` : text,
  };
}
```

### 7.3 容易踩的坑

- 空白问题「带 user + sessionId」时旧测试要求沿用 sessionId 且不落库：
  提前返回分支保持原样，不要包进 observation / 不要调用 loadWorkingHistory；
- `graphUsed: Boolean(graphHit)` / `webUsed: Boolean(web)`：这里反映 plan 允许且
  实际发起过（即使空结果），不要改成 `graphHit.entities.length > 0`；
- 固定话术分支也必须走 `finish`，这样 includeEval / observation 都有输出；
- `persist=false` 时不仅 `appendTurn` 不调，`shortMemory.appendTurn` 和
  `longMemory.rememberTurn` 也不能调；`loadWorkingHistory` 仍可读（有 sessionId 时），
  但评测通常传无 user / 无 session，不会读；
- 不要在 HTTP controller 里把 options 透传出去（保持默认响应形状）。

### 7.4 自测点

- 默认调用返回对象仍严格 `{sessionId, answer, sources}`（无 eval 字段）；
- `includeEval: true` 返回完整快照：intent / allow* / graphQueries /
  retrieveCount / rewritten / retrieveEval / rawHits / gradedHits / webSnippet；
- `persist: false` + user：`appendTurn` / `shortMemory.appendTurn` /
  `longMemory.rememberTurn` 都不调用，返回值 sessionId 仍按原逻辑（无 session → sessionId ?? null）；
- 改写再查场景：`retrieveCount=2`、`rewritten=true`、`retryQuery` 与
  `retrieveEval.query` 正确；
- 固定话术 + includeEval：eval.answer 为固定话术、rawHits/gradedHits 为空；
- 原有 1236 行 spec 全绿。

### 7.5 复盘问题

- 为什么评测快照不默认返回给 HTTP 调用方？
- `persist: false` 时为什么仍允许传 user？
- 非流式 `graphUsed` 和流式 `graphUsed` 的判定差异是什么？

---

## 8. T7 `AiStreamService`：`runForEval` 与线上追踪

### 8.1 动手顺序

1. 先加 `AgentEvalTrace` 类型，给 `TurnToolContext` 增加可选 `trace`；
2. 把 `streamChat` 里的工具循环抽成 `runAgentTurn`（保持事件顺序完全一致）；
3. 在 `runRetrieveTool` / `runGraphSearchTool` / `runWebSearchTool` 写 trace；
4. 实现 `runForEval`；
5. 给 `streamChat` 外层加 `withObservation('chat-stream')` +
   `withTraceAttrs`，创建 session 后 `updateCurrentTrace({ sessionId })`；
6. 加 `formatWebSnippet` / `toEvalHit` 辅助函数。

### 8.2 代码骨架

```ts
type AgentEvalTrace = {
  retrieves: GradedRetrieve[];
  graphUsed: boolean;
  webSnippets: string[];
};

interface TurnToolContext {
  // ...原有字段
  trace?: AgentEvalTrace;
}

private async runAgentTurn(opts: {
  question: string;
  topK: number;
  user: AuthUser;
  plan: ChatRoutePlan;
  memoryMsg: string | null;
  history: WorkingMessage[];
  emit: (event: unknown) => void;
  trace?: AgentEvalTrace;
}): Promise<{ answer: string; sources: ChatSource[] }> {
  const { question, topK, user, plan, memoryMsg, history, emit, trace } = opts;
  const tools = buildToolsForPlan(plan);
  const allowedNames = new Set(tools.map((t) => t.function.name));
  const persistSources: ChatSource[] = [];
  const state: TurnState = { retrieveCount: 0 };
  const messages: ChatMessage[] = [
    { role: 'system', content: systemForPlan(plan) },
    ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
    ...history.map((m) => ({
      role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
      content: m.content,
    })),
    { role: 'user', content: question },
  ];
  let answerText = '';
  let modelCalls = 0;
  while (modelCalls < MAX_MODEL_CALLS) {
    modelCalls += 1;
    const round = await this.callModelStream(messages, modelCalls, tools, emit);
    answerText += round.contentText;
    if (!round.toolCalls.length) break;
    messages.push({ role: 'assistant', content: round.contentText || null,
      tool_calls: round.toolCalls.map(...) });
    for (const tc of round.toolCalls) {
      // tool-input-start / tool-input-delta / tool-input-available ...
      let output: unknown;
      if (parsed.error) output = { query: '', items: [], error: parsed.error };
      else if (!allowedNames.has(tc.name)) output = { error: `未知工具：${tc.name}` };
      else output = await this.runTurnTool(tc.name, parsed.input, {
        question, topK, user, res: undefined as never,
        persistSources, state, plan, trace,
      });
      // tool-output-available ...
      messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify(output) });
    }
  }
  const trimmed = answerText.trim();
  const sources = citedSourcesFor(trimmed, persistSources);
  return { answer: trimmed || '未能生成回答。', sources };
}
```

> 注意：抽方法时把原来 `TurnToolContext` 里的 `res` 改成 `emit`，避免 eval 模式
> 需要伪造 Express Response；`runRetrieveTool` / `runGraphSearchTool` /
> `runRewriteTool` 内部所有 `this.writeEvent(ctx.res, event)` 统一改为
> `ctx.emit(event)`。

工具 trace：

```ts
// runRetrieveTool（ctx.state.lastRetrieve = result 之后）
ctx.trace?.retrieves.push(result);

// runGraphSearchTool（retrieveForChat 之后）
if (ctx.trace) ctx.trace.graphUsed = true;

// runWebSearchTool（改为接收 ctx）
let result: WebSearchResult;
try {
  result = await this.webSearch.search(query, count);
} catch (error) {
  result = { query, items: [], error: error instanceof Error ? error.message : String(error) };
}
ctx.trace?.webSnippets.push(formatWebSnippet(result));
return result;
```

`runForEval` 见 §0.3 第 8 条；辅助函数：

```ts
function formatWebSnippet(web: WebSearchResult): string {
  if (web.error) return web.error;
  if (!web.items.length) return '无结果。';
  return web.items.map((hit) => `${hit.title}\n${hit.url}\n${hit.snippet}`).join('\n\n');
}

function toEvalHit(hit: ChunkHit): ChatEvalHit {
  const text = hit.content.replace(/\s+/g, ' ').trim();
  return {
    documentId: hit.documentId,
    documentTitle: hit.documentTitle,
    heading: hit.heading,
    score: hit.score,
    excerpt: text.length > 400 ? `${text.slice(0, 400)}...` : text,
  };
}
```

### 8.3 容易踩的坑

- `streamChat` 现有行为：无 Key 在 `initSse` 之前抛 503；空白问题走
  `writeEmptyStream`；重构后必须保持；
- `runAgentTurn` 里 `emit` 顺序必须与原 `streamChat` 一模一样：
  `tool-input-start → tool-input-delta → tool-input-available → 执行 →
  tool-output-available`，retrieve 内部还有 `data-eval / data-sources /
  source-document`；
- `runForEval` 不能建会话、不能 `touchTitle / create / appendTurn`、不能
  `shortMemory.appendTurn`、不能 `longMemory.rememberTurn`；`longMemory.search`
  只读查询可以保留；
- `runForEval` 使用 `history = []`，`classify(trimmed, [])`；
- `streamChat` 的 `withTraceAttrs` 里 sessionId 在 session 创建后才知道，
  用 `updateCurrentTrace({ sessionId: session.id })` 补；
- `runForEval` 的 `gradedHits` 是 `trace.retrieves.flatMap(r => r.hits)`，
  不是只看最后一次；`rawHits` 只看最后一次 `last.rawHits`；
- 无 Key 时 `runForEval` 返回 answer `'未配置 LLM Key，无法生成回答'`，
  不能抛 503。

### 8.4 自测点

- `runForEval` 无 Key：返回 baseline 快照，classify 仍调用（可能回退 kb），不调 LLM；
- `runForEval` kb 首轮切题：retrieveCount=1、rawHits/gradedHits、answer、不落库；
- `runForEval` 改写：两次 retrieve，retrieveCount=2、rewritten=true、retryQuery、
  gradedHits 为两次 hits 平铺；
- `runForEval` 图谱 / 联网：graphUsed / webUsed / webSnippet 正确；
- 线上 `streamChat` 回归：原有 1914 行 spec 全绿；
- 开启 Langfuse + stub fetch：streamChat 产生 `chat-stream` trace/span；
  runForEval 产生 `agentic-eval` span。

### 8.5 复盘问题

- 为什么评测走 `AiStreamService.runForEval` 而不是 `/ai/chat`？
- 为什么 `runForEval` 不写记忆？如果写了会污染什么？
- `gradedHits` 平铺两次检索命中，会对哪个指标产生影响？

---

## 9. T8 `main.ts` / `.env.example` / `package.json` / `run-experiment.ts`

### 9.1 动手顺序

1. `main.ts` 加 `startLangfuseTracing()`、`app.enableShutdownHooks()`、
   `beforeExit` 关闭；
2. `.env.example` 追加 Langfuse / EVAL 段；
3. `package.json` 加 `eval:rag` 脚本；
4. 写 `run-experiment.ts`（过滤、并发、trace + score、终端结果表、flush/close）。

### 9.2 代码骨架

`main.ts`：

```ts
import { startLangfuseTracing, shutdownLangfuseTracing } from './observability/langfuse.js';

startLangfuseTracing();

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { instrument: ObserveInstrument });
  app.enableCors({ origin: true, credentials: true });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 3000);
}
await bootstrap();
process.once('beforeExit', () => {
  void shutdownLangfuseTracing();
});
```

`run-experiment.ts` 核心：

```ts
async function main() {
  startLangfuseTracing();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'],
  });
  const stream = app.get(AiStreamService);
  const filter = process.env.EVAL_FILTER?.trim();
  const data = filter
    ? GOLDEN_DATASET.filter(
        (item) => item.metadata.id === filter || item.metadata.suite === filter,
      )
    : GOLDEN_DATASET;
  const user = evalUser();
  const enabled = isLangfuseEnabled();
  if (!enabled) logger.warn('未配置 LANGFUSE_*，只在终端打印分数');
  const model = process.env.MODEL_NAME || process.env.LLM_MODEL || '';
  const rawConcurrency = Number(process.env.EVAL_CONCURRENCY ?? 2);
  const concurrency = Number.isFinite(rawConcurrency) && rawConcurrency > 0
    ? Math.trunc(rawConcurrency)
    : 2;

  const results = await mapWithConcurrency(data, concurrency, async (item) => {
    const run = async () => {
      if (enabled) {
        updateCurrentTrace({ input: item.input });
      }
      const output = await task(stream, item);
      if (enabled) {
        updateCurrentTrace({
          output,
          metadata: { expectedOutput: item.expectedOutput },
        });
      }
      const scores = (
        await Promise.all(
          AGENT_EVALUATORS.map((fn) =>
            fn({ input: item.input, output, expectedOutput: item.expectedOutput }),
          ),
        )
      ).flat();
      if (enabled) {
        for (const score of scores) {
          if (score.value == null) continue;
          recordLangfuseScore({
            name: score.name,
            value: score.value,
            ...(score.comment ? { comment: score.comment } : {}),
          });
        }
      }
      return { item, output, scores };
    };
    if (!enabled) return run();
    return withTraceAttrs(
      {
        name: 'agentic-rag',
        userId: user.userId,
        sessionId: item.metadata.id,
        tags: ['eval', 'agentic-rag', item.metadata.suite],
        metadata: { itemId: item.metadata.id, suite: item.metadata.suite, model },
      },
      run,
    );
  });

  console.log(formatResults(results));
  await flushLangfuseTracing();
  await shutdownLangfuseTracing();
  await app.close();
}
```

`formatResults` 至少输出：
- 每条 `[id] intent=... answer=...` 与逐项 `  name=value  comment`；
- 汇总 `name avg=x.xx n=N`（只统计非 null 分数）。

### 9.3 容易踩的坑

- `run-experiment.ts` 不能顶层 import 并立即执行导致被测试 import 时启动；
  保持顶层 `main().catch(...)`，单测不直接 import 该文件；
- 并发执行时保持结果按 `GOLDEN_DATASET` 顺序输出（`mapWithConcurrency`
  返回数组顺序与输入一致）；
- `EVAL_FILTER` 匹配不到任何项：打印提示 / 空汇总后正常退出（不要崩）；
- 使用 Langfuse 时每条金标独立 trace，`task` 内部 observation 会挂在同一
  trace 下；`recordLangfuseScore` 必须在 `withTraceAttrs` 回调内调用；
- `app.close()` 一定要在 `shutdownLangfuseTracing` 之后 / 无论成败尽量执行；
- `.env.example` 只放注释示例，不写真实 Key。

### 9.4 自测点

- 未配置 Key：`pnpm build && pnpm eval:rag` 打印 warn + 分数，不发 Langfuse 请求；
- 配置 Key + stub：Ingestion 收到每个金标 1 条 trace-create、span 事件、
  非 null 指标 1 条 score-create；
- `EVAL_FILTER=kb-hit` 只跑 3 条；`EVAL_FILTER=chitchat-hello` 只跑 1 条；
- 无 LLM Key 时评测仍可输出确定性指标 / judge 跳过，不崩。

### 9.5 复盘问题

- 为什么 `eval:rag` 脚本需要先 build？如果项目有 ts-node 会怎么写？
- 并发跑评测时，如何保证 trace 不串到别的金标？（AsyncLocalStorage 的作用）
- 为什么 score 必须在 active trace 内上报？

---

## 10. T9 单元测试 + build / lint / test

- 新增 `src/observability/langfuse.spec.ts`：
  - 未启用 no-op / 不 fetch；
  - 启用后 `trace-create` / `span-create` / `span-update` / `trace-update` /
    `score-create` 顺序与字段；
  - 嵌套 observation parentObservationId；
  - update 合并 metadata；
  - 异常 span level=ERROR 且异常抛出；
  - flush 请求 URL / Basic Auth / body / 非 2xx 不抛；
  - 定时器清理 / shutdown。
- 新增 `src/ai/eval/evaluators.spec.ts`：
  - 6 个确定性评测器全分支；
  - 3 个 judge 评测器的成功 / 无 Key / HTTP 失败 / 非法 JSON；
  - `AGENT_EVALUATORS` 跳过项返回 `[]`；
  - `matchesGold` 双向匹配。
- 更新 `src/ai/agentic-retrieve.spec.ts`：
  - 断言补 `rawHits` / `retrieveCount`，不破坏既有用例。
- 更新 `src/ai/ai-chat.service.spec.ts`：
  - `includeEval` 快照、默认不返回 eval、`persist:false` 不写库不写记忆、
    改写 / 固定话术 / 图谱 / 联网快照字段。
- 更新 `src/ai/ai-stream.service.spec.ts`：
  - `runForEval` 无 Key / kb 首轮 / 改写 / graph / web；
  - `runForEval` 不创建会话、不写短 / 长期记忆；
  - 线上 streamChat 回归（现有用例全部保持通过）；
  - 可选：开启 Langfuse 时验证 observation 事件。
- 跑：
  - `pnpm test`（v18 基线 37 文件 / 455 条）；
  - `pnpm build`；
  - `pnpm lint`（仅剩 5 条既有 `document.service.ts` 告警）。
- 记录文件数 / 用例数 / 结果到任务卡 §11.1 与 PROGRESS。
- 实测结果：`pnpm test` 39 个文件 / 488 条全绿（v18 基线 37 文件 / 455 条，+2 文件 / +33 条）；`pnpm build` 通过；`pnpm lint` 仅剩既有 5 条 `document.service.ts` `no-misused-spread` 告警。

---

## 11. T10 端到端验收 + 清理

### 11.1 环境

- 真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；
- 应用实例从 `dist/main.js` 启动，临时目录为 CWD，显式注入非密钥环境变量
  （**不读取线上 `.env`**）：
  - `app3100`：完整配置，启用 Langfuse：
    `LANGFUSE_PUBLIC_KEY=pk-lf-e2e`、`LANGFUSE_SECRET_KEY=sk-lf-e2e`、
    `LANGFUSE_BASE_URL=http://127.0.0.1:4014`；
  - `app3101`：不配置 Langfuse Key（验证禁用时 no-op / 不产生 ingestion），
    其余同 3100；
- stub：
  - 4011 LLM（非流式 / 流式 / classify / grade / rewrite / judge / 评测 agent）；
  - 4012 Mem0（可选，或 MEM0 不配）；
  - 4013 Bocha（联网测试）；
  - **4014 Langfuse Ingestion stub**：接收
    `POST /api/public/ingestion`，记录 `authorization` 与解析后的 batch 事件，
    返回 `{ successes: [], errors: [] }`；
- 评测数据：通过真实文档发布链路创建并发布 3 篇文档（标题含
  `差旅` / `信息安全` / `生产环境变更` 与 `发布`，正文含 `张敏` `加签` /
  `张伟` / `李明`，且不出现 `王芳`），等待 ES 分块索引完成；
- 运行方式：临时目录 `D:/AI-agent/kh-v19-e2e-tmp` 下 `node runner.js`，
  真实 stdout 生成 3 页终端截图，push 到进度画布 v19 区块下方。

### 11.2 断言矩阵（至少覆盖）

1. 基线快照（PG / Mongo / ES / Neo4j / Redis / 端口）与启动健康检查：
   - app3100 日志出现 `Langfuse tracing 已启动 baseUrl=http://127.0.0.1:4014`；
   - app3101 日志不出现该行；
2. 登录与测试文档：
   - admin / user 登录成功；
   - 创建 / 发布 3 篇金标测试文档，等待 ES 可检索；
3. 线上追踪（app3100）：
   - `POST /ai/chat`：成功后 stub 4014 收到 batch：
     - Basic Auth 为 `Basic base64(pk-lf-e2e:sk-lf-e2e)`；
     - `trace-create`（name `ai-chat`）与 `trace-update` 带 userId / sessionId /
       tags `['ai-chat','agentic-rag']`；
     - `span-create` 含 `ai-chat`、`intent-classify`、`retrieve-and-grade`、
       `retrieve-grade`；`span-update` 带 input/output/endTime；
   - `POST /ai/chat/stream`：stub 4014 收到 `chat-stream` trace，带 sessionId
     与 intent-classify / retrieve 相关 span；
4. 追踪禁用（app3101）：
   - 用唯一问题调用 `/ai/chat`，等待 >1s；
   - stub 4014 的 batch 中没有该问题对应 trace / span；
5. 离线评测（`pnpm eval:rag` / `node dist/ai/eval/run-experiment.js`）：
   - 先以 `EVAL_FILTER=chitchat-hello` 运行（可无 Langfuse 或配置 Langfuse），
     断言终端的 `intent_match=1`、`tool_policy=1`、跳过项不显示 / 打印正确；
   - 再以 `EVAL_FILTER=kb-hit`（配置 Langfuse，stub 4011 路由到金标文档）
     运行：
     - 终端出现 3 条评测结果与指标汇总（Hit@5 / Precision@5 / completeness /
       groundedness 等）；
     - stub 4014 收到 3 条 trace（sessionId 为金标 id）与 score-create 事件；
     - 验证评测过程没有新增会话 / 消息（PG 会话数不增加、短期记忆 key 不新增、
       长期 rememberTurn 未调用）；
   - 验证 `EVAL_FILTER=kb-hit` 过滤后只处理 3 条；`EVAL_FILTER` 不存在项正常退出；
6. 降级 / 回归：
   - 无 Langfuse Key 的 `pnpm eval:rag` 打印 warn 并正常输出分数；
   - 无 LLM Key 下 `runForEval` baseline（可单测覆盖，E2E 可选）；
   - v18 的 `/ai/chat` / `/ai/chat/stream` 主链路（引用、会话落库、短 / 长期记忆、
     图谱 / 联网事件、删除会话清理）不回归；
7. 清理：
   - 删除测试文档 / 会话 / 消息；ES `kh_chunk` / `kh_document` 0；
     Neo4j 0 节点；PG 恢复基线；Mongo 活跃 1；Redis 测试前缀为空 / DBSIZE 0；
   - 应用 + stub 进程结束、端口释放、临时目录删除；
   - 真实 E2E stdout 渲染 3 张终端 PNG，push 到画布 v19 区块下方并重拉验证。

---

## 12. T11 文档 / PROGRESS / 画布 / 收尾

- `PROGRESS.md`：
  - 阶段 E 路线图 v19 勾选（`- [x] v19 金标评测 + Langfuse（commit ... · tag learn-v19；任务卡：[docs/v19-eval-langfuse.md](docs/v19-eval-langfuse.md)）`）；
  - 新增 `**v19 已完成**` 小节（放在 v18 小节之前），写清目标、T1–T10、
    实测断言数、单测 / build / lint、画布元素与截图、已知限制；
- 更新画布「从0开发知识库」：
  - 在最新内容下方新增 v19 区块（与 v18 同 x，约 120 间距）；
  - 阶段 E 版本行补 `v19 · 金标评测 + Langfuse ✅`；
  - 按画布规范：先 pull → 编辑（保留已有 ID，新元素
    `<descriptive>_<6位随机>`，不手写 `index`）→ `--measure` 0 溢出 →
    预览检查 → push → 重拉验证；保存元素列表到 `.canvasagents/v19-elements.json`；
  - E2E 截图区块（真实日志 3 张终端截图）同样在文字后
    `canvas-agents render`，重拉验证并保存 `.canvasagents/v19-e2e-elements.json`；
  - 全程画布文本用真实换行，不用 `|`；
- 等用户说「v19 完成了」后再：
  - feature commit `feat(v19): 金标评测 + Langfuse`（含
    `Co-Authored-By: Claude Code <anthropic@anthropic.com>`）；
  - annotated tag `learn-v19`；
  - docs commit `docs: mark v19 complete (<hash>, tag learn-v19)`，
    把 PROGRESS / 任务卡 / 画布里的 `commit 待提交` 占位替换成实际 hash / tag，
    再 push / 重拉画布；
  - 不 push 远端。

---

## 13. 验收清单

- [x] `langfuse.ts` 原生 fetch 采集：未配置 no-op，配置后按 trace/span/score
      上报，Basic Auth 正确，失败只 warn；`main.ts` 启动 / 关闭接入；
- [x] `eval.types.ts` / `golden-dataset.ts` 与参考 9 条金标一致；
- [x] `evaluators.ts` 6 个确定性 + 3 个 judge 指标，跳过项为 null 且上报丢弃，
      judge 失败安全降级；
- [x] `retrieveUntilRelevant` 返回 `rawHits` / `retrieveCount`；检索 / 意图 /
      改写 / 切题评估节点有 observation；
- [x] `AiChatService` 支持 `persist` / `includeEval`，默认 HTTP 响应不变，
      快照字段完整；
- [x] `AiStreamService.runForEval` 复用 Agent 循环、不落库不写记忆、
      返回完整快照；streamChat 行为不回归且接入追踪；
- [x] `pnpm eval:rag` 可运行，支持 `EVAL_FILTER / EVAL_CONCURRENCY /
      EVAL_JUDGE_MODEL / EVAL_USER_ID`，配置 Langfuse 上报、未配置只打终端；
- [x] 单测全绿，`pnpm build` 通过，`pnpm lint` 仅剩既有 5 条告警；
- [x] E2E 断言全过并清理恢复基线，真实 stdout 截图 push 到画布，临时目录删除、
      端口释放；
- [x] PROGRESS / 任务卡 §14 / 画布 v19 区块与 E2E 截图同步完成；
- [x] 未引入新依赖、未改数据库、未读取线上 `.env`、未 push 远端。

---

## 14. E2E 实测结果

- 时间：2026-12-23；真实基础设施 PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；
  应用从 `dist/main.js` 启动，临时目录 `D:/AI-agent/kh-v19-e2e-tmp` 为 CWD，
  显式注入非密钥 env，**未读取线上 `.env`**；stub 4011 LLM / 4012 Mem0 /
  4013 Bocha / 4014 Langfuse ingestion；`app3100` 配 Langfuse
  (`pk-lf-e2e` / `sk-lf-e2e` / `baseUrl=http://127.0.0.1:4014`)，`app3101`
  不配 Langfuse；评测入口 `node dist/ai/eval/run-experiment.js`。
- **结果：54 项断言全通过 / 0 失败，`RESULT: PASS (54/54)`**。
  分组：基线 6 / 启动 3 / 文档 2 / 在线追踪 18 / 禁用 3 / 会话回归 4 /
  离线 eval#1 3 / eval#2 7 / eval#3 2 / 清理 6。
- 启动与在线追踪：
  - `app3100` 日志出现 `Langfuse tracing 已启动 baseUrl=http://127.0.0.1:4014`，
    `app3101` 无该行；
  - `POST /ai/chat` 返回张敏回答、sources 非空、sessionId 一致且无 `eval`；
    PG 会话历史 2 条，Redis 短记忆 key `kh:chat:<adminId>:<sessionId>:messages`
    写入；4014 收到 ingestion 且 Basic Auth 正确；`ai-chat` trace-create、
    trace-update（userId / sessionId / tags）、span-create
    `ai-chat / intent-classify / retrieve-and-grade / retrieve-grade`、
    span 父子关系与 span-update（input / output / endTime / 命中数）均符合；
  - SSE VPN 问答事件序列完整，`intent=kb`，调用 `retrieve_knowledge` +
    `retrieve_graph`，下发 `data-graph`，回答含张伟，两条工具输出成功；
    `chat-stream` trace 带 userId / tags / sessionId 与子 span；
  - v18 联网回归：`web_search` 命中 Bocha 1 条并流式回答 7.1；
    3 次在线对话触发记忆分类器 >=3、Mem0 search >=6；
  - `app3101` `/ai/chat` 2xx 返回回答并生成会话，4014 无新请求 / 无该问题事件；
  - 清理前会话 4 / 消息 8；DELETE 4 会话均返回「已删除」；清理后 PG 0 / 0、
    Redis DBSIZE 0，Mem0 clearSession DELETE >=1。
- 离线评测：
  - eval#1 `EVAL_FILTER=chitchat-hello`（无 Langfuse）：exit 0，打印
    `未配置 LANGFUSE_*，只在终端打印分数`，`[chitchat-hello] intent=chitchat`，
    `intent_match=1.00` / `tool_policy=1.00`，汇总 n=1，跳过指标不显示；
    无副作用（PG 0/0、Redis 0、Mem0 仅 search、无记忆分类器）；
  - eval#2 `EVAL_FILTER=kb-hit` + Langfuse + `EVAL_CONCURRENCY=2`：exit 0，
    仅 3 条金标；每条 6 项分数，汇总 n=3：`intent_match / tool_policy /
    hit_at_5 / completeness / groundedness` avg=1.00，`precision_at_5` avg=0.33
    （相关 1/3），无 refusal_quality；答案含张敏 / 张伟 / 李明且无王芳；
    4014 收到 3 条 `agentic-rag` trace（sessionId 为金标 id、userId=eval-admin、
    tags `eval/agentic-rag/kb-hit`、metadata itemId/suite/model），每条含
    input/output trace-update 与 `agentic-eval / intent-classify /
    retrieve-and-grade / retrieve-grade` span，共 18 个 score-create；
    无副作用；
  - eval#3 `EVAL_FILTER=does-not-exist`：exit 0，输出
    `（没有匹配的金标题目）`，无题目行，无副作用。
- 清理与基线：DELETE 3 篇文档 2xx；ES `kh_chunk` 0 / `kh_document` 0，
  Neo4j 0，PG 基线恢复为活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 /
  全部文档 159 / 会话 0 / 消息 0 / `kh_user_role` 4 / 权限 17 /
  角色绑定 11 / 角色 3 / 审核 0，Mongo 总数 163 / 活跃 1，Redis DBSIZE 0；
  停止 app / stub 后 3100 / 3101 / 4011–4014 端口全部释放；临时目录已删。
- 构建与单测：`pnpm test` 39 文件 / 488 条全通过；`pnpm build` 通过；
  `pnpm lint` 仅剩既有 5 条 `document.service.ts` 告警。
- 画布同步（「从0开发知识库」version 233 / count 499）：
  - 阶段 E 版本行更新为 `v19 · 金标评测 + Langfuse ✅`；
  - v19 业务区块 28 元素（标题 / 流程 5 框 + 箭头 / 规则 / cred / T1–T9 /
    E2E 断言 / footer），`.canvasagents/v19-elements.json`；
  - E2E 实测截图区块 6 文字 + 3 图片（真实 E2E stdout 渲染，日志分 3 页），
    `wgt_pr8v0waf`（x80 y18257 680×683）、`wgt_yzyhcm62`
    （x800 y18257 680×750）、`wgt_973m2yqq`（x1520 y18257 680×295），
    `.canvasagents/v19-e2e-elements.json`；`--measure` 0 文本溢出。

---

## 15. 已知限制与 v20 交接

- 学习版追踪是原生 fetch 适配的最小实现：
  - 只上报 `trace / span / score`，不做 OTel 自动埋点、不抓 token 级 generation、
    不上报 usage / cost；
  - Langfuse 上报失败只 warn 并丢弃该批，不做本地持久化重试；
  - `beforeExit` 中异步 flush 在进程被强杀时可能来不及完成（正常退出 /
    E2E 500ms 定时 flush + 显式 `shutdownLangfuseTracing` 可覆盖）；
- LLM judge 使用 JSON mode 而非 provider 原生 structured output，模型偶尔返回
  不符合 schema 时该指标跳过（null），不影响其他指标；
- 金标集 9 条是本地开发回归集，不是大规模统计评测；标题金标依赖 E2E 文档标题
  含指定子串；
- `runForEval` 使用独立 Nest application context 直连真实基础设施，评测前需确保
  文档已发布并进入 ES；评测会读取长期记忆（只读），但不写会话 / 记忆；
- `pnpm eval:rag` 会先 `nest build`，不要在从 `dist` 运行应用的同一时刻并行执行；
  可改用 `node dist/ai/eval/run-experiment.js`；
- 交接 v20：MinerU 文档解析（复杂 PDF/Office 解析能力）。
