# v18 · 图谱与检索调优（图谱参与对话）

> 目标：v17 的 Agentic RAG 已经能按意图决定「查知识库 / 联网 / 两者」，
> 但知识图谱仍然只在图谱页展示，**不参与对话**：
>
> 1. 问「发票如何报销」「出差超五千谁加签」时，图谱里已经抽好的
>    实体（发票、报销、差旅）和关系（差旅 → 总监 加签）完全没用上；
> 2. 知识库文档没发全 / 召回为空时，v17 直接回「知识库里没有相关内容。」，
>    即使图谱里已有相关实体与来源文档；
> 3. 流式对话没有图谱工具，前端也拿不到图谱命中卡片；
> 4. 知识库检索与图谱检索是串行等待，图谱多一次查询会拖慢首轮。
>
> 本版把图谱接进对话，并做对应的检索调优：
>
> - **意图阶段产出图谱短实体名**：`classify` 的输出新增
>   `graph_queries: string[]`（2～4 字实体短名，如 `发票 / 报销 / 差旅`），
>   路由结果 `ChatRoutePlan` 新增 `graphQueries` 与 `allowGraph`；
>   `allowGraph = allowRetrieve`（只有 `kb / kb_then_web` 查图谱）；
> - **图谱检索 `GraphBuildService.retrieveForChat`**：按短实体名做
>   相等 / 前缀 / 后缀匹配（不用 `CONTAINS`，避免「发票」命中整篇制度
>   标题），再查这些实体之间的关系与来源文档，并按当前用户文档 ACL 过滤；
>   匹配不到实体返回空结果，不抛错、不中断问答；
> - **非流式并行检索**：`AiChatService.chat` 在 classify 之后**同时**启动
>   知识库 `retrieveUntilRelevant` 与图谱 `retrieveForChat`（`Promise.all`），
>   图谱结果只作为 system 提示里的「本轮知识图谱」，**不能当制度原文**，
>   回答引用 `[n]` 仍只来自知识库命中；
> - **固定话术让位给图谱**：只有 `intent === 'kb' && kbInsufficient`
>   **且图谱也没有实体 / 关系**时才回「知识库里没有相关内容。」；
> - **流式 `retrieve_graph` 工具**：`kb / kb_then_web` 额外挂
>   `retrieve_graph`，与 `retrieve_knowledge` 在同一次模型回复里并行调用；
>   工具执行后下发 `data-graph`，并把图谱上下文交给模型；
> - **流式循环放宽到 8 次模型调用**（v17 是 6 次），上游请求带
>   `parallel_tool_calls: true`；`data-intent` 增加 `graphQueries` /
>   `allowGraph`，长期记忆搜索与 classify 并行，human 消息不再拼建议检索词
>   （建议词改由 system 提示给出）。
>
> 参考提交是后端 `8f78a3b v18`。学习版沿用 v11 / v14 / v16 / v17 的做法，
> **继续用原生 `fetch` + 手写工具循环，不引入 LangChain / AI SDK / 新依赖**，
> 行为契约与参考实现对齐。学习版 `docker-compose.yml` 已固定
> `neo4j:5.26-community`，不跟随参考提交把镜像改成 `neo4j:2026.04.0`；
> 为避免 5.26 兼容问题，关系展示的兜底用 `CASE WHEN` 代替参考里的
> `nullif(...)`（语义相同）。

## 0. 先理解：v17 之后还缺什么

### 0.1 四个缺口

```text
1. 图谱只在图谱页：
   - v5 已经把实体、关系、来源文档写进 Neo4j，v12 做了全景图接口；
   - 但 /ai/chat 与 /ai/chat/stream 完全不查图谱，图谱成了「只读展示」。

2. 知识库空召回就结束：
   - 文档还没发全 / 分块没命中时，v17 直接返回固定话术；
   - 即使图谱里有「发票 - 报销 - 差旅」的关系，也无法提示模型。

3. 图谱检索词不能拿整句去对：
   - 「发票如何报销」整句对不上节点名「发票」；
   - 需要 classify 额外产出短实体名 graph_queries，并在 Cypher 里对
     name / 去书名号 name / aliases 做「相等 / 前缀 / 后缀」匹配。

4. 串行等待 + 流式缺图谱：
   - 知识库检索与图谱检索互不依赖，串行会多等一次 Neo4j；
   - 流式没有 retrieve_graph 工具，也没有 data-graph 事件。
```

### 0.2 本版方案总览

```text
POST /ai/chat 或 POST /ai/chat/stream（已登录 + search 权限）
  ▼
ChatQueryRewriteService.classify(question, history)
  ├─ LLM 输出 { intent, standalone_query, graph_queries? }
  ├─ 失败 / 无 Key / 非法 JSON → 回退 kb + 原问题（graphQueries=[]）
  └─ toPlan：
       kb = intent ∈ {kb, kb_then_web}
       graphQueries = kb ? 清洗后的 graph_queries : []
       allowRetrieve = allowGraph = kb
       allowWeb = intent ∈ {web, kb_then_web}
  ▼
非流式 /ai/chat：
  access = accessFromUser(user)
  kbP = allowRetrieve
    ? retrieveUntilRelevant(question, plan.query, topK, user)
    : undefined
  graphP = allowGraph && user && access && graphQueries.length
    ? graph.retrieveForChat(graphQueries, 8, access)
    : undefined
  [retrieved, graphHit] = await Promise.all([kbP, graphP])
  ▼
  hits = retrieved.hits；kbInsufficient = !retrieved.eval.ok
  hasGraph = graphHit.entities.length || graphHit.relations.length
  web = allowWeb && (!allowRetrieve || kbInsufficient) ? webSearch : undefined
  ▼
  固定话术条件：intent === 'kb' && kbInsufficient && !hasGraph
  ▼
  messages：
    system（按意图 / 是否有 hits / 是否有 web）
    [记忆块]
    [【本轮知识图谱】…（formatGraphSystemText(graphHit)）]
    ...history
    user（知识库资料 + 联网结果 + 用户问题）
  ▼
  LLM → 引用过滤（只取知识库 hits）→ 落库 + 短记忆 + rememberTurn

流式 /ai/chat/stream：
  start / data-session / data-status(intent)
  memHitsP = longMemory.search(userId, sessionId, question)   ← 先发起，不 await
  plan = classify(question, history)
  data-intent { intent, label, query, graphQueries, allowRetrieve, allowGraph, allowWeb }
  memHits = await memHitsP
  tools：
    allowRetrieve → retrieve_knowledge + rewrite_query
    allowGraph    → retrieve_graph
    allowWeb      → web_search
  system = systemForPlan(plan)
  messages：system + [记忆块] + ...history + user(question)
  ▼
  原生工具循环（最多 8 次模型调用，上游带 parallel_tool_calls: true）：
    模型可一次返回多个 tool_calls（例如 retrieve_knowledge + retrieve_graph）
    retrieve_knowledge / rewrite_query / web_search：沿用 v17
    retrieve_graph(input.query)
      ├─ keywords = [...plan.graphQueries, ...(input.query.trim() ? [input.query.trim()] : [])]
      ├─ hit = graph.retrieveForChat(keywords, 8, accessFromUser(user))
      ├─ writeEvent data-graph { data: hit }
      └─ 返回 { query, entities, relations, documents,
               context: formatGraphContext(hit),
               insufficient: !entities.length && !relations.length }
  ▼
  收尾同 v17：严格 [n] 过滤 persistSources，appendTurn + 短记忆 + rememberTurn
```

### 0.3 关键契约与边界

1. **路由计划 `ChatRoutePlan` 新增字段**：
   - `graphQueries: string[]`：非 `kb / kb_then_web` 恒为 `[]`；
     `kb / kb_then_web` 取 `graph_queries`（缺省 `[]`），每项 `trim()`、
     过滤空串；
   - `allowGraph: boolean`：恒等于 `allowRetrieve`（`kb` 或 `kb_then_web`
     为 true，其余 false）；
   - `routeSchema.graph_queries` 为 `z.array(z.string()).optional()`；
     字段缺失按 `[]`；字段类型错误 / 非数组 → 整体解析失败走回退；
   - `classify` 成功日志：
     `意图：<intent> query=<query 前 80 字> graph=<graphQueries 用 / 连接，空则 ->`；
   - 回退（无 Key / 失败）仍为 `kb` + 原问题，`graphQueries: []`，
     `allowRetrieve: true, allowGraph: true, allowWeb: false`。

2. **图谱检索词拆分（`splitGraphKeywords`）**：
   - 入参可以是 `string` 或 `string[]`；每一项按 `/[\s/]+/` 拆成短词；
   - 每个词 `trim()`，空词丢弃；按 `toLowerCase()` 去重（保留首次出现大小写）；
   - 例：`['发票 / 报销', '差旅  报销']` → `['发票', '报销', '差旅']`。

3. **图谱命中结构 `GraphChatHit`**：
   ```ts
   type GraphChatHit = {
     query: string; // 拆分后的短词用 ' / ' 连接
     entities: Array<{ name: string; type: string | null; description: string | null }>;
     relations: Array<{ source: string; relation: string; target: string }>;
     documents: Array<{ documentId: string; title: string }>;
   };
   ```
   - 空结果：`{ query: kws.join(' / '), entities: [], relations: [], documents: [] }`；
   - Neo4j 不可用 / 无关键词 / 查询异常都返回空结果，不抛出；
     日志分别为 `跳过图谱对话检索（Neo4j 不可用）`、
     `图谱对话检索无实体：kws=...`、`图谱对话检索失败：<message>`；
   - 成功日志：`图谱对话检索：kws=<用 / 连接> entities=<n> rels=<m>`。

4. **`retrieveForChat(keyword, limit = 8, scope?)` 查询契约**：
   - 最多取 `min(max(limit, 1), 20)` 个实体；
   - 实体匹配：`e:KnowledgeEntity`，名字去 `《》` 后与 aliases 与关键词做
     相等 / 前缀 / 后缀（大小写不敏感），**不用 `CONTAINS`**；
   - ACL：非 unrestricted 时，实体必须出现在当前用户可见文档的分块里
     （`(KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)`，
     可见性条件用 `neo4jDocumentAccessWhere('d')`）；
   - 排序：全名相等（0）→ 前后缀（1）→ 别名（2），同档取 `size(e.name)` 短；
   - 关系：只查 `a.name IN $names AND b.name IN $names` 的 `RELATED_TO`，
     关系类型为空或 `'RELATED_TO'` 时展示「关联」，按
     `source\trelation\ttarget` 去重；
   - 来源文档：这些实体被哪些可见文档提及，`DISTINCT d.id / d.title`，
     `LIMIT 8`，标题为 null 时兜底 `''`；
   - 三条查询按顺序复用同一个 session，`finally` 里 `session.close()`。

5. **图谱上下文格式化**：
   - `formatGraphContext(hit)`：
     - 实体与关系都为空 → `''`；
     - 有关系 → 先 `关系：`，每条 `- <source> → <target>（<relation>）`；
       没有关系但有实体 → `实体：<name、name>`；
     - 有文档标题（过滤空标题）→ 末行 `来源文档：<title；title>`；
     - 行间 `\n`；
   - `formatGraphSystemText(hit)`：
     ```
     【本轮知识图谱】
     <formatGraphContext(hit)>

     以上只说明实体之间的关系，不能当制度原文；制度/流程以知识库检索资料为准。
     ```
     context 为空时返回 `''`（不插入空 system 消息）；
   - `mergeGraphHits(base, extra)`：按实体名 / 关系三元组 / documentId 去重合并，
     `query` 按 `/` 拆开去重后重新 ` / ` 连接（供后续调优复用与单测）。

6. **非流式 `/ai/chat`**：
   - classify 之后，知识库与图谱**同时发起**（`Promise.all`）；图谱调用条件：
     `plan.allowGraph && user && access && plan.graphQueries.length > 0`；
     无 user（匿名直调）不查图谱、不查长期记忆；
   - 图谱命中不进入 `sources`，不参与 `[n]` 编号；
   - `hasGraph = Boolean(graphHit?.entities.length || graphHit?.relations.length)`
     只用于判断是否还有图谱线索；
   - 固定话术条件变成
     `plan.intent === 'kb' && kbInsufficient && !hasGraph`；有图谱时
     继续走 LLM（即使知识库没命中），无 LLM Key 则照常 503 且不落库；
   - LLM messages 顺序：主 system → 记忆块（若有）→ 图谱 system（若有）
     → history → 当前 user；主 system prompt 不变（不把图谱写进
     `buildSystemPrompt`）；
   - 联网条件与 v17 相同：`allowWeb && (!allowRetrieve || kbInsufficient)`，
     不受 `hasGraph` 影响；`kb_then_web` 校验不因图谱改变。

7. **流式 `/ai/chat/stream` 工具与事件**：
   - 工具挂载：
     - `allowRetrieve` → `retrieve_knowledge` + `rewrite_query`；
     - `allowGraph` → `retrieve_graph`（挂在知识库工具之后、web 之前）；
     - `allowWeb` → `web_search`；
     - 没有任何工具时仍省略 `tools` / `tool_choice` / `parallel_tool_calls`；
   - `retrieve_knowledge` 描述追加「首次必须与 retrieve_graph 在同一次并行调用。」；
   - `retrieve_graph`：
     - description：
       「检索知识图谱实体与关系（仅当前用户可见文档抽取出的图）。入参必须是
       短实体名，多个用空格或 / 分隔，例如「发票 / 报销」，不要整句。首次
       检索知识库时必须与 retrieve_knowledge 在同一次并行调用。图谱只说明
       实体关系，不能当制度原文。仅当还要查其他实体名时再单独再调。」
     - parameters：`{ query: string }`，`required: ['query']`；
     - 执行：合并 `plan.graphQueries` 与 `input.query`（trim 后非空才加入），
       调 `retrieveForChat(keywords, 8, accessFromUser(user))`；
       先发 `data-graph { data: hit }`，再返回
       `{ query, entities, relations, documents, context, insufficient }`；
       `insufficient = !entities.length && !relations.length`；
     - 图谱为空时工具输出 `context: ''`、`insufficient: true`，
       不报错、不中断循环；
   - 事件新增：`data-graph`（每次 `retrieve_graph` 执行后一条，data 为
     `GraphChatHit`）；`data-intent` 字段扩展为
     `{ intent, label, query, graphQueries, allowRetrieve, allowGraph, allowWeb }`；
   - `MAX_MODEL_CALLS` 从 6 改为 **8**；有工具时请求体带
     `parallel_tool_calls: true`，模型可一次返回多个 tool_calls；
     本轮工具调用按模型返回顺序依次执行（事件也是先完成前一个工具的
     `tool-*` / `data-*` 再执行下一个，但两者来自**同一次**模型回复）；
   - `retrieve_knowledge` 与 `retrieve_graph` 次数上限互不影响：
     知识库仍最多 2 次，图谱单独计次（模型可因改写后实体词变化再调）；
   - 长期记忆 `longMemory.search` 在 classify 之前就发起（`memHitsP`），
     `data-intent` 发完后再 `await`，与意图识别并行；
   - human 消息只保留用户原问题 `question`（不再拼
     `建议检索词（可按问题改写后再检索）：...`）；知识库 / 图谱建议检索词
     改由 `systemForPlan(plan)` 给出：
     - `allowRetrieve && allowGraph` 时写明「知识库建议检索词」「图谱建议
       检索词」（`graphQueries.join(' / ')`，空则「从问题抽出的短实体名」），
       要求第一步在**同一次回复**并行调用两个工具、两个都要调、不要先查库
       再决定、不要等一个返回再调另一个；图谱看实体关系不当制度原文；
       图谱词变了才再调 `retrieve_graph`；图谱为空不要编造关系；
     - 仅 `allowRetrieve`（手工构造的异常 plan）沿用 v17 文案；
     - 不查库时 `不要调用 retrieve_knowledge 或 rewrite_query。`；
     - `!allowGraph` 追加 `不要调用 retrieve_graph。`；
     - 其余意图提示（chitchat / profile / kb / web / kb_then_web）与 v17 一致；
   - 收尾、引用过滤、落库、错误处理均与 v17 一致。

8. **不改数据库、不新增依赖、不改 DTO / Controller 路由**：
   - 不改表结构、Redis、ES mapping、Neo4j 图模型；
   - `package.json` 不改（`neo4j-driver` / `zod` 已存在）；
   - `/ai/chat` 响应形状不变；`/ai/chat/stream` 请求形状不变，
     新增 `data-graph` 事件、`data-intent` 加字段；
   - `AiModule` 已 import `PipelineModule`（`GraphBuildService` 已导出），
     只需给 `AiChatService` / `AiStreamService` 构造多注入
     `GraphBuildService`；
   - 不新增 `.env.example` 配置项。

---

## 1. 交付范围与目录

```text
src/
├── ai/
│   ├── chat-query-rewrite.service.ts   # 修改：graph_queries / graphQueries / allowGraph
│   ├── ai-chat.service.ts              # 修改：并行知识库 + 图谱；图谱 system；固定话术条件
│   └── ai-stream.service.ts            # 修改：retrieve_graph 工具 + data-graph + 8 次调用
│                                       #   + parallel_tool_calls + 并行记忆搜索 + 新 systemForPlan
└── pipeline/
    └── graph-build.service.ts          # 修改：GraphChatHit / formatGraphContext /
                                        #   formatGraphSystemText / mergeGraphHits /
                                        #   splitGraphKeywords / retrieveForChat

单测（扩展）：
├── src/ai/chat-query-rewrite.service.spec.ts
├── src/ai/ai-chat.service.spec.ts
├── src/ai/ai-stream.service.spec.ts
└── src/pipeline/graph-build.service.spec.ts

文档（新增 / 更新）：
├── docs/v18-graph-retrieval.md         # 本任务卡
└── PROGRESS.md

不改：init-scripts、DTO、Controller、ai.module.ts（PipelineModule 已导出
GraphBuildService）、package.json、.env.example、docker-compose.yml
（保持已固定的 neo4j:5.26-community）、v13–v17 既有记忆 / 会话 / 引用语义。
```

---

## 2. T1 `ChatQueryRewriteService`：图谱短实体名与 `allowGraph`

### 2.1 动手顺序

1. 在 `ChatRoutePlan` 里加 `graphQueries: string[]` 与 `allowGraph: boolean`；
2. 在 `routeSchema` 加可选 `graph_queries`；
3. 更新 `ROUTE_PROMPT`：说明 `graph_queries` 只在 `kb / kb_then_web` 填、
   2～4 字实体短名、必须拆词、禁词清单，并把期望 JSON 改成带
   `graph_queries`；
4. `classify` 把 `parsed.graph_queries` 传给 `toPlan`，日志加 `graph=...`；
5. `toPlan` 统一清洗：非 kb 恒 `[]`；kb 时 `trim()` + 过滤空串。

### 2.2 代码骨架

```ts
export type ChatRoutePlan = {
  intent: ChatIntent;
  label: string;
  /** 消解指代后的独立短查询，给知识库 / 联网用（可以是一句） */
  query: string;
  /** 图谱用的短实体名，如 发票 / 报销 / 差旅；整句不能拿去对图 */
  graphQueries: string[];
  /** kb / kb_then_web 才挂 retrieve_knowledge */
  allowRetrieve: boolean;
  /** 与 allowRetrieve 相同：要查知识库的轮次才查图谱 */
  allowGraph: boolean;
  /** web / kb_then_web 才挂 web_search */
  allowWeb: boolean;
};

const routeSchema = z.object({
  intent: z.enum(CHAT_INTENTS),
  standalone_query: z.string(),
  graph_queries: z.array(z.string()).optional(),
});

// classify 成功分支
const query = parsed.standalone_query.trim() || question;
const plan = this.toPlan(parsed.intent, query, parsed.graph_queries);
this.logger.log(
  `意图：${plan.intent} query=${plan.query.slice(0, 80)} graph=${plan.graphQueries.join('/') || '-'}`,
);
return plan;

// toPlan
private toPlan(
  intent: ChatIntent,
  query: string,
  graphQueries?: string[],
): ChatRoutePlan {
  const kb = intent === 'kb' || intent === 'kb_then_web';
  return {
    intent,
    label: INTENT_LABEL[intent],
    query,
    graphQueries: kb
      ? (graphQueries ?? []).map((q) => q.trim()).filter(Boolean)
      : [],
    allowRetrieve: kb,
    allowGraph: kb,
    allowWeb: intent === 'web' || intent === 'kb_then_web',
  };
}
```

`ROUTE_PROMPT` 在 `standalone_query` 后追加：

```text
## graph_queries
- 只在 kb / kb_then_web 填写，其他意图必须空数组
- 每个词 2～4 个字的实体短名（人 / 岗 / 制度对象），不要整句、不要问号
- 必须拆开：发票如何报销 → 发票、报销；发票报销流程和要求 → 发票、报销
- 可补 1 个同域短名（报销可带差旅）
- 禁止：流程、要求、办法、如何、怎么、什么、是什么
```

### 2.3 容易踩的坑

- 不要把 `graph_queries` 设成必填：模型不返回时应当按 `[]` 处理，只有
  类型错误（如传字符串）才触发 zod 解析失败并整体回退 `kb`；
- 非 kb 意图即使模型硬塞了 `graph_queries`，`toPlan` 也要清空成 `[]`，
  避免 chitchat / web 误挂图谱工具；
- `standalone_query` 为空仍回退原问题（v17 行为不变），不要因为新增字段
  改变回退优先级。

### 2.4 自测点

- 无 Key → `{ intent:'kb', query:原问题, graphQueries:[], allowRetrieve:true,
  allowGraph:true, allowWeb:false }`；
- kb / kb_then_web 且 LLM 返回 `graph_queries:[' 发票 ','报销']` →
  `graphQueries:['发票','报销']`、`allowGraph:true`；
- chitchat / profile / web 即使返回 `graph_queries` → `graphQueries:[]`、
  `allowGraph:false`；
- `graph_queries` 缺失 → `[]`；`graph_queries:'发票'` → 整体回退 kb；
- system prompt 包含 `graph_queries` 说明与拆分示例。

### 2.5 复盘问题

- 为什么图谱检索词要从 classify 里产出，而不是直接复用 `plan.query`？
  提示：`plan.query` 是给全文检索的一句短句，图谱实体名需要拆开的短词，
  且 `CONTAINS` 整句几乎对不上节点名。
- 为什么 `allowGraph` 不单独让模型输出一个开关？提示：图谱与知识库同属
  「公司内部资料」，意图已经决定是否查库，单独开关会增加模型不一致风险。

---

## 3. T2 `GraphBuildService`：`retrieveForChat` 与格式化辅助

### 3.1 动手顺序

1. 在文件顶部（类外）新增 `GraphChatHit` 类型与 4 个纯函数：
   `formatGraphContext`、`formatGraphSystemText`、`mergeGraphHits`、
   `splitGraphKeywords`；
2. 在类里（`searchGraph` 之后、`getOverview` 之前）新增 `retrieveForChat`；
3. 按「拆词 → 实体查询 → 无实体直接返回 → 关系查询 → 来源文档查询」
   顺序写三条 Cypher，全部复用同一个 session；
4. 用 `try / catch / finally` 包住：异常只 `warn` 并返回空结果，`finally`
   里 `session.close()`。

### 3.2 代码骨架

```ts
export type GraphChatHit = {
  query: string;
  entities: Array<{ name: string; type: string | null; description: string | null }>;
  relations: Array<{ source: string; relation: string; target: string }>;
  documents: Array<{ documentId: string; title: string }>;
};

export function formatGraphContext(hit: GraphChatHit): string {
  if (!hit.entities.length && !hit.relations.length) return '';
  const lines: string[] = [];
  if (hit.relations.length) {
    lines.push('关系：');
    for (const rel of hit.relations) {
      lines.push(`- ${rel.source} → ${rel.target}（${rel.relation}）`);
    }
  } else {
    lines.push('实体：' + hit.entities.map((entity) => entity.name).join('、'));
  }
  if (hit.documents.length) {
    const titles = hit.documents.map((doc) => doc.title).filter(Boolean);
    if (titles.length) lines.push(`来源文档：${titles.join('；')}`);
  }
  return lines.join('\n');
}

export function formatGraphSystemText(hit: GraphChatHit): string {
  const body = formatGraphContext(hit);
  if (!body) return '';
  return (
    `【本轮知识图谱】\n${body}\n\n` +
    '以上只说明实体之间的关系，不能当制度原文；制度/流程以知识库检索资料为准。'
  );
}

export function mergeGraphHits(base: GraphChatHit, extra: GraphChatHit): GraphChatHit {
  // 实体按 name、关系按 source+relation+target、文档按 documentId 去重；
  // query 两边按 '/' 拆开 trim 去重后用 ' / ' 连接
  // …（逐项 Set 去重，保持原顺序）
}

function splitGraphKeywords(keyword: string | string[]): string[] {
  const seen = new Set<string>();
  const kws: string[] = [];
  const parts = Array.isArray(keyword) ? keyword : [keyword];
  for (const part of parts) {
    for (const raw of String(part).split(/[\s/]+/)) {
      const kw = raw.trim();
      if (!kw) continue;
      const key = kw.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kws.push(kw);
    }
  }
  return kws;
}
```

`retrieveForChat` 的骨架（注意注释掉的是 Cypher 语法，不是 TS）：

```ts
async retrieveForChat(
  keyword: string | string[],
  limit = 8,
  scope?: DocumentAccessScope,
): Promise<GraphChatHit> {
  const kws = splitGraphKeywords(keyword);
  const empty: GraphChatHit = {
    query: kws.join(' / '),
    entities: [],
    relations: [],
    documents: [],
  };
  if (!this.driver) {
    this.logger.warn('跳过图谱对话检索（Neo4j 不可用）');
    return empty;
  }
  if (!kws.length) return empty;

  const cap = Math.min(Math.max(limit, 1), 20);
  const vis = neo4jAccessParams(scope);
  const session = this.driver.session();
  try {
    // 1) 实体：name / 去书名号 name / aliases 相等、前缀、后缀；ACL 用 EXISTS
    const entResult = await session.run(
      `
      MATCH (e:KnowledgeEntity)
      WHERE any(kw IN $kws WHERE
        toLower(e.name) = toLower(kw)
        OR toLower(replace(replace(e.name, '《', ''), '》', '')) STARTS WITH toLower(kw)
        OR toLower(e.name) ENDS WITH toLower(kw)
        OR any(a IN coalesce(e.aliases, []) WHERE
          toLower(toString(a)) = toLower(kw)
          OR toLower(toString(a)) STARTS WITH toLower(kw)
          OR toLower(toString(a)) ENDS WITH toLower(kw)
        )
      )
      AND (
        $unrestricted OR EXISTS {
          MATCH (d:KnowledgeDocument)-[:HAS_CHUNK]->(:DocumentChunk)-[:MENTIONS]->(e)
          WHERE ${neo4jDocumentAccessWhere('d')}
        }
      )
      RETURN e.name AS name, e.type AS type, e.description AS description
      ORDER BY
        CASE
          WHEN any(kw IN $kws WHERE toLower(e.name) = toLower(kw)) THEN 0
          WHEN any(kw IN $kws WHERE toLower(e.name) STARTS WITH toLower(kw)
            OR toLower(e.name) ENDS WITH toLower(kw)) THEN 1
          ELSE 2
        END,
        size(e.name)
      LIMIT $limit
      `,
      { kws, limit: neo4j.int(cap), ...vis },
    );
    // 2) 没有命中实体：直接返回 empty（不查关系 / 文档）
    // 3) 关系：只取命中实体之间的 RELATED_TO；关系名为空 / RELATED_TO 展示「关联」
    //    RETURN a.name AS source,
    //           CASE WHEN r.relation IS NULL OR r.relation = 'RELATED_TO'
    //                THEN '关联' ELSE r.relation END AS relation,
    //           b.name AS target
    //    参数 { names }
    // 4) 来源文档：DISTINCT d.id / d.title，ACL 同 vis，LIMIT 8，参数 { names, ...vis }
    return { query: kws.join(' / '), entities, relations, documents };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(`图谱对话检索失败：${message}`);
    return empty;
  } finally {
    await session.close();
  }
}
```

### 3.3 容易踩的坑

- 用 `neo4j.int(cap)` 传 `LIMIT`（Neo4j driver 要求整数对象）；
- ACL 参数必须解构 `...vis` 同时带进实体查询与文档查询，否则
  `$unrestricted` / `$accessUserId` / `$accessTeamIds` 未定义会直接抛错；
- 关系查询与文档查询不要 `Promise.all` 共用同一个 session（Neo4j session
  不能并发跑查询），按顺序 `await`；
- 实体的「去书名号」只用于前缀匹配，返回给模型的还是原始 `e.name`；
- 别名可能是数字等非字符串，Cypher 里 `toString(a)` 防类型错误；
- `formatGraphContext` 在「只有实体没有关系」时走 `实体：...` 分支；
  有文档但全空标题时不输出 `来源文档：` 行；
- 关系类型用 `CASE WHEN` 兼容学习版的 Neo4j 5.26（参考提交用
  `nullif`，在 2026.04 镜像可用）。

### 3.4 自测点

- `formatGraphContext`：空命中 → `''`；有关系 + 文档 → 关系列表 + 来源文档；
  只有实体 → `实体：A、B`；文档标题为空串 → 不输出来源行；
- `formatGraphSystemText`：空命中 → `''`；非空带 `【本轮知识图谱】` 头与
  「不能当制度原文」尾注；
- `mergeGraphHits`：实体 / 关系 / 文档去重，query 拆分合并；
- `retrieveForChat`：
  - driver 为 null → 空结果且 query 仍是拆分后的 `发票 / 报销`；
  - 空关键词 → 不调 `session.run`；
  - 拆词去重（空白、`/`、大小写）正确，limit clamp 到 1～20；
  - 实体查询参数含 `scope` 的 `unrestricted / accessUserId / accessTeamIds`；
  - 命中实体后按顺序再跑关系与文档查询；关系去重；
  - 无实体 → 只跑第一条查询，返回空结果；
  - 查询抛错 → 返回空结果且 `session.close()` 被调用。

### 3.5 复盘问题

- 为什么实体匹配不用 `CONTAINS`？提示：短词「发票」会命中「发票报销管理办法」
  这类长标题，排序和 ACL 都可能被长标题挤占；相等 / 前后缀更可控。
- 为什么来源文档要按可见性再过滤一次，实体查询不是已经做过 ACL 了吗？
  提示：同一个实体可能同时出现在可见与不可见文档里，文档查询要独立按
  ACL 过滤，避免泄漏不可见文档标题。

---

## 4. T3 `AiChatService`：非流式并行知识库 + 图谱

### 4.1 动手顺序

1. 构造注入 `GraphBuildService`（`AiModule` 已通过 `PipelineModule` 导出）；
2. `classify` 得到 plan 后，先构造 `access` 与两个 Promise：`kbP`、`graphP`；
3. `await Promise.all([kbP, graphP])` 拿 `retrieved` 与 `graphHit`；
4. 复用 v17 的 `hits / kbInsufficient / searchQuery` 赋值与联网条件；
5. 计算 `hasGraph`，把固定话术条件加上 `&& !hasGraph`；
6. 在 LLM messages 里按顺序插入图谱 system（记忆块之后、历史之前）。

### 4.2 代码骨架

```ts
import { accessFromUser } from '../document/document-access.js';
import {
  formatGraphSystemText,
  GraphBuildService,
} from '../pipeline/graph-build.service.js';

// constructor 末尾多注入一个
private readonly graph: GraphBuildService,

// chat() 中：classify 与 memHitsP 之后
const access = user ? accessFromUser(user) : undefined;
const kbP = plan.allowRetrieve
  ? retrieveUntilRelevant({
      question: trimmed,
      query: plan.query,
      topK,
      user,
      retrieval: this.retrieval,
      rewrite: this.queryRewrite,
    })
  : Promise.resolve(undefined);
const graphP =
  plan.allowGraph && user && access && plan.graphQueries.length
    ? this.graph.retrieveForChat(plan.graphQueries, 8, access)
    : Promise.resolve(undefined);
const [retrieved, graphHit] = await Promise.all([kbP, graphP]);

let hits: ChunkHit[] = [];
let kbInsufficient = false;
let searchQuery = plan.query || trimmed;
if (retrieved) {
  hits = retrieved.hits;
  kbInsufficient = !retrieved.eval.ok;
  searchQuery = retrieved.usedQuery || searchQuery;
}
const hasGraph = Boolean(
  graphHit?.entities.length || graphHit?.relations.length,
);
// web 条件不变：
const web =
  plan.allowWeb && (!plan.allowRetrieve || kbInsufficient)
    ? await this.webSearch.search(searchQuery)
    : undefined;
const memHits = await memHitsP;

if (plan.intent === 'kb' && kbInsufficient && !hasGraph) {
  // 固定话术分支：仍落库 + 短记忆 + rememberTurn
}

// 组装 messages
const memoryMsg = this.longMemory.buildSystemMessage(memHits);
const graphMsg = graphHit ? formatGraphSystemText(graphHit) : '';
const messages = [
  { role: 'system', content: this.buildSystemPrompt(plan.intent, hits.length > 0, web) },
  ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
  ...(graphMsg ? [{ role: 'system' as const, content: graphMsg }] : []),
  ...history.map(/* 同 v17 */),
  { role: 'user', content: userTurn },
];
```

### 4.3 容易踩的坑

- 图谱结果**不要**拼进 `hits` 或 `userTurn` 的「知识库资料」：
  `toCitedSources(answer, hits)` 的 `[n]` 编号必须仍只对应知识库资料；
  图谱放独立 system；
- `hasGraph` 只看实体 / 关系，不看 `documents`；图谱命中结构里
  `documents` 只出现在有实体之后；
- 无 user 时不查图谱（也没有 `access`），不要因为 `plan.graphQueries`
  非空就绕过 ACL；
- `kbInsufficient` 不因图谱命中变 false：联网条件、日志语义保持 v17；
- 图谱 hit 存在但 `formatGraphSystemText` 为空（理论上不会：entities 或
  relations 至少一个非空才会让 hasGraph 为 true）时不要插入空 system；
- 固定话术条件加 `!hasGraph` 后，要记得 LLM 无 Key 时会自然走到 503
  分支（v17 测试「没 Key 也不 503」只在纯 kb 无图谱时成立）。

### 4.4 自测点

- kb + graphQueries + user：`retrieval.retrieve` 与 `graph.retrieveForChat`
  在同一个微任务里都被调用（并行）；graph 入参 `(graphQueries, 8, accessFromUser(user))`；
- kb 无命中 + 图谱有实体：不返回固定话术，走 LLM；messages 依次含主
  system、图谱 system（`【本轮知识图谱】`）、history、user；`sources` 为空；
- kb 无命中 + 图谱空（entities / relations 都空）：仍返回固定话术并落记忆；
- 无 user：不调 graph、不调 longMemory；
- 非 kb / allowGraph=false：不调 graph；
- kb 有命中时图谱照常并行（不影响 hits / sources / 引用）。

### 4.5 复盘问题

- 为什么图谱不放进 `buildSystemPrompt` 而是作为独立 system 消息？
  提示：便于与记忆块一样按「是否存在」插入，也方便以后替换 / 省略；
- 为什么 `hasGraph` 为 true 时不联网（当 allowWeb=false）也不回固定话术？
  提示：图谱里已有实体关系线索，让模型结合图谱回答比直接说没有更合理；
  制度原文仍以知识库为准。

---

## 5. T4 `AiStreamService`：`retrieve_graph` 工具与循环调优

### 5.1 动手顺序

1. 构造注入 `GraphBuildService`；
2. `MAX_MODEL_CALLS` 6 → 8；
3. 新增 `RETRIEVE_GRAPH_TOOL` 常量，更新 `RETRIEVE_KNOWLEDGE_TOOL` 描述；
4. `buildToolsForPlan` 按 `allowGraph` 挂 `retrieve_graph`；
5. `TurnToolContext` 加 `plan: ChatRoutePlan`（调用处传入）；
6. `runTurnTool` 加 `retrieve_graph` 分支，新增 `runGraphSearchTool`；
7. `callModelStream` 有工具时请求体加 `parallel_tool_calls: true`。

### 5.2 代码骨架

```ts
const MAX_MODEL_CALLS = 8;

const RETRIEVE_GRAPH_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'retrieve_graph',
    description:
      '检索知识图谱实体与关系（仅当前用户可见文档抽取出的图）。入参必须是短实体名，多个用空格或 / 分隔，例如「发票 / 报销」，不要整句。首次检索知识库时必须与 retrieve_knowledge 在同一次并行调用。图谱只说明实体关系，不能当制度原文。仅当还要查其他实体名时再单独再调。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '短实体名，多个用空格或 / 分隔，不要整句',
        },
      },
      required: ['query'],
    },
  },
};

// buildToolsForPlan
if (plan.allowRetrieve) {
  tools.push(RETRIEVE_KNOWLEDGE_TOOL, REWRITE_QUERY_TOOL);
}
if (plan.allowGraph) {
  tools.push(RETRIEVE_GRAPH_TOOL);
}
if (plan.allowWeb) {
  tools.push(WEB_SEARCH_TOOL);
}

// runTurnTool
if (name === 'retrieve_graph') {
  return this.runGraphSearchTool(input, ctx);
}

// 新增方法
private async runGraphSearchTool(
  input: Record<string, unknown>,
  ctx: TurnToolContext,
): Promise<unknown> {
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const keywords = [
    ...ctx.plan.graphQueries,
    ...(query ? [query] : []),
  ];
  const hit = await this.graph.retrieveForChat(
    keywords,
    8,
    accessFromUser(ctx.user),
  );
  this.writeEvent(ctx.res, { type: 'data-graph', data: hit });
  return {
    query: hit.query,
    entities: hit.entities,
    relations: hit.relations,
    documents: hit.documents,
    context: formatGraphContext(hit),
    insufficient: !hit.entities.length && !hit.relations.length,
  };
}

// callModelStream 请求体
if (tools.length) {
  body.tools = tools;
  body.tool_choice = 'auto';
  body.parallel_tool_calls = true;
}
```

### 5.3 容易踩的坑

- `retrieve_graph` 的工具输出里 `insufficient` 判断与 `hasGraph` 一致：
  `!entities.length && !relations.length`，不要看 `documents`；
- `data-graph` 必须在 `tool-output-available` 之前发出（在执行工具时发），
  这样前端事件顺序是 `tool-input-* → data-graph → tool-output-available`；
- 工具循环里 `round.toolCalls` 可能一次多个（`parallel_tool_calls`）：
  现有代码已能顺序遍历执行，不要改成只取第一个；
- `retrieve_graph` 与 `retrieve_knowledge` 各自独立，不共用 `retrieveCount`；
- `query` 可能缺失或不是字符串（模型参数异常）：按空串处理，仍合并
  `ctx.plan.graphQueries`；两者都空时 `retrieveForChat` 返回空 hit；
- `parallel_tool_calls` 只在有工具时才放请求体；无工具（chitchat / profile）
  的三个字段 `tools` / `tool_choice` / `parallel_tool_calls` 都不能出现。

### 5.4 自测点

- `kb` plan（allowGraph=true）：tools 含 `retrieve_knowledge` /
  `rewrite_query` / `retrieve_graph`，不含 `web_search`；请求体
  `tool_choice:'auto'`、`parallel_tool_calls:true`；
- 同一次模型回复返回两个 tool_calls（`retrieve_knowledge` + `retrieve_graph`）：
  两个工具都被执行，`data-eval` 与 `data-graph` 都出现，`data-graph` 在
  对应 `tool-output-available` 之前；
- `retrieve_graph` 入参合并：`plan.graphQueries=['发票','报销']`、
  `input.query='发票 / 报销'` → `graph.retrieveForChat(['发票','报销','发票 / 报销'], 8, accessFromUser(user))`；
- 图谱命中：工具输出 `entities/relations/documents/context` 完整，
  `insufficient:false`；空命中：`context:''`、`insufficient:true`；
- `allowGraph=false`（web / chitchat / profile）：不挂 `retrieve_graph`，
  模型若硬调返回 `未知工具：retrieve_graph`；
- 模型调用上限为 8（第 9 次不再请求上游）；
- 无工具 plan 请求体不含 `tools` / `tool_choice` / `parallel_tool_calls`。

### 5.5 复盘问题

- 为什么知识库与图谱要作为两个并列工具，而不是工具内部自动调用另一个？
  提示：两者数据源、输出形态不同，独立工具能让前端分别画卡（`data-eval`
  与 `data-graph`），模型也能只重查其中一个。
- `parallel_tool_calls` 在这里的作用是什么？提示：让上游模型在同一次
  回复里同时发起「查库 + 查图」，而不是先等库返回再决定查图；事件仍按
  模型返回顺序依次执行。

---

## 6. T5 `AiStreamService`：`streamChat` 流程与事件协议

### 6.1 改动点

1. `data-intent` 增 `graphQueries`、`allowGraph`（顺序跟随参考）；
2. `memHitsP = longMemory.search(...)` 移到 `classify` 之前，`data-intent`
   之后再 `await`；
3. human 消息不再拼建议检索词，直接 `{ role:'user', content: question }`；
4. `TurnToolContext` 传入 `plan`；
5. `systemForPlan` 按 `allowRetrieve && allowGraph` / `allowRetrieve` /
   else 三个分支重写，并在 `!allowGraph` 时追加禁止
   `retrieve_graph`。

### 6.2 代码骨架

```ts
this.writeEvent(res, {
  type: 'data-status',
  data: { stage: 'intent', text: '正在识别意图…' },
});
const memHitsP = this.longMemory.search(user.userId, session.id, question);
const plan = await this.queryRewrite.classify(question, history);
this.writeEvent(res, {
  type: 'data-intent',
  data: {
    intent: plan.intent,
    label: plan.label,
    query: plan.query,
    graphQueries: plan.graphQueries,
    allowRetrieve: plan.allowRetrieve,
    allowGraph: plan.allowGraph,
    allowWeb: plan.allowWeb,
  },
});
const memHits = await memHitsP;

const tools = buildToolsForPlan(plan);
// …messages：
const memoryMsg = this.longMemory.buildSystemMessage(memHits);
const messages: ChatMessage[] = [
  { role: 'system', content: systemForPlan(plan) },
  ...(memoryMsg ? [{ role: 'system' as const, content: memoryMsg }] : []),
  ...history.map(/* 同 v17 */),
  { role: 'user', content: question },
];
```

```ts
function systemForPlan(plan: ChatRoutePlan): string {
  let prompt =
    '你是企业知识库助手，必须按 Agentic RAG 循环作答，不要跳步。' +
    '结合对话历史和记忆里的用户背景，但制度/流程以本轮检索资料为准。' +
    `本轮意图：${plan.label}。`;
  if (plan.allowRetrieve && plan.allowGraph) {
    const graphHint = plan.graphQueries.length
      ? plan.graphQueries.join(' / ')
      : '从问题抽出的短实体名';
    prompt +=
      `知识库建议检索词「${plan.query}」，图谱建议检索词「${graphHint}」。` +
      '第一步必须在同一次回复里并行调用 retrieve_knowledge 和 retrieve_graph，两个都要调：' +
      '不要先查库再决定是否查图，不要只调其中一个，也不要等一个返回再调另一个。' +
      'retrieve_graph 的 query 必须是短实体名（空格或 / 分隔），不要整句。' +
      '循环：① 并行检索；② 若知识库 eval.ok 则用文档 context 作答并标 [n]，图谱只看实体关系、不能当制度原文；' +
      '③ 若 insufficient，先 rewrite_query，再用新词再次 retrieve_knowledge（知识库最多两次）；图谱词变了才再调 retrieve_graph；' +
      '④ 两次后仍不足再考虑联网。eval.ok 后不要再检索、不要改写。不要第三次 retrieve_knowledge。' +
      '图谱为空不要编造关系。不要用记忆替代文档。';
  } else if (plan.allowRetrieve) {
    // 与 v17 相同
  } else {
    prompt += '不要调用 retrieve_knowledge 或 rewrite_query。';
  }
  if (!plan.allowGraph) {
    prompt += '不要调用 retrieve_graph。';
  }
  // chitchat / profile / kb / web / kb_then_web / !allowWeb 分支与 v17 相同
  prompt += '资料不够就明确说不知道。';
  return prompt;
}
```

### 6.3 事件顺序样例（kb 意图，模型首轮并行调两工具）

```text
data: {"type":"start"}
data: {"type":"data-session","data":{"sessionId":"..."}}
data: {"type":"data-status","data":{"stage":"intent","text":"正在识别意图…"}}
data: {"type":"data-intent","data":{"intent":"kb","label":"知识库","query":"发票如何报销","graphQueries":["发票","报销"],"allowRetrieve":true,"allowGraph":true,"allowWeb":false}}
data: {"type":"tool-input-start","toolCallId":"call_1","toolName":"retrieve_knowledge"}
data: {"type":"tool-input-delta","toolCallId":"call_1","inputTextDelta":"{\"query\":\"发票如何报销\"}"}
data: {"type":"tool-input-available","toolCallId":"call_1","toolName":"retrieve_knowledge","input":{"query":"发票如何报销"}}
data: {"type":"data-eval","data":{"ok":true,"reason":"ok",...}}
data: {"type":"data-sources","data":[...]}
data: {"type":"source-document",...}
data: {"type":"tool-output-available","toolCallId":"call_1","output":{...}}
data: {"type":"tool-input-start","toolCallId":"call_2","toolName":"retrieve_graph"}
data: {"type":"tool-input-delta","toolCallId":"call_2","inputTextDelta":"{\"query\":\"发票 / 报销\"}"}
data: {"type":"tool-input-available","toolCallId":"call_2","toolName":"retrieve_graph","input":{"query":"发票 / 报销"}}
data: {"type":"data-graph","data":{"query":"发票 / 报销","entities":[...],"relations":[...],"documents":[...]}}
data: {"type":"tool-output-available","toolCallId":"call_2","output":{"query":"发票 / 报销","entities":[...],"relations":[...],"documents":[...],"context":"关系：\n- ...","insufficient":false}}
data: {"type":"text-start",...}
data: {"type":"text-delta",...}
data: {"type":"text-end",...}
data: {"type":"finish"}
data: [DONE]
```

> 注：上面两个工具来自**同一次**模型回复，事件按 `toolCalls` 数组顺序
> 依次执行；若模型先只调一个工具，事件会等下一轮回复再出现另一个。

### 6.4 容易踩的坑

- `memHitsP` 要在 `classify` 之前调用，但不要在 `data-intent` 之前
  `await`，否则并行失效；同时 tests 里要保证 `longMemory.search` 的
  mock 返回 Promise；
- human 消息改用原问题后，旧单测里所有断言
  `建议检索词（可按问题改写后再检索）：...` 的地方都要更新；
- `data-intent` 新增两个字段后，旧的精确断言对象会失败，需要同步更新；
- `systemForPlan` 的 `!allowGraph` 提示对所有意图生效（包括 chitchat /
  profile / web / kb_then_web），不要只在 else 分支里写；
- 收尾逻辑（引用过滤、落库、rememberTurn、错误事件）完全沿用 v17，
  不要改。

### 6.5 自测点

- `data-intent` 包含 `graphQueries`、`allowGraph`，顺序 / 值正确；
- `classify` 调用前 `longMemory.search` 已经发起；`data-intent` 在
  `search` resolve 之前发出（用 pending promise 测）；
- kb plan 流式：human 消息内容就是原问题；system 含知识库 / 图谱建议词、
  并行调用要求、图谱不当制度原文；
- web / chitchat / profile：system 含「不要调用 retrieve_graph。」，
  请求体不带 tools / tool_choice / parallel_tool_calls（无任何工具时）；
- 无 `allowGraph` 的手工 plan（`allowRetrieve:true, allowGraph:false`）：
  仍按 v17 提示，且不挂 retrieve_graph。

### 6.6 复盘问题

- 为什么把长期记忆搜索提前到 classify 之前？提示：两者互不依赖，记忆是
  外部 REST（Mem0），classify 是 LLM，并行可省一次往返；
- 为什么建议检索词不再放进 human 消息？提示：图谱也需要建议词，统一放
  system 更清晰；human 只保留用户原问题，避免模型把建议词当成用户原话。

---

## 7. T6 单元测试 + build / lint / test

- 更新 4 个 spec：
  - `chat-query-rewrite.service.spec.ts`：补 `graphQueries` / `allowGraph`
    断言、非 kb 清空、缺失字段、非法类型回退、prompt 含 `graph_queries`；
  - `graph-build.service.spec.ts`：新增 `formatGraphContext` /
    `formatGraphSystemText` / `mergeGraphHits` / `retrieveForChat`
    （无 driver、空词、拆词、ACL 参数、无实体、异常、limit clamp）；
  - `ai-chat.service.spec.ts`：补 graph mock，测并行、图谱 system 顺序、
    固定话术让位、无 user / 非 kb 不查图谱、无 Key + 有图谱 503；
  - `ai-stream.service.spec.ts`：补 graph mock，更新 plan 对象、human 消息、
    `data-intent` 断言、模型调用上限 8、`parallel_tool_calls`；
    新增 `retrieve_graph` 挂载 / 合并参数 / `data-graph` / 空命中 /
    并行 tool_calls / 记忆与 classify 并行；
- 跑 `pnpm test`、`pnpm build`、`pnpm lint`；
- 记录测试文件数 / 用例数（v17 基线 37 文件 / 433 条）、build、lint 结果。

---

## 8. T7 端到端验收 + 清理

### 8.1 环境

- 真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS；
- 三个应用实例：3100 完整（含 Neo4j）、3101 降级（如缩短
  `AI_QUERY_REWRITE_TIMEOUT_MS`、无 Mem0 / 无 Bocha）、3102 无 LLM Key；
- stub：4011 LLM、4012 Mem0、4013 Bocha（按请求内容路由意图、图谱实体、
  流式工具调用）；
- 图谱数据：通过真实文档发布链路（stub 抽取返回受控实体 / 关系 / 别名）
  写入 Neo4j，或用 Neo4j 驱动直接补受控节点（需在清理时全部删除，
  恢复 Neo4j 0 节点基线）；至少覆盖可见 / 不可见文档的 ACL 场景；
- 应用以临时目录为 CWD 并显式注入非密钥环境变量，不读取线上 `.env`。

### 8.2 断言矩阵（至少覆盖）

1. 基线快照（PG / Mongo / ES / Neo4j / Redis / 端口）；
2. 启动健康检查与登录；
3. 意图路由：`graph_queries` 解析、`kb` / `kb_then_web` 得到
   `graphQueries` 与 `allowGraph`，非 kb 清空；回退 kb 时
   `graphQueries=[]`、`allowGraph=true`；
4. 非流式：
   - kb + 图谱命中：知识库与图谱并行调用，图谱 system 进入 LLM 请求，
     `sources` 仍只来自知识库；
   - kb 知识库无命中 + 图谱有实体：不返回固定话术，模型结合图谱作答；
   - kb 知识库无命中 + 图谱无实体：仍返回固定话术并落记忆；
   - 图谱 ACL：普通用户 / 团队隔离时不可见文档提取的实体查不到；
   - `kb_then_web` 图谱存在但库不足仍按 v17 联网；
5. 流式：
   - `data-intent` 含 `graphQueries` / `allowGraph`；
   - `kb` 挂三工具（retrieve_knowledge / rewrite_query / retrieve_graph），
     `kb_then_web` 再挂 web_search，`web` / `chitchat` / `profile` 不挂
     `retrieve_graph`；
   - 模型首轮并行返回 `retrieve_knowledge` + `retrieve_graph`：事件顺序
     `tool-input-* → data-eval / data-sources → tool-output-available`，
     然后 `data-graph → tool-output-available`；
   - 图谱工具输出 `entities / relations / documents / context / insufficient`；
   - 图谱无匹配实体：`data-graph` 空、`insufficient:true`、不中断回答；
   - 图谱 ACL 过滤；
   - `parallel_tool_calls: true` 出现在有工具的请求体；无工具时
     `tools` / `tool_choice` / `parallel_tool_calls` 都不出现；
   - 模型调用上限 8、知识库最多两次检索、6 次调用外循环不受影响；
   - human 消息为原问题，system 含知识库 + 图谱建议词与并行要求；
6. 降级 / 回归：
   - Neo4j 不可用（或 `NEO4J_ENABLED=false`）时非流式 / 流式照常回答，
     不因图谱报错；
   - 3101 的 v17 行为、3102 无 Key 的 503 / 固定话术边界不退化；
   - 会话落库、短记忆、长期记忆、引用过滤、删除会话清理不回归；
7. 清理：
   - 删除测试文档 / 会话 / 消息，Neo4j 0 节点、ES 0、Mongo 活跃 1、
     PG 恢复基线、Redis 测试前缀为空；
   - 三个应用 + 三个 stub 进程结束，端口释放，临时目录删除；
   - 真实 E2E 运行日志生成终端截图，push 到进度画布 v18 区块下方
     （后续版本继续遵守）。

---

## 9. T8 文档 / PROGRESS / 画布 / 收尾

- `PROGRESS.md`：阶段 D 路线图 v18 勾选；新增 `**v18 已完成**` 小节
  （放在 v17 小节之前）；
- 更新画布「从0开发知识库」：
  - 在最新内容下方新增 v18 区块（与 v16 / v17 同 x，约 120 间距），
    阶段 D 版本行补 `v18 · 图谱与检索调优 ✅`；
  - 按画布规范：先 pull → 编辑（保留已有 ID，新元素
    `<descriptive>_<6位随机>`，不手写 `index`）→ `--measure` 0 溢出 →
    预览检查 → push → 重拉验证；保存元素列表到
    `.canvasagents/v18-elements.json`；
  - E2E 截图区块（真实日志 3 张终端截图）同样在文字后
    `canvas-agents render`，重拉验证并保存
    `.canvasagents/v18-e2e-elements.json`；
- 等用户说「v18 完成了」后再：
  - feature commit `feat(v18): 图谱与检索调优`（含
    `Co-Authored-By: Claude Code <anthropic@anthropic.com>`）；
  - annotated tag `learn-v18`；
  - docs commit `docs: mark v18 complete (<hash>, tag learn-v18)`，
    把 PROGRESS / 画布里的 `commit 待提交` 占位替换成实际 hash / tag，
    再 push / 重拉画布；
  - 不 push 远端。

---

## 10. 验收清单

- [x] `ChatRoutePlan` 新增 `graphQueries` / `allowGraph`，`classify`
      解析 `graph_queries` 并安全回退；
- [x] `GraphBuildService.retrieveForChat` 支持短词拆分、实体相等 / 前后缀 /
      别名、ACL、关系与来源文档查询，异常返回空；
- [x] `formatGraphContext` / `formatGraphSystemText` / `mergeGraphHits`
      行为符合契约；
- [x] `AiChatService` 并行检索知识库与图谱，图谱 system 位置正确，
      固定话术仅在 kb 不足且图谱也空时触发；
- [x] `AiStreamService` 按意图挂载 `retrieve_graph`、下发 `data-graph`、
      `data-intent` 扩展、`MAX_MODEL_CALLS=8`、`parallel_tool_calls`、
      记忆搜索与 classify 并行、human 只含原问题；
- [x] 新增 / 更新单测全绿，`pnpm build` 通过，`pnpm lint` 仅剩既有告警；
- [x] E2E 断言全过并清理恢复基线，截图 push 到画布，临时目录删除、端口释放；
- [x] PROGRESS / 任务卡 §11.1 / 画布 v18 区块与 E2E 截图同步完成；
- [x] 未引入新依赖、未改数据库、未 push 远端。

---

## 11. E2E 实测结果

### 11.1 E2E 实测结果

**执行环境**

- 真实基础设施：PG / Mongo / Redis / ES / Neo4j / RabbitMQ / RustFS（Docker 容器健康）；
- 三个应用实例从 `dist/main.js` 启动，临时目录为 CWD 且显式注入非密钥环境变量
  （不读取线上 `.env`）：
  - `app3100`：完整配置（含 Neo4j）；
  - `app3101`：降级配置（`NEO4J_ENABLED=false`、`AI_QUERY_REWRITE_TIMEOUT_MS=300`、
    无 Mem0 / 无 Bocha）；
  - `app3102`：无 LLM Key；
- stub：4011 LLM、4012 Mem0、4013 Bocha（按请求内容路由意图、图谱实体与流式工具调用）；
- 运行方式：临时目录 `D:/AI-agent/kh-v18-e2e-tmp` 下 `node runner.js`，
  真实输出共 3 页终端截图；临时目录已删除。

**断言结果：122 项通过 / 0 失败（EXIT=0）**

| 分组 | 通过 | 分组 | 通过 |
| --- | ---: | --- | ---: |
| startup | 5 | baseline | 3 |
| login | 1 | nokey（3102 无 Key） | 5 |
| docs | 7 | graph-seed | 2 |
| acl | 3 | intent-nonstream | 26 |
| graph-nonstream | 8 | graph-acl | 5 |
| stream | 34 | stream-graph | 10 |
| regression | 4 | degraded | 5 |
| cleanup | 4 | **合计** | **122** |

**覆盖点**

- 基线 / 启动 / 登录：PG 计数与 Mongo / Redis / ES / Neo4j 基线；三应用健康检查与
  主应用 `GET /`；admin / reviewer / user 登录；
- 3102 无 Key：首轮无命中返回固定话术而非 503，且固定话术落库 + 写短记忆；
- 文档与图谱种子：创建并发布 3 篇测试文档进入 ES；等待文档 KG 任务处理完成后清空并
  播种 8 实体 / 3 关系 / 4 文档 / 16 节点；
- ACL：公开文档 A 对普通 user 可检索、私有文档 C 对 admin 可检索 / 对普通 user 不可检索；
- 非流式意图（26）：五意图路由、`graph_queries` 解析与清洗、`allowGraph`、
  kb / kb_then_web 保留、非 kb 清空、回退 kb、固定话术与记忆边界；
- 图谱非流式（8）：classify 后知识库与图谱并行检索、图谱 system 位于记忆块之后 /
  历史之前、作为非制度原文注入、`sources` 仍只来自知识库；知识库不足但图谱命中时不走
  固定话术；知识库与图谱均空仍固定话术；`kb_then_web` 图谱存在但库不足仍联网；
- 图谱 ACL（5）：实体别名、书名号、前后缀、关系补全与三级可见性隔离；
- 流式（34）：`data-intent` 含 `graphQueries` / `allowGraph`，按意图挂载三工具，
  `web` / `chitchat` / `profile` 不挂 `retrieve_graph`，事件顺序、human 原问题、
  知识库两次检索上限、`MAX_MODEL_CALLS=8`、记忆搜索与 classify 并行、
  有工具时 `parallel_tool_calls: true`、无工具时 `tools` / `tool_choice` /
  `parallel_tool_calls` 均不出现、上游失败不落库；
- 流式图谱（10）：首轮并行 `retrieve_knowledge` + `retrieve_graph` 合并参数、
  工具输出 `query/entities/relations/documents/context/insufficient`、`data-graph`
  与 `tool-output-available` 顺序、图谱无匹配空结构不中断回答、图谱 ACL、
  `web` 意图硬调 `retrieve_graph` 返回「未知工具：retrieve_graph」；
- 回归（4）：会话落库、短 / 长期记忆、引用过滤、删除会话清理不回归；
- 降级（5）：Neo4j 未启用（3101）非流式 / 流式照常回答、3101 v17 行为与
  3102 无 Key 边界不退化；
- 清理（4）：删除测试文档 / 会话 / 消息，ES `kh_chunk` / `kh_document` 0、
  Neo4j 0 节点、PG 基线恢复、Mongo 活跃 1、Redis 测试前缀为空且 DBSIZE 0，
  六进程结束、端口释放。

**实现与边界说明**

- 非流式：`classify` 后 `Promise.all` 并行 KB 与图谱；图谱 system 位于主 system +
  记忆块之后、历史之前；固定话术仅在 `intent='kb' && kb 不足 && 图谱无命中` 时触发；
  `sources` 仍只来自知识库，图谱固定 `limit=8`，不参与引用编号；
- 图谱检索：短实体名拆词 + 实体相等 / 前缀 / 后缀 / 别名 / 书名号匹配；关系查询仅保留
  两端可见路径，来源文档按 `neo4jDocumentAccessWhere` 做 ACL 过滤；Neo4j 未启用 /
  查询失败 / 无匹配返回空结构并仅记录日志；`mergeGraphHits` 目前仅工具函数 + 单测；
- 流式：仅 `allowGraph` 挂载 `retrieve_graph`；工具返回
  `query / entities / relations / documents / context / insufficient`；`data-graph`
  与 `tool-output-available` 同步下发；`MAX_MODEL_CALLS=8`；有工具时请求体带
  `parallel_tool_calls: true`，system 要求首轮并行调用两工具；
- 安全：全程未读取线上 `.env`，仅使用 `.env.example` / 显式非密钥环境变量。

**单测 / 构建 / lint**

- `pnpm test`：37 个文件 / 455 条用例全绿（v17 基线 433 条，+22）；
- `pnpm build`：通过；
- `pnpm lint`：仅剩 5 条既有 `document.service.ts` `no-misused-spread` 告警。

**清理与基线**

- PG：活跃用户 3 / 团队 2 / 成员 3 / 活跃文档 0 / 全部文档 159 / 会话 0 /
  消息 0 / `kh_user_role` 4 / 权限 17 / `role_permission` 11 / 角色 3 / 审核 0；
- Mongo：总数 163 / 活跃 1；ES：`kh_chunk` 0 / `kh_document` 0；Neo4j：0 节点；
  Redis：测试前缀为空且 DBSIZE 0；
- 三应用 + 三 stub 已结束；3100 / 3101 / 3102 / 4011 / 4012 / 4013 端口释放；
  临时目录 `D:/AI-agent/kh-v18-e2e-tmp` 已删除。

**画布截图区块**

- 真实 E2E stdout 渲染为 3 张终端 PNG（非伪造），按文字在前、截图在后的顺序 push 到
  实时画布「从0开发知识库」v18 区块下方「19 · v18 E2E 实测截图」：
  - `v18-e2e-1.png`（680×780，位置 80,16103）→ `wgt_9jz60bns`（fileId `wgt_643sgsrt`）；
  - `v18-e2e-2.png`（680×627，位置 800,16103）→ `wgt_zyxnobha`（fileId `wgt_8vmp7uor`）；
  - `v18-e2e-3.png`（680×906，位置 1520,16103）→ `wgt_3emoayas`（fileId `wgt_l2s3qr5w`）；
- 区块文字：`v18e2e_title_XXwrXa` / `v18e2e_subtitle_0NqRZr` /
  `v18e2e_cap1_dkT0Tf` / `v18e2e_cap2_cxg0kI` / `v18e2e_cap3_ItmR2y` /
  `v18e2e_footer_EqmsgC`；v18 主区块共 28 个元素；阶段 D 版本行已更新为
  `v18 · 图谱与检索调优 ✅`；
- 重拉验证：画布版本 227、元素 462、`--measure` 0 文本溢出；`commit 待提交`
  已替换为 `commit 6a3be43 · tag learn-v18`；元素清单已保存
  `.canvasagents/v18-elements.json`（28）与 `.canvasagents/v18-e2e-elements.json`
  （6 文字 + 3 图片）。

---

## 12. 已知限制与 v19 交接

- 图谱检索依赖 classify 产出的短实体名，模型拆词不好会查空；
- 实体匹配只做相等 / 前后缀（名称、去书名号名称、别名），不做模糊 / 同义词，
  图谱为空时不影响主流程；
- 流式「并行调用 retrieve_knowledge + retrieve_graph」靠系统提示 +
  `parallel_tool_calls` 引导，模型仍可能只调一个，不做强制拦截；
- 非流式图谱固定一次 `limit=8`、不参与 `sources` 引用编号；图谱关系只作
  背景，制度原文仍以知识库为准；
- 图谱结果只按文档级 ACL 过滤，不改变实体自身的全局可见性；
- 参考提交里的 `mergeGraphHits` 目前仅作为工具函数 + 单测存在，尚未在
  对话链路中用于合并多轮图谱命中；
- 交接 v19：金标评测 + Langfuse（评测集、离线指标与线上追踪）。
