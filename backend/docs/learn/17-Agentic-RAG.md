# 第 17 章 · Agentic RAG

> 对应分支：**v17**（commit `8378dbd`，上一章 `15d4a2d`）
> 预计学时：4 小时
> 前置：[第 16 章 · 对话记忆系统](16-对话记忆系统.md)
> 学完你能：说清"固定流水线 RAG"与"Agent 自主检索"的边界；用 Zod 写出模型能看懂的三个工具；读懂 `createAgent` 驱动的工具循环与四层终止条件；把工具结果（正文、评估、编号）正确回灌进下一轮上下文；让引用编号在多轮检索中不串号；在没有 LangSmith Key 的情况下用日志和 SSE 过程条定位 Agent 的每一步；把方舟的 function calling、超时与 JSON Schema 差异逐项调通。

---

## 1. 本章地图

第 11 章的 RAG 是一条直线：问题进来，改写一次，检索一次，拼 Prompt，模型作答。第 16 章在这条直线上加了记忆和指代消解，但"检索几次"仍然是代码写死的：一次。检索回来的资料切不切题，代码不知道；模型只能在一堆可能跑偏的块里硬答。

本章把这条直线卷成一个环：先做意图路由，再让 Agent 在"检索—评估—改写—再检索"的循环里自己决定何时停；两次仍不足且允许联网时，才调用 `web_search`；评估通过则用带编号的资料作答。

一句话概括本章：

> **把"检索"从一个固定步骤，变成一个模型可以反复调用的工具；把"够不够"从代码的猜测，变成一次显式的切题评估。**

### 1.1 先核对事实：计划与代码的四处冲突

写本章前，计划里列了几个"必含点"。逐一对照 `git diff 15d4a2d 8378dbd` 后，有四处需要以代码为准：

| 计划里的说法 | 代码事实（`8378dbd`） | 本章怎么写 |
|---|---|---|
| `agentic-retrieve.ts`（181 行）是"工具定义与 agent 循环" | 181 行属实，但文件里**没有** `tool()`、没有 `createAgent`、没有 `while`。它是"单次检索 + 切题评估"的纯函数，外加一个非流式用的两次检索小环 | 工具定义与 Agent 循环在 `ai-stream.service.ts` 的 `createTurnAgent`；`agentic-retrieve.ts` 只负责"一次工具调用内部做什么" |
| `chat-query-rewrite` 暴涨到约 400 行 | 实际 341 行，diff 为 +276/−36；新增的是意图路由、切题评估、不足后改写三套结构化输出，不是"多轮规划器" | 按 341 行写，逐段拆 `classify` / `gradeHits` / `rewriteAfterRetrieve` |
| `agentic-rag.md` 是"课程笔记" | 实际是 148 行**人工自测清单**：6 篇 PDF、24 条问题、期望现象 | 当作本章验收脚本的蓝本引用 |
| 本章新增 LangChain、`@ai-sdk/langchain` 依赖与 LangSmith env | `15d4a2d`（v16）的 `package.json` 与 `.env.example` 里**已经有** `langchain@^1.5.10`、`@ai-sdk/langchain@^3.0.93`、`ai@^7.0.93` 和 `LANGSMITH_*`；v17 的 diff 没有改这两个文件 | 本章**不装新包、不加新 env**，只改编排代码 |

这不是计划写错了方向，而是计划给的是"章节意图 + 大致规模"，真正的事实源是 commit。后面每一处代码引用都以 `8378dbd` 为准；不确定的地方本章会明确写"代码没有做"。

另外，计划里说的"多轮改写/规划"在代码里**没有独立的 planner 模块**。所谓"规划"是 `systemForPlan` 里的一段流程提示（先检索、不足再改写、两次后再联网），加上 `rewrite_query` 这个工具；不要去找 `ChatPlannerService` 之类的类。

### 1.2 改动规模与文件树

`git diff 15d4a2d 8378dbd --stat` 的原始输出是 6 个文件、**+990/−163**：

| 类型 | 文件 | 规模 | 说明 |
|---|---|---|---|
| 【新】 | `src/ai/agentic-retrieve.ts` | 181 行 | 单次检索 + 切题评估；非流式用的两次检索小环 |
| 【新】 | `agentic-rag.md` | 148 行 | 6 篇 PDF 的人工自测清单（不是运行时代码） |
| 改 | `src/ai/ai-stream.service.ts` | +306/−99（全文 642 行） | 本轮 Agent 组装、三个工具、流式编排、结果回灌 |
| 改 | `src/ai/chat-query-rewrite.service.ts` | +276/−36（全文 341 行） | 意图路由、切题评估、不足后改写、内部调用隔离 |
| 改 | `src/ai/ai-chat.service.ts` | +74/−26（全文 302 行） | 非流式路径改为"同样的评估 + 改写 + 按需联网" |
| 改 | `src/ai/ai.controller.ts` | +5/−2 | 只改注释，路由与权限未变 |

目录结构（只列本章相关）：

```text
src/ai/
├── agentic-retrieve.ts               # 【新】retrieveAndGrade / retrieveUntilRelevant
├── ai-stream.service.ts              # 改：createTurnAgent、三个工具、SSE 编排
├── ai-chat.service.ts                # 改：非流式也走评估/改写/按需联网
├── ai.controller.ts                  # 改：注释；/ai/chat/stream 入口不变
├── chat-query-rewrite.service.ts     # 改：classify / gradeHits / rewriteAfterRetrieve
├── hybrid-retrieval.service.ts       # 未改：第 11 章的双通道 + RRF + rerank
├── web-search.service.ts             # 未改：Bocha 联网
├── chat-session.service.ts           # 未改：会话落库
├── chat-short-memory.service.ts      # 未改：Redis 热窗口
├── chat-long-memory.service.ts       # 未改：Mem0 长期记忆
└── ai.module.ts                      # 未改：三个 Service 早已注册
agentic-rag.md                        # 【新】人工自测清单
```

注意三件"没变"的事，它们决定了本章的边界：

1. **检索本身没变**。`HybridRetrievalService.retrieve()` 仍然是"关键词 + 向量 → RRF → rerank"。Agent 没有新增第四种检索算法，只是决定"什么时候再调一次"。
2. **图谱不参与对话**。`agentic-rag.md` 第一段就写明"图谱不参与对话，不要用图谱页结果对照"。本章没有 `graph_search` 工具，不要为了凑"多工具"虚构一个。
3. **数据库与依赖没变**。没有新表、没有新 npm 包、没有新 env。所有行为开关都来自 v16 已有的配置。

### 1.3 三个工具，不是一堆工具

Agent 能看到的工具只有三个，而且按意图**有条件挂载**：

| 工具名 | 作用 | 输入 schema | 输出（工具返回值） | 何时挂载 |
|---|---|---|---|---|
| `retrieve_knowledge` | 检索知识库一次，并让评估模型判断"切不切题"；不会自动再查 | `query: string`（必填，1 字符以上）；`topK?: int 1~10` | `{ query, items[], context, eval, insufficient? , error? }`；`items` 含 `index/documentId/documentTitle/heading/excerpt` | `intent` 为 `kb` 或 `kb_then_web` |
| `rewrite_query` | 根据上次"不足"的评估换一个检索词；新词必须与上次不同 | `focus?: string`（可空，强调缺口） | 成功 `{ query, previousQuery, reason, focus? }`；失败 `{ error, previousQuery?, reason? }` | 同上（与检索工具成对挂载） |
| `web_search` | Bocha 联网搜索公开信息 | `query: string`（必填）；`count?: int 1~10`（默认 5） | `{ query, items: [{ title, url, snippet, siteName? }], error? }` | `intent` 为 `web` 或 `kb_then_web` |

三个工具的分工可以用一句话记住：

> **检索工具负责"拿材料并验收"，改写工具负责"换一把钥匙"，联网工具负责"出门找公开信息"。**

为什么把关键词、向量、图谱拆成三个工具是错的？因为在本项目的检索层，关键词与向量不是两条独立的"答案通道"，而是同一次混合检索里的两路召回，最后由 RRF 合成一份排序。让模型分别调 `keyword_search` 和 `vector_search`，等于把融合策略交给模型，既多花 token，又容易只信一路。代码的选择是：**工具粒度对齐业务动作（查一次知识库），不对齐底层索引**。

### 1.4 接口与流式事件

HTTP 入口没有新增，只有行为变化：

| 方法 | 路径 | 权限 | 请求体 | 行为 |
|---|---|---|---|---|
| `POST` | `/rag/search` | `search` | `{ query, topK? }` | 不变：只召回，不调 LLM |
| `POST` | `/ai/chat` | `search` | `{ content, topK?, sessionId? }` | 非流式：意图 → 评估/改写最多两查 → 按需联网 → 一次作答 |
| `POST` | `/ai/chat/stream` | `search` | `{ messages, topK?, sessionId? }` | 流式：意图 → Agent 工具循环 → 流式作答 |

流式路径会往 UI Message Stream 里写这些 `data-*` 部件（以 `8378dbd` 实际 `writer.write` 为准）：

| 事件 | 何时写 | 数据形状 | 前端用途 |
|---|---|---|---|
| `data-session` | 会话创建/续用后 | `{ sessionId }` | 记住会话 |
| `data-status` | 识别意图前、改写前 | `{ stage, text }`，`stage` 为 `intent` / `rewrite` | 过程条文案 |
| `data-intent` | `classify` 返回后、Agent 启动前 | `{ intent, label, query, allowRetrieve, allowWeb }` | 意图卡 |
| `data-eval` | 每次 `retrieve_knowledge` 评估后 | `RetrieveEval` | 检索评估卡（切题/不足/失败） |
| `data-sources` | 每次检索有命中时 | `ChatSource[]`，**累计**数组 | 来源列表 |
| `source-document` | 同上 | `{ sourceId, mediaType, title }` | 文档引用挂载 |
| `text-*` / `tool-*` | 模型流式输出 / 工具调用 | 由 `toUIMessageStream` 适配 | 正文与工具过程 |

一个容易误会的地方：`KhUIMessage` 的类型里仍然声明了 `retrieve` 这个 data part，但 v17 的 `ai-stream.service.ts` 已经**不再写** `data-retrieve`。本章不要照旧文档去前端等这个事件；来源统一看 `data-sources`。

### 1.5 全链路一张图

```mermaid
flowchart LR
  U["用户问题<br/>POST /ai/chat/stream"] --> C["AiController<br/>权限码 search"]
  C --> S["AiStreamService.streamChat"]
  S --> Q["ChatQueryRewriteService.classify<br/>意图 + 建议检索词"]
  Q --> P{"ChatRoutePlan"}
  P -->|"kb / kb_then_web"| RT["挂载 retrieve_knowledge + rewrite_query"]
  P -->|"web / kb_then_web"| WT["挂载 web_search"]
  RT --> AG["createAgent<br/>LangChain Agent 循环"]
  WT --> AG
  AG --> TC{"模型选择动作"}
  TC -->|"tool_call"| TL["执行工具<br/>检索 / 改写 / 联网"]
  TL --> TR["ToolMessage 回灌<br/>context + eval + items"]
  TR --> AG
  TC -->|"最终文本"| OUT["流式回答 + [n] 引用"]
  OUT --> SAVE["会话/短期/长期记忆落库"]
  TL --> SSE["data-eval / data-sources<br/>过程条"]
  OUT --> UI["前端"]
  SSE --> UI

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef danger fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class U input
  class S,Q,P,AG,TC proc
  class RT,WT,TL,TR store
  class SSE warn
  class OUT,UI out
  class SAVE third
  class C danger
```

先记住图里的三个分界：

1. **路由在 Agent 之前**：`classify` 先决定"这一轮允许哪些工具"，再由 `createTurnAgent` 挂载。Agent 不是无限自主，它的工具箱是被裁剪过的。
2. **循环在 Agent 内部**：模型每一轮要么给出 `tool_call`，要么给出最终文本；工具执行结果以 `ToolMessage` 回到下一轮上下文。
3. **验收在工具内部**：`retrieve_knowledge` 不是"查完就返回"，而是"查完 + 让评估模型判切题"，再把 `eval` 和 `context` 一起交回给 Agent。

---

## 2. 概念课

### 2.1 固定流水线 vs Agent：三个被写死的决定

第 11 章的 RAG 把三个决定写死在代码里：

| 决定 | 固定流水线 | Agentic RAG |
|---|---|---|
| 搜几次 | 一次 | 模型决定，代码封顶两次 |
| 搜哪条通道 | 关键词 + 向量固定融合 | 仍是同一次混合检索；模型决定"要不要换词再搜"、"要不要联网" |
| 是否够了 | 代码不知道；有命中就拼进 Prompt | 每次检索后显式评估；`eval.ok` 才作为制度依据 |
| 结果怎么用 | 一次性拼进 Prompt | 工具结果回灌到下一轮，模型可继续行动 |
| 失败怎么办 | 召回为空就答"没有" | 可以先改写再查；仍不足再决定联网或承认不知道 |

用前端同学熟悉的类比：

> 固定流水线像**写死的 `useEffect` 数据请求**：组件挂载 → 请求一次 → 渲染。请求失败或数据不对，组件没有"再试一次"的能力。
>
> Agent 像一个**带状态机的递归组件**：每次渲染后根据当前 state 决定下一步 action；action 产生新 state，再触发下一轮渲染。区别是递归必须有 base case，Agent 必须有终止条件。

```mermaid
flowchart LR
  subgraph F["固定流水线（v11~v16）"]
    FQ["问题"] --> FR["检索一次<br/>topK 条"]
    FR --> FP["拼 Prompt"]
    FP --> FA["LLM 作答"]
    FR -.->|"不切题也只能将就"| FA
  end

  subgraph A["Agentic RAG（v17）"]
    AQ["问题"] --> AR["意图路由"]
    AR --> AT["按意图挂工具"]
    AT --> AL["Agent 循环"]
    AL -->|"retrieve_knowledge"| AE["检索 + 切题评估"]
    AE -->|"eval.ok"| AA["作答"]
    AE -->|"insufficient"| AW["rewrite_query"]
    AW --> AL
    AE -->|"两次仍不足"| AWEB["web_search<br/>（允许时）"]
    AWEB --> AA
  end

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef danger fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  style F fill:#FFF9C4,stroke:#FBC02D,color:#795548
  style A fill:#B2EBF2,stroke:#0097A7,color:#006064
  class FQ,AQ input
  class FR,FP,FA proc
  class AR,AT,AL,AE,AW proc
  class AA out
  class AWEB warn
```

> 🎓 **知识点 · Agent 不是"更聪明的流水线"，而是"带工具的状态机"**
>
> "Agent"这个词容易被神化。落到代码，它就是一个循环：
>
> 1. 把 system prompt、历史、工具清单交给模型；
> 2. 模型返回"文本"或"工具调用"；
> 3. 如果是工具调用，运行时执行工具，把结果作为一条新消息追加；
> 4. 回到第 1 步，直到模型返回文本或触发预算上限。
>
> 它没有魔法，也没有"自己上网"的能力。所有能力都由**你挂载的工具**和**你写的 system prompt** 决定。工具箱里没有图谱，Agent 就永远不会查图谱；提示词没要求标引用，回答就可能没有 `[n]`。

### 2.2 Tool calling 协议：模型只"点菜"，不"下厨"

工具调用（tool calling / function calling）是一套三方协议：

| 角色 | 做什么 | 不做什么 |
|---|---|---|
| 模型 | 根据工具名、描述、参数 schema，决定"调哪个、传什么" | 不执行工具，不访问数据库，不联网 |
| 运行时（本章是 LangChain `createAgent`） | 解析 `tool_call`，执行对应函数，把返回值包成 `ToolMessage` | 不替模型决定下一步 |
| 工具函数（本章三个） | 真正检索、改写、联网，返回 JSON 可序列化的结果 | 不直接生成最终回答 |

一次工具调用的报文，抽象成 JSON 大致是这样（模型侧）：

```json
{
  "tool_calls": [
    {
      "name": "retrieve_knowledge",
      "args": { "query": "封网期请事假 审批", "topK": 5 }
    }
  ]
}
```

运行时执行后，回灌给模型的消息大致是：

```json
{
  "role": "tool",
  "name": "retrieve_knowledge",
  "content": "{\"query\":\"封网期请事假 审批\",\"items\":[...],\"context\":\"[1] 请假与考勤审批标准作业程序 / 封网期\\n...\",\"eval\":{\"ok\":true,...}}"
}
```

模型下一轮看到这条 `ToolMessage`，才知道"刚才那把钥匙有没有打开门"。

> 🎓 **知识点 · schema 是给模型看的"接口文档"**
>
> `z.object({ query: z.string().min(1), topK: z.number().int().min(1).max(10).optional() })` 最终会被转成 JSON Schema，塞进请求的 `tools` 字段。模型根据字段名、类型、`description` 决定怎么填。
>
> 前端类比：这就是一份**运行时 RPC 契约**。`name` 是接口名，`description` 是 Swagger 摘要，`schema` 是请求体类型。区别是：前端编译器会在构建期报类型错；模型只会在运行时"猜"，所以描述必须写得像给新人看的接口文档。

三个工具的 schema 都很"扁"：一个必填字符串，加一个可选整数或可选字符串。这不是偷懒，而是为了兼容不同厂商的 function calling 实现。第 7 节会展开讲方舟的 JSON Schema 差异。

### 2.3 受控 Agent：先路由，再挂工具

本章的 Agent 不是"把全部工具丢给模型，让它自由发挥"。`streamChat` 的顺序是：

1. `classify(question, history)` → `ChatRoutePlan`；
2. 根据 `allowRetrieve` / `allowWeb` 组装工具列表；
3. 把 `plan.label`、`plan.query` 和循环规则写进 system prompt；
4. 才启动 Agent。

意图与工具开关的对应关系（`toPlan` 的逐字逻辑）：

| 意图 | 中文 label | `allowRetrieve` | `allowWeb` | 实际挂载的工具 |
|---|---|---|---|---|
| `chitchat` | 闲聊 | `false` | `false` | 无 |
| `profile` | 个人偏好 | `false` | `false` | 无 |
| `kb` | 知识库 | `true` | `false` | `retrieve_knowledge`、`rewrite_query` |
| `web` | 联网搜索 | `false` | `true` | `web_search` |
| `kb_then_web` | 知识库，不足则联网 | `true` | `true` | 三个都挂 |

这张表带来两个直接后果：

- **闲聊不会误检索**：工具箱为空，模型即使想查也没有工具可调；system prompt 还会再补一句"这是闲聊，直接回应"。
- **纯知识库问题不会联网**：`kb` 意图下 `web_search` 根本没挂载。system prompt 明确写"两次仍不足：说没有，禁止编造，不要联网"。

> 🎓 **知识点 · 工具挂载是最便宜的"权限系统"**
>
> 只在 prompt 里写"不要联网"是不可靠的：模型可能不听话。**不把工具放进 `tools` 数组**才是硬约束——模型看不到 `web_search` 的 schema，就无法生成合法的 `tool_call`。
>
> 这和前端"按钮不渲染，用户就点不到"是同一个道理。本章用两层：工具挂载（硬约束）+ system prompt（软提醒）。

路由失败时的兜底也值得注意：`classify` 抛错或超时，会落到 `toPlan('kb', question)`，即"宁可多检索，也不漏内部制度"。代价是联网问题会被当成知识库问题，最多两查后承认不知道；这比"内部制度问题漏检、直接编造"安全。

### 2.4 循环与终止：四层刹车

Agent 最危险的不是"不会用工具"，而是"用工具用到停不下来"。本章有四层终止：

| 层 | 位置 | 规则 | 触发后的行为 |
|---|---|---|---|
| 1. 工具计数 | `retrieve_knowledge` 闭包里的 `retrieveCount` | `>= 2` 时不再检索 | 返回 `insufficient: true` + 错误文案，逼模型作答或联网 |
| 2. 改写必须不同 | `distinctQuery` + `rewriteAfterRetrieve` | 新词和上次相同则视为失败 | 回退用户原问题；原问题也相同则返回空串，工具返回 error |
| 3. 评估闸门 | `gradeHits` → `eval.ok` | 切题才把 `hits` 作为制度依据 | 不切题返回空 `context` + `insufficient`，模型不能拿它硬答 |
| 4. 模型调用上限 | `modelCallLimitMiddleware({ runLimit: 6, exitBehavior: 'end' })` | 单次 run 最多 6 次模型调用 | 正常结束，不抛错（`end`），避免 500 |

前两层是业务语义，第三层是质量闸门，第四层是最后的安全网。

```mermaid
flowchart TD
  S["开始：question + plan"] --> T["createTurnAgent<br/>按 allowRetrieve / allowWeb 挂工具"]
  T --> M["模型调用<br/>读 system + 历史 + ToolMessage"]
  M --> D{"模型输出？"}

  D -->|"tool_call: retrieve_knowledge"| R{"retrieveCount 未满 2 ?"}
  R -->|"否"| RE["返回 error<br/>insufficient=true"]
  R -->|"是"| RG["retrieveAndGrade<br/>检索 + gradeHits"]
  RG --> EV{"eval.ok ?"}
  EV -->|"是"| CTX["packRetrieveResult<br/>context + sources 回灌"]
  EV -->|"否"| INS["返回 insufficient<br/>无 context"]
  CTX --> M
  INS --> M
  RE --> M

  D -->|"tool_call: rewrite_query"| RW{"lastRetrieve 存在<br/>且 eval.ok=false ?"}
  RW -->|"否"| RWE["返回 error<br/>不改写"]
  RW -->|"是"| RQ["rewriteAfterRetrieve<br/>新词必须不同"]
  RQ --> M
  RWE --> M

  D -->|"tool_call: web_search"| WS["Bocha 搜索<br/>结果回灌"]
  WS --> M

  D -->|"最终文本"| END["流式输出<br/>onFinish 落库"]
  M -.->|"modelCallLimit=6"| END

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef danger fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class S,T input
  class M,RG,EV,RW,RQ,WS proc
  class CTX,INS store
  class RE,RWE danger
  class END out
```

> 🎓 **知识点 · 递归必须有 base case，Agent 必须有预算**
>
> 写递归函数时，最怕忘记终止条件，最后栈溢出。Agent 循环同理：模型每次都可能再调一次工具，如果没有硬上限，就可能无限"检索—改写—再检索"。
>
> 本章把 base case 分成两类：
>
> - **成功出口**：`eval.ok === true`，模型拿到 `context`，按提示词应当作答；
> - **失败出口**：两次检索都用完、改写不出新词、工具报错、模型调用到 6 次。失败出口也必须能生成一个"人话回答"，而不是让请求挂死。
>
> 只靠 prompt 说"最多两次"不够，因为模型可能不遵守。真正兜底的是闭包里的 `retrieveCount` 和 middleware 的 `runLimit`。

#### 2.4.1 一次"不足 → 改写 → 再查"的时序

下图画的是第一次评估不切题的路径。若第一次 `eval.ok`，第一段结束后直接进入作答，不会有改写与第二次检索。`web_search` 分支只在 `allowWeb=true` 时存在；纯 `kb` 意图下工具根本没挂载。

```mermaid
sequenceDiagram
  autonumber
  actor U as 用户
  participant C as AiController
  participant S as AiStreamService
  participant Q as ChatQueryRewriteService
  participant A as Agent 循环
  participant T as 工具执行
  participant H as HybridRetrieval
  participant G as gradeHits
  participant E as Elasticsearch

  U->>C: POST /ai/chat/stream
  C->>S: streamChat(dto, user)
  rect rgb(255, 224, 178)
    S-->>U: data-status 正在识别意图
    S->>Q: classify(question, history)
    Q-->>S: plan intent=kb, query
    S-->>U: data-intent
  end

  rect rgb(187, 222, 251)
    S->>A: stream(messages, tools)
    A->>T: tool_call retrieve_knowledge(query)
    T->>H: retrieve(query, topK, user)
    H->>E: BM25 + kNN + RRF + rerank
    E-->>H: ChunkHit[]
    H-->>T: rawHits
    T->>G: gradeHits(question, rawHits)
    G-->>T: ok=false, reason=irrelevant
    T-->>A: insufficient=true, eval
    T-->>U: data-eval 不切题
  end

  rect rgb(255, 249, 196)
    A->>A: 判断 eval.ok=false
    A->>T: tool_call rewrite_query
    Note over A,T: 运行时检查 lastRetrieve 与 distinctQuery
    T-->>A: query=新词
    A->>T: tool_call retrieve_knowledge(新词)
    T->>H: retrieve(新词, topK, user)
    H->>E: 再查一次
    E-->>H: ChunkHit[]
    H-->>T: rawHits
    T->>G: gradeHits(question, rawHits)
    G-->>T: ok=false, reason=irrelevant
    T-->>A: insufficient=true
    T-->>U: data-eval 仍不切题
  end

  rect rgb(200, 230, 201)
    A-->>S: 最终文本：承认没有或建议联网
    S-->>U: text-delta + finish
  end
```

看图时盯三处：

1. **第一次 `data-eval` 在第一次工具调用之后**，不是模型一开始就知道；
2. **`rewrite_query` 是独立的一次工具调用**，不是检索工具内部偷偷改写；
3. **第二次检索只发生一次**，之后无论结果如何都必须收尾（`retrieveCount` 已到 2）。

### 2.5 工具结果回灌：context 给模型，items 给前端

`retrieve_knowledge` 的返回值不是一堆裸 `ChunkHit`，而是经过整理的三块：

| 字段 | 给谁 | 内容 | 为什么 |
|---|---|---|---|
| `context` | 模型 | `"[1] 标题 / 小标题\n正文前 800 字"` 拼接 | 模型只读文本；编号必须和来源一致 |
| `items` | 前端/调试 | `index/documentId/documentTitle/heading/excerpt` | 前端画来源卡片，不把 800 字正文全推过去 |
| `eval` | 前端/模型 | `ok/reason/text/retried/query/retryQuery` | 模型据此决定"继续还是作答"；前端据此画评估卡 |
| `insufficient` | 模型 | 布尔 | 比让模型自己从 `eval.ok` 推断更直白 |
| `error` | 模型 | 字符串 | 检索失败或超次数时，明确告诉模型"别再试了" |

回灌的路径可以画成：

```mermaid
flowchart LR
  TC["模型发出 tool_call"] --> EX["工具执行<br/>retrieveAndGrade"]
  EX --> RET["return { context, items, eval }"]
  RET --> TM["ToolMessage<br/>JSON 字符串"]
  TM --> NEXT["下一轮模型上下文"]
  EX --> PS["persistSources 累加<br/>编号 offset"]
  PS --> SSE["data-sources<br/>累计来源"]
  EX --> EV["writer.write<br/>data-eval"]
  EV --> UI["前端过程条"]
  SSE --> UI

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class TC input
  class EX,RET,TM,NEXT proc
  class PS store
  class SSE,EV warn
  class UI out
```

编号是这里最容易出错的地方。第二次检索的块不能从 `[1]` 重新开始，否则回答里的 `[1]` 会指向第一轮的块。`packRetrieveResult` 用 `offset = persistSources.length` 解决：

```ts
const offset = persistSources.length;          // 第一轮 0，第二轮等于第一轮条数
const sources = hits.map((hit, i) => ({
  index: offset + i + 1,                       // 接着上一轮往下编号
  // ...
}));
```

这带来一个**已知取舍**：代码没有按 `chunkId` 去重。如果两轮检索命中了同一条块，它会出现两次、占两个编号。对回答正确性影响不大（模型引用哪个都指向同一文档），但来源列表会有重复。第 7.9 节会把这一点列为可改进项。

### 2.6 可观测性：没有 LangSmith 也能看见每一步

Agent 的链路比固定流水线长，出问题时最怕"黑盒"。本章有三层可观测：

| 层 | 是否依赖外部服务 | 看什么 |
|---|---|---|
| 应用日志 | 否 | `意图：...`、`检索评估：切题/不切题 ...`、`检索改写：A → B`、`检索过滤：rerank=...` |
| SSE 过程条 | 否 | `data-intent`、`data-eval`、`data-status`、`data-sources`、`tool-*` |
| LangSmith trace | 是（可选） | 每次 Agent run 的模型调用、工具调用、耗时、输入输出 |

LangSmith 的开关完全靠环境变量，代码里没有一行 `LANGSMITH_*` 的读取：

```bash
# .env.example 里已有；默认注释掉
# LANGSMITH_TRACING=true
# LANGSMITH_API_KEY=
# LANGSMITH_PROJECT=knowledge-hub
```

LangChain 会自动读取这些变量。不配 Key 时链路照常运行，只是不上报；这不是降级，而是正常路径。

> 🎓 **知识点 · trace 是"时间轴"，日志是"检查点"**
>
> LangSmith 的 trace 像浏览器 Performance 面板：一次请求展开成一棵树，能看到"模型调用 → 工具调用 → 再模型调用"的耗时与输入输出。
>
> 日志像 `console.log`：便宜、随时可用，但没有层级关系。本章的每个关键决策都打了日志，所以**没有 LangSmith 也能验收**；LangSmith 只是让你看得更细。
>
> 注意一个实现细节：`invokeIsolated` 会把评估/改写模型的 callbacks 清空，所以这两类内部调用**不会**出现在 LangSmith trace 里（避免内部 JSON 混进回答流）。trace 里主要看到 Agent 的模型调用与工具调用；评估/改写的细节仍要看日志。

---

## 3. 设计讲解

### 3.1 为什么把"检索 + 评估"抽成 `agentic-retrieve.ts`

流式与非流式是两条完全不同的执行模型：

- 流式：模型在环里，工具由 Agent 调度，结果通过 `ToolMessage` 回灌；
- 非流式：没有 Agent，代码顺序执行，最后一次 `llm.invoke` 作答。

如果两条路径各写一套"检索 → 评估 → 不足改写"，就会出现策略漂移：流式评估严格、非流式评估宽松，同一个问题两个接口答案不一致。

`agentic-retrieve.ts` 把**策略**抽出来，只留两个入口：

| 函数 | 使用方 | 语义 |
|---|---|---|
| `retrieveAndGrade` | 流式的 `retrieve_knowledge` 工具 | 查一次 + 评估一次，绝不自动再查 |
| `retrieveUntilRelevant` | 非流式 `/ai/chat` | 查一次 + 评估；不足则改写再查一次；最多两次 |

两者共用 `retrieveAndGrade` 和 `toEval`，所以"什么算切题""eval 的 reason 怎么填"只有一份实现。

为什么流式工具不直接调 `retrieveUntilRelevant`？因为那会把"要不要再查"的决定权从模型手里拿走。Agent 的意义就是让模型看到第一次的 `eval` 后自己决定下一步；工具只做一步，循环交给 Agent。

### 3.2 为什么把 `rewrite_query` 单独做成工具

改写看起来可以藏在 `retrieve_knowledge` 内部：检索不切题就自动改写再查。但本章刻意拆开，有三个原因：

1. **让模型看见"为什么不足"**：`retrieve_knowledge` 返回 `eval.text`（例如"只是词沾边，问的是加班餐补却命中差旅报销"）。模型带着这个原因决定要不要改写、强调什么缺口（`focus`）。
2. **让过程条可解释**：`rewrite_query` 执行时会写 `data-status { stage: 'rewrite' }`，前端能显示"正在改写检索词…"，而不是黑盒多等几秒。
3. **让终止条件可实现**：改写工具天然知道 `lastRetrieve`，可以强制"新词必须不同"；如果藏在检索里，就要额外维护"上次词"的状态机。

代价是多一次模型调用。对知识库问答这种低频、重质量的场景，这是值得的；对高并发聊天，应该把改写合并进检索（练习里会讨论）。

### 3.3 为什么路由放在 Agent 外面

`classify` 不放在工具里，也不让 Agent 自己判断"要不要检索"，原因有三个：

- **工具挂载是静态的**：`createAgent` 启动时工具列表就固定了。如果让模型在环里决定"我要不要联网"，就必须一开始把 `web_search` 也挂上，再靠 prompt 约束；这违背"不挂载 = 硬约束"的原则。
- **前端要立刻画意图卡**：`data-intent` 在 Agent 启动前就能写，用户不用等第一次模型调用。
- **成本**：一次结构化输出（temperature 0）比让主模型在长上下文里"顺便判断意图"更便宜、更稳定。

这也是本章 Agent 被称为"受控 Agent"的原因：自主性被限制在"允许的工具集 + 最多两次检索"之内。

### 3.4 为什么用 `createAgent` 而不是手写 `while`

手写循环当然可行：

```ts
while (true) {
  const response = await llm.invoke(messages);
  if (!response.tool_calls?.length) return response;
  for (const call of response.tool_calls) {
    messages.push(new ToolMessage(await runTool(call)));
  }
}
```

但手写要自己处理：工具 schema 绑定、`ToolMessage` 格式、流式事件、并发工具调用、摘要中间件、调用上限、异常收口。LangChain 的 `createAgent` 已经把这些做成中间件，本章只负责：

- 组装本轮工具（`createTurnAgent`）；
- 在工具内部做业务（检索/评估/改写/联网）；
- 用 middleware 设预算（`modelCallLimitMiddleware`）；
- 用 `toUIMessageStream` 把 LangChain 流转成前端认识的 UI Message Stream。

所以你在源码里看不到 `while`，但循环确实存在——它在 `createAgent` 内部。理解这一点，才不会在 `ai-stream.service.ts` 里找"循环写在哪"。

### 3.5 多轮检索的引用编号

引用协议从第 11 章延续：回答里的 `[n]` 必须对应 `sources[].index`。多轮检索把这件事变复杂了：

- 第一轮命中 3 条 → 编号 1、2、3；
- 评估不切题，这 3 条**不进入** `persistSources`（`packRetrieveResult` 传的是空数组）；
- 第二轮命中 2 条 → 编号 4、5？不，`persistSources` 仍是空的，所以还是 1、2。

等等，这里要分清两种情况：

| 情况 | 第一轮是否写入 `persistSources` | 第二轮编号 |
|---|---|---|
| 第一轮 `eval.ok=false` | 否（传 `[]`） | 从 1 开始 |
| 第一轮 `eval.ok=true` 后又检索（模型不听话） | 是 | 接着第一轮往下 |

正常流程下，第一轮不切题不会产生来源，所以第二轮从 1 开始，回答里的 `[1]` 不会指错。只有模型在 `eval.ok=true` 后还硬要再检索，才会出现"第一批 1~3、第二批 4~5"的情况；此时两批资料都在上下文里，编号仍然自洽。

### 3.6 流式编排：为什么 `sendStart: false`

`createUIMessageStream` 的外层 `execute` 已经写了 `{ type: 'start' }`，并把会话、意图、来源等 data part 先写出去；随后用 `writer.merge` 合并 `toUIMessageStream` 的输出。如果适配包再写一次 `start`，前端会收到重复的开始帧，部分 SDK 会报错或重置消息。

所以：

```ts
writer.merge(
  toUIMessageStream(langchainStream as never, {
    sendStart: false,   // 外层已经写过 start
    sendFinish: false,  // 结束由 createUIMessageStream 收口
    onError: (error) => this.logger.warn(`LangChain 流失败：${error.message}`),
  }) as never,
);
```

`sendFinish: false` 同理：外层流结束时统一收口，避免 `finish` 重复。

### 3.7 内部模型调用为什么要"隔离"

这是本章最容易被忽略、但最影响体验的实现细节。

`streamChat` 在 Agent 的异步上下文里执行。工具内部调用 `gradeHits` / `rewriteAfterRetrieve` 时，LangChain 会通过 `AsyncLocalStorage` 继承当前 run 的 callbacks。后果是：评估模型/改写模型的结构化输出（一段 JSON）会被当成"模型 token"混进 `messages` 流，最后出现在回答正文里。

`chat-query-rewrite.service.ts` 用 `invokeIsolated` 解决：

```ts
function invokeIsolated<T>(run: () => Promise<T>): Promise<T> {
  return AsyncLocalStorageProviderSingleton.runWithConfig(
    {
      callbacks: [],                    // 清空继承的 callbacks
      tags: ['kh-internal'],            // 双保险：漏出的事件可按 tag 过滤
      metadata: { khInternal: true },   // 双保险：metadata 标记
    },
    run,
    true,                               // 不再挂 tracing 根节点
  );
}
```

三个参数的作用：

1. `callbacks: []`：这段调用不向上冒泡流事件；
2. `tags` / `metadata`：万一还有事件漏出，前端/过滤层能按 `kh-internal` 丢掉；
3. 第三个 `true`：不新建 tracing 根节点，避免 LangSmith 里出现一堆零散的内部调用树。

> 前端类比：这相当于在一个全局 `fetch` 拦截器里，对某些内部请求临时 `return next(req)` 并标记 `{ silent: true }`，不让它们触发全局 loading 和错误 toast。

### 3.8 失败与降级矩阵

| 失败点 | 代码行为 | 用户体验 | 排查入口 |
|---|---|---|---|
| 没有 LLM Key | `createTurnAgent` 返回 `undefined`，写 `error` 事件 | "未配置 LLM Key，无法生成回答" | 启动日志 / `.env` |
| 意图识别失败 | 落到 `kb`，允许检索、不联网 | 仍能查知识库；联网问题会承认不知道 | `意图识别失败，按知识库处理` |
| 检索失败（ES 挂） | 工具返回 `error` + `insufficient`，不抛 500 | 模型可改写再试或承认不知道 | `RAG 检索失败` / `混合检索无结果` |
| 评估模型失败 | `gradeHits` 放行（`ok=true`），避免误杀 | 有召回就作答，可能答偏 | `检索评估失败，按有召回放行` |
| 改写失败/同词 | `rewriteAfterRetrieve` 回退原问题；原问题也同则返回空 | 最多再查一次原问题 | `检索改写失败，回退原问题` |
| 联网无 Key | `web_search` 返回 `error: 未配置 BOCHA_API_KEY` | 模型按提示说明无法联网 | 工具结果 |
| rerank 不可用 | 第 11 章已有降级：按 RRF 分取 topK | 仍能检索，排序略差 | `Rerank 未启用` |
| 模型调用超 6 次 | middleware `end`，正常结束 | 可能没有完整回答 | `modelCallLimit` |

这张表的原则是：**任何单点失败都不能让整个请求 500**。Agent 的每一步都要给模型一个"可理解的失败结果"，让它有机会换路或收尾。

---

## 4. 动手实现

> 说明：本章的 🟢 核心代码块是**教程注释版**——函数名、字段名、默认值、控制流与 `git show 8378dbd:<path>` 逐字一致，行内中文注释是为了讲清"为什么"而额外加的。源码注释更少，这是正常的。
>
> 手写边界：工具定义、循环组装、终止判断、结果回灌这四块给完整代码；会话落库、记忆加载、SSE 管道等第 16 章已经讲过的接线，只给骨架。

### 4.1 依赖与环境变量：本章不装新包

`package.json` 在 v17 没有变化。与 Agent 相关的依赖在 v16 就已经装好：

```json
{
  "ai": "^7.0.93",
  "@ai-sdk/langchain": "^3.0.93",
  "langchain": "^1.5.10",
  "@langchain/core": "^1.2.9",
  "@langchain/openai": "^1.5.6",
  "zod": "^4.4.3"
}
```

如果你是从 v11 一路跟下来的，运行 `pnpm install` 确认这些包存在即可；不要为了本章额外安装 `@langchain/langgraph` 之类的包，`createAgent` 来自 `langchain` 主包。

`.env` 也不需要新增。本章用到的变量在 v16 已存在，逐字如下（默认值来自代码，不是猜的）：

| 变量 | 代码默认值 | 本章作用 | 建议 |
|---|---|---|---|
| `OPENAI_API_KEY` / `LLM_API_KEY` / `DASHSCOPE_API_KEY` | 无（三者依次回退） | 主模型、评估模型、改写模型共用 | 至少配一个 |
| `OPENAI_BASE_URL` / `LLM_BASE_URL` | `https://dashscope.aliyuncs.com/compatible-mode/v1` | OpenAI 兼容网关 | 方舟填方舟地址 |
| `MODEL_NAME` / `LLM_MODEL` | `qwen-plus` | 主模型与内部模型 | 必须支持 function calling |
| `AI_CHAT_TIMEOUT_MS` | `60000` | 主模型、摘要模型超时 | 60s 起步 |
| `AI_QUERY_REWRITE_TIMEOUT_MS` | `15000` | 意图/评估/改写模型超时 | 15s；方舟慢可调大 |
| `LLM_ENABLE_THINKING` | 开（只有显式 `false` 才关） | 主模型 `enable_thinking` | 工具调用异常时先关掉排查 |
| `RAG_HYBRID_TOP_K` | `20` | 每路召回条数 | 保持 20 |
| `RAG_RRF_C` | `60` | RRF 平滑常数 | 保持 60 |
| `RAG_RERANK_ENABLED` | 开（只有 `false` 才关） | 是否精排 | 方舟主线改 `false` |
| `RAG_MIN_SCORE` | `0.4` | rerank 后最低分 | 保持 0.4 |
| `BOCHA_API_KEY` | 无 | `web_search` 鉴权 | 没有也能跑知识库；联网工具会返回错误文案 |
| `LANGSMITH_TRACING` | 注释掉 | 是否上报 trace | 可选 |
| `LANGSMITH_API_KEY` | 注释掉 | LangSmith Key | 可选 |
| `LANGSMITH_PROJECT` | 注释掉 | 项目名 | 可选 |
| `DOCUMENT_REQUIRE_APPROVAL` | 代码读 `!== 'false'`，默认需审核 | 验证时是否走审核 | 验证可设 `false` |

> ⚠️ env-only 原则：本章**不改任何代码默认值**。`runLimit: 6`、`retrieveCount >= 2`、`800` 字截断、`EXCERPT_LEN = 200` 都是代码常量，不提供 env 开关。想调它们属于"改行为"，要改代码并在第 8 节练习里明确标注；不要为了跑通验证去动默认值。

改完 `.env` 必须重启 `pnpm start:dev`。`ConfigService` 在启动时读环境变量，热重载不一定拿得到新值。

### 4.2 `agentic-retrieve.ts`：一次检索 + 一次评估

这个文件只有 181 行，做三件事：

1. 定义 `RetrieveEval` / `GradedRetrieve` 两个数据形状；
2. `retrieveAndGrade`：查一次、评一次，失败也不抛；
3. `retrieveUntilRelevant`：给非流式用的"最多两次"小环。

#### 4.2.1 数据形状

```ts
/** 推给前端 data-eval；ok 表示资料切题，不是「有条数」。 */
export type RetrieveEvalReason =
  | 'ok'                 // 首轮检索切题
  | 'retried_ok'         // 改写后再查切题
  | 'empty'              // 首轮无命中
  | 'retried_empty'      // 改写后再查仍无命中
  | 'irrelevant'         // 首轮有命中但不切题
  | 'retried_irrelevant' // 改写后再查仍不切题
  | 'error';             // 检索接口失败

export type RetrieveEval = {
  ok: boolean;              // 是否可作为制度依据
  reason: RetrieveEvalReason;
  text: string;             // 给过程条看的一句中文
  retried: boolean;         // 是否已经走过改写再查
  query: string;            // 首轮检索词
  retryQuery?: string;      // 改写后的检索词（仅再查时有）
};

export type GradedRetrieve = {
  rawHits: ChunkHit[];      // 原始命中，给改写器用；不切题时不要当制度依据
  hits: ChunkHit[];         // 切题才有，给模型引用
  grade: HitGrade;          // 切题判断原文
  eval: RetrieveEval;       // 推给前端过程条
  usedQuery: string;        // 本轮实际用来检索的词
};
```

为什么 `rawHits` 和 `hits` 要分开？

- `rawHits` 是"ES 到底召回了什么"，即使不切题也要给改写器看——改写器需要知道"上次命中了哪些标题/摘录，为什么不够"，才能换一个方向。
- `hits` 是"可以给模型当制度依据的资料"，只有 `grade.ok === true` 才非空。
- 如果只保留一个字段，要么改写器看不到失败上下文，要么模型拿到不切题的块硬答。

`RetrieveEval` 是**给前端和模型看的状态**，不是内部日志。它的 `ok` 语义是"切题"，不是"有结果"：召回 5 条但全是差旅报销，问的是加班餐补，`ok` 仍然是 `false`。

#### 4.2.2 `retrieveAndGrade`：单步执行

```ts
/** 无命中时的评估占位，不再调模型 */
const EMPTY_GRADE: HitGrade = { ok: false, reason: 'empty', text: '未检索到资料' };

/** 单次检索 + 切题评估。Agent loop 每次工具调用走这里。 */
export async function retrieveAndGrade(opts: {
  question: string;                     // 用户原问题，评估切题时对照这个
  query: string;                        // 本轮检索词（建议词或改写后的词）
  topK: number;                         // 返回条数
  user?: AuthUser;                      // 可见范围：公开 / 所在团队 / 自己写的
  retrieval: HybridRetrievalService;    // ES 混合检索
  rewrite: ChatQueryRewriteService;     // 只用来 gradeHits，这里不改写
  retried?: boolean;                    // 是否已是改写后的第二次检索
  previousQuery?: string;               // 首轮检索词，填 eval.query 用
}): Promise<GradedRetrieve> {
  // 空查询没有检索意义，退回用户原问题
  const usedQuery = opts.query.trim() || opts.question;
  const retried = Boolean(opts.retried);
  // 第二次检索时，eval.query 仍展示首轮词，retryQuery 展示本轮新词
  const displayQuery = retried ? opts.previousQuery || usedQuery : usedQuery;
  const retryQuery = retried ? usedQuery : undefined;

  try {
    // 第 1 步：混合检索（关键词 + 向量 + RRF + rerank）
    const rawHits = await opts.retrieval.retrieve(usedQuery, opts.topK, opts.user);
    // 第 2 步：让评估模型判断「这批资料能不能回答原问题」
    const grade = await opts.rewrite.gradeHits(opts.question, rawHits);
    return {
      rawHits,
      hits: grade.ok ? rawHits : [],   // 不切题的块绝不进入模型上下文
      grade,
      eval: toEval(grade, displayQuery, retried, retryQuery),
      usedQuery,
    };
  } catch (error) {
    // 检索/评估抛错时不向上炸，转成模型能理解的 error 状态
    const detail = error instanceof Error ? error.message : String(error);
    return {
      rawHits: [],
      hits: [],
      grade: { ...EMPTY_GRADE, text: `检索失败：${detail}` },
      eval: {
        ok: false,
        reason: 'error',
        text: retried ? '改写后再次检索失败' : '检索失败',
        retried,
        query: displayQuery,
        retryQuery,
      },
      usedQuery,
    };
  }
}
```

三个设计点：

1. **`hits` 由 `grade.ok` 决定**，不是由 `rawHits.length` 决定。这是"有结果"和"切题"的分界线。
2. **错误被降级成数据**。Agent 的工具如果抛异常，LangChain 会把异常包成错误消息，模型可能反复重试；这里主动返回 `error` + `insufficient`，模型能读懂"这条路走不通"。
3. **`displayQuery` / `retryQuery` 只影响展示**，不参与检索。检索永远用 `usedQuery`。

#### 4.2.3 `retrieveUntilRelevant`：非流式的等价环

```ts
/**
 * 无 Agent 时的等价环：查一次 → 评估 → 不足则改写再查一次。
 * 给非流式 /ai/chat 用。
 */
export async function retrieveUntilRelevant(opts: {
  question: string;
  query: string;
  topK: number;
  user?: AuthUser;
  retrieval: HybridRetrievalService;
  rewrite: ChatQueryRewriteService;
  onEval?: (data: RetrieveEval) => void;    // 每次评估后回调（流式可推过程条）
  onRewrite?: (retryQuery: string) => void; // 即将用新词再查时回调
}): Promise<{ hits: ChunkHit[]; eval: RetrieveEval; usedQuery: string }> {
  // 第一次：用意图路由给的建议词
  const first = await retrieveAndGrade({
    question: opts.question,
    query: opts.query,
    topK: opts.topK,
    user: opts.user,
    retrieval: opts.retrieval,
    rewrite: opts.rewrite,
  });
  opts.onEval?.(first.eval);
  // 切题就停；检索失败也停，不拿改写去赌第二次
  if (first.eval.ok || first.eval.reason === 'error') {
    return { hits: first.hits, eval: first.eval, usedQuery: first.usedQuery };
  }

  // 不足：让改写器基于「上次词 + 评估原因 + 原始命中」换一个词
  const retryQuery = await opts.rewrite.rewriteAfterRetrieve(
    opts.question,
    first.usedQuery,
    first.grade,
    first.rawHits,
  );
  // 改不出新词就不查了，避免用同一个词重复打 ES
  if (!retryQuery) {
    return { hits: [], eval: first.eval, usedQuery: first.usedQuery };
  }

  opts.onRewrite?.(retryQuery);
  // 第二次：标记 retried，eval 里会区分 retried_ok / retried_empty / retried_irrelevant
  const second = await retrieveAndGrade({
    question: opts.question,
    query: retryQuery,
    topK: opts.topK,
    user: opts.user,
    retrieval: opts.retrieval,
    rewrite: opts.rewrite,
    retried: true,
    previousQuery: first.usedQuery,
  });
  opts.onEval?.(second.eval);
  return { hits: second.hits, eval: second.eval, usedQuery: second.usedQuery };
}
```

注意 `first.eval.reason === 'error'` 时直接返回，不再改写。这与流式工具不同：流式里模型看到 error 后仍可决定调 `rewrite_query`；非流式没有模型在环里，代码选择"失败就收手"，避免在 ES 挂掉时再打一次。

#### 4.2.4 `toEval`：把评估结果翻译成前端状态

```ts
function toEval(
  grade: HitGrade,
  query: string,
  retried: boolean,
  retryQuery?: string,
): RetrieveEval {
  if (grade.reason === 'relevant') {
    return {
      ok: true,
      reason: retried ? 'retried_ok' : 'ok',
      text: retried ? `已改写再查，${grade.text}` : grade.text,
      retried,
      query,
      retryQuery,
    };
  }
  if (grade.reason === 'empty') {
    return {
      ok: false,
      reason: retried ? 'retried_empty' : 'empty',
      text: retried ? '改写后仍无结果' : grade.text,
      retried,
      query,
      retryQuery,
    };
  }
  return {
    ok: false,
    reason: retried ? 'retried_irrelevant' : 'irrelevant',
    text: retried ? `改写后仍不切题：${grade.text}` : grade.text,
    retried,
    query,
    retryQuery,
  };
}
```

`HitGrade.reason` 只有三个值（`empty` / `relevant` / `irrelevant`），`RetrieveEval.reason` 有七个值。多出来的四个是"首轮/再查"与"三种结果"的组合。为什么要拆成两个类型？

- `HitGrade` 是**评估器内部**的结论，越简单越好；
- `RetrieveEval` 是**对外状态**，要区分"首轮切题"和"改写后切题"，前端才能显示不同的过程条文案。

### 4.3 `chat-query-rewrite.service.ts`：从"改写器"变成"路由 + 评估 + 改写器"

v16 的这个文件只有一个职责：把追问改写成独立查询。v17 扩成三个结构化输出：

| 能力 | schema | 提示词 | 方法 | 调用时机 |
|---|---|---|---|---|
| 意图路由 | `routeSchema` | `ROUTE_PROMPT` | `classify` | Agent 启动前，每轮一次 |
| 切题评估 | `gradeSchema` | `GRADE_PROMPT` | `gradeHits` | 每次检索后 |
| 不足改写 | `retryRewriteSchema` | `RETRY_REWRITE_PROMPT` | `rewriteAfterRetrieve` | 首轮不足且模型决定改写时 |

三个 schema 都很小：

```ts
const routeSchema = z.object({
  intent: z.enum(CHAT_INTENTS).describe(
    'chitchat=寒暄闲聊；profile=只改用户自己的名字/偏好；kb=制度流程岗位系统；web=只要公开时效信息；kb_then_web=先查库不够再搜网',
  ),
  standalone_query: z
    .string()
    .describe('可独立检索的一句中文短查询，消解指代。闲聊/偏好可原样'),
});

const gradeSchema = z.object({
  relevant: z
    .boolean()
    .describe('只要有能支撑作答的资料即为 true；仅关键词沾边、主题不是同一件事为 false'),
  reason: z.string().describe('一句中文：为何切题或不切题'),
});

const retryRewriteSchema = z.object({
  query: z
    .string()
    .describe('与上次不同的一句中文检索词，不超过 40 字，针对用户原问题'),
});
```

> 🎓 **知识点 · 结构化输出的三个约束**
>
> 1. **字段越少越稳**：三个 schema 分别只有 2、2、1 个字段。字段一多，模型漏字段/编字段的概率上升。
> 2. **布尔字段配 reason**：只给 `relevant: boolean`，模型可能判错却无法解释；配一句 `reason`，日志和过程条都能看到依据。
> 3. **用 `describe` 写边界**：`gradeSchema.relevant` 的描述里直接写了"仅关键词沾边、主题不是同一件事为 false"，这比在 prompt 里另写一段更贴近字段。

#### 4.3.1 `classify`：每轮都路由，失败按知识库

```ts
/** 失败时按 kb 处理，宁可多检索也不漏内部制度。 */
async classify(
  question: string,
  history: BaseMessage[],
): Promise<ChatRoutePlan> {
  // 兜底：允许检索、不允许联网
  const fallback = this.toPlan('kb', question);
  if (!this.router) return fallback;

  const context = compactRewriteContext(history);
  try {
    // invokeIsolated：不让路由模型的 JSON 混进 Agent 的流式回答
    const result = await invokeIsolated(() =>
      this.router!.invoke([
        new SystemMessage(ROUTE_PROMPT),
        new HumanMessage(
          context
            ? `对话：\n${context}\n\n当前问题：${question}`
            : `当前问题：${question}`,
        ),
      ]),
    );
    const query = result.standalone_query.trim() || question;
    const plan = this.toPlan(result.intent, query);
    this.logger.log(
      `意图：${plan.intent} query=${plan.query.slice(0, 80)}`,
    );
    return plan;
  } catch (error) {
    // 路由失败不阻断问答；落 kb 比落 chitchat 安全
    this.logger.warn(
      `意图识别失败，按知识库处理：${error instanceof Error ? error.message : error}`,
    );
    return fallback;
  }
}
```

与 v16 的一个关键区别：v16 的 `rewrite` 在**没有历史**时直接返回 `fallback`，不调模型；v17 的 `classify` 即使没有历史也会调模型，因为"第一句是闲聊还是知识库问题"必须判断，不能默认检索。

`compactRewriteContext` 仍然只取最近 4 条消息，用户消息截 200 字、助手消息截 120 字。这是为了控制路由模型的输入成本，不是完整的对话上下文。

#### 4.3.2 `gradeHits`：空结果不调模型，评估失败放行

```ts
/** 有命中再判切题；空结果不调模型。评估失败时有召回则放行，避免误杀。 */
async gradeHits(question: string, hits: ChunkHit[]): Promise<HitGrade> {
  // 空结果不需要模型判断，直接给 empty
  if (!hits.length) {
    return { ok: false, reason: 'empty', text: '未检索到资料' };
  }
  // 没配评估模型时，有召回就放行（保持第 11 章的行为）
  if (!this.grader) {
    return { ok: true, reason: 'relevant', text: '有召回（未配置评估模型）' };
  }
  try {
    const result = await invokeIsolated(() =>
      this.grader!.invoke([
        new SystemMessage(GRADE_PROMPT),
        new HumanMessage(
          `用户问题：${question}\n\n命中资料：\n${summarizeHits(hits)}`,
        ),
      ]),
    );
    const ok = result.relevant;
    const text = result.reason.trim() || (ok ? '资料切题' : '资料不切题');
    this.logger.log(`检索评估：${ok ? '切题' : '不切题'} ${text.slice(0, 80)}`);
    return { ok, reason: ok ? 'relevant' : 'irrelevant', text };
  } catch (error) {
    // 评估失败时宁可放行：误杀会让本来能答的问题变成「不知道」
    this.logger.warn(
      `检索评估失败，按有召回放行：${error instanceof Error ? error.message : error}`,
    );
    return { ok: true, reason: 'relevant', text: '评估失败，按有召回处理' };
  }
}
```

`summarizeHits` 只给评估模型看前 5 条，每条截 180 字，并带上 `documentTitle / heading / score`。评估不需要读完整正文，只需要判断"主题是不是同一件事"。这与第 11 章"给生成模型 800 字"是两种不同的预算。

评估失败时"放行"是一个有意的取舍：

- 放行的代价：可能把不切题的块给模型，回答质量下降；
- 不放行的代价：评估服务抖一下，所有问题都变成"知识库里没有"。
- 两害相权，选放行；日志会留下 `检索评估失败，按有召回放行`，方便事后发现。

#### 4.3.3 `rewriteAfterRetrieve`：必须换一把钥匙

```ts
/**
 * 首轮空或不切题后改写检索词。
 * 失败或与上次相同则回退用户原问题；原问题也相同则返回空字符串表示无法再查。
 */
async rewriteAfterRetrieve(
  question: string,
  previousQuery: string,
  grade: HitGrade,
  hits: ChunkHit[],
): Promise<string> {
  // 兜底：用户原问题，但必须与上次不同
  const fallback = distinctQuery(question, previousQuery);
  if (!this.retryWriter) return fallback;

  try {
    // 把「不足原因」和「上次命中了什么」一起给改写器，避免盲目换词
    const hitBlock = hits.length
      ? `\n上次命中（不切题）：\n${summarizeHits(hits, 3)}`
      : '\n上次无命中。';
    const result = await invokeIsolated(() =>
      this.retryWriter!.invoke([
        new SystemMessage(RETRY_REWRITE_PROMPT),
        new HumanMessage(
          `用户问题：${question}\n上次检索词：${previousQuery}\n不足原因：${grade.text}${hitBlock}`,
        ),
      ]),
    );
    const query = distinctQuery(result.query.trim(), previousQuery);
    if (query) {
      this.logger.log(`检索改写：${previousQuery.slice(0, 40)} → ${query.slice(0, 40)}`);
      return query;
    }
    // 模型改回了同一个词：退回原问题（若原问题也不同）
    return fallback;
  } catch (error) {
    this.logger.warn(
      `检索改写失败，回退原问题：${error instanceof Error ? error.message : error}`,
    );
    return fallback;
  }
}
```

`distinctQuery` 是终止条件的关键：

```ts
function distinctQuery(next: string, previous: string): string {
  const query = next.replace(/\s+/g, ' ').trim();
  if (!query) return '';
  if (query === previous.replace(/\s+/g, ' ').trim()) return '';
  return query;
}
```

如果模型改写出的词与上次完全相同，`distinctQuery` 返回空串 → 回退用户原问题 → 如果原问题也与上次相同，返回空串 → 工具层收到 `retryQuery` 为空，返回 `error: '无法改写出与上次不同的检索词'`。Agent 拿到这个错误后应当停止改写、直接作答或联网。

这条链路保证：**同一把钥匙不会连开两次锁**。没有它，模型可能陷入"检索不切题 → 改写成原词 → 再检索 → 仍不切题"的死循环，直到 6 次模型调用上限。

#### 4.3.4 `toPlan`：意图到工具开关

```ts
/** 意图 → 工具开关。识别失败时 classify 会落到 kb，避免内部问题漏检。 */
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

`INTENT_LABEL` 的五个中文名就是 `data-intent.label` 的值：`闲聊`、`个人偏好`、`知识库`、`联网搜索`、`知识库，不足则联网`。前端直接显示，不需要自己映射。

### 4.4 `createTurnAgent`：本轮工具与循环

`createTurnAgent` 在 `ai-stream.service.ts` 的 L129~L305。它每次请求调用一次，闭包里保存本轮状态：

```ts
private createTurnAgent(
  user: AuthUser,
  topK: number,
  persistSources: ChatSource[],
  writer: UIMessageStreamWriter<KhUIMessage>,
  plan: ChatRoutePlan,
  question: string,
) {
  if (!this.llm || !this.compactLlm) return undefined;
  const retrieval = this.retrieval;
  const queryRewrite = this.queryRewrite;
  const search = this.webSearch;
  const logger = this.logger;
  const tools: StructuredToolInterface[] = [];
  let retrieveCount = 0;   // 本轮检索次数，Agent 的硬预算
  let lastRetrieve: Awaited<ReturnType<typeof retrieveAndGrade>> | undefined;
  // ...按 plan 组装工具...
}
```

为什么这些状态放在闭包里而不是 Service 字段？

- 每次请求都要重置：`retrieveCount` 不能跨轮累计；
- 多用户并发时，Service 是单例，字段会串数据；
- 回调和工具函数共享同一个闭包，读写天然一致。

#### 4.4.1 `retrieve_knowledge`：查一次，评一次

```ts
if (plan.allowRetrieve) {
  tools.push(
    tool(
      async (input: { query: string; topK?: number }) => {
        // 终止条件 1：本轮最多两次检索
        if (retrieveCount >= 2) {
          return {
            query: input.query,
            items: [],
            insufficient: true,
            error: '本轮知识库最多检索两次，请根据已有评估作答或联网',
          };
        }
        retrieveCount += 1;
        // 复用 agentic-retrieve：检索 + 评估，工具本身不做循环
        const result = await retrieveAndGrade({
          question,
          query: input.query,
          topK: input.topK ?? topK,
          user,
          retrieval,
          rewrite: queryRewrite,
          retried: retrieveCount > 1,
          previousQuery: lastRetrieve?.usedQuery,
        });
        lastRetrieve = result;
        // 每次评估都推给前端，过程条能显示「切题/不足」
        writer.write({ type: 'data-eval', data: result.eval });
        if (result.eval.reason === 'error') {
          logger.warn(`RAG 检索失败：${result.eval.text}`);
          return {
            query: result.usedQuery,
            items: [],
            error: result.eval.text,
            insufficient: true,
            eval: result.eval,
          };
        }
        if (!result.eval.ok) {
          // 不切题：不返回 context，只返回评估和 insufficient
          return packRetrieveResult(
            [],
            result.usedQuery,
            persistSources,
            writer,
            { insufficient: true, eval: result.eval },
          );
        }
        // 切题：context 给模型，items/sources 给前端
        return packRetrieveResult(
          result.hits,
          result.usedQuery,
          persistSources,
          writer,
          { eval: result.eval },
        );
      },
      {
        name: 'retrieve_knowledge',
        description:
          '检索企业知识库一次（仅当前用户可见文档）并评估是否切题。不会自动再查。eval.ok 为 false 时先 rewrite_query，再用新词再调本工具。本轮最多两次。',
        schema: z.object({
          query: z.string().min(1).describe('适合检索的关键词或短句'),
          topK: z
            .number()
            .int()
            .min(1)
            .max(10)
            .optional()
            .describe('条数，默认与请求一致'),
        }),
      },
    ),
  );
}
```

逐行要点：

- **`retrieveCount >= 2` 的检查在自增之前**，所以第 1、2 次能过，第 3 次被拦。返回的 `error` 是给模型看的自然语言，不是 HTTP 错误。
- **`topK: input.topK ?? topK`**：模型可以按需缩小条数（比如只想要 3 条），但不能超过请求的 `topK` 默认值吗？代码没有这样限制——模型传 10 就按 10 查（schema 上限 10）。`topK` 是"默认值"，不是"上限"。
- **`retried: retrieveCount > 1`**：第二次检索时，`RetrieveEval.reason` 会变成 `retried_*`，前端能区分。
- **`previousQuery: lastRetrieve?.usedQuery`**：第二次检索时，eval 仍展示首轮词。
- **`writer.write` 在工具里**：工具不仅返回给模型，也直接推过程条。这是"模型上下文"和"用户界面"两条通道。
- **不切题不返回 `context`**：模型即使想硬答，手里也没有正文，只能看到 `eval.text` 和 `insufficient`。这是质量闸门的硬实现。

#### 4.4.2 `rewrite_query`：只在不足后改写

```ts
tools.push(
  tool(
    async (input: { focus?: string }) => {
      // 没查过就改写，没有依据
      if (!lastRetrieve) {
        return { error: '请先调用 retrieve_knowledge' };
      }
      // 已经切题还改写，纯浪费
      if (lastRetrieve.eval.ok) {
        return {
          error: '当前资料已切题，无需改写',
          query: lastRetrieve.usedQuery,
        };
      }
      writer.write({
        type: 'data-status',
        data: { stage: 'rewrite', text: '正在改写检索词…' },
      });
      const retryQuery = await queryRewrite.rewriteAfterRetrieve(
        question,
        lastRetrieve.usedQuery,
        lastRetrieve.grade,
        lastRetrieve.rawHits,
      );
      if (!retryQuery) {
        return {
          error: '无法改写出与上次不同的检索词',
          previousQuery: lastRetrieve.usedQuery,
          reason: lastRetrieve.eval.text,
        };
      }
      return {
        query: retryQuery,
        previousQuery: lastRetrieve.usedQuery,
        reason: lastRetrieve.eval.text,
        focus: input.focus,
      };
    },
    {
      name: 'rewrite_query',
      description:
        '根据上次检索评估改写检索词。仅在 retrieve_knowledge 返回 insufficient 后调用，再把返回的 query 交给 retrieve_knowledge。',
      schema: z.object({
        focus: z
          .string()
          .optional()
          .describe('希望改写时强调的缺口，可空'),
      }),
    },
  ),
);
```

这里有三道"防呆"：

1. 没检索过 → 报错"请先调用 retrieve_knowledge"；
2. 已切题 → 报错"当前资料已切题，无需改写"；
3. 改不出新词 → 报错"无法改写出与上次不同的检索词"。

工具描述里还写了"仅在 retrieve_knowledge 返回 insufficient 后调用，再把返回的 query 交给 retrieve_knowledge"。这是在教模型使用顺序，但真正的顺序约束在运行时检查里。

`focus` 是模型可以主动填的"缺口"，例如"上次命中的是差旅，这次强调加班餐补"。它只被原样回传，不影响改写模型的输入——`rewriteAfterRetrieve` 没有接收 `focus`。这是当前实现的一个小冗余，保留是为了让模型有地方表达意图，也方便未来扩展。

#### 4.4.3 `web_search`：只在允许时挂载

```ts
if (plan.allowWeb) {
  tools.push(
    tool(
      async (input: { query: string; count?: number }) =>
        search.search(input.query, input.count ?? 5),
      {
        name: 'web_search',
        description:
          '联网搜索公开信息（Bocha）。仅在知识库循环结束后仍 insufficient，或本轮只需公开时效信息时调用。不要用网页替代已切题的知识库资料。',
        schema: z.object({
          query: z.string().min(1).describe('搜索关键词'),
          count: z
            .number()
            .int()
            .min(1)
            .max(10)
            .optional()
            .describe('条数，默认 5'),
        }),
      },
    ),
  );
}
```

`web_search` 没有包装 `WebSearchService` 的返回结构：工具直接返回 `{ query, items, error? }`。`WebSearchService` 内部已经把 HTTP 错误、Bocha 业务错误都转成 `error` 字符串，不抛异常。这与检索工具的处理风格一致：**工具结果永远是模型能读的数据**。

### 4.5 组装 Agent：`createAgent` + 两个中间件

```ts
return createAgent({
  model: this.llm,
  tools,
  systemPrompt: systemForPlan(plan),
  middleware: [
    summarizationMiddleware({
      model: this.compactLlm,
      trigger: { messages: 12 },   // 消息超过 12 条开始摘要
      keep: { messages: 6 },       // 摘要后保留最近 6 条
      summaryPrompt:
        '用中文简洁总结对话：话题、已确认结论、待办。不要写入知识库条文。\n\n待摘要的对话：\n{messages}\n\n摘要：',
    }),
    // 单次 run 最多 6 次模型调用；超限正常结束，不抛错
    modelCallLimitMiddleware({ runLimit: 6, exitBehavior: 'end' }),
  ],
});
```

`runLimit` 从 v16 的 4 提到 6，原因是本章的循环更长：一次完整路径可能是"模型决定检索 → 模型看评估决定改写 → 模型再检索 → 模型作答"，再加上模型可能不听话多走一步。6 是留了余量，不是精确计算。

`summarizationMiddleware` 是 v16 就有的，本章没改。它解决的是"多轮对话历史太长"的问题，与 Agent 循环是两个维度：前者管跨轮，后者管单轮。

`systemForPlan` 是整个循环的"软约束"，逐字如下（节选关键分支）：

```ts
function systemForPlan(plan: ChatRoutePlan) {
  let prompt =
    '你是企业知识库助手，必须按 Agentic RAG 循环作答，不要跳步。' +
    '结合对话历史和记忆里的用户背景，但制度/流程以本轮检索资料为准。' +
    `本轮意图：${plan.label}。`;
  if (plan.allowRetrieve) {
    prompt +=
      `建议检索词「${plan.query}」，可改写成更准的 query。` +
      '循环：① retrieve_knowledge；② 若 eval.ok 则用 context 作答并标 [n]；' +
      '③ 若 insufficient，先 rewrite_query，再用返回的新词再次 retrieve_knowledge（知识库最多两次）；' +
      '④ 两次后仍不足再考虑联网。eval.ok 后不要再检索、不要改写。不要第三次 retrieve_knowledge。' +
      '不要用记忆替代文档。';
  } else {
    prompt += '不要调用 retrieve_knowledge 或 rewrite_query。';
  }
  if (plan.intent === 'chitchat') {
    prompt += '这是闲聊，直接回应，不要调用任何工具。';
  }
  if (plan.intent === 'profile') {
    prompt += '这是个人偏好或身份问题，根据记忆回答，不要检索知识库。';
  }
  if (plan.intent === 'kb') {
    prompt +=
      '两次检索后仍 insufficient：明确说知识库没有相关内容，禁止编造制度，不要联网。';
  }
  if (plan.intent === 'web') {
    prompt += '用 web_search 查公开信息，用标题+链接说明，不要编造。';
  }
  if (plan.intent === 'kb_then_web') {
    prompt +=
      '先走完知识库循环；两次后仍 insufficient 再 web_search。联网结果用标题+链接说明，不要把网页写成内部制度。';
  }
  if (!plan.allowWeb) {
    prompt += '不要调用 web_search。';
  }
  prompt += '资料不够就明确说不知道。';
  return prompt;
}
```

这段 prompt 不是"建议"，而是**把业务规则翻译成模型能执行的步骤**。它和代码里的硬约束一一对应：

| prompt 规则 | 代码硬约束 |
|---|---|
| 最多两次知识库检索 | `retrieveCount >= 2` |
| 不足才改写 | `rewrite_query` 检查 `lastRetrieve.eval.ok` |
| 新词必须不同 | `distinctQuery` |
| 纯 kb 不联网 | 不挂载 `web_search` |
| 闲聊不调工具 | 工具列表为空 |
| `eval.ok` 后作答 | 不切题不返回 `context` |

只有 prompt 没有硬约束，模型可能不听话；只有硬约束没有 prompt，模型不知道为什么被拒。两者要成对出现。

### 4.6 流式编排：先路由，再启动 Agent

`streamChat` 的主体在 L307~L464。与会话、记忆相关的部分第 16 章已经讲过，这里只列本章新增/改动的骨架：

```ts
const history = await this.loadWorkingHistory(user.userId, session.id);

// 1. 路由：先识别意图，前端立刻能画意图卡
writer.write({
  type: 'data-status',
  data: { stage: 'intent', text: '正在识别意图…' },
});
const plan = await this.queryRewrite.classify(question, history);
writer.write({
  type: 'data-intent',
  data: {
    intent: plan.intent,
    label: plan.label,
    query: plan.query,
    allowRetrieve: plan.allowRetrieve,
    allowWeb: plan.allowWeb,
  },
});

// 2. 记忆检索与 Agent 组装可以并行；这里先发起，稍后 await
const memHitsP = this.longMemory.search(user.userId, session.id, question);
const memHits = await memHitsP;
const agent = this.createTurnAgent(user, topK, persistSources, writer, plan, question);
if (!agent) {
  writer.write({ type: 'error', errorText: '未配置 LLM Key，无法生成回答' });
  writer.write({ type: 'finish' });
  return;
}

// 3. 把「建议检索词」和「用户问题」一起交给 Agent
const memoryMsg = this.longMemory.buildSystemMessage(memHits);
const humanParts = [
  plan.allowRetrieve
    ? `建议检索词（可按问题改写后再检索）：${plan.query}`
    : '',
  `用户问题：${question}`,
].filter(Boolean);
const human = humanParts.join('\n\n');
const langchainStream = await agent.stream(
  {
    messages: [
      ...(memoryMsg ? [memoryMsg] : []),
      ...history,
      new HumanMessage(human),
    ],
  },
  { streamMode: ['messages', 'tools'] },
);

// 4. 把 LangChain 流合并成 UI Message Stream
writer.merge(
  toUIMessageStream(mapReasoningStream(langchainStream) as never, {
    sendStart: false,
    sendFinish: false,
    onError: (error) => {
      this.logger.warn(`LangChain 流失败：${error.message}`);
    },
  }) as never,
);
```

三个细节：

1. **路由在 `agent.stream` 之前**，不是模型在环里判断。所以 `data-intent` 一定能先于正文出现。
2. **人类消息里带"建议检索词"**，不是直接把检索结果拼进去。模型第一轮拿到的是"问题 + 建议词 + 工具清单"，检索由它自己发起。
3. **`streamMode: ['messages', 'tools']`**：`messages` 给正文/思考 token，`tools` 给工具调用事件；`@ai-sdk/langchain` 会把后者转成 `tool-*` UI 事件。

流结束时 `onFinish` 做三件事：抽出回答里实际引用的 `[n]`、过滤 `persistSources`、把本轮问答写入会话/短期/长期记忆。这部分第 16 章已讲，不再展开。

### 4.7 `packRetrieveResult`：结果回灌

这是"工具结果如何回灌"的核心函数，L590~L642：

```ts
/** 命中写入 citations，并推 data-sources；context 给模型，excerpt 给前端。 */
function packRetrieveResult(
  hits: ChunkHit[],
  query: string,
  persistSources: ChatSource[],
  writer: UIMessageStreamWriter<KhUIMessage>,
  extra: Record<string, unknown> = {},
) {
  // 编号偏移：接着已有来源往下编，避免多轮检索串号
  const offset = persistSources.length;
  const sources = hits.map((hit, i) => ({
    index: offset + i + 1,
    documentId: hit.documentId,
    documentTitle: hit.documentTitle,
    heading: hit.heading,
    excerpt: excerpt(hit.content),   // 前端只看 200 字摘录
    score: hit.score,
  }));
  // 累计来源：data-sources 每次推全量数组
  persistSources.push(...sources);
  writer.write({
    type: 'data-sources',
    data: persistSources,
  });
  // 逐条挂 source-document，供前端把 [n] 关联到文档
  for (const src of sources) {
    writer.write({
      type: 'source-document',
      sourceId: src.documentId,
      mediaType: 'text/markdown',
      title: `[${src.index}] ${src.documentTitle}`,
    });
  }
  return {
    query,
    items: sources.map((src) => ({
      index: src.index,
      documentId: src.documentId,
      documentTitle: src.documentTitle,
      heading: src.heading,
      excerpt: src.excerpt,
    })),
    // context 给模型：标题 + 小标题 + 正文前 800 字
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
  };
}
```

四个关键点：

- **`offset` 保证编号连续**：第一轮 3 条 → 1/2/3；第二轮 2 条 → 4/5。
- **`excerpt` 与 `snippet` 不同**：`excerpt` 是给前端的 200 字，`snippet` 是给模型的 800 字。两者都做了空白压缩/截断，但预算不同。
- **`data-sources` 推全量**：前端每次收到完整数组，不需要自己合并。
- **`extra` 展开**：不切题时传 `{ insufficient: true, eval }`，切题时传 `{ eval }`。返回值是"工具结果"的最终形状。

> ⚠️ 注意 `context` 的编号用的是 `src.index`（全局编号），不是 `i + 1`（本轮序号）。如果第一轮切题、第二轮又检索，第二轮的 `context` 会写 `[4]`、`[5]`，与 `data-sources` 一致。这是正确的，但要求模型能理解"编号不是从 1 开始"；流式的 `systemForPlan` 只说了"用 context 作答并标 [n]"，没有额外解释。实际测试中模型通常能处理，但如果发现引用错位，先检查这里。

### 4.8 非流式路径：没有 Agent，但同一套策略

`ai-chat.service.ts` 的 `chat` 在 L87~L165。它没有 `createAgent`，用 `retrieveUntilRelevant` 模拟同一个策略：

```ts
const plan = await this.queryRewrite.classify(trimmed, history);
const memHitsP = user
  ? this.longMemory.search(user.userId, sessionId, plan.query)
  : Promise.resolve({ user: [], session: [] });

let hits = [] as ChunkHit[];
let kbInsufficient = false;
let searchQuery = plan.query || trimmed;
if (plan.allowRetrieve) {
  // 与流式共享 retrieveAndGrade：评估切题，不足则改写再查一次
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

// 只有允许联网，且（不查库 或 查库不足）时才联网
const web =
  plan.allowWeb && (!plan.allowRetrieve || kbInsufficient)
    ? await this.webSearch.search(searchQuery)
    : undefined;

// 纯 kb 且不足：直接返回固定文案，不再调用 LLM
if (plan.intent === 'kb' && kbInsufficient) {
  // ...落库后返回 { answer: '知识库里没有相关内容。', sources: [] }
}
```

非流式与流式的差异（不是 bug，是取舍）：

| 维度 | 流式 | 非流式 |
|---|---|---|
| 循环由谁驱动 | 模型（Agent） | 代码（`retrieveUntilRelevant`） |
| 不足时是否改写 | 模型决定 | 代码决定，必定改一次 |
| 检索失败 | 模型可再试/改写 | 直接停，不再改写 |
| 纯 kb 不足 | 模型组织语言说"没有" | 固定文案，不调 LLM |
| 引用过滤 | `onFinish` 只保留被引用的 | `toCitedSources` 未标注时回退全部 |
| 联网结果 | ToolMessage 给模型 | 拼进 user message |

如果两个接口答案不一致，先看是不是这些差异导致的，不要急着怀疑检索。

### 4.9 控制器：只改注释

`ai.controller.ts` 的 diff 只有 7 行，路由、权限、参数都没变：

```ts
/** RAG 对话：Agentic RAG（评估切题，不足则改写再查；kb_then_web 时再联网） */
@Post('ai/chat')
@RequirePermission(PermissionCode.search)
chat(@Body() dto: ChatDto, @CurrentUser() user: AuthUser) {
  return this.aiChat.chat(dto.content, dto.topK ?? 5, user, dto.sessionId);
}

/**
 * Agentic RAG 流式作答。
 * Agent 循环：retrieve_knowledge → 评估 → rewrite_query → 再检索；仍不足才 web_search。
 */
@Post('ai/chat/stream')
@RequirePermission(PermissionCode.search)
streamChat(@Body() dto: ChatStreamDto, @CurrentUser() user: AuthUser, @Res() res: Response) {
  return this.aiStream.streamChat(dto, user, res);
}
```

权限码仍是 `search`，没有新增权限。Agent 能看到的文档范围由 `user` 传入 `retrieval.retrieve`，与第 11 章一致（公开 / 所在团队 / 自己写的）。

---

## 5. 运行验证

本章的验收不看"回答像不像"，看四件事：

1. **意图对不对**：`data-intent.intent` 与问题类型一致，工具开关正确；
2. **检索几次**：日志/SSE 里 `data-eval` 出现几次，是否符合"够了就停、不足才再查"；
3. **改写有没有发生**：不足时是否出现 `data-status { stage: 'rewrite' }` 和 `检索改写：A → B`；
4. **引用对不对**：回答里的 `[n]` 是否指向 `data-sources` 里同编号的文档。

### 5.1 准备：6 篇 PDF、账号、索引

本章的测试语料是 `test-files/` 下的 6 篇 PDF（`agentic-rag.md` 指定）：

| 文件 | 主题 | 可用于验证的编号/事实 |
|---|---|---|
| `01-travel-expense-policy.pdf` | 差旅与费用报销管理办法（2026 版） | 出差加签、报销找张敏 |
| `02-production-release-sop.pdf` | 生产环境变更发布流程（SOP） | 灰度、窗口李明 / 王芳 |
| `03-info-security-account-policy.pdf` | 信息安全与账号权限管理办法（2026 版） | `POL-SEC-2026-012`、VPN、账号开通张伟 |
| `04-vendor-procurement-sop.pdf` | 供应商准入与采购标准作业程序 | `SOP-PROC-2026-008`、采购找陈丽 |
| `05-customer-data-classification.pdf` | 客户数据分级与脱敏规范 | `POL-DATA-2026-004`、数据分级、刘洋 |
| `06-leave-attendance-sop.pdf` | 请假与考勤审批标准作业程序 | `SOP-HR-2026-015`、请假找周宁、封网期事假 |

> 01、02 的编号在 PDF 文本层里没有稳定抽取出来（02 的页眉有重叠字符），本章不写不确定的编号。03~06 的编号是从 PDF 文本中直接读到的。

环境检查：

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E 'postgres|mongo|redis|rabbit|elastic|neo4j'
curl -s http://localhost:9200/_cluster/health?pretty | jq '{status, number_of_nodes}'
```

`.env` 至少确认：

```bash
DOCUMENT_REQUIRE_APPROVAL=false   # 验证时免审，省一次 reviewer 流程
ELASTICSEARCH_ENABLED=true
EMBEDDING_DIMENSION=1024
OPENAI_API_KEY=sk-...             # 主模型、评估、改写都要用
MODEL_NAME=qwen-plus              # 或方舟上支持 function calling 的模型
# BOCHA_API_KEY=...               # 只有联网验证需要
```

改完重启 `pnpm start:dev`。登录：

```bash
export BASE=http://localhost:3000
TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq -r '.accessToken')
echo "$TOKEN" | cut -c1-20    # 不是 null
```

上传并发布 6 篇（免审模式下 `PUT publish` 直接 `status=1` 并投 MQ）：

```bash
for f in \
  01-travel-expense-policy \
  02-production-release-sop \
  03-info-security-account-policy \
  04-vendor-procurement-sop \
  05-customer-data-classification \
  06-leave-attendance-sop; do
  DOC_ID=$(curl -s -X POST "$BASE/documents/upload/parse" \
    -H "Authorization: Bearer $TOKEN" \
    -F "file=@./test-files/$f.pdf" | jq -r '.documentId')
  echo "$f -> $DOC_ID"
  curl -s -X PUT "$BASE/documents/${DOC_ID}/publish" \
    -H "Authorization: Bearer $TOKEN" | jq '{id, status}'
done
```

期望每篇 `status=1`。等索引（本地 PDF 解析 + 分块 + Embedding + ES 写入，通常十几秒到一分钟）：

```bash
sleep 30
curl -s http://localhost:9200/kh_chunk/_count?pretty
```

`count` 大于 0 再继续。为 0 时先看 7.1，不要怀疑 Agent。

### 5.2 验证 A：编号 + 语义的复合问题，一次检索就够

问题：

> **SOP-HR-2026-015 这份考勤制度里，封网期请事假怎么走？**

这句话同时考验两条通道：

- **关键词通道（BM25）**：`SOP-HR-2026-015` 是一个精确代号，只有命中页眉/编号行才能召回该文档；
- **向量通道**：`封网期请事假` 与正文里的审批流程语义相近，即使用户没写"审批"也能召回。

这正是"先关键词查代号、再语义查制度"在同一次混合检索里的表现。用流式接口发：

```bash
curl -sN -X POST "$BASE/ai/chat/stream" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "messages": [
      { "role": "user", "parts": [{ "type": "text", "text": "SOP-HR-2026-015 这份考勤制度里，封网期请事假怎么走？" }] }
    ],
    "topK": 5
  }' | grep --line-buffered '^data:'
```

期望的 SSE 顺序（实际字段以你终端为准）：

```text
data: {"type":"start"}
data: {"type":"data-session","data":{"sessionId":"..."}}
data: {"type":"data-status","data":{"stage":"intent","text":"正在识别意图…"}}
data: {"type":"data-intent","data":{"intent":"kb","label":"知识库","query":"...","allowRetrieve":true,"allowWeb":false}}
data: {"type":"data-eval","data":{"ok":true,"reason":"ok","text":"...","retried":false,"query":"..."}}
data: {"type":"data-sources","data":[{"index":1,...}]}
data: {"type":"source-document","sourceId":"...","mediaType":"text/markdown","title":"[1] 请假与考勤审批标准作业程序"}
data: {"type":"tool-input-available",...}   // 工具调用事件，名称依适配包版本
data: {"type":"text-delta",...}
data: {"type":"finish"}
```

关键观察：

| 观察点 | 期望 | 说明 |
|---|---|---|
| `data-intent.intent` | `kb` | 公司制度，不该判成 `profile` 或 `web` |
| `allowRetrieve` / `allowWeb` | `true` / `false` | 纯知识库问题不挂 `web_search` |
| `data-eval` 次数 | **1 次** | 第一次就切题，Agent 应当停 |
| `data-eval.reason` | `ok` | 不是 `retried_*`，说明没走改写 |
| `data-eval.query` | 含编号或制度名 | 路由给的建议词 |
| `data-sources[].documentTitle` | 请假与考勤审批标准作业程序 | 编号通道生效 |
| 回答 | 提到周宁、封网期审批 | 与 `agentic-rag.md` 的期望一致 |

服务端日志（`pnpm start:dev` 终端）应出现：

```text
[ChatQueryRewriteService] 意图：kb query=SOP-HR-2026-015 封网期请事假 审批
[HybridRetrievalService] 检索过滤：rerank=20, minScore=0.4, best=0.9xx, kept=5, return=5
[ChatQueryRewriteService] 检索评估：切题 命中请假与考勤审批标准作业程序，封网期事假审批流程可支撑作答
```

如果 `data-eval` 出现了两次，说明评估模型认为第一次不足，触发了改写再查。这不算失败，但你要能解释：看第一条 `data-eval.text` 写了什么不足，第二条 `retryQuery` 换成了什么。**能解释比"必须一次"重要。**

> 为什么这条问题能验证"关键词查代号"？把编号去掉再问一次："这份考勤制度里封网期请事假怎么走？" 两次结果的 `documentTitle` 应该相同，但第一次的 BM25 命中更稳。你可以在 Kibana 里分别用 `match` 查 `SOP-HR-2026-015` 和查 `封网期 事假`，看两路召回的重合度。

### 5.3 验证 B：故意"词沾边"的问题，观察两次检索与改写

`agentic-rag.md` 里专门设计了一条"词沾边但可能不切题"的问题：

> **加班餐补怎么报、标准是多少？**

库里没有"加班餐补"制度，但"报销/补贴/标准"这些词会命中差旅报销。固定流水线会把差旅块直接拼进 Prompt，模型容易拿差旅标准硬答；Agentic RAG 应该先评估"不切题"，再改写，再查，最后承认没有。

发送同一套 curl，只换问题：

```bash
curl -sN -X POST "$BASE/ai/chat/stream" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "messages": [
      { "role": "user", "parts": [{ "type": "text", "text": "加班餐补怎么报、标准是多少？" }] }
    ],
    "topK": 5
  }' | grep --line-buffered '^data:'
```

期望看到（顺序可能因模型而略有差异）：

```text
data-intent: intent=kb, allowRetrieve=true, allowWeb=false
data-eval:   ok=false, reason=irrelevant, text=只是词沾边……
data-status: stage=rewrite, text=正在改写检索词…
data-eval:   ok=false, reason=retried_irrelevant 或 retried_empty
（最终回答：知识库里没有加班餐补制度，不要编造）
```

不切题时你还会看到一条 `data-sources: []`：`packRetrieveResult` 无条件写 `data-sources`，空数组表示"本轮没有可作为依据的来源"，不是前端出错。

日志对应：

```text
[ChatQueryRewriteService] 意图：kb query=加班餐补 报销 标准
[ChatQueryRewriteService] 检索评估：不切题 命中差旅报销，主题不是加班餐补
[ChatQueryRewriteService] 检索改写：加班餐补 报销 标准 → 加班餐补 补贴 发放 规定
[ChatQueryRewriteService] 检索评估：不切题 改写后仍无加班餐补制度
```

这条验证的核心不是"必须两次"，而是**第一次不切题时，模型没有拿到 `context`**。你可以从工具返回的 JSON 里确认：`items` 为空、`context` 为空、`insufficient: true`。模型只能看到 `eval.text`，所以它没有材料可编。

如果第一次评估就判了 `ok`（模型太宽松），换 `agentic-rag.md` 里的另外两条：

- `生产事故值班电话是多少？`（和发布 SOP 沾边，但未必有值班电话）
- `公司年会抽奖规则是什么？`（库里完全没有）

仍然一次就切题，说明评估提示词或模型判断偏松。先看 `gradeHits` 日志里的 `text`，再决定是否调 `GRADE_PROMPT`（属于改代码，不在本章默认值内）。

### 5.4 验证 C：联网工具与工具选择

纯联网问题：

> **今天人民币兑美元汇率**

期望：

- `data-intent.intent = web`，`allowRetrieve = false`，`allowWeb = true`；
- 不出现 `data-eval`（没挂检索工具）；
- 出现 `web_search` 的 `tool-*` 事件；
- 有 `BOCHA_API_KEY` 时，回答用"标题 + 链接"说明；没有 Key 时，工具返回 `未配置 BOCHA_API_KEY，无法联网搜索`，模型应如实说明，而不是编一个汇率。

知识库不足再联网：

> **我们请假制度和今年国务院放假安排有什么关系？**

期望 `intent = kb_then_web`，三个工具都挂载。先走知识库循环；如果两次后仍 `insufficient`，才调 `web_search`。注意：如果知识库第一次就切题（请假制度确实能回答一半），模型可能直接作答而不联网，这是允许的——`kb_then_web` 是"允许联网"，不是"必须联网"。

### 5.5 对比固定流水线：同一问题，两种行为

要直观看到差异，可以把代码切到 v16 跑同一个问题。**先停掉 v17 的 `pnpm start:dev`**，避免两个进程抢端口/抢日志：

```bash
# 当前分支上的未跟踪文件（本章文档）不受影响；如果 switch 被已跟踪改动挡住，先 git stash
git switch --detach 15d4a2d
pnpm start:dev
```

用同样的 `TOKEN` 和问题请求 `/ai/chat`（v16 没有 Agent 循环，但接口路径相同）：

```bash
curl -s -X POST "$BASE/ai/chat" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"content":"加班餐补怎么报、标准是多少？","topK":5}' \
  | jq '{answer, sources: [.sources[].documentTitle]}'
```

跑完切回：

```bash
git switch -
pnpm start:dev
```

预期差异（不是逐字保证，模型输出有随机性）：

| 维度 | v16 固定流水线 | v17 Agentic RAG |
|---|---|---|
| 检索次数 | 固定 1 次 | 1~2 次，由评估决定 |
| 切题判断 | 无 | `gradeHits` 显式判断 |
| 不切题时 | 差旅块直接进 Prompt，模型可能拿差旅标准回答"加班餐补" | 不切题块不进 `context`，模型改写后再查，仍没有就承认 |
| 过程可观测 | 无 `data-intent` / `data-eval` | 有意图卡、评估卡、改写状态 |
| 失败兜底 | 召回为空才说没有 | 空、跑偏、失败都有对应状态 |
| 延迟/成本 | 1 次检索 + 1 次生成 | 多 1 次评估；不足时再多 1 次改写 + 1 次检索 + 1 次评估 |

如果 v16 的回答看起来"也还行"，不要意外：差旅报销和加班餐补在语义上确实接近，模型可能给出一个模糊但不算离谱的答案。Agent 的价值不是"每次都答得更长"，而是**知道什么时候不该答**。

### 5.6 没有 LangSmith Key 也要能验收

先确认不配 Key 不影响运行：

```bash
grep -n '^LANGSMITH' .env || echo '未配置 LangSmith（正常）'
```

重启后重复 5.2 的问题，应该完整走通，日志里不会出现 LangSmith 连接错误。可观测性由两层兜底：

1. **日志**：`意图：...`、`检索评估：...`、`检索改写：...`、`检索过滤：...`；
2. **SSE**：`data-intent`、`data-eval`、`data-status`、`data-sources`。

配了 Key 的话：

```bash
LANGSMITH_TRACING=true
LANGSMITH_API_KEY=lsv2_...
LANGSMITH_PROJECT=knowledge-hub
```

重启后问一次，在 LangSmith 的项目里应看到一次 Agent run：模型调用、`retrieve_knowledge` / `rewrite_query` 工具调用、最终生成。**评估/改写的内部模型调用不会出现**——`invokeIsolated` 清空了 callbacks 且不挂 tracing 根节点。这不是漏埋点，是第 3.7 节讲的设计。

### 5.7 验收清单

| # | 检查项 | 通过标准 |
|---|---|---|
| 1 | 6 篇 PDF 已发布 | 每篇 `status=1`，`kh_chunk` count > 0 |
| 2 | 复合问题意图 | `intent=kb`，`allowRetrieve=true`，`allowWeb=false` |
| 3 | 复合问题检索 | 至少 1 次 `data-eval`，来源含 `SOP-HR-2026-015` 对应文档 |
| 4 | 复合问题回答 | 提到周宁/封网期审批，引用编号能在 `data-sources` 找到 |
| 5 | 陷阱问题 | 首次 `ok=false`，出现改写，最终不编造 |
| 6 | 纯联网问题 | `intent=web`，无 `data-eval`，有 `tool-*` |
| 7 | 固定流水线对比 | 能说出 v16 与 v17 在"检索次数/切题判断"上的差异 |
| 8 | 无 LangSmith | 不配 Key 仍完整运行 |
| 9 | 日志 | 能看到意图、评估、改写三类日志 |

---

## 6. 对照答案

本章的核心改动集中在 6 个文件。对照时不要只看"代码像不像"，按下面的行号定位，再问自己"为什么是这样"。

### 6.1 两条万能命令

```bash
# 看单个文件的最终形态
git show 8378dbd:src/ai/agentic-retrieve.ts

# 看 v16 → v17 的增量（只看某个文件）
git diff 15d4a2d 8378dbd -- src/ai/ai-stream.service.ts
```

### 6.2 行号地图（以 `8378dbd` 为准）

| 文件 | 行号 | 内容 |
|---|---|---|
| `src/ai/agentic-retrieve.ts` | L1~L48 | 类型与 `EMPTY_GRADE` |
| 同上 | L50~L93 | `retrieveAndGrade` |
| 同上 | L95~L145 | `retrieveUntilRelevant` |
| 同上 | L147~L181 | `toEval` |
| `src/ai/chat-query-rewrite.service.ts` | L10~L26 | `invokeIsolated` |
| 同上 | L28~L77 | 意图常量、`ChatRoutePlan`、`HitGrade`、label |
| 同上 | L79~L144 | 三个 schema 与三段提示词 |
| 同上 | L200~L232 | `classify` |
| 同上 | L243~L270 | `gradeHits` |
| 同上 | L272~L309 | `rewriteAfterRetrieve` |
| 同上 | L311~L321 | `toPlan` |
| 同上 | L324~L341 | `summarizeHits` / `distinctQuery` |
| `src/ai/ai-stream.service.ts` | L126~L305 | `createTurnAgent` |
| 同上 | L146~L214 | `retrieve_knowledge` 工具 |
| 同上 | L215~L263 | `rewrite_query` 工具 |
| 同上 | L266~L288 | `web_search` 工具 |
| 同上 | L290~L304 | `createAgent` + middleware |
| 同上 | L307~L464 | `streamChat` 编排 |
| 同上 | L550~L588 | `systemForPlan` |
| 同上 | L590~L642 | `packRetrieveResult` |
| `src/ai/ai-chat.service.ts` | L87~L165 | 非流式编排 |
| 同上 | L225~L300 | 引用过滤与 Prompt |
| `src/ai/ai.controller.ts` | L49~L68 | 两个入口 |

### 6.3 自检问题

- [ ] 为什么 `agentic-retrieve.ts` 里没有 `tool()` 和 `createAgent`？工具与循环在哪？
- [ ] `retrieveCount` 为什么放在 `createTurnAgent` 的闭包里，而不是 Service 字段？
- [ ] `hits` 和 `rawHits` 分别给谁用？不切题时为什么 `hits` 为空？
- [ ] `rewrite_query` 的三道防呆分别防什么？
- [ ] `modelCallLimitMiddleware({ runLimit: 6, exitBehavior: 'end' })` 的 `end` 与抛错有什么区别？
- [ ] `packRetrieveResult` 的 `offset` 解决什么问题？什么情况下两轮编号会连续而不是重新从 1 开始？
- [ ] `invokeIsolated` 不解决会看到什么现象？
- [ ] `classify` 失败为什么落 `kb` 而不是 `chitchat`？
- [ ] 非流式与流式在"检索失败"上的处理为什么不同？
- [ ] `data-retrieve` 为什么在 v17 不再出现？

---

## 7. 踩坑点 & 方舟适配

### 7.1 模型不支持 function calling：Agent 退化成"直答"

现象：

- `data-intent` 正常出现；
- **没有** `data-eval`、没有 `tool-*`；
- 回答直接说"知识库里没有相关内容"或泛泛而谈；
- 日志只有 `意图：kb ...`，没有 `检索评估`。

原因：`createAgent` 把工具 schema 发给模型，但模型/网关不支持 tools 字段，或忽略了它。模型只返回文本，循环一次都没进。

排查：

1. 确认 `MODEL_NAME` 是支持 tool calling 的模型。本章默认 `qwen-plus`，方舟上要选对应的支持工具调用的模型/端点。
2. 临时关掉思考模式再试：

   ```bash
   LLM_ENABLE_THINKING=false
   ```

   某些推理模型在 `enable_thinking=true` 时不接受 `tools`，或返回格式不兼容；关掉后工具调用恢复。这是 env 改动，不改代码。

3. 看请求日志里 `tools` 是否真的发出（LangSmith trace 最直观）；如果 trace 里请求没有 tools 字段，是适配层/模型配置问题，不是本章代码。
4. 如果模型支持工具但只调一次就停，检查 `systemForPlan` 是否被网关截断——有些网关对超长 system prompt 有上限，截断后循环规则丢失。

> 本章不提供"无工具时的降级检索"。没有 function calling，就没有 Agentic RAG；要么换模型，要么退回第 11 章的固定流水线。不要在 `streamChat` 里偷偷加一条"模型不调工具就代码检索"的旁路，那会让行为不可预测。

### 7.2 JSON Schema 差异：保持 schema "扁平"

三个工具的 schema 都是扁平对象，这是刻意的：

```ts
z.object({
  query: z.string().min(1),
  topK: z.number().int().min(1).max(10).optional(),
})
```

不同厂商对 JSON Schema 的支持是子集：

| 特性 | 风险 | 本章做法 |
|---|---|---|
| `oneOf` / `anyOf` / `z.union` | 部分网关不支持或转换错误 | 不用 |
| 深层嵌套对象/数组 | 模型容易填错，网关可能拒绝 | 不用；`items` 只在返回值里，不在入参 |
| `additionalProperties: false` | 有的网关严格、有的忽略 | 不手动设，避免网关差异 |
| `minimum` / `maximum` | 模型可能无视，网关可能不校验 | schema 写了，但运行时仍按业务兜底（`topK ?? topK`） |
| `description` | 中文描述通常没问题，但过长会被截 | 每个字段一句短描述 |
| 数字类型 | 有的模型把 `5` 写成 `"5"` | 当前 schema 是 `z.number()`，会校验失败；适配时可在网关侧容忍或改 `z.coerce.number()` |

如果遇到 `tool call arguments invalid`：

1. 看模型返回的原始 arguments（LangSmith 或日志）；
2. 确认是不是把 `topK` 传成字符串、把可选字段传成 `null`；
3. 优先在 schema 层收紧描述（"整数，1~10"），不要在工具函数里写一堆 `if (typeof x === 'string')` 的兼容代码；
4. 方舟的 function calling 与 OpenAI 兼容，但**模型侧**的 JSON 生成质量取决于具体模型；换一个工具调用能力更强的模型，往往比改代码有效。

### 7.3 超时与重试：为什么 `maxRetries: 0`

本章三个 `ChatOpenAI` 实例（主模型、摘要模型、路由/评估/改写模型）都设了 `maxRetries: 0`：

| 实例 | 超时 | 重试 | 原因 |
|---|---|---|---|
| 主模型 `this.llm` | `AI_CHAT_TIMEOUT_MS`（60s） | 0 | Agent 一次 run 里可能多次调用，自动重试会放大延迟和费用 |
| 摘要模型 `this.compactLlm` | 同上 | 0 | 摘要是"尽力而为"，失败不应阻断主流程 |
| 路由/评估/改写模型 | `AI_QUERY_REWRITE_TIMEOUT_MS`（15s） | 0 | 这些调用在工具内部，重试会重复检索/重复计费 |

为什么不用 SDK 的自动重试？

- Agent 的工具调用有副作用（检索、评估、联网），一次失败可能已经花了钱；自动重试容易"雪崩式"重复。
- 本章的策略是"失败即降级"：评估失败放行、改写失败回退、检索失败返回 error 给模型。让上层决定，而不是底层偷偷重试。

方舟上如果 15s 不够（评估/改写模型排队），把 `AI_QUERY_REWRITE_TIMEOUT_MS` 调到 30000。这是 env 改动，不改代码。

一个已知风险：`WebSearchService` 的 `fetch` **没有显式超时**。Bocha 网络卡住时，`web_search` 工具会一直等，直到系统/网关超时；Agent 的其他步骤也会被拖住。生产化应加 `AbortSignal.timeout(...)`（属于改代码，见第 8 节练习）。

### 7.4 没有 LangSmith：用日志和 SSE 还原时间轴

按时间顺序，一次正常的"不足→改写→再查"应该出现：

```text
[ChatQueryRewriteService] 意图：kb query=...
[HybridRetrievalService] 检索过滤：rerank=20, minScore=0.4, best=0.8xx, kept=5, return=5
[ChatQueryRewriteService] 检索评估：不切题 只是词沾边
[ChatQueryRewriteService] 检索改写：旧词 → 新词
[HybridRetrievalService] 检索过滤：...
[ChatQueryRewriteService] 检索评估：不切题 改写后仍无相关制度
```

SSE 侧对应：

```text
data-status(intent) → data-intent → data-eval(ok=false) → data-status(rewrite)
→ data-eval(ok=false, retried=true) → text-delta...
```

把两边按 `sessionId` 和终端时间戳对齐，就能还原"模型在哪一步做了什么"。如果日志里只有 `意图` 没有 `检索评估`，看 7.1；如果有两次 `检索评估` 但 SSE 只有一条 `data-eval`，检查是不是前端把同类型事件覆盖了（`data-eval` 每次都是新事件，不应按类型去重）。

### 7.5 循环打转：四层刹车逐一排查

| 现象 | 触发的是哪层 | 处理 |
|---|---|---|
| 日志出现"本轮知识库最多检索两次" | 第 1 层：`retrieveCount >= 2` | 正常兜底；模型应改为作答或联网 |
| 出现"无法改写出与上次不同的检索词" | 第 2 层：`distinctQuery` | 正常兜底；检查 `RETRY_REWRITE_PROMPT` 是否让模型只会复述 |
| 评估一直 `ok=true`，第一次就停 | 第 3 层：评估太松 | 看 `gradeHits` 的 `reason` 文本；必要时收紧 `GRADE_PROMPT`（改代码） |
| 评估一直 `ok=false`，两次后仍不承认 | 第 3 层：评估太严 | 同上；也可能是库里确实没有 |
| 请求很慢、最后回答不完整 | 第 4 层：`runLimit=6` | 看 trace/日志里模型调用次数；减少检索轮次或提高上限（改代码） |
| 模型反复调 `web_search` | 只受 `runLimit` 约束 | 当前没有"联网次数"计数；可在工具闭包里加计数器（练习） |

本章没有"置信度阈值"这个终止条件。任务描述里常提"最大轮数/无新信息/置信度"三类，本章用的是：

- **最大轮数**：`retrieveCount >= 2`、`runLimit = 6`；
- **无新信息**：改写必须与上次不同；相同即失败；
- **切题判断**：`HitGrade` 的布尔评估，不是数值置信度。

不要为了对齐术语，在文档里虚构一个 `confidence` 字段；代码里没有。

### 7.6 各依赖缺失时的降级

| 缺失 | 影响 | 是否阻断问答 |
|---|---|---|
| `OPENAI_API_KEY` | 主模型/评估/改写都没有 | 阻断；流式返回 error，非流式 503 |
| `BOCHA_API_KEY` | `web_search` 返回错误文案 | 不阻断知识库问答 |
| `RERANK_API_KEY` | 跳过 rerank，按 RRF 分取 topK | 不阻断，排序略差 |
| `DASHSCOPE_API_KEY`（embedding） | 查询向量化失败，仅关键词通道 | 不阻断，召回变窄 |
| ES 挂 | 检索抛错 → 工具 error | 不阻断流程，但答不出制度 |
| 评估模型超时 | `gradeHits` 放行 | 不阻断，可能答偏 |
| LangSmith Key | 不上报 trace | 不阻断 |

这张表要和第 11 章的降级表连起来看：本章只新增了"评估/改写/联网"三处降级，检索层的降级没有变。

### 7.7 成本与延迟：多出来的调用花在哪

一次"不足→改写→再查→作答"的调用账单：

| 步骤 | 模型调用 | 说明 |
|---|---|---|
| 意图路由 | 1 次（结构化输出） | 每轮一次，temperature 0 |
| 第一次检索评估 | 1 次（结构化输出） | 有命中才调；空结果短路 |
| 改写 | 1 次（结构化输出） | 只在不足且模型决定改写时 |
| 第二次检索评估 | 1 次 | 同上 |
| Agent 主循环 | 2~4 次 | 每次工具调用后模型都要再想一步 |
| 联网 | 0 次 | Bocha 不计入 LLM |
| 最终回答 | 已包含在主循环里 | 最后一条文本 |

也就是说，一次复杂问题可能花 5~7 次 LLM 调用，而固定流水线是 1~2 次。这是 Agentic RAG 的真实成本。优化方向：

- 闲聊/偏好直接跳过整个 Agent（本章已做：工具为空，但仍有主模型调用）；
- 评估与改写用更小/更快的模型（当前共用 `MODEL_NAME`）；
- 把"两条制度对比"这类问题拆成两次单问，而不是让 Agent 在一次里查两轮；
- 对高频问题做缓存（本章未实现）。

### 7.8 方舟适配清单（只改 env）

| 变量 | 方舟建议 | 说明 |
|---|---|---|
| `OPENAI_API_KEY` | 方舟 API Key | 与 DashScope Key 不通用 |
| `OPENAI_BASE_URL` | 方舟 OpenAI 兼容地址（以附录 A 为准） | 不要带多余路径 |
| `MODEL_NAME` | 支持 function calling 的模型/端点 ID | 这是本章最关键的一项 |
| `LLM_ENABLE_THINKING` | 先 `false` 跑通工具调用，再按需开 | 思考 + 工具在部分模型上不兼容 |
| `RAG_RERANK_ENABLED` | `false`（方舟主线没有 DashScope rerank） | 关掉后走 RRF 降级 |
| `EMBEDDING_*` | 按方舟 embedding 配置 | 与对话模型分开 |
| `BOCHA_API_KEY` | 可选 | 不配则联网工具返回提示 |
| `LANGSMITH_*` | 可选 | 不配不影响运行 |
| `AI_CHAT_TIMEOUT_MS` | 60000 起 | 方舟排队时适当加大 |
| `AI_QUERY_REWRITE_TIMEOUT_MS` | 15000~30000 | 评估/改写超时会降级 |

特别提醒：`RAG_RERANK_ENABLED=false` 只影响精排，不影响混合检索；关掉后 `score` 是 RRF 分，量级在 0.01~0.05，不要拿它和 rerank 的 0~1 分比较。

### 7.9 已知限制与生产化改进

这些不是"本章没写完"，而是本章代码的真实边界。写教程最忌讳把限制藏起来。

| 限制 | 代码事实 | 影响 | 改进方向 |
|---|---|---|---|
| 多轮检索不去重 | `packRetrieveResult` 只做 `offset`，没有按 `chunkId` 查重 | 同一块可能出现两次、占两个编号 | 维护 `seenChunkIds`，重复块复用旧编号或不追加 |
| `focus` 未被使用 | `rewrite_query` 回传 `focus`，但 `rewriteAfterRetrieve` 不接收 | 模型表达的"缺口"不影响改写 | 把 `focus` 拼进改写提示词 |
| 联网结果不进 `sources` | `web_search` 只返回 `ToolMessage` | 前端无法把网页和 `[n]` 关联 | 给网页单独编号，或约定"网页用链接不用 [n]" |
| 流式/非流式策略不完全一致 | 非流式 kb 不足直接固定文案；流式让模型组织语言 | 同一问题两个接口措辞不同 | 抽出共享的"不足时回答"策略 |
| `data-retrieve` 类型残留 | 类型里有，v17 不写 | 旧前端可能等不到事件 | 前端改用 `data-sources`；后续删类型 |
| `context` 每块截 800 字 | `packRetrieveResult` | 关键条款在后半段会被截掉 | 按 heading 切块、提高块质量，或按 token 预算动态截断 |
| 网页搜索无超时 | `fetch` 没有 `AbortSignal` | 网络卡住会拖住整个 Agent | 加超时与重试上限 |
| 没有联网次数上限 | 只受 `runLimit` 约束 | 模型可能多次 `web_search` | 工具闭包加 `webCount` |
| 评估是布尔，不是置信度 | `gradeSchema.relevant: boolean` | 边界问题容易非黑即白 | 加 `score: 0~1`，按阈值分流 |
| 图谱不参与 | 本章没有 `graph_search` 工具 | 关系型问题仍靠文本 | 第 18 章之后再评估是否接入 |

> 一个特别容易误判的点：`data-retrieve` 在类型里还在，但 v17 不发。你如果在旧前端上看到"检索卡片不更新"，先查前端等的是不是 `data-retrieve`；服务端应看 `data-sources`。

---

## 8. 课后练习

练习题分两类：**不改代码**（只动 env/请求）和**改代码**（在分支上做，不影响本章验收基线）。

### 8.1 不改代码：画一次请求的时间轴

挑三个问题各跑一次：

1. `SOP-HR-2026-015 里封网期请事假怎么走？`
2. `加班餐补怎么报、标准是多少？`
3. `今天人民币兑美元汇率`

填表：

| 问题 | intent | 检索次数 | 是否改写 | 是否联网 | 最终是否承认不知道 |
|---|---|---|---|---|---|
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |

判定标准：第 1 题不应联网；第 2 题应至少有一次 `ok=false`；第 3 题不应出现 `data-eval`（除非被判成 `kb_then_web`）。填不出来，回到 5.2~5.4 重看 SSE。

### 8.2 不改代码：用 `RAG_MIN_SCORE` 改变评估的输入

把 `RAG_MIN_SCORE` 从 `0.4` 调到 `0.6`（只在 rerank 生效时起作用），重启，重跑第 2 题。观察：

- `检索过滤` 日志里的 `kept` 是否变小；
- 第一次 `data-eval` 的 `reason` 是否从 `irrelevant` 变成 `empty`；
- 最终回答是否仍然是"没有"。

这个练习的目的是让你分清"召回层过滤"和"评估层判断"是两道独立的闸门：`RAG_MIN_SCORE` 在检索层丢低分块，`gradeHits` 在评估层判主题。两者都可能让 `ok=false`，但日志位置不同。

### 8.3 改代码：给多轮检索去重

在 `packRetrieveResult` 里维护一个 `Map<chunkId, index>`：

- 已见过的 `chunkId` 不再追加 `sources`，直接复用旧编号；
- `context` 里重复块可以省略，或保留但用旧编号；
- 验证：构造一个两轮都命中同一块的场景，确认 `data-sources` 无重复、回答里的 `[n]` 仍指向正确文档。

提示：`persistSources` 是数组，闭包里可以再加一个 `Map`；不要改 `ChatSource` 类型。

### 8.4 改代码：给 `web_search` 加次数上限

仿照 `retrieveCount`，在 `createTurnAgent` 的闭包里加 `let webCount = 0`：

- 每次 `web_search` 前检查 `>= 1`（或 2）；
- 超限返回 `{ error: '本轮联网最多一次', items: [] }`；
- 验证：问一个需要多次联网的问题，确认第二次调用被拦，模型仍能收尾。

### 8.5 改代码：给 Bocha 加超时

`WebSearchService.search` 的 `fetch` 目前没有超时。加：

```ts
signal: AbortSignal.timeout(8000),
```

并把 `AbortError` 转成 `{ query, items: [], error: '联网超时' }`。验证：把 `BOCHA_API_KEY` 改成一个错的域名/代理，确认 8 秒左右返回错误而不是挂死。

### 8.6 改代码：让 `focus` 真正影响改写

把 `rewrite_query` 的 `input.focus` 传进 `rewriteAfterRetrieve`，拼进 `HumanMessage`：

```text
用户问题：...
上次检索词：...
不足原因：...
希望强调的缺口：...
```

验证：问一个"两类制度对比"的问题，模型在 `focus` 里写"上次只查了差旅，这次查请假"，观察改写词是否更贴近缺口。

### 8.7 思考题：为什么不能把评估结果当"置信度"

本章的 `HitGrade` 是布尔 + 一句理由，不是 0~1 的分数。请回答：

1. 如果加一个 `score: 0~1`，阈值应该由谁定？定多少？
2. 评估模型的分数在不同问题之间可比较吗？
3. 为什么"两次检索都不切题"比"一次检索分数 0.45"更适合作为终止信号？

提示：LLM 打分没有校准（calibration），同一个 0.7 在不同问题上的含义可能完全不同；而"有没有新材料/有没有新词"是离散、可验证的信号。

### 8.8 本章小结

把这一章压缩成三句话：

1. **Agentic RAG 的核心不是"让模型自由发挥"，而是"把检索变成工具，把是否继续变成显式评估"。**
2. **循环必须有三样东西：工具 schema、结果回灌、硬终止条件。** 少一样就会退化成固定流水线或死循环。
3. **可观测性不是加分项，是 Agent 的调试基础设施。** 没有 LangSmith 时，日志 + SSE 过程条必须能还原"模型在哪一步做了什么"。

下一章 [第 18 章 · 图谱社区增强与收官](18-图谱社区增强与收官.md) 会把知识图谱的社区摘要接进来，并对全链路做一次总复盘。本章的 Agent 循环是那一步的地基：只要工具、回灌、终止三件事不变，增加一个新工具就是"再写一个 `tool()`"。

