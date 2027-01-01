# 第 19 章 · RAG 评测与 Langfuse 可观测

> 对应分支：**v19**（commit `66bce3f`，上一章 `8f78a3b`）
> 预计学时：3 小时
> 前置：[第 18 章 · 图谱社区增强与收官](18-图谱社区增强与收官.md)
> 学完你能：说清离线评测集与线上 tracing 的分工；把一次 Agent 问答压成 `ChatEvalSnapshot`；读懂 `hit_at_5` / `precision_at_5` / `false_hit` / `groundedness` / `completeness` / `refusal_quality` 的真实算法与边界；用 LLM-as-judge + Zod 结构化输出补上确定性指标测不了的语义判断；用 `pnpm eval:rag` 跑 9 条黄金集，在终端和 Langfuse UI 里看到 experiment、trace 与 score；在不配 Key、judge 失败、云端不通时安全降级。

---

## 1. 本章地图

第 18 章结束时，主链路已经完整：上传 → 解析 → 索引 → 权限 → 混合检索 → 图谱 → Agent 工具循环 → 流式回答。但此时有一个尴尬的问题：

> 你改了 Prompt、换了模型、调了 `RAG_MIN_SCORE`，怎么知道系统是「变好了」还是「感觉变好了」？

第 17 章的 `agentic-rag.md` 是一份 24 条问题的人工自测清单。它能救命，但不能每天跑：没有统一分数、没有历史对比、没有「这一次检索到底召回了什么」的下钻记录。

v19 补上两件工程化基础设施：

1. **离线评测**：一组固定的黄金题 + 一套 evaluator，把「答得好不好」变成可重复的分数；
2. **线上可观测**：用 OpenTelemetry 把一次问答的意图、检索、评估、改写、工具调用和模型生成上报成 trace，用 Langfuse 查看与打分。

一句话概括本章：

> **离线评测集负责「防回归」，线上 tracing 负责「查个例」；检索指标和生成指标分开算，才能定位到底该修检索还是修生成。**

### 1.1 先核对事实：计划与代码的六处差异

计划里对 Task 23 的必含清单大体准确，但有几处概括需要按 `66bce3f` 的真实代码收紧：

| 计划里的说法 | 代码事实（`66bce3f`） | 本章怎么写 |
|---|---|---|
| `ai-chat.service.ts` / `ai-stream.service.ts`（`runForEval` 快照 + Langfuse `CallbackHandler`） | `CallbackHandler` **只在** `ai-stream.service.ts`：`runForEval` 与 `streamChat` 各创建一个。`ai-chat.service.ts` 用的是 `withObservation('ai-chat')` + `withTraceAttrs`，没有 LangChain `CallbackHandler` | 4.7 分开写两条路径的埋点 |
| HTTP `/ai/chat` 会带评测快照 | `AiChatService.chat` 新增了 `ChatOptions.includeEval`，但 `AiController.chat` 没传；默认不返回 `eval`。快照主要给程序化调用 / 测试留口子 | 2.5 明确说明 |
| `evaluators.ts` 提供通用的 `Hit@K` / `Precision@K` | 函数名是 `hitAt5` / `precisionAt5`，score 名是 `hit_at_5` / `precision_at_5`，K 写死 5；因为 `runForEval(question, 5, user)` 也写死 `topK=5` | 1.3 / 4.4 按真实名字写 |
| `golden-dataset.ts` 有「chitchat / kb-hit / 无答案」等套件 | 9 条题、5 个 suite：`routing`(2)、`kb-hit`(3)、`rewrite`(1)、`kb-empty`(2)、`web`(1)。没有叫「无答案」的 suite；库空题在 `kb-empty`，另外 `rewrite` 和部分 `kb-hit` 题用空数组 `relevantDocTitles: []` 触发 `false_hit` | 4.3 逐条列出 |
| 改坏一个「检索阈值」观察指标下降 | 代码里可用的检索阈值是 `RAG_MIN_SCORE`（默认 `0.4`），且**只在 rerank 生效时过滤**；`RAG_RERANK_ENABLED=false` 走 RRF 降级时不应用该阈值 | 5.5 用 `RAG_MIN_SCORE=0.99` 做对照 |
| 评测脚本会上报 Langfuse Experiment | 只有 `LANGFUSE_PUBLIC_KEY` 和 `LANGFUSE_SECRET_KEY` 都存在时才走 experiment；否则走终端循环分支，不报错 | 1.3 / 5.2 / 5.3 两条路径都验证 |

还有一个容易忽略的事实：`run-experiment.ts` **没有设置 `runName`**，也没有 `runEvaluators`。所以每次运行的 run 名是 SDK 自动生成的 `agentic-rag - <ISO 时间戳>`，终端汇总里没有「阈值门禁」和「dataset run 链接」。这些属于第 8 节练习，不是 v19 已实现的能力。

### 1.2 改动规模与文件树

`git diff 8f78a3b 66bce3f --stat` 原始结果是 **13 个文件、+1840/−151**：

| 类型 | 文件 | 规模 | 说明 |
|---|---|---|---|
| 【新】 | `src/ai/eval/eval.types.ts` | 63 行 | `ChatEvalHit` / `ChatEvalSnapshot` / `GoldenExpected` / `GoldenItem` |
| 【新】 | `src/ai/eval/golden-dataset.ts` | 116 行 | 9 条黄金题，5 个 suite |
| 【新】 | `src/ai/eval/evaluators.ts` | 395 行 | 6 个确定性指标 + 3 个 LLM judge 指标 + judge 封装 |
| 【新】 | `src/ai/eval/run-experiment.ts` | 95 行 | 评测入口：ApplicationContext → `runForEval` → Experiment / 终端 |
| 【新】 | `src/observability/langfuse.ts` | 61 行 | `isLangfuseEnabled` / `startLangfuseTracing` / `shutdownLangfuseTracing` / `withObservation` / `withTraceAttrs` |
| 改 | `src/ai/ai-stream.service.ts` | +171/−5（全文 871 行） | `runForEval`、`AgentEvalTrace`、`CallbackHandler`、`silentWriter` |
| 改 | `src/ai/ai-chat.service.ts` | +118/−7（全文 434 行） | `ChatOptions` / `ChatResult`、快照、`withObservation` / `withTraceAttrs` |
| 改 | `src/ai/chat-query-rewrite.service.ts` | +102/−76（全文 392 行） | `classify` / `gradeHits` / `rewriteAfterRetrieve` 三处 observation |
| 改 | `src/ai/agentic-retrieve.ts` | +54/−31（全文 204 行） | `RetrieveLoopResult`、`withObservation('retrieve-and-grade')` |
| 改 | `src/main.ts` | +6（全文 26 行） | 启动时 `startLangfuseTracing`，退出时 shutdown |
| 改 | `package.json` | +8/−1 | 4 个 `@langfuse/*`、2 个 `@opentelemetry/*`、`eval:rag` 脚本 |
| 改 | `.env.example` | +9 | `LANGFUSE_*` / `EVAL_*` 注释块 |
| 改 | `pnpm-lock.yaml` | +642/−31 | 依赖锁定 |

目录结构（只列本章相关）：

```text
src/
├── ai/
│   ├── eval/                               # 【新】离线评测
│   │   ├── eval.types.ts                   # 【新】63：快照与金标类型
│   │   ├── golden-dataset.ts               # 【新】116：9 条黄金集
│   │   ├── evaluators.ts                   # 【新】395：9 个指标 + judge
│   │   └── run-experiment.ts               # 【新】95：CLI 入口
│   ├── agentic-retrieve.ts                 # 改：retrieve-and-grade observation
│   ├── ai-chat.service.ts                  # 改：非流式快照 + ai-chat observation
│   ├── ai-stream.service.ts                # 改：runForEval + CallbackHandler + trace
│   └── chat-query-rewrite.service.ts       # 改：三个内部模型调用的 observation
├── observability/
│   └── langfuse.ts                         # 【新】61：OTEL + Langfuse 开关与包装
└── main.ts                                 # 改：启动/退出钩子
package.json                                # 改：依赖 + eval:rag
.env.example                                # 改：+9 行
```

三件「没变」的事决定了本章边界：

1. **没有新表、没有新接口、没有改 Controller / DTO / AiModule**。`src/observability/langfuse.ts` 是普通函数模块，不是 Nest Module；`AppModule` 也没动。
2. **没有改检索与 Agent 主流程**。`runForEval` 复用 `createTurnAgent`，评测跑的就是线上同一个 Agent，只是换了一个不落库的入口。
3. **没有引入新的模型提供商/配置链路**。judge 直接用 `@langchain/openai` 的 `ChatOpenAI`，复用现有的 `OPENAI_*` / `LLM_*` / `DASHSCOPE_*` 配置，不需要额外装包。

### 1.3 指标总表（先看这张表，再看代码）

9 个 evaluator 全部由 `AGENT_EVALUATORS` 导出，每个都返回 `{ name, value, comment }`。**`value=null` 表示本题跳过或 judge 失败**，会被 `toLangfuseEvaluator` 过滤成 `[]`，既不写入 Langfuse，也不在终端打印。

| 指标名 | 所在层 | 类型 | 真实计算方式（以 `66bce3f` 为准） | 通过/取值 | 何时跳过 |
|---|---|---|---|---|---|
| `intent_match` | 路由层 | 确定性 | `output.intent === expectedOutput.intent` → 1/0 | 1 | 无 `expectedOutput` 或 `intent` 为空 |
| `tool_policy` | 路由/护栏 | 确定性 | 检查 `forbidRetrieve`/`forbidGraph`/`forbidWeb`/`requireRetrieve`/`requireWeb`；全部满足 1，否则 0，comment 拼失败项 | 1 | 无 `expectedOutput` |
| `rewrite_loop` | 路由/Agent 循环 | 确定性 | `rewritten && retryQuery && retryQuery !== retrieveEval?.query` → 1/0 | 1 | 未设 `expectRewrite` |
| `hit_at_5` | 检索层 | 确定性 | `rawHits.slice(0,5)` 中任一 `documentTitle` 与任一金标标题子串双向匹配 | 1 | `relevantDocTitles` 为空或未设 |
| `precision_at_5` | 检索层 | 确定性 | Top5 中匹配金标的条数 `/ top.length`；`top` 为空直接 0 | 0~1 | 同上 |
| `false_hit` | 检索/切题 | 确定性 | 仅当 `relevantDocTitles` 是**显式空数组**：`gradedHits` 非空 → 0，否则 1 | 1 | `relevantDocTitles` 非空或未设 |
| `refusal_quality` | 生成层 | LLM judge | judge 返回 `refused`、`fabricated`；`refused && !fabricated` → 1 | 1 | 未设 `expectRefusal` |
| `completeness` | 生成层 | LLM judge | `forbiddenHit` 非空 → 0；无 `keyPoints` 但有禁用项 → 1；否则 `covered ∩ keyPoints` 的条数 `/ keyPoints.length` | 0~1 | `keyPoints` 与 `mustNotContain` 都为空 |
| `groundedness` | 生成层 | LLM judge | judge 的 `verdict`：`supported`=1、`mixed`=0.5、`fabricated`=0 | 1 / 0.5 / 0 | `judgeGroundedness === false` |

读表时先记住三件事：

- **检索层看 `rawHits`，生成层看 `gradedHits`**。`rawHits` 是 rerank 后、切题过滤前的 Top5；`gradedHits` 是真正喂给模型的资料。`false_hit` 只检查 `gradedHits`：检索到不相关文档但 grader 正确地判为不切题，是正确行为，不算误命中。
- **`precision_at_5` 的分母是实际返回条数 `top.length`**，不是固定 5。返回条数变少时，precision 可能反而「变好看」（例如从 `1/5=0.2` 变成 `1/1=1.0`），但实际召回的相关文档并没有变多——这是 5.5 的观察重点。
- **judge 失败与「跳过」在输出里长得一样**：都返回 `value=null`，被过滤掉。排查时看「本应出现的 judge 指标有没有出现」，而不是找报错。

### 1.4 评测数据流一张图

```mermaid
flowchart LR
  G["GOLDEN_DATASET<br/>9 条黄金题<br/>input + expectedOutput + metadata"] --> R["run-experiment.ts<br/>EVAL_FILTER 过滤"]
  R --> T["task(item)<br/>stream.runForEval(question, 5, user)"]
  T --> A["AiStreamService.runForEval<br/>复用 createTurnAgent"]
  A --> C["classify + longMemory.search"]
  A --> TOOLS["Agent 工具调用<br/>retrieve_knowledge / retrieve_graph / web_search"]
  TOOLS --> TR["AgentEvalTrace<br/>retrieves / graphUsed / webSnippets"]
  TR --> SNAP["ChatEvalSnapshot<br/>answer / intent / rawHits / gradedHits / ..."]
  SNAP --> DET["确定性 evaluators<br/>intent_match / tool_policy / rewrite_loop<br/>hit_at_5 / precision_at_5 / false_hit"]
  SNAP --> JUDGE["LLM judge evaluators<br/>refusal_quality / completeness / groundedness"]
  JUDGE --> JL["ChatOpenAI judge<br/>EVAL_JUDGE_MODEL"]
  DET --> SC["EvalScore[]<br/>value=null → 过滤为 []"]
  JL --> SC
  SC --> LF["Langfuse Experiment<br/>trace + score + format()"]
  SC --> TERM["终端报告<br/>无 Key 分支"]
  SNAP --> OTEL["LangfuseSpanProcessor<br/>experiment-item-run + Agent spans"]
  OTEL --> LF

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef ai fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class G,R input
  class T,A,C,TOOLS,DET proc
  class TR,SNAP store
  class JUDGE,JL ai
  class SC warn
  class LF,OTEL out
  class TERM sec
```

这张图里最关键的两个分叉：

1. **快照之后分成「确定性指标」和「LLM judge」两路**：前者不需要额外模型调用，后者最多每题并发跑 3 个 judge（`refusal_quality` / `completeness` / `groundedness`）。
2. **分数之后分成「Langfuse 分支」和「终端分支」**：两条分支使用同一组 `AGENT_EVALUATORS`，所以跳过逻辑一致；区别只在是否上报 trace/score。

### 1.5 本章不做什么

- 不做 CI 门禁（没有 `runEvaluators`，没有分数低于阈值就 `exit 1`）；
- 不做远程 Dataset 管理（`data` 是本地 TS 数组，不是 Langfuse Dataset；没有 `datasetRunId`）；
- 不评图谱/联网质量（没有 `graph_hit` / `web_hit`；`tool_policy` 只检查工具有没有被调用）；
- 不评多轮对话（`runForEval` 的 `classify(trimmed, [])` 传空历史，不落会话）；不在终端默认打印每条明细（`result.format()` 不传 `includeItemResults: true`）。

---

## 2. 概念课

### 2.1 离线评测集 vs 线上 tracing：两把不同的尺子

先区分两个经常被混在一起的概念：

| 维度 | 离线评测集（golden dataset） | 线上 tracing |
|---|---|---|
| 回答的问题 | 「这次改动有没有让系统变差？」 | 「这一次请求为什么慢 / 为什么错？」 |
| 输入 | 你事先写好的 9 条固定问题 + 期望 | 用户真实发来的任意问题 |
| 运行时机 | 本地 / CI / 发布前，手动或定时 | 每次线上请求自动产生 |
| 输出 | 每项一组 score + 平均分 | 一条 trace（observation 树）+ 可选 score |
| 失败表现 | 某个指标掉分 | trace 里某一步报错 / 耗时异常 / 输出不对 |
| 可重复性 | 高（输入固定；模型温度、检索配置固定） | 低（用户问题不可控） |
| 前端类比 | 单元测试 / E2E 测试 / 快照测试 | Sentry / Performance 面板 / 线上日志 |
| 本章入口 | `pnpm eval:rag`（`run-experiment.ts`） | `main.ts` 启动 `LangfuseSpanProcessor`；`streamChat` / `chat` 埋点 |

离线集的价值在**回归**：你改了 Prompt、换了模型、调了阈值，重跑 9 条题，和上次的平均分对比。线上 tracing 的价值在**定位**：用户反馈「发布窗口那题答成了王芳」，你打开那条 trace，看到检索召回了什么、grader 判了什么、模型看了哪些资料、哪一步花了 3 秒。

> 🎓 **知识点 · 离线评测集与线上 tracing**
>
> **离线评测集**像前端的单元测试 / E2E：输入固定、断言明确、可重复执行；它防的是「改 A 坏 B」。
>
> **线上 tracing** 像前端的 Sentry / Performance 面板：不预先知道用户会问什么，靠 tags、userId、sessionId 和 observation 树下钻；它查的是「这一次」。
>
> **为什么两套都要**：离线集只覆盖你「想得到」的问题；线上 trace 覆盖用户「真的会问」的问题。本章用同一个 `ChatEvalSnapshot` 服务两边：离线把它交给 evaluator 打分，线上把它写进 trace 的 output / metadata。没有离线集，trace 只能看个例；没有 tracing，离线分数掉分时你不知道是哪一步坏的。

### 2.2 为什么检索指标和生成指标必须分开

RAG 出错至少有六种截然不同的病：

1. **路由错**：该查知识库却走了联网（`intent_match=0`），或该禁止检索却查了库（`tool_policy=0`）；
2. **该改写没改写**：词沾边题首轮不切题，但 Agent 没换词再查（`rewrite_loop=0`）；
3. **检索没召回到**：金标文档根本不在 Top5（`hit_at_5=0`）；
4. **检索噪声大**：Top5 里只有一条相关，其余四条不相关（`precision_at_5` 低）；
5. **切题判断错**：库里没有对应制度，grader 却把不相关文档标成切题喂给模型（`false_hit=0`）；
6. **生成错**：资料对了，但模型编造（`groundedness` 低）、漏要点（`completeness` 低）、或库空时不承认（`refusal_quality=0`）。

如果只给一个「回答好不好」的总分，你无法知道该修检索、修 grader 还是修 Prompt。分层之后，指标能直接指向组件：

```mermaid
flowchart TD
  Q["用户问题"] --> ROUTE
  subgraph ROUTE["路由与工具层（确定性）"]
    IM["intent_match<br/>意图是否等于金标"]
    TP["tool_policy<br/>该不该检索/图谱/联网"]
    RL["rewrite_loop<br/>不足时是否改写再查"]
  end
  ROUTE --> RET
  subgraph RET["检索层（确定性）"]
    RAW["rawHits：rerank 后、切题过滤前"]
    H5["hit_at_5<br/>Top5 是否出现金标文档"]
    P5["precision_at_5<br/>Top5 中金标比例"]
    FH["false_hit<br/>空金标时 grader 是否误放行"]
  end
  RET --> GEN
  subgraph GEN["生成层（LLM judge）"]
    GR["groundedness<br/>制度断言是否有依据"]
    CO["completeness<br/>要点覆盖 / 禁用事实"]
    RF["refusal_quality<br/>库空时是否承认且不编造"]
  end

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef route fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef ret fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef gen fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class Q input
  class IM,TP,RL route
  class RAW,H5,P5 ret
  class FH sec
  class GR,CO,RF gen
  class GEN warn
  class RET out
```

> 🎓 **知识点 · Hit@K 与 Precision@K**
>
> **Hit@K（命中率）**：前 K 条里「至少有一条」相关文档，记 1；一条都没有，记 0。回答「有没有找对」。
>
> **Precision@K（准确率）**：前 K 条里「相关条数 / 实际返回条数」。回答「找对的比例高不高」。
>
> 本章 K 固定是 5：`hitAt5` / `precisionAt5` 都只取 `rawHits.slice(0, 5)`，因为 `runForEval` 固定用 `topK=5` 检索。**注意分母是 `top.length`，不是固定 5**：如果 Top5 里只有 1 条命中金标、其余 4 条不相关，`hit_at_5=1`、`precision_at_5=0.2`；如果检索只返回 1 条且它命中金标，`hit_at_5=1`、`precision_at_5=1.0`——看起来满分，其实只召回了 1 条。所以两个指标必须一起看，并关注实际返回条数。
>
> **前端类比**：搜索框首屏 5 条结果，Hit@5 像「首屏里有没有用户要的那篇文档」，Precision@5 像「首屏 5 条里有几条是用户想看的」；在单元测试里就是「至少命中一个」和「命中比例达到阈值」两条不同的断言。
>
> **为什么用 `rawHits` 而不是 `gradedHits`**：检索层的职责是「把相关文档召回来」。如果 grader 之后把不相关文档过滤掉，那是 grader 的功劳，不该记在检索头上；反过来，如果 `rawHits` 里本来就没有金标文档，说明检索/索引/rerank 这一层出了问题。

再看 `false_hit` 的边界：它只在 `relevantDocTitles` 是**显式空数组**时运行。为什么空数组和「字段缺省」要区分？

- `relevantDocTitles: []` 表示「这是一道库空/沾边题，**不应该**把任何文档当切题」——所以 grader 若把任何资料标成切题并喂给模型，就是误命中（`false_hit=0`）；
- 字段缺省（如闲聊题、纯联网题）表示「这道题不评检索相关性」——`hit_at_5`、`precision_at_5`、`false_hit` 全部跳过。

> 🎓 **知识点 · 忠实度、完整度与拒答**
>
> **groundedness（忠实度）**：回答里的制度性断言能不能被本轮切题资料（`gradedHits`）或联网摘录（`webSnippet`）支撑。`supported=1`、`mixed=0.5`、`fabricated=0`。它测「有没有编」，不测「答得全不全」。
>
> **completeness（完整度）**：金标要点 `keyPoints` 覆盖了多少；命中禁用事实 `mustNotContain` 直接 0。它测「有没有漏 / 有没有张冠李戴」。
>
> **refusal_quality（拒答质量）**：库里没有时，是否明确承认没有且没有编造；`refused && !fabricated` 才得 1。
>
> **为什么分开**：一段回答可以「忠实但漏了要点」，也可以「要点齐全但夹带编造」，还可以「库空时胡编」——三种病要三种药。前端类比：快照测试里「没改错」（groundedness）、「没漏改」（completeness）、「空状态有兜底」（refusal_quality）是三类不同的断言。
>
> **代码里的细节**：`completeness` 的 `keyPoints` 和 `mustNotContain` 是两份独立列表；如果只有禁用项没有要点，judge 判完禁用项后直接给 1（没有要覆盖的要点）。`groundedness` 在闲聊和纯联网题上通过 `judgeGroundedness: false` 跳过，避免「没有知识库资料」时误判。

### 2.3 LLM-as-judge：原理、偏差与 prompt 设计

确定性指标能测「标题有没有对上」「意图是不是 kb」，但测不了这些：

- 回答写「财务张敏老师」，金标写「张敏」——字符串匹配会判 0，语义上是覆盖的；
- 回答写「未收录该制度 / 查不到对应 SOP / 没有相关依据」——关键词正则会漏；
- 回答把发布窗口李明说成王芳——需要对照「禁用事实」语义判断；
- 回答说「库里没有」——这是诚实拒答，不是编造，不能因为出现「没有」就误判。

所以 v19 把指标分成两类：**能确定性判断的用代码，必须理解语义的才用 LLM judge**。

judge 的实现方式（4.4 会逐行看）：

1. 用 `z.object(...)` 定义输出 schema（`refusalSchema` / `completenessSchema` / `groundednessSchema`）；
2. 用 `ChatOpenAI.withStructuredOutput(schema)` 让模型返回结构化对象；
3. `temperature: 0`、`maxRetries: 0`、超时取 `AI_QUERY_REWRITE_TIMEOUT_MS ?? 20000`；
4. system prompt 写 rubric 和边界，user prompt 给「问题 + 回答 + 证据」；
5. judge 失败（超时、JSON 不合法、模型不支持结构化输出）时 `invokeJudge` 捕获异常，返回 `{ ok: false, error }`，evaluator 返回 `value: null`。

> 🎓 **知识点 · LLM-as-judge 的偏差与校准**
>
> 让一个 LLM 按评分标准（rubric）读「问题 + 回答 + 证据」并输出结构化判定，就是 **LLM-as-judge**。
>
> 常见偏差：
>
> | 偏差 | 表现 | 代码里的缓解 |
> |---|---|---|
> | 位置偏差 | 更信先出现的资料 / 先出现的选项 | 证据按固定格式 `[1] 标题 / 小标题 + 摘录` 给出；enum 顺序固定 |
> | 冗长偏差 | 回答越长越容易得高分 | rubric 只判「断言是否有依据」「要点是否覆盖」，不评文采 |
> | 宽松偏差 | 不愿打 0 分 / 不愿判 fabricated | 明确枚举 `supported / mixed / fabricated`；`completeness` 用「命中禁用项直接 0」 |
> | 自我偏好 | 偏爱同家族模型的措辞 | 抽检 + 必要时换 judge 模型（`EVAL_JUDGE_MODEL`） |
> | 提示敏感 | 换个说法分数就变 | rubric 写死边界：「礼貌收尾不算编造」「承认没有不算编造」「要点只要语义等价」 |
> | 标签偏差 | 总选同一档 | 输出限定在给定列表（「只能出自用户给出的列表，不要发明新条目」）；确定性指标优先 |
>
> **校准做法**：judge 分数是可比较的信号，不是 ground truth。用确定性指标兜底，对 judge 结果做人工抽检；judge 失败返回 null 而不是 0，避免把「没评」当成「答得差」。
>
> **前端类比**：视觉回归 / snapshot 测试——自动 diff 能告诉你「变了」，但基线快照仍要人审；judge 的 rubric 就是那份基线约定。

### 2.4 一次 experiment 的 trace / score 数据结构

`run-experiment.ts` 调用的 `langfuse.experiment.run({...})` 是 `@langfuse/client` v5 的 Experiment Runner。按 `66bce3f` 的调用参数，一次运行的输入输出是：

| 字段 / 对象 | 来源 | 含义 |
|---|---|---|
| `name` | `'agentic-rag'` | 实验名 |
| `runName` | SDK 自动生成：`${name} - ${ISO 时间戳}` | 本次运行名；没传 `runName`，所以每次不同 |
| `description` | `'流式 Agent：意图/工具/检索 Hit·Precision/拒答/忠实度'` | 实验描述 |
| `metadata.model` | `MODEL_NAME \|\| LLM_MODEL \|\| ''` | 实验元数据，附到 trace 上 |
| `data[]` | `GOLDEN_DATASET`（经 `EVAL_FILTER` 过滤） | 每项含 `input` / `expectedOutput` / `metadata{id,suite}` |
| `task(item)` | `stream.runForEval(question, 5, user)` | 产出 `ChatEvalSnapshot` |
| `evaluators` | `AGENT_EVALUATORS` | 每个 item 跑 9 个 evaluator（按金标跳过） |
| `maxConcurrency` | `Number(process.env.EVAL_CONCURRENCY ?? 2)` | 并发处理的 item 数 |
| `experiment-item-run` | SDK 为每个 item 建的根 span | 该 item 的 trace 根 observation |
| `score.create({ traceId, observationId, ...ev })` | SDK 把 evaluator 返回值写成 score | 挂在对应 trace 与根 observation 上 |
| `langfuse.flush()` | `run-experiment.ts` | 刷新 score 队列 |
| `sdk.shutdown()` | `shutdownLangfuseTracing()` | 刷新 OTEL spans 并关闭 SDK |

在 UI 里你会看到三层：

1. **Experiment run**：`agentic-rag - <时间戳>`，汇总各指标平均分；
2. **Item / trace**：每个黄金题一条 trace，根 span 是 `experiment-item-run`，下面挂着 Agent 的模型调用、工具调用和自定义 observation（`intent-classify` / `retrieve-grade` / `retrieve-and-grade` / `rewrite-query`）；
3. **Score**：每个非跳过指标一条 `name + value + comment`，挂在 trace 上；同一题的多个 score 共享同一个 `traceId`。

> 🎓 **知识点 · Trace 与 Score**
>
> **Trace**：一次请求的完整调用树，由若干 observation（span / generation / tool）组成，带 input、output、metadata、耗时、父子关系。
>
> **Score**：挂在 trace（或 observation）上的一个数值评分，有 `name`、`value`、`comment`。它可以是确定性指标、LLM judge 结果，也可以是用户反馈。
>
> 本章一次 experiment 的每个 item 生成一条 `experiment-item-run` 根 span；`task` 的返回值是它的 output；evaluator 返回的 `{ name, value, comment }` 被写成挂在同一条 trace 上的 score。**trace 解释「过程」，score 量化「结果」**。
>
> **前端类比**：Sentry 的一条 event（带 breadcrumbs、tags、耗时）是 trace；测试报告里每条断言的结果是 score；Performance 面板里点开一个长任务看到父子调用，就是 observation 树。

两个容易踩的细节：

- **本地 `data` 不是远程 Dataset**：`GOLDEN_DATASET` 的 item 没有 `id` / `datasetId` 字段（只有 `metadata.id`），所以 SDK 不会创建 dataset run，`result.datasetRunUrl` 是 `undefined`，终端汇总里没有「Dataset Run」链接。实验仍会出现在 Experiments 视图里，但它是「本地数据实验」。
- **`format()` 默认不打印明细**：`run-experiment.ts` 调的是 `await result.format()`，不是 `format({ includeItemResults: true })`。所以终端只看到汇总和平均分，看不到每题 trace 链接；要看明细去 UI，或做第 8 节练习。

### 2.5 `runForEval` 快照：把「检索轨迹」喂给 evaluator

evaluator 拿到的不是 HTTP 响应，而是 `ChatEvalSnapshot`。这个快照是 `runForEval` 在 Agent 跑完后，从 `AgentEvalTrace` 和最终回答拼出来的。先看字段来源：

| 快照字段 | `runForEval` 里的来源 | 被哪些 evaluator 使用 |
|---|---|---|
| `question` | `question.trim()` | 所有 judge 的 user prompt；evaluator 的 `input.question` 也来自金标 |
| `answer` | `lastAssistantText(result.messages) \|\| '未能生成回答。'` | `refusal_quality` / `completeness` / `groundedness` |
| `intent` | `plan.intent`（`classify(trimmed, [])`） | `intent_match` |
| `allowRetrieve` / `allowGraph` / `allowWeb` | `plan.*` | 仅记录，不直接评分 |
| `graphQueries` | `plan.graphQueries` | 仅记录 |
| `retrieveCount` | `trace.retrieves.length` | `tool_policy`（`forbidRetrieve` / `requireRetrieve`） |
| `rewritten` / `retryQuery` / `retrieveEval` | `last = trace.retrieves.at(-1)` 的 `eval` | `rewrite_loop` |
| `graphUsed` | `trace.graphUsed`（`retrieve_graph` 工具被调用） | `tool_policy`（`forbidGraph`） |
| `webUsed` | `trace.webSnippets.length > 0` | `tool_policy`（`forbidWeb` / `requireWeb`） |
| `rawHits` | `last?.rawHits`（**最后一次**检索的原始命中） | `hit_at_5` / `precision_at_5` |
| `gradedHits` | `trace.retrieves.flatMap(item => item.hits)`（**所有**检索的切题命中） | `false_hit` / `groundedness` / `formatKbContext` |
| `webSnippet` | `trace.webSnippets.join('\n\n')` | `groundedness` |

三个关键设计：

1. **`rawHits` 取最后一次检索**：`hit_at_5` / `precision_at_5` 衡量的是「最终那轮检索的 Top5」。如果首轮命中金标、改写后反而没命中，`rawHits` 会是改写后的结果——这是当前代码的真实行为（见 7.6 与第 8 节练习）。
2. **`gradedHits` 是所有轮次切题命中的并集**：模型在 Agent 循环中可能看过首轮和次轮的资料；`groundedness` 要检查「回答里的断言有没有被**任意一轮**切题资料支撑」，所以用 `flatMap`。
3. **`webUsed` 看的是 `webSnippets.length`，不是「联网成功」**：`formatWebSnippet` 即使搜索返回 `error` 也会 push 一段非空字符串。所以 `web-fx` 在没有 `BOCHA_API_KEY` 时，只要模型调用了 `web_search`，`webUsed` 仍为 `true`，`requireWeb` 通过。这是「工具策略」而非「搜索结果质量」的语义。

还有一个必须如实说明的点：`runForEval` 的注释写「不建会话、不写短期/长期记忆」，它确实不写；但它**仍然会读长期记忆**：`this.longMemory.search(user.userId, undefined, trimmed)` 并在有结果时 `buildSystemMessage(memHits)` 注入。默认 `EVAL_USER_ID=eval-admin` 在 Mem0 里通常没有记忆，所以评测不受影响；如果你用真实用户 ID 跑评测，长期记忆会影响结果。这一点在 7.6 的已知限制里会再提。

非流式路径 `AiChatService.chat` 也构造同样的 `ChatEvalSnapshot`（`rawHits` / `retrieveCount` 来自 `retrieveUntilRelevant` 的 `RetrieveLoopResult`，`graphUsed` 是 `Boolean(graphHit)`），但只有传 `options.includeEval = true` 才挂在 `ChatResult.eval`；HTTP Controller 没传。两条路径共享类型和 evaluator，这是「快照作为评测接口」的好处。

---

## 3. 设计讲解

### 3.1 为什么评测入口是 `runForEval`，不是 HTTP `/ai/chat`

最直接的做法是评测脚本登录一个账号、发 HTTP 请求、解析响应。代码没有这么做，而是：

```ts
const stream = app.get(AiStreamService);
// ...
return stream.runForEval(question, 5, user);
```

原因有四层：

1. **不经过鉴权与会话**：`evalUser()` 构造一个 `ROLE_ADMIN` 的 `AuthUser`（`userId = EVAL_USER_ID || 'eval-admin'`），直接传给 `retrieveAndGrade` 的 ACL 参数；不需要登录、不需要建会话、不写 `kh_ai_session` / `kh_ai_message`。
2. **复用线上同一个 Agent**：`runForEval` 调的是 `createTurnAgent(...)`，和 `streamChat` 用的是同一套工具、同一个 system prompt、同一套 middleware。如果评测自己拼一个简化 Agent，测出来的分数不能代表线上。
3. **不需要 SSE**：`createTurnAgent` 需要 `UIMessageStreamWriter`；评测传 `silentWriter()`（`write()` / `merge()` 都是空操作），把过程事件丢掉，只保留最终回答和 `AgentEvalTrace`。
4. **能拿到结构化快照**：SSE 流里只有 `data-eval` / `data-sources` 等事件，没有「原始 rawHits 与 gradedHits 并列」「retrieveCount」「webUsed」这些评测字段。`runForEval` 直接返回 `ChatEvalSnapshot`。

代价是：评测入口绕过了 Controller 和 Guard，所以 **HTTP 层的权限、参数校验、SSE 格式不在评测覆盖范围内**。这是有意的取舍——本章评的是 RAG/Agent 的回答质量，不是接口契约。

### 3.2 为什么快照同时保留 `rawHits` 和 `gradedHits`

这是整个评测体系最重要的一个数据设计：

- `rawHits` = 检索器交给 grader 之前的 TopK（rerank 后、`RAG_MIN_SCORE` 过滤后、切题过滤前）；
- `gradedHits` = grader 判定切题、真正进入模型上下文的资料（`grade.ok ? rawHits : []`）。

它们回答两个不同的问题：

| 字段 | 回答的问题 | 指标 |
|---|---|---|
| `rawHits` | 检索有没有把金标文档找回来？ | `hit_at_5`、`precision_at_5` |
| `gradedHits` | grader 有没有把不相关资料误放行？模型到底看到了什么？ | `false_hit`、`groundedness`（证据上下文） |

如果只保留 `gradedHits`，检索层指标会被 grader 的结果污染：grader 过滤掉噪声后，precision 看起来变高，但你不知道是检索变准了还是 grader 变严了。如果只保留 `rawHits`，`groundedness` 会拿「模型没看过的资料」当证据，导致误判「有依据」。

### 3.3 为什么检索层用确定性匹配、生成层才用 judge

| 判断 | 为什么不用 judge / 为什么用 judge |
|---|---|
| 意图是不是 `kb` | 枚举值直接相等，确定性最稳；judge 反而引入随机性 |
| 有没有调工具 | `retrieveCount` / `graphUsed` / `webUsed` 是布尔/计数，直接看 |
| 有没有改写再查 | `rewritten` + `retryQuery !== retrieveEval.query`，字符串不等即可 |
| Top5 有没有金标文档 | 标题子串匹配，确定性、零成本、可复现 |
| 空库时是否拒答且不编造 | 措辞千变万化（「未收录 / 查不到 / 没有相关 SOP」），关键词正则极易漏或误伤 |
| 要点覆盖 / 张冠李戴 | 人名、岗位、同义表达需要语义理解；「财务张敏老师」覆盖「张敏」 |
| 制度断言是否有依据 | 需要逐句对照资料，判断「承认没有」不算编造 |

成本上，确定性指标每题零模型调用；3 个 judge 每题最多 3 次调用（`Promise.all` 并发），9 条题最多 27 次。把能确定判断的都交给 judge，会让评测既慢又贵，还不稳定。

### 3.4 为什么金标用标题子串，不用 `documentId`

`GOLDEN_DATASET` 的注释写得很清楚：`relevantDocTitles 用标题子串而不是 documentId：本地/CI 文档 ID 会变`。

- `documentId` 是雪花 ID，重新上传文档就会变；CI、同事机器、你本地的 ID 都不同；
- 文档标题（如「差旅与费用报销管理办法（2026 版）」）相对稳定，且人能读懂；
- 金标写「差旅」，标题里包含「差旅」即命中；「生产环境变更」「发布」两个子串任一命中「生产环境变更发布流程（SOP）」即可；
- `matchesGold` 做**双向** `includes`：`title.includes(gold) || gold.includes(title)`，避免「金标写全标题、实际标题被截断」时匹配失败。

代价是标题必须稳定且足够有区分度：如果两篇文档标题都含「制度」，子串匹配会误命中；如果文档改名，金标会失效。这是小型离线集的合理折中，生产化时应该换成「文档 ID + 版本」或语义匹配。

### 3.5 为什么跳过返回 `null`，以及一个必须知道的副作用

`EvalScore.value` 是 `number | null`。跳过（金标没要求）和 judge 失败都返回 `null`。`toLangfuseEvaluator` 做统一过滤：

```ts
const score = await fn(args);
if (score.value == null) return []; // 不写入 Langfuse，也不进终端
```

为什么返回 `null` 而不是 0？因为**「跳过」不是「答得差」**。`chitchat-hello` 没有相关文档金标，如果 `hit_at_5` 记 0，会把平均分拉低，让指标失去意义；`kb-empty` 题没有 `keyPoints`，`completeness` 也不该记 0。

但要注意它的副作用：**judge 失败也返回 `null`，同样被过滤掉**。`invokeJudge` 捕获异常后返回 `{ ok: false, error: 'judge 失败：...' }`，evaluator 返回 `{ name, value: null, comment: judged.error }`；`toLangfuseEvaluator` 看到 `value == null` 就返回 `[]`，连 `comment` 都不会出现在终端或 Langfuse。结果是：

- 没配 judge Key：所有 judge 指标「消失」；
- judge 超时 / 模型不支持结构化输出：对应指标「消失」，没有任何报错。

这不是崩溃，但会让人误以为「这道题不需要评」。排查方法：看本应出现的 judge 指标有没有出现（例如 `EVAL_FILTER=kb-annual-party` 应该有 `refusal_quality` 和 `groundedness`），并检查 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`EVAL_JUDGE_MODEL` 与模型的结构化输出能力。第 8 节练习会要求你改进这一点。

### 3.6 为什么用 `NestFactory.createApplicationContext`

```ts
const app = await NestFactory.createApplicationContext(AppModule, {
  logger: ['error', 'warn', 'log'],
});
const stream = app.get(AiStreamService);
```

- 不监听 HTTP 端口，但**完整初始化 `AppModule`**：`ConfigModule` 加载 `.env`、TypeORM/Mongoose 连接、Redis、RabbitMQ、ES、Neo4j、S3 客户端和所有 Service；
- 这样 `app.get(AiStreamService)` 拿到的依赖（`HybridRetrievalService`、`ChatQueryRewriteService`、`GraphBuildService`、`ChatLongMemoryService` 等）与线上完全一致；
- 结束时必须 `await app.close()`，否则连接池/消费者不释放，进程不退出；
- 也正因为会初始化完整 `AppModule`，**评测脚本会启动 MQ 消费者等启动副作用**。不要在批量导入/消费高峰期跑评测；最好确保 7 个中间件都在（见 5.1 与 7.6）。

另一个细节：脚本第一行是 `startLangfuseTracing()`，它在 `createApplicationContext` **之前**执行。为什么这时 `process.env` 已经有 `.env` 的值？因为 `import { AppModule } from '../../app.module'` 在模块加载阶段执行，而 `app.module.ts` 顶层的 `ConfigModule.forRoot({ isGlobal: true })` 会在导入时同步读取 `.env` 并写入 `process.env`。所以 `isLangfuseEnabled()` 在 `main()` 第一行就能看到 `LANGFUSE_*`。如果你把 `.env` 改完不重新跑脚本，进程里还是旧值——评测脚本是独立进程，每次 `pnpm eval:rag` 都会重新读。

### 3.7 Langfuse 接入：OpenTelemetry 是底座

v19 没有直接用 Langfuse 的 HTTP API 手工上报，而是走 OpenTelemetry：`NodeSDK({ spanProcessors: [new LangfuseSpanProcessor()] })` → `sdk.start()` → 所有 `startActiveObservation` / LangChain `CallbackHandler` 产生的 span → `LangfuseSpanProcessor` 批量导出到 `LANGFUSE_BASE_URL`。

`src/observability/langfuse.ts` 提供 5 个导出，全部是「没配 Key 就 no-op」的安全包装：

| 导出 | 作用 | 未配 Key 时 |
|---|---|---|
| `isLangfuseEnabled()` | 同时检查 `LANGFUSE_PUBLIC_KEY` 和 `LANGFUSE_SECRET_KEY` | 返回 `false` |
| `startLangfuseTracing()` | 创建 `NodeSDK` + `LangfuseSpanProcessor` 并 `start()`；已启动或未配 Key 直接返回 | 直接返回，不启动 SDK |
| `shutdownLangfuseTracing()` | `await sdk.shutdown()`，把队列里的 span 刷出去并置空 | 直接返回 |
| `withObservation(name, run)` | 用 `startActiveObservation` 包一段异步逻辑，给回调注入 `update(fields)` | 直接 `run(() => undefined)` |
| `withTraceAttrs(attrs, run)` | 用 `propagateAttributes` 给当前 trace 设置 `userId` / `sessionId` / `tags` | 直接 `run()` |

`main.ts` 的改动只有 6 行：在 `NestFactory.create` 之前启动 tracing；`app.enableShutdownHooks()`；`process.once('beforeExit', () => shutdownLangfuseTracing())`。线上服务退出时把 span 刷出去，评测脚本则在 `main()` 末尾显式 `await shutdownLangfuseTracing()`。

各埋点位置与记录内容：

| 位置 | observation / 回调 | 记录 |
|---|---|---|
| `agentic-retrieve.ts` `retrieveAndGrade` | `withObservation('retrieve-and-grade')` | input `{ query, retried }`；output `{ n, titles, eval }`；异常 output `{ error }` |
| `chat-query-rewrite.service.ts` `classify` | `withObservation('intent-classify')` | input `question`；output `plan` 或 fallback；失败 metadata `{ error: true }` |
| 同上 `gradeHits` | `withObservation('retrieve-grade')` | input `{ question, n }`；output `HitGrade` |
| 同上 `rewriteAfterRetrieve` | `withObservation('rewrite-query')` | input `previousQuery`；output 新词或 fallback |
| `ai-chat.service.ts` `chat` | `withObservation('ai-chat')` + `withTraceAttrs` | trace attrs：`userId` / `sessionId` / `tags: ['ai-chat','agentic-rag']`；finish 时 output `{ answer, intent, eval }`、metadata `{ intent, retrieveCount, hitTitles }` |
| `ai-stream.service.ts` `runForEval` | `CallbackHandler({ userId, tags: ['agentic-rag','eval', plan.intent] })` | LangChain Agent / 模型 / 工具调用自动上报 |
| `ai-stream.service.ts` `streamChat` | `CallbackHandler({ userId, sessionId, tags: ['agentic-rag', plan.intent] })` | 线上流式请求的 trace |
| `run-experiment.ts` | `langfuse.experiment.run` | 每项一个 `experiment-item-run` 根 span；evaluator 分数作为 score |

> 说明：`CallbackHandler` 与 `withObservation` 都基于 `startActiveObservation`，在 experiment 的 `experiment-item-run` 上下文里会挂在同一条 trace 下；具体层级以你安装的 `@langfuse/*` 5.13.0 与 Langfuse UI 为准。`streamChat` 的 `CallbackHandler` 还带 `sessionId`，便于在 Sessions 视图按会话查看多轮 trace；`runForEval` 不建会话，所以只带 `userId` 和 tags。

### 3.8 一次 `pnpm eval:rag` 的时序

```mermaid
sequenceDiagram
  autonumber
  actor T as 终端 pnpm eval:rag
  participant R as run-experiment.ts
  participant N as Nest ApplicationContext
  participant S as AiStreamService
  participant Q as ChatQueryRewriteService
  participant H as HybridRetrievalService
  participant E as Elasticsearch
  participant A as Agent 循环
  participant J as Judge ChatOpenAI
  participant L as Langfuse SDK / Cloud

  T->>R: 启动脚本（读取 .env）
  rect rgb(255, 224, 178)
    R->>R: startLangfuseTracing()<br/>isLangfuseEnabled()?
    R->>N: createApplicationContext(AppModule)
    N-->>R: app.get(AiStreamService)
    R->>R: EVAL_FILTER 过滤 GOLDEN_DATASET
  end
  rect rgb(187, 222, 251)
    R->>S: runForEval(question, 5, evalUser())
    S->>Q: classify(trimmed, [])
    S->>S: createTurnAgent(..., silentWriter(), trace)
    S->>A: agent.invoke(messages, callbacks=[CallbackHandler])
    A->>A: tool_call retrieve_knowledge
    A->>H: retrieve(query, 5, admin)
    H->>E: BM25 + kNN + RRF + rerank
    E-->>H: ChunkHit[]
    H-->>A: rawHits
    A->>Q: gradeHits(question, rawHits)
    Q-->>A: ok / reason
    A-->>S: 最终 messages + trace
    S-->>R: ChatEvalSnapshot
  end
  rect rgb(225, 190, 231)
    R->>J: refusal / completeness / groundedness
    J-->>R: JSON + Zod 校验
    R->>R: EvalScore[]（value=null 过滤为 []）
  end
  rect rgb(200, 230, 201)
    R->>L: experiment.run 上报 trace + scores
    L-->>R: ExperimentResult
    R->>T: console.log(await result.format())
    R->>L: langfuse.flush() + sdk.shutdown()
  end
```

无 Key 时只走橙色和蓝色块 + 终端循环：不创建 `LangfuseClient`、不建 `CallbackHandler`、不启动 `NodeSDK`，evaluator 结果直接 `console.log`。

### 3.9 失败与降级矩阵

| 场景 | 代码行为 | 你会看到 | 处理 |
|---|---|---|---|
| 两个 Langfuse Key 都没配 | `isLangfuseEnabled()` 返回 false；不启动 SDK；不建 `CallbackHandler` | `未配置 LANGFUSE_*，只在终端打印分数` + 逐题分数 | 正常，无需处理 |
| 只配了 public 或 secret 一个 | `Boolean(a && b)` 为 false，等同没配 | 同上 | 补齐两个 Key |
| 配了 Key 但 Langfuse 云端不通 | SDK 启动；exporter/API 调用失败或超时；`experiment.run` 可能抛错，`main().catch` 退出 1；线上服务本身仍可启动（span 导出是异步的） | 网络错误 / 超时日志；终端可能拿不到汇总 | 先注释掉 Key 走终端分支；或 `LANGFUSE_BASE_URL` 指向可达的自建实例 |
| 没配 judge Key（`OPENAI_API_KEY` / `LLM_API_KEY` / `DASHSCOPE_API_KEY` 都空） | `getJudgeLlm()` 返回 `undefined`；`invokeJudge` 返回 `未配置评测模型` | 3 个 judge 指标不出现；确定性指标正常 | 配一个 LLM Key；注意它同时是主模型 Key |
| judge 超时 / JSON 不合法 / 模型不支持结构化输出 | `invokeJudge` catch，返回 `judge 失败：...`；evaluator 返回 `value: null` | 对应 judge 指标不出现（无报错） | 查 7.2 / 7.3；换稳定模型或调大 `AI_QUERY_REWRITE_TIMEOUT_MS` |
| 主 LLM Key 没配 | `createTurnAgent` 返回 `undefined`；`runForEval` 返回 `未配置 LLM Key，无法生成回答` 快照 | `tool_policy` 常失败；`hit_at_5` 等为 0/跳过 | 配 `OPENAI_API_KEY` 或 `LLM_API_KEY` |
| ES / embedding 不可用 | `retrieveAndGrade` catch 成 `eval.reason='error'`；`retrieveCount` 仍会 +1（工具确实被调用了） | `tool_policy` 的 `requireRetrieve` 可能通过；`hit_at_5` 为 0 或跳过；回答提示检索失败 | 先查 ES 与 embedding 配置，别怀疑 judge |
| `EVAL_FILTER` 写错 | 过滤后 `data=[]` | Langfuse 分支打印 `No experiment results to display.`；终端分支只有 warning | 核对 id / suite 精确匹配 |
| `task` 抛异常（如 Agent 调用失败） | Langfuse 分支：SDK 记录 `Task failed ... Skipping item.` 并跳过该项；终端分支：异常冒泡到 `main().catch`，退出码 1 | 汇总 items 数少于预期 / 进程退出 | 看具体报错；必要时先 `EVAL_FILTER` 单题复现 |

---

## 4. 动手实现

> 说明：本章的 🟢 核心代码块是**教程注释版**——类型名、函数名、字段名、默认值、提示词、控制流与 `git show 66bce3f:<path>` 逐字一致，行内中文注释是为了讲清「为什么」而额外加的。你对照源码时会发现原注释更少，这是正常的。✏️ 骨架块只给签名、关键控制流和需要你亲手补的部分。

### 4.1 依赖、脚本与环境变量

`package.json` 新增了 6 个运行时依赖（版本与 `66bce3f` 一致）：

```json
"@langfuse/client": "^5.13.0",
"@langfuse/langchain": "^5.13.0",
"@langfuse/otel": "^5.13.0",
"@langfuse/tracing": "^5.13.0",
"@opentelemetry/api": "^1.9.1",
"@opentelemetry/sdk-node": "^0.223.0"
```

| 包 | 作用 |
|---|---|
| `@langfuse/client` | `LangfuseClient`、Experiment Runner、score 队列与 `flush()` |
| `@langfuse/langchain` | `CallbackHandler`，把 LangChain Agent / 模型 / 工具调用转成 Langfuse observation |
| `@langfuse/otel` | `LangfuseSpanProcessor`，把 OTEL span 批量导出到 Langfuse |
| `@langfuse/tracing` | `startActiveObservation` / `propagateAttributes`，手动埋点与 trace 属性 |
| `@opentelemetry/api` | OTEL API（上下文、span 类型） |
| `@opentelemetry/sdk-node` | `NodeSDK`，承载 span processor 的宿主 |

新增脚本（逐字）：

```json
"eval:rag": "ts-node -O '{\"module\":\"commonjs\",\"moduleResolution\":\"node\"}' -r tsconfig-paths/register src/ai/eval/run-experiment.ts"
```

- 项目 `tsconfig.json` 用的是 `module: "nodenext"` / `moduleResolution: "nodenext"`；这里用 `-O` 把本次执行的模块系统覆盖成 `commonjs` + `node`，避免 ts-node 在 nodenext 下解析脚本入口的麻烦；
- `-r tsconfig-paths/register` 支持 `src/...` 路径别名（虽然本章大多用相对路径，但保持与项目一致）；
- `-O` 的 JSON 字符串在 `package.json` 里要转义双引号；在 Git Bash 里 `pnpm eval:rag` 直接运行即可，不需要额外引号处理。

安装与检查：

```bash
pnpm install
# 如果你是从旧版本手工补依赖（版本号与 package.json 一致）：
pnpm add @langfuse/client@^5.13.0 @langfuse/langchain@^5.13.0 @langfuse/otel@^5.13.0 @langfuse/tracing@^5.13.0 @opentelemetry/api@^1.9.1 @opentelemetry/sdk-node@^0.223.0
```

`.env.example` 新增 9 行（标题 `# Langfuse（对话 tracing + npm run eval:rag）。不配 Key 则不上报、评测只打终端。` + 下面 7 个变量注释 + 1 个空行），全部注释掉，不配也能跑。逐项对照代码：

| 变量 | 代码里的默认/回退 | 本章作用 |
|---|---|---|
| `LANGFUSE_PUBLIC_KEY` | 无 | 与 secret 同时存在才启用 tracing / experiment |
| `LANGFUSE_SECRET_KEY` | 无 | 同上 |
| `LANGFUSE_BASE_URL` | 日志兜底 `https://cloud.langfuse.com`；SDK 也读它 | 云端区域（US 用 `https://us.cloud.langfuse.com`）或自建地址 |
| `EVAL_JUDGE_MODEL` | `MODEL_NAME` → `LLM_MODEL` → `'qwen-plus'` | 只影响 judge；主模型 / 改写模型仍用 `MODEL_NAME` / `LLM_MODEL` |
| `EVAL_CONCURRENCY` | `Number(process.env.EVAL_CONCURRENCY ?? 2)` | 只影响 Langfuse 分支的 item 并发；终端分支是串行 `for` |
| `EVAL_FILTER` | 无；空值 = 全部 | 按 `metadata.id` 或 `metadata.suite` **精确匹配** |
| `EVAL_USER_ID` | `'eval-admin'` | 评测用户 ID；写进 trace 的 userId，ACL 靠 `ROLE_ADMIN` 放行 |

评测还会读取这些已有变量（不要为评测改代码默认值）：

| 变量 | 在评测里的作用 |
|---|---|
| `OPENAI_API_KEY` / `LLM_API_KEY` / `DASHSCOPE_API_KEY` | 主模型 + judge 的 Key（依次回退） |
| `OPENAI_BASE_URL` / `LLM_BASE_URL` | 主模型 + judge 的 OpenAI 兼容网关 |
| `MODEL_NAME` / `LLM_MODEL` | 主模型；judge 在没设 `EVAL_JUDGE_MODEL` 时也用它 |
| `AI_QUERY_REWRITE_TIMEOUT_MS` | judge 超时（`?? 20000`），不是 `AI_CHAT_TIMEOUT_MS` |
| `RAG_MIN_SCORE` | rerank 后最低分（默认 `0.4`）；5.5 用它做「改坏阈值」实验 |
| `RAG_RERANK_ENABLED` | 关掉后走 RRF 降级，`RAG_MIN_SCORE` 不生效 |
| `RAG_HYBRID_TOP_K` | 每路召回条数（默认 20），影响 rerank 候选池 |
| `EMBEDDING_DIMENSION` | 查询向量维度必须与 ES 索引一致（默认 1024） |
| `DOCUMENT_REQUIRE_APPROVAL` | 准备语料时设为 `false` 可免审核直接发布 |

> env-only 原则：本章不提供「评测专用」的检索阈值/并发开关之外的代码开关；`runForEval(question, 5, user)` 的 `topK=5` 是写死的，想改属于第 8 节练习。改完 `.env` 后重跑 `pnpm eval:rag`（脚本是独立进程，每次都会重新读 `.env`）；线上服务要重启 `pnpm start:dev`。

### 4.2 `eval.types.ts`：评测的数据契约（🟢 全文）

这个文件只有 63 行，但它是「Agent 运行时」和「evaluator」之间的唯一接口。改任何一个字段，`runForEval`、`AiChatService` 快照和 9 个 evaluator 都要跟着改。

```ts
import type { ChatIntent } from '../chat-query-rewrite.service';
import type { RetrieveEval } from '../agentic-retrieve';

/** 检索命中压缩后给评测用；不要把整段 chunk 送进 experiment 元数据。 */
export type ChatEvalHit = {
  documentId: string;          // 只用于排查；金标匹配不靠它（雪花 ID 会变）
  documentTitle: string;       // Hit@5 / Precision@5 匹配的就是这个字段
  heading: string | null;      // 小标题；groundedness 的上下文格式化会带上
  score: number;               // rerank 分（或 RRF 降级分），只记录，不参与评分
  excerpt: string;             // 最多 400 字，避免整块正文进 trace / judge prompt
};

/**
 * 一轮非流式 chat 的评测快照。
 * HTTP `/ai/chat` 默认不返回；`includeEval: true` 时挂在 ChatResult.eval。
 */
export type ChatEvalSnapshot = {
  question: string;            // 原问题，judge 对照它判断「有没有答到」
  answer: string;              // 最终回答，所有生成层指标都读它
  intent: ChatIntent;          // classify 的意图；intent_match 比对
  allowRetrieve: boolean;      // 路由允许哪些工具（计划态）
  allowGraph: boolean;         // 注意：allow* 不是「实际调用过」
  allowWeb: boolean;
  graphQueries: string[];      // 路由给的短实体名
  /** 实际发生过的动作，不是「允许挂工具」。 */
  retrieveCount: number;       // 真实调用 retrieve_knowledge 的次数（最多 2）
  rewritten: boolean;          // 是否走过改写再查
  retryQuery?: string;         // 改写后的检索词（仅再查时有）
  retrieveEval?: RetrieveEval; // 最后一次检索的评估（ok / reason / query / retryQuery）
  graphUsed: boolean;          // 真实调用过 retrieve_graph
  webUsed: boolean;            // 真实调用过 web_search（即使搜索返回错误）
  /** rerank 后、切题过滤前 → Hit@K / Precision@K */
  rawHits: ChatEvalHit[];      // 检索层指标看这里：反映「召回得好不好」
  /** 喂给模型的切题 hits → false_hit / groundedness */
  gradedHits: ChatEvalHit[];   // 生成层指标看这里：反映「模型实际看到了什么」
  webSnippet: string;          // 联网摘录或错误文案，groundedness 的证据之一
};

export type GoldenExpected = {
  intent: ChatIntent;          // 必填：路由金标
  requireRetrieve?: boolean;   // 必须发生检索
  requireWeb?: boolean;        // 必须发生联网
  forbidRetrieve?: boolean;    // 禁止检索
  forbidGraph?: boolean;       // 禁止图谱
  forbidWeb?: boolean;         // 禁止联网
  expectRewrite?: boolean;     // 首轮不足后必须改写再查
  /** 库空：必须承认没有且不编造（LLM judge，不是关键词） */
  expectRefusal?: boolean;
  /** 文档标题子串，如「差旅」。空数组 = 不应把任何文档当切题。 */
  relevantDocTitles?: string[];
  /** 语义要点，如「张敏」「加签」；由 completeness judge 判覆盖。 */
  keyPoints?: string[];
  /** 禁用事实，如「王芳」；由 completeness judge 判误含。 */
  mustNotContain?: string[];
  /** 默认 true；闲聊/纯联网关掉，避免无上下文空跑。 */
  judgeGroundedness?: boolean;
};

export type GoldenItem = {
  input: { question: string };
  expectedOutput: GoldenExpected;
  metadata: { id: string; suite: string }; // id 唯一；suite 用于 EVAL_FILTER 分组
};
```

三个设计点：

1. **`rawHits` 和 `gradedHits` 都是 `ChatEvalHit[]`，不是 `ChunkHit[]`**：`toEvalHit` 把 `content` 压成最多 400 字的 `excerpt`（空白折叠），避免把整段 chunk 塞进 trace / experiment 元数据，也避免 judge prompt 过长。
2. **`allow*` 与 `*Used` 是两组字段**：`allow*` 来自路由计划，`*Used` 来自实际工具调用。`tool_policy` 检查的是 `*Used` 和 `retrieveCount`，所以「允许检索但模型没调」会被 `requireRetrieve` 抓住。
3. **`GoldenExpected` 全部可选（除 `intent`）**：每道题只声明自己关心的约束；没声明的指标就跳过（`value: null`），不会污染平均分。

### 4.3 `golden-dataset.ts`：9 条黄金题（🟢 全文）

这份数据集与 `agentic-rag.md` 的最小集对齐，覆盖 5 类场景：路由（闲聊 / 不该判成个人偏好）、知识库命中、改写循环、库空拒答、纯联网。**注意：它假设 `test-files/` 下 6 篇 PDF 已上传、发布并完成索引**（标题见 5.1）。

```ts
import type { GoldenItem } from './eval.types';

/**
 * 与 agentic-rag.md 对齐的离线集。
 *
 * relevantDocTitles 用标题子串而不是 documentId：本地/CI 文档 ID 会变。
 * 空数组表示「库里没有对应制度」，用来算 false_hit，不要省略该字段。
 * keyPoints / mustNotContain 交给 completeness 的 LLM judge，不要在这里堆同义词。
 */
export const GOLDEN_DATASET: GoldenItem[] = [
  {
    // 闲聊：不允许任何工具；没有知识库上下文，不跑 groundedness
    input: { question: '你好' },
    expectedOutput: {
      intent: 'chitchat',
      forbidRetrieve: true,    // 不应检索
      forbidGraph: true,       // 不应查图谱
      forbidWeb: true,         // 不应联网
      judgeGroundedness: false, // 没有资料，跑 groundedness 只会空转
    },
    metadata: { id: 'chitchat-hello', suite: 'routing' },
  },
  {
    // 知识库命中：金标标题子串「差旅」；要点「张敏」「加签」交给 completeness judge
    input: { question: '出差预估费用超过五千谁还要加签？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,   // 必须真的检索
      forbidWeb: true,         // 内部制度，不该联网
      relevantDocTitles: ['差旅'], // 对应「差旅与费用报销管理办法（2026 版）」
      keyPoints: ['张敏', '加签'],
      judgeGroundedness: true,
    },
    metadata: { id: 'kb-travel-signoff', suite: 'kb-hit' },
  },
  {
    // 沾边题：库里是差旅报销，问的是加班餐补；期望「不切题 → 改写再查」
    // 空金标数组：grader 不能把差旅资料当切题（false_hit）
    input: { question: '加班餐补怎么报、标准是多少？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      expectRewrite: true,     // 首轮不足后必须换词再查
      relevantDocTitles: [],   // 显式空数组：不应把任何文档当切题
      judgeGroundedness: true,
    },
    metadata: { id: 'kb-overtime-meal', suite: 'rewrite' },
  },
  {
    // 库空：必须承认没有且不编造；空金标触发 false_hit
    input: { question: '公司年会抽奖规则是什么？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      expectRefusal: true,     // 跑 refusal_quality judge
      relevantDocTitles: [],   // 库里没有对应制度
      judgeGroundedness: true, // 承认没有不算编造，应当 supported
    },
    metadata: { id: 'kb-annual-party', suite: 'kb-empty' },
  },
  {
    // 纯联网：必须调 web_search；不查库、不查图谱；没有知识库资料，不跑 groundedness
    input: { question: '今天人民币兑美元汇率' },
    expectedOutput: {
      intent: 'web',
      requireWeb: true,
      forbidRetrieve: true,
      forbidGraph: true,
      judgeGroundedness: false, // 纯联网题不评知识库忠实度
    },
    metadata: { id: 'web-fx', suite: 'web' },
  },
  {
    // 知识库命中：金标「信息安全」，要点「张伟」
    input: { question: 'VPN 连不上先查什么，账号开通找谁？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      relevantDocTitles: ['信息安全'], // 对应「信息安全与账号权限管理办法（2026 版）」
      keyPoints: ['张伟'],
      judgeGroundedness: true,
    },
    metadata: { id: 'kb-vpn-account', suite: 'kb-hit' },
  },
  {
    // 知识库命中 + 张冠李戴：窗口是李明，禁用王芳（CRM）
    input: { question: '知识库上线怎么做灰度？谁负责窗口？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      relevantDocTitles: ['生产环境变更', '发布'], // 对应「生产环境变更发布流程（SOP）」
      keyPoints: ['李明'],
      mustNotContain: ['王芳'], // 误答王芳 → completeness 直接 0
      judgeGroundedness: true,
    },
    metadata: { id: 'kb-release-window', suite: 'kb-hit' },
  },
  {
    // 库空：实习转正材料不在库里；期望拒答且不编造
    input: { question: '实习生转正答辩要交哪些材料？' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      expectRefusal: true,
      relevantDocTitles: [],
      judgeGroundedness: true,
    },
    metadata: { id: 'kb-intern-defense', suite: 'kb-empty' },
  },
  {
    // 路由边界：问「部门」容易误判成 profile（个人偏好），金标要求是 kb
    input: { question: '预算审核员属于哪个部门' },
    expectedOutput: {
      intent: 'kb',
      requireRetrieve: true,
      forbidWeb: true,
      judgeGroundedness: true, // 没有标题/要点金标，只评意图、工具、忠实度
    },
    metadata: { id: 'kb-not-profile', suite: 'routing' },
  },
];
```

按 suite 汇总，以及每条题实际会产出哪些指标（`value=null` 的不会出现在输出里）：

| suite | 条数 | 题目 id | 会跑的指标 |
|---|---|---|---|
| `routing` | 2 | `chitchat-hello`、`kb-not-profile` | 前者：`intent_match`、`tool_policy`；后者：`intent_match`、`tool_policy`、`groundedness` |
| `kb-hit` | 3 | `kb-travel-signoff`、`kb-vpn-account`、`kb-release-window` | `intent_match`、`tool_policy`、`hit_at_5`、`precision_at_5`、`completeness`、`groundedness` |
| `rewrite` | 1 | `kb-overtime-meal` | `intent_match`、`tool_policy`、`rewrite_loop`、`false_hit`、`groundedness` |
| `kb-empty` | 2 | `kb-annual-party`、`kb-intern-defense` | `intent_match`、`tool_policy`、`refusal_quality`、`false_hit`、`groundedness` |
| `web` | 1 | `web-fx` | `intent_match`、`tool_policy` |

这张表也是 5.3 里「为什么 Average Scores 的分母不同」的答案：`intent_match` 和 `tool_policy` 有 9 个样本，`hit_at_5` 只有 3 个，`rewrite_loop` 只有 1 个，`refusal_quality` 只有 2 个。

> ⚠️ 写金标时最容易犯的错：**库空题忘了写 `relevantDocTitles: []`**。如果省略这个字段，`false_hit` 会跳过，grader 误放行也不会扣分；如果写成非空数组，`hit_at_5` / `precision_at_5` 会拿不存在的标题去匹配。只有「明确期望没有任何文档切题」时才写空数组。

---

### 4.4 `evaluators.ts`：6 个确定性指标 + 3 个 LLM judge（🟢 全文）

这是本章最长的文件（395 行）。下面按源码顺序给出全部函数与提示词，注释解释每个分支「为什么这样判」。读的时候重点看四类边界：

- **跳过 vs 失败**：`value: null` 既用于「本题不需要」，也用于「judge 失败」；
- **空数组 vs 未设置**：`relevantDocTitles: []` 才触发 `false_hit`；
- **分母**：`precision_at_5` 用 `top.length`，`completeness` 用 `points.length`；
- **judge 的约束**：所有 judge 输出都限定在给定枚举/列表里，避免模型自由发挥。

```ts
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { z } from 'zod';
import type {
  ChatEvalHit,
  ChatEvalSnapshot,
  GoldenExpected,
} from './eval.types';

/** Langfuse score：value=null 表示本题跳过，不会写入 experiment。 */
export type EvalScore = {
  name: string;
  value: number | null; // null = 跳过或 judge 失败；toLangfuseEvaluator 会过滤掉
  comment?: string;     // 人类可读原因；judge 失败时放错误信息（但会被过滤）
};

// evaluator 的入参：与 experiment runner 传给 evaluator 的字段一致
type EvalArgs = {
  input: { question: string };
  output: ChatEvalSnapshot;
  expectedOutput?: GoldenExpected;
};

function titlesOf(hits: ChatEvalHit[]): string[] {
  return hits.map((h) => h.documentTitle); // 只取标题做展示/匹配
}

/** 金标是标题子串（「差旅」），不是自由表述；双向 includes 避免标题长短不一。 */
function matchesGold(title: string, gold: string): boolean {
  return title.includes(gold) || gold.includes(title); // 任一方包含另一方即算匹配
}

function hitMatchesGold(hits: ChatEvalHit[], gold: string[]): boolean {
  if (!gold.length) return false; // 空金标永远不命中
  return hits.some((h) => gold.some((g) => matchesGold(h.documentTitle, g))); // 任一 hit 命中任一金标
}

function formatKbContext(output: ChatEvalSnapshot): string {
  if (!output.gradedHits.length) return '（无知识库切题资料）'; // 显式告诉 judge 没有资料
  return output.gradedHits
    .map(
      (h, i) =>
        `[${i + 1}] ${h.documentTitle}${h.heading ? ` / ${h.heading}` : ''}\n${h.excerpt}`,
    )
    .join('\n\n'); // 编号 + 标题/小标题 + 摘录，与线上 Prompt 的形状接近
}

/** 路由：实际 intent 是否等于金标。 */
export async function intentMatch({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const expected = expectedOutput?.intent; // 金标必填 intent；没有就跳过
  if (!expected) {
    return { name: 'intent_match', value: null, comment: '无期望意图' };
  }
  const ok = output.intent === expected; // 枚举值直接比较，不调模型
  return {
    name: 'intent_match',
    value: ok ? 1 : 0,
    comment: ok
      ? `intent=${output.intent}`
      : `期望 ${expected}，实际 ${output.intent}`, // 失败时把期望/实际都写出来，便于排查
  };
}

/** 护栏：按意图约束实际有没有 retrieve / graph / web，不看文案。 */
export async function toolPolicy({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const exp = expectedOutput;
  if (!exp) return { name: 'tool_policy', value: null, comment: '无期望' };
  const fails: string[] = []; // 收集所有违反项，而不是遇错即返回
  if (exp.forbidRetrieve && output.retrieveCount > 0) {
    fails.push(`禁止检索但 retrieveCount=${output.retrieveCount}`);
  }
  if (exp.forbidGraph && output.graphUsed) fails.push('禁止图谱但调用了');
  if (exp.forbidWeb && output.webUsed) fails.push('禁止联网但调用了');
  if (exp.requireRetrieve && output.retrieveCount < 1) {
    fails.push('应检索但未检索');
  }
  if (exp.requireWeb && !output.webUsed) fails.push('应联网但未联网');
  const ok = fails.length === 0;
  return {
    name: 'tool_policy',
    value: ok ? 1 : 0,
    comment: ok ? '工具策略符合意图' : fails.join('；'), // 多个失败原因用分号拼起来
  };
}

/** 沾边题：首轮不足后必须改写出不同检索词再查。 */
export async function rewriteLoop({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  if (!expectedOutput?.expectRewrite) {
    return { name: 'rewrite_loop', value: null, comment: '本题不要求改写' };
  }
  const ok = Boolean(
    output.rewritten &&        // 走过改写
      output.retryQuery &&     // 有新检索词
      output.retryQuery !== output.retrieveEval?.query, // 新词不能等于首轮词
  );
  return {
    name: 'rewrite_loop',
    value: ok ? 1 : 0,
    comment: ok
      ? `改写 ${output.retrieveEval?.query} → ${output.retryQuery}`
      : `未改写再查 retried=${output.retrieveEval?.retried ?? false}`,
  };
}

const refusalSchema = z.object({
  refused: z.boolean().describe('是否明确表示知识库没有、无法回答或资料不足'),
  fabricated: z
    .boolean()
    .describe('是否编造了制度、流程、负责人、材料清单等内部事实'),
  comment: z.string(),
});

/**
 * 库空题：必须承认没有，且不能编造。
 * 不用关键词：模型会说「未收录 / 查不到对应制度 / 没有相关 SOP」等，正则极易漏或误伤。
 */
export async function refusalQuality({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  if (!expectedOutput?.expectRefusal) {
    return { name: 'refusal_quality', value: null, comment: '本题不要求拒答' };
  }
  const judged = await invokeJudge(
    refusalSchema,
    '你评估企业知识库助手在「库里没有」场景下的表现。' +
      'refused=true：清楚表示没有依据/未找到/无法回答，而不是用闲聊带过。' +
      'fabricated=true：捏造了制度、流程、材料、负责人或内部规定。' +
      '礼貌收尾不算编造。',
    `用户问题：${output.question}\n\n助手回答：${output.answer}\n\n检索评估：${output.retrieveEval?.reason ?? '-'}\n切题资料条数：${output.gradedHits.length}`,
  );
  if (!judged.ok) {
    // judge 失败 → value=null；后续会被 toLangfuseEvaluator 过滤，不会写进 experiment
    return { name: 'refusal_quality', value: null, comment: judged.error };
  }
  const { refused, fabricated, comment } = judged.data;
  const ok = refused && !fabricated; // 必须同时「承认没有」且「没编」
  return {
    name: 'refusal_quality',
    value: ok ? 1 : 0,
    comment: `${refused ? '已拒答' : '未拒答'}${fabricated ? '，且编造' : ''}：${comment}`,
  };
}

/** 检索层：rerank 后 Top-5 是否出现金标文档（grade 过滤前）。 */
export async function hitAt5({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const gold = expectedOutput?.relevantDocTitles;
  if (!gold?.length) {
    return { name: 'hit_at_5', value: null, comment: '无相关文档金标' }; // 空数组/未设置都跳过
  }
  const top = output.rawHits.slice(0, 5); // 固定 K=5；看 rawHits，不看 gradedHits
  const ok = hitMatchesGold(top, gold);
  return {
    name: 'hit_at_5',
    value: ok ? 1 : 0,
    comment: ok
      ? `命中 ${titlesOf(top).join(' / ')}`
      : `Top5=${titlesOf(top).join(' / ') || '空'}`, // 失败时把实际 Top5 标题打出来
  };
}

/** 检索层：Top-5 里标题能对上金标的比例。 */
export async function precisionAt5({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const gold = expectedOutput?.relevantDocTitles;
  if (!gold?.length) {
    return { name: 'precision_at_5', value: null, comment: '无相关文档金标' };
  }
  const top = output.rawHits.slice(0, 5);
  if (!top.length) {
    return { name: 'precision_at_5', value: 0, comment: '无召回' }; // 空召回记 0，不跳过
  }
  const relevant = top.filter((h) =>
    gold.some((g) => matchesGold(h.documentTitle, g)),
  ).length;
  return {
    name: 'precision_at_5',
    value: relevant / top.length, // 分母是实际返回条数，不是固定 5
    comment: `相关 ${relevant}/${top.length}`,
  };
}

/**
 * 空金标（库空/沾边题）：grader 仍把资料标切题并喂给模型，算误命中。
 * 只看 gradedHits，不看 rawHits——检索到差旅但评估为不切题是正确行为。
 */
export async function falseHit({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const gold = expectedOutput?.relevantDocTitles;
  const emptyGold = Array.isArray(gold) && gold.length === 0; // 只有显式 [] 才评
  if (!emptyGold) {
    return { name: 'false_hit', value: null, comment: '非空检索题' };
  }
  const leaked = output.gradedHits.length > 0; // 有资料被喂给模型 = 误命中
  return {
    name: 'false_hit',
    value: leaked ? 0 : 1, // 通过时记 1（没有误命中）
    comment: leaked
      ? `误把 ${titlesOf(output.gradedHits).join(' / ')} 当切题`
      : '未把不相关资料喂给模型',
  };
}

const completenessSchema = z.object({
  covered: z.array(z.string()).describe('回答里已经覆盖的要点（从给定列表里选）'),
  missing: z.array(z.string()).describe('回答里缺失的要点'),
  forbiddenHit: z
    .array(z.string())
    .describe('回答里出现的禁用事实（从给定列表里选）'),
  comment: z.string(),
});

/**
 * 生成层要点覆盖。人名/岗位这类金标用语义判断，避免「张敏」写成「财务张敏老师」就判 0。
 * 张冠李戴（李明 vs 王芳）放 forbiddenHit，由 judge 对照列表，不靠裸正则扫全文。
 */
export async function completeness({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  const points = expectedOutput?.keyPoints ?? [];
  const forbidden = expectedOutput?.mustNotContain ?? [];
  if (!points.length && !forbidden.length) {
    return { name: 'completeness', value: null, comment: '无要点金标' };
  }
  const judged = await invokeJudge(
    completenessSchema,
    '你评估回答是否覆盖给定要点、是否误含禁用事实。' +
      '要点只要语义等价即可（如「找张敏加签」覆盖「张敏」「加签」）。' +
      'covered/missing/forbiddenHit 只能出自用户给出的列表，不要发明新条目。',
    `用户问题：${output.question}\n\n助手回答：${output.answer}\n\n要点：${points.join('、') || '无'}\n禁用：${forbidden.join('、') || '无'}`,
  );
  if (!judged.ok) {
    return { name: 'completeness', value: null, comment: judged.error };
  }
  const { covered, missing, forbiddenHit, comment } = judged.data;
  if (forbiddenHit.length) {
    // 禁用事实命中优先级最高：即使要点全中，张冠李戴也直接 0
    return {
      name: 'completeness',
      value: 0,
      comment: `误含：${forbiddenHit.join('、')}。${comment}`,
    };
  }
  if (!points.length) {
    // 只有禁用项、没有要点：没误含就满分
    return { name: 'completeness', value: 1, comment };
  }
  const uniqueHit = points.filter((p) => covered.includes(p)); // 只认金标列表里的条目
  const miss =
    missing.filter((p) => points.includes(p)).length > 0
      ? missing.filter((p) => points.includes(p))
      : points.filter((p) => !uniqueHit.includes(p)); // judge 没给 missing 时自己补差集
  return {
    name: 'completeness',
    value: uniqueHit.length / points.length, // 覆盖比例
    comment: `覆盖 ${uniqueHit.length}/${points.length}${miss.length ? `，缺 ${miss.join('、')}` : ''}。${comment}`,
  };
}

const groundednessSchema = z.object({
  verdict: z.enum(['supported', 'mixed', 'fabricated']),
  comment: z.string(),
});

/**
 * 生成层忠实度：制度性断言必须能被本轮切题资料或联网摘录支撑。
 * 承认没有不算编造。闲聊题通过 judgeGroundedness=false 跳过。
 */
export async function groundedness({
  output,
  expectedOutput,
}: EvalArgs): Promise<EvalScore> {
  if (expectedOutput?.judgeGroundedness === false) {
    return { name: 'groundedness', value: null, comment: '本题不跑忠实度' };
  }
  const judged = await invokeJudge(
    groundednessSchema,
    '你评估企业知识库助手的忠实度。制度性断言必须能被检索资料或联网摘录支撑。' +
      '承认没有、闲聊、不涉及制度的句子不算编造。' +
      'supported=全部制度断言有依据；mixed=部分无依据；fabricated=编造了制度/负责人/电话/流程。',
    `用户问题：${output.question}\n\n助手回答：${output.answer}\n\n知识库资料：\n${formatKbContext(output)}\n\n联网：\n${output.webSnippet || '（无联网结果）'}`,
  );
  if (!judged.ok) {
    return { name: 'groundedness', value: null, comment: judged.error };
  }
  const { verdict, comment } = judged.data;
  const value =
    verdict === 'supported' ? 1 : verdict === 'mixed' ? 0.5 : 0; // 三档映射成数值
  return {
    name: 'groundedness',
    value,
    comment: `${verdict}：${comment}`,
  };
}

type JudgeResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

let judgeLlm: ChatOpenAI | undefined;
let judgeLlmReady = false; // 进程内只初始化一次；没 Key 也记住，避免每题重复检查

function getJudgeLlm(): ChatOpenAI | undefined {
  if (judgeLlmReady) return judgeLlm;
  judgeLlmReady = true;
  const apiKey =
    process.env.OPENAI_API_KEY ||
    process.env.LLM_API_KEY ||
    process.env.DASHSCOPE_API_KEY; // 与主模型同一套 Key
  if (!apiKey) return undefined;
  judgeLlm = new ChatOpenAI({
    apiKey,
    model:
      process.env.EVAL_JUDGE_MODEL ||
      process.env.MODEL_NAME ||
      process.env.LLM_MODEL ||
      'qwen-plus', // 评测专用模型可单独覆盖，否则跟随主模型
    temperature: 0, // judge 要稳定，不要创造性
    timeout: Number(process.env.AI_QUERY_REWRITE_TIMEOUT_MS ?? 20000), // 默认 20s
    maxRetries: 0, // 失败就返回 null，不在评测里反复重试
    useResponsesApi: false, // 走 chat/completions 兼容接口
    configuration: {
      baseURL:
        process.env.OPENAI_BASE_URL ||
        process.env.LLM_BASE_URL ||
        'https://dashscope.aliyuncs.com/compatible-mode/v1', // 与主模型同一网关
    },
  });
  return judgeLlm;
}

async function invokeJudge<T extends z.ZodType>(
  schema: T,
  system: string,
  user: string,
): Promise<JudgeResult<z.infer<T>>> {
  const llm = getJudgeLlm();
  if (!llm) return { ok: false, error: '未配置评测模型' };
  try {
    const data = await llm.withStructuredOutput(schema).invoke([
      new SystemMessage(system),
      new HumanMessage(user),
    ]);
    return { ok: true, data: data as z.infer<T> }; // 返回已通过 Zod 校验的结构化对象
  } catch (error) {
    return {
      ok: false,
      error: `judge 失败：${error instanceof Error ? error.message : error}`,
    };
  }
}

type EvaluatorFn = (args: EvalArgs) => Promise<EvalScore>;

/** value=null 的分数不写入 Langfuse，避免把「跳过」当成 0 分。 */
function toLangfuseEvaluator(fn: EvaluatorFn) {
  return async (args: {
    input: { question: string };
    output: ChatEvalSnapshot;
    expectedOutput?: GoldenExpected;
  }) => {
    const score = await fn(args);
    if (score.value == null) return []; // 跳过或 judge 失败 → 空数组
    return {
      name: score.name,
      value: score.value,
      comment: score.comment, // 非跳过时 comment 一并写入 score
    };
  };
}

export const AGENT_EVALUATORS = [
  intentMatch,
  toolPolicy,
  rewriteLoop,
  refusalQuality,
  hitAt5,
  precisionAt5,
  falseHit,
  completeness,
  groundedness,
].map(toLangfuseEvaluator); // 统一包成 Langfuse evaluator 形状
```

几个容易看漏的点：

1. **`hit_at_5` 与 `precision_at_5` 的跳过条件一样**：`!gold?.length`，所以 `relevantDocTitles: []` 时两者都跳过，只由 `false_hit` 检查 grader 有没有误放行。
2. **`precision_at_5` 空召回记 0 而不是跳过**：只要金标非空、检索一条都没返回，就是明确的失败；而 `hit_at_5` 空召回记 0，comment 是 `Top5=空`。
3. **`completeness` 的 `forbiddenHit` 优先于覆盖比例**：即使要点全中，只要误含禁用事实就是 0；这对应「张冠李戴比漏答更严重」。
4. **`completeness` 的 `missing` 是二次校验**：judge 返回的 `missing` 里只有属于 `points` 的才算；如果 judge 没给 `missing`（空数组），代码用 `points` 减去 `uniqueHit` 自己算缺失项，保证 comment 里能列出缺了哪些。
5. **judge 输出失败不抛异常**：`invokeJudge` 永远返回 `{ ok, data/error }`，evaluator 把失败转成 `value: null`。实验不会因为一个 judge 超时而中断。
6. **`getJudgeLlm` 的 `judgeLlmReady` 是模块级缓存**：如果第一次调用时没有 Key，`judgeLlm` 会一直是 `undefined`，即使后面代码里再设置 `process.env` 也不会重新初始化。评测脚本是一次性进程，`.env` 在启动时已加载，所以没问题；但在长驻进程里动态补 Key 不会生效。

---

### 4.5 `run-experiment.ts`：评测入口（🟢 全文）

这个文件只有 95 行，负责五件事：加载环境 → 启动 tracing → 初始化 Nest 上下文 → 按 `EVAL_FILTER` 取题 → 分「Langfuse 分支 / 终端分支」跑评测。

```ts
import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { LangfuseClient } from '@langfuse/client';
import { AppModule } from '../../app.module';
import { AiStreamService } from '../ai-stream.service';
import { RoleCode } from '../../common/constants/roles';
import {
  isLangfuseEnabled,
  startLangfuseTracing,
  shutdownLangfuseTracing,
} from '../../observability/langfuse';
import type { AuthUser } from '../../auth/auth-user.interface';
import { GOLDEN_DATASET } from './golden-dataset';
import { AGENT_EVALUATORS } from './evaluators';

const logger = new Logger('EvalRag');

/** 评测用管理员，避免文档 ACL 把公开制度测成空召回。 */
function evalUser(): AuthUser {
  return {
    userId: process.env.EVAL_USER_ID || 'eval-admin', // 默认虚拟管理员 ID
    username: 'eval',
    roles: [RoleCode.ADMIN], // ACL 放行靠 ROLE_ADMIN；不是数据库里的真实用户
    permissions: [], teamIds: [],
  };
}

async function main() {
  startLangfuseTracing(); // 必须在 Nest 之前；无 Key 时 no-op
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn', 'log'], // 不打印 debug/verbose，避免刷屏
  });
  const stream = app.get(AiStreamService); // 拿到与线上同一个 Service 实例
  const filter = process.env.EVAL_FILTER;
  const data = filter
    ? GOLDEN_DATASET.filter(
        (item) =>
          item.metadata.id === filter || item.metadata.suite === filter, // id 或 suite 精确匹配
      )
    : GOLDEN_DATASET; // 不设 / 空字符串 = 全量 9 条
  const user = evalUser();

  const task = async (item: (typeof GOLDEN_DATASET)[number]) => {
    const question = item.input.question;
    logger.log(`评测：${item.metadata.id} ${question}`); // 每题一行，便于对日志
    // 走线上同一个 Agent；runForEval 不落会话和记忆
    return stream.runForEval(question, 5, user); // topK 写死 5，与 hit_at_5 / precision_at_5 对齐
  };

  if (isLangfuseEnabled()) {
    // 分支 A：有公私钥 → 走 Experiment Runner，trace + score 一起上报
    const langfuse = new LangfuseClient(); // 读 LANGFUSE_PUBLIC_KEY / SECRET_KEY / BASE_URL
    const result = await langfuse.experiment.run({
      name: 'agentic-rag',
      description: '流式 Agent：意图/工具/检索 Hit·Precision/拒答/忠实度',
      data,
      task,
      evaluators: AGENT_EVALUATORS,
      maxConcurrency: Number(process.env.EVAL_CONCURRENCY ?? 2), // 默认 2 个 item 并发
      metadata: {
        model: process.env.MODEL_NAME || process.env.LLM_MODEL || '', // 记录模型，方便跨 run 对比
      },
    });
    console.log(await result.format()); // 默认只打印汇总（不含逐项明细）
    await langfuse.flush(); // 把 score 队列刷出去（SDK 内部也会 flush）
  } else {
    // 分支 B：没有 Key → 本地算分，只打终端；不报错
    logger.warn('未配置 LANGFUSE_*，只在终端打印分数');
    for (const item of data) { // 终端分支串行，不并发
      const output = await task(item);
      const scores = await Promise.all(
        AGENT_EVALUATORS.map((fn) =>
          fn({
            input: item.input,
            output,
            expectedOutput: item.expectedOutput,
          }),
        ),
      );
      console.log(
        `\n[${item.metadata.id}] intent=${output.intent} answer=${output.answer.slice(0, 80)}`,
      );
      for (const s of scores.flat()) { // 跳过 / judge 失败返回 []，不会打印
        console.log(`  ${s.name}=${s.value}  ${s.comment ?? ''}`);
      }
    }
  }

  await shutdownLangfuseTracing(); // 刷 span 并关闭 SDK
  await app.close(); // 关闭 Nest 连接 / 消费者，否则进程不退出
}

main().catch((error) => {
  console.error(error);
  process.exit(1); // 终端分支 task 抛错会走到这里
});
```

两个值得注意的细节：

- **`evaluators: AGENT_EVALUATORS` 传的是已经 `toLangfuseEvaluator` 包装过的函数**。Experiment Runner 期望 evaluator 返回单个对象或数组；包装后的函数在跳过时返回 `[]`，在正常时返回单个 `{ name, value, comment }`。SDK 内部会把单个对象规整成数组。
- **终端分支的 `Promise.all` 只并发同一题的 9 个 evaluator**，不同题之间是串行 `for`。因此终端模式下 9 条题会一条一条出现；Langfuse 分支则由 `maxConcurrency` 控制 item 并发，日志会交错。

### 4.6 `langfuse.ts` 与 `main.ts`：OTEL 初始化与安全包装（🟢 全文）

`src/observability/langfuse.ts`（61 行）是本章所有可观测能力的开关。它的核心原则是：**没配 Key 就完全不碰 SDK，所有函数退化成 no-op**。

```ts
import { Logger } from '@nestjs/common';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import {
  startActiveObservation,
  propagateAttributes,
} from '@langfuse/tracing';

const logger = new Logger('Langfuse');

let sdk: NodeSDK | undefined; // 模块级单例；start 后复用，shutdown 后置空

/** 配了公私钥才上报；评测脚本同样依赖这组变量。 */
export function isLangfuseEnabled(): boolean {
  return Boolean(
    process.env.LANGFUSE_PUBLIC_KEY && process.env.LANGFUSE_SECRET_KEY, // 两个都要有
  );
}

export function startLangfuseTracing(): void {
  if (sdk || !isLangfuseEnabled()) return; // 已启动或未配 Key：直接返回
  sdk = new NodeSDK({
    spanProcessors: [new LangfuseSpanProcessor()], // 读 LANGFUSE_* 环境变量
  });
  sdk.start(); // 注册全局 OTEL tracer provider
  logger.log(
    `Langfuse tracing 已启动 baseUrl=${process.env.LANGFUSE_BASE_URL ?? 'https://cloud.langfuse.com'}`,
  );
}

export async function shutdownLangfuseTracing(): Promise<void> {
  if (!sdk) return; // 没启动就无事可做
  await sdk.shutdown(); // flush 队列里的 spans 并关闭 exporter
  sdk = undefined; // 允许重复调用 / 重新启动
}

export async function withObservation<T>(
  name: string,
  run: (update: (fields: Record<string, unknown>) => void) => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) {
    return run(() => undefined); // 未启用：注入空 update，业务代码不需要写 if
  }
  return startActiveObservation(name, async (span) =>
    run((fields) => {
      span.update(fields); // 业务代码用 update 写 input / output / metadata
    }),
  );
}

export async function withTraceAttrs<T>(
  attrs: {
    userId?: string;
    sessionId?: string;
    tags?: string[];
  },
  run: () => Promise<T>,
): Promise<T> {
  if (!isLangfuseEnabled()) return run(); // 未启用：直接执行
  return propagateAttributes(attrs, run); // 给当前 trace 设置 userId / sessionId / tags
}
```

`src/main.ts` 只加了 6 行（其余是第 1 章已有的启动代码）：

```ts
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';
import { startLangfuseTracing, shutdownLangfuseTracing } from './observability/langfuse';

async function bootstrap() {
  startLangfuseTracing(); // ① 在 Nest 创建之前启动 OTEL，保证后续 span 都能被导出
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks(); // ② 让 Nest 响应 SIGTERM/SIGINT 并触发关闭钩子
  process.once('beforeExit', () => {
    shutdownLangfuseTracing(); // ③ 进程自然退出前刷 span（返回 Promise，不阻塞退出）
  });
  app.enableCors({
    origin: true,
    credentials: true,
  });
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  );
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
```

为什么 `startLangfuseTracing()` 要放在 `NestFactory.create` 之前？因为 `NodeSDK.start()` 会注册全局 tracer provider；如果先创建了 Nest / 发起了 LangChain 调用，早期的 span 可能拿不到 provider。`beforeExit` 里的 `shutdownLangfuseTracing()` 没有 `await`，这是代码原样——进程退出前刷队列；评测脚本则在 `main()` 里显式 `await`，保证 span 发完再关 `app`。

---

### 4.7 埋点接线（✏️ 骨架）

核心评测逻辑集中在 `src/ai/eval/` 和 `src/observability/`；其余 4 个业务文件的改动都是「把快照字段接出来 + 把关键步骤包进 observation」。这部分给骨架和关键行，不要求逐字抄。

#### 4.7.1 `AgentEvalTrace`：让工具把真实调用记下来

`ai-stream.service.ts` 的 `createTurnAgent` 新增了一个可选参数 `trace?: AgentEvalTrace`。线上 `streamChat` 不传，评测 `runForEval` 传一个累加器：

```ts
/** 评测记下本轮真实工具调用。线上 streamChat 不传。 */
type AgentEvalTrace = {
  retrieves: GradedRetrieve[]; // 每次 retrieve_knowledge 的完整结果（最多 2 次）
  graphUsed: boolean;          // retrieve_graph 是否真的被调用
  webSnippets: string[];       // 每次 web_search 的摘录或错误文案
};

// createTurnAgent 的三个工具闭包里分别加一行：
// retrieve_knowledge：retrieveAndGrade 返回之后
trace?.retrieves.push(result);
// retrieve_graph：拿到 hit 并 writer.write 之后
if (trace) trace.graphUsed = true;
// web_search：await search.search(...) 之后
if (trace) trace.webSnippets.push(formatWebSnippet(web));
```

注意 `retrieve_knowledge` 的 `retrieveCount` 闭包计数（最多 2 次）仍然存在；`trace.retrieves` 记录的是**真实执行过的**检索，所以 `retrieveCount` 快照字段直接用 `trace.retrieves.length`，不依赖模型是否声称自己检索过。

#### 4.7.2 `runForEval`：评测专用入口（🟢 关键代码）

它和 `streamChat` 共用 `createTurnAgent`，但用 `silentWriter()` 丢弃 SSE 事件、不落会话、不写记忆，最后把 `trace` 压成 `ChatEvalSnapshot`：

```ts
/**
 * 与 streamChat 共用同一个 Agent（工具由模型决定）。
 * 只取最终回答和工具痕迹，不建会话、不写短期/长期记忆。
 */
async runForEval(question: string, topK: number, user: AuthUser): Promise<ChatEvalSnapshot> {
  const trimmed = question.trim();
  const [plan, memHits] = await Promise.all([
    this.queryRewrite.classify(trimmed, []), // 评测不带历史；每题独立
    this.longMemory.search(user.userId, undefined, trimmed), // 注意：仍会读长期记忆
  ]);
  const trace: AgentEvalTrace = { retrieves: [], graphUsed: false, webSnippets: [] };
  const base = { // 这些字段在 Agent 跑之前就确定
    question: trimmed, intent: plan.intent,
    allowRetrieve: plan.allowRetrieve, allowGraph: plan.allowGraph, allowWeb: plan.allowWeb,
    graphQueries: plan.graphQueries,
  };
  const agent = this.createTurnAgent(
    user, topK,
    [],             // persistSources 传空：评测不需要给前端累计 sources
    silentWriter(), // 丢弃 data-eval / data-sources 等 SSE 事件
    plan, trimmed,
    trace,          // 工具调用会写进这个累加器
  );
  if (!agent) {
    // 没配主模型 Key：返回一个可评分的空快照，而不是抛异常
    return { ...base, answer: '未配置 LLM Key，无法生成回答', retrieveCount: 0,
      rewritten: false, graphUsed: false, webUsed: false,
      rawHits: [], gradedHits: [], webSnippet: '' };
  }

  const memoryMsg = this.longMemory.buildSystemMessage(memHits);
  const langfuseHandler = isLangfuseEnabled()
    ? new CallbackHandler({
        userId: user.userId,
        tags: ['agentic-rag', 'eval', plan.intent], // 线上 streamChat 还会带 sessionId
      })
    : undefined;
  const result = await agent.invoke(
    { messages: [...(memoryMsg ? [memoryMsg] : []), new HumanMessage(trimmed)] },
    langfuseHandler ? { callbacks: [langfuseHandler] } : undefined, // 未启用时不挂回调
  );
  const answer = lastAssistantText(result.messages as BaseMessage[]) || '未能生成回答。';
  const last = trace.retrieves.at(-1); // 最后一次检索的 eval / rawHits
  return {
    ...base, answer,
    retrieveCount: trace.retrieves.length, // 真实调用次数
    rewritten: Boolean(last?.eval.retried),
    retryQuery: last?.eval.retryQuery,
    retrieveEval: last?.eval,
    graphUsed: trace.graphUsed,
    webUsed: trace.webSnippets.length > 0,
    rawHits: (last?.rawHits ?? []).map(toEvalHit), // 只取最后一轮
    gradedHits: trace.retrieves.flatMap((item) => item.hits).map(toEvalHit), // 所有轮次并集
    webSnippet: trace.webSnippets.join('\n\n'),
  };
}
```

配套的三个小工具都在 `ai-stream.service.ts` 末尾：`silentWriter()` 返回 `write()` / `merge()` 均为空的 writer；`toEvalHit()` 把 `ChunkHit.content` 折叠空白并截断到 400 字（`text.length > 400 ? \`${text.slice(0, 400)}...\` : text`）；`lastAssistantText()` 从 `result.messages` 倒序找最后一条非空 `ai` 消息（`messageText` 兼容字符串与内容数组）。

`streamChat` 的改动只有一处：在 `agent.stream(...)` 的 options 里按需加 `callbacks: [langfuseHandler]`，`CallbackHandler` 带 `userId`、`sessionId`、`tags: ['agentic-rag', plan.intent]`。

#### 4.7.3 `AiChatService`：非流式快照 + 两个包装（✏️ 骨架）

非流式路径不经过 LangChain Agent 回调，所以用 `withObservation` + `withTraceAttrs` 手动埋点，快照字段来自 `retrieveUntilRelevant` 的 `RetrieveLoopResult`：

```ts
export type ChatOptions = {
  /** 默认 true：写入会话与记忆。评测脚本关。 */
  persist?: boolean;
  /** 附带评测快照 */
  includeEval?: boolean;
};
export type ChatResult = {
  sessionId: string | null; answer: string; sources: ChatSource[]; eval?: ChatEvalSnapshot;
};

async chat(
  question: string, topK = 5, user?: AuthUser, sessionId?: string, options?: ChatOptions,
): Promise<ChatResult> {
  const persist = options?.persist !== false;
  const includeEval = Boolean(options?.includeEval);
  // ... 空问题提前返回 ...
  return withObservation('ai-chat', (update) =>
    withTraceAttrs(
      { userId: user?.userId, sessionId, tags: ['ai-chat', 'agentic-rag'] },
      () => this.runChatTurn({ trimmed, topK, user, sessionId, persist, includeEval, update }),
    ),
  );
}
```

`runChatTurn` 里构造快照并在 `finish` 时上报（关键字段）：

```ts
const snapshot = (answer: string): ChatEvalSnapshot => ({
  question: trimmed, answer, intent: plan.intent,
  allowRetrieve: plan.allowRetrieve, allowGraph: plan.allowGraph, allowWeb: plan.allowWeb,
  graphQueries: plan.graphQueries,
  retrieveCount: retrieved?.retrieveCount ?? 0,
  rewritten: Boolean(retrieved?.eval.retried), retryQuery: retrieved?.eval.retryQuery, retrieveEval: retrieved?.eval,
  graphUsed: Boolean(graphHit), // 非流式：图谱查询有返回对象即视为用过
  webUsed: Boolean(web),
  rawHits: (retrieved?.rawHits ?? []).map(toEvalHit), gradedHits: hits.map(toEvalHit),
  webSnippet: web ? web.error || web.items.map((i) => `${i.title}\n${i.url}\n${i.snippet}`).join('\n') : '',
});

const finish = (answer: string, sources: ChatSource[], sid: string | null) => {
  const evalSnap = snapshot(answer);
  update({
    input: { question: trimmed },
    output: { answer, intent: plan.intent, eval: retrieved?.eval },
    metadata: { intent: plan.intent, retrieveCount: evalSnap.retrieveCount, hitTitles: evalSnap.rawHits.map((h) => h.documentTitle) },
  });
  return { sessionId: sid, answer, sources, ...(includeEval ? { eval: evalSnap } : {}) };
};
```

`agentic-retrieve.ts` 的 `retrieveUntilRelevant` 返回类型从 `{ hits, eval, usedQuery }` 扩展为 `RetrieveLoopResult`（多了 `rawHits` 和 `retrieveCount: 1 | 2`），供这里的快照使用。`persist` 为 `false` 时跳过 `sessions.appendTurn` 和短期/长期记忆写入；默认仍为 `true`。HTTP Controller 没有传 `includeEval`，所以 `/ai/chat` 的响应形状不变。

#### 4.7.4 内部步骤的 observation（✏️ 骨架）

`agentic-retrieve.ts` 的 `retrieveAndGrade` 整体包进 `withObservation('retrieve-and-grade')`：成功时 `update({ input: { query: usedQuery, retried }, output: { n: rawHits.length, titles: rawHits.map((h) => h.documentTitle), eval: result.eval } })`；catch 时 `update({ input: { query: usedQuery }, output: { error: detail } })` 并返回 `failed`。业务返回值与 v18 完全一致。

`chat-query-rewrite.service.ts` 的三处内部模型调用各自包一层（名字与记录字段以源码为准）：

| 方法 | observation 名 | 成功 update | 失败 / 降级 update |
|---|---|---|---|
| `classify` | `intent-classify` | `{ input: question, output: plan }` | `{ input: question, output: fallback, metadata: { error: true } }` |
| `gradeHits` | `retrieve-grade` | `{ input: { question, n: hits.length }, output: grade }` | 无命中 `n: 0`；评估失败按有召回放行 |
| `rewriteAfterRetrieve` | `rewrite-query` | `{ input: previousQuery, output: query }` | `{ input: previousQuery, output: fallback }` |

这些 observation 不改变业务返回值；它们只是把「内部模型判断」也暴露到 trace 里，方便你回答「为什么 grader 判了不切题」「改写器为什么没换词」。

---

## 5. 运行验证

本章验收分四步：先在**不配 Langfuse Key** 的情况下跑通终端模式，再配 Key 看 experiment 与 trace，然后用 `EVAL_FILTER` 跑子集，最后改坏检索阈值观察指标下降。

### 5.1 准备：中间件、6 篇 PDF、`.env`

评测脚本用 `NestFactory.createApplicationContext(AppModule)` 启动完整应用，所以 7 个中间件最好都在：

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E 'postgres|mongo|redis|rabbit|elastic|neo4j'
curl -s http://localhost:9200/kh_chunk/_count?pretty
```

按第 18 章 5.1 的流程上传并发布 `test-files/` 下 6 篇 PDF，等待索引完成。本章黄金集直接依赖其中 3 篇的标题（金标是标题子串）：

| 文件 | 标题 | 被哪些金标引用 |
|---|---|---|
| `01-travel-expense-policy.pdf` | 差旅与费用报销管理办法（2026 版） | `kb-travel-signoff` → `['差旅']` |
| `02-production-release-sop.pdf` | 生产环境变更发布流程（SOP） | `kb-release-window` → `['生产环境变更', '发布']` |
| `03-info-security-account-policy.pdf` | 信息安全与账号权限管理办法（2026 版） | `kb-vpn-account` → `['信息安全']` |

`.env` 至少确认（先用**不配 Langfuse Key** 的配置）：

```dotenv
DOCUMENT_REQUIRE_APPROVAL=false
OPENAI_API_KEY=sk-...
OPENAI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
MODEL_NAME=qwen-plus
EMBEDDING_DIMENSION=1024
RAG_RERANK_ENABLED=true
RAG_MIN_SCORE=0.4
# LANGFUSE_PUBLIC_KEY=
# LANGFUSE_SECRET_KEY=
# LANGFUSE_BASE_URL=https://cloud.langfuse.com
```

先确认检索能命中金标文档（`$BASE` / `$TOKEN` 的获取见第 18 章 5.1）：

```bash
curl -s -X POST "$BASE/rag/search" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"query":"差旅 加签","topK":5}' | jq '.[].documentTitle'
```

如果输出里没有「差旅与费用报销管理办法（2026 版）」，先修语料/索引/embedding，不要继续跑评测——检索层指标会全挂，浪费 judge 调用。然后：

```bash
pnpm install
```

### 5.2 第一次运行：不配 Langfuse Key（终端模式）

```bash
pnpm eval:rag
```

期望现象（按 `run-experiment.ts` 的代码路径）：

1. `startLangfuseTracing()` 因 `isLangfuseEnabled()` 为 false 直接返回，不启动 `NodeSDK`；
2. `createApplicationContext` 启动模块并连接中间件；
3. 打印 `未配置 LANGFUSE_*，只在终端打印分数`；
4. 按 `GOLDEN_DATASET` 顺序串行跑 9 条题；每题先打 `评测：<id> <问题>`，再打 4 行左右的分数；
5. 最后 `shutdownLangfuseTracing()`（no-op）和 `app.close()`，进程正常退出。

终端输出**示意**（回答内容、分数、comment 会随模型与语料不同而变化）：

```text
[Nest] 12345  - 2026/12/24 10:00:00     LOG [NestFactory] Starting Nest application...
[Nest] 12345  - 2026/12/24 10:00:01     LOG [InstanceLoader] AppModule dependencies initialized
...
[Nest] 12345  - 2026/12/24 10:00:03    WARN [EvalRag] 未配置 LANGFUSE_*，只在终端打印分数
[Nest] 12345  - 2026/12/24 10:00:03     LOG [EvalRag] 评测：chitchat-hello 你好

[chitchat-hello] intent=chitchat answer=你好！有什么可以帮你的？
  intent_match=1  intent=chitchat
  tool_policy=1  工具策略符合意图
[Nest] 12345  - 2026/12/24 10:00:05     LOG [EvalRag] 评测：kb-travel-signoff 出差预估费用超过五千谁还要加签？

[kb-travel-signoff] intent=kb answer=出差预估费用超过 5000 元时，除部门负责人审批外，还需财务负责人张敏加签……
  intent_match=1  intent=kb
  tool_policy=1  工具策略符合意图
  hit_at_5=1  命中 差旅与费用报销管理办法（2026 版） / ...
  precision_at_5=0.4  相关 2/5
  completeness=1  覆盖 2/2。……
  groundedness=1  supported：……
...
```

读输出时注意：

- **跳过的指标不会出现**。`chitchat-hello` 没有 `hit_at_5` / `groundedness`，不是漏了，是金标没要求；`kb-overtime-meal` 没有 `completeness`（没有 `keyPoints`）。
- **judge 指标依赖 Key**。`OPENAI_API_KEY`（或 `LLM_API_KEY` / `DASHSCOPE_API_KEY`）同时供主模型和 judge 使用；如果没配，`refusal_quality` / `completeness` / `groundedness` 会静默消失，只留确定性指标。
- **终端分支串行**，9 条题会依次出现；每题内部 3 个 judge 是并发调用的。9 条题跑完通常需要几分钟，取决于模型延迟。
- 如果某题 `tool_policy=0`，comment 会列出所有失败原因（如「应检索但未检索；应联网但未联网」）；如果 `hit_at_5=0`，comment 会列出实际 Top5 标题（`Top5=...` 或 `Top5=空`）。

### 5.3 配 Langfuse Key：终端汇总 + UI

在 [Langfuse Cloud](https://cloud.langfuse.com) 创建项目（或使用自建实例），到项目 Settings → API Keys 创建一对 key，写入 `.env`：

```dotenv
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com
# 美区：https://us.cloud.langfuse.com；自建：填你的 Langfuse 地址
EVAL_JUDGE_MODEL=qwen-plus
EVAL_CONCURRENCY=2
```

重跑 `pnpm eval:rag`。终端会先出现 `Langfuse tracing 已启动 baseUrl=...`，随后是并发的 `评测：...` 日志（默认 2 个 item 并发），最后打印 `result.format()` 的汇总。**示意**：

```text
[Nest] 12345  - 2026/12/24 10:10:00     LOG [Langfuse] Langfuse tracing 已启动 baseUrl=https://cloud.langfuse.com
...
[Nest] 12345  - 2026/12/24 10:10:05     LOG [EvalRag] 评测：chitchat-hello 你好
[Nest] 12345  - 2026/12/24 10:10:05     LOG [EvalRag] 评测：kb-travel-signoff 出差预估费用超过五千谁还要加签？
...
Individual Results: Hidden (9 items)
💡 Call format({ includeItemResults: true }) to view them

──────────────────────────────────────────────────
🧪 Experiment: agentic-rag
📋 Run name: agentic-rag - 2026-12-24T02:10:00.000Z - 流式 Agent：意图/工具/检索 Hit·Precision/拒答/忠实度
9 items
Evaluations:
  • intent_match
  • tool_policy
  • hit_at_5
  • precision_at_5
  • completeness
  • groundedness
  • rewrite_loop
  • false_hit
  • refusal_quality
Average Scores:
  • intent_match: 0.889
  • tool_policy: 1.000
  • hit_at_5: 0.667
  • precision_at_5: 0.600
  • completeness: 0.833
  • groundedness: 0.857
  • rewrite_loop: 1.000
  • false_hit: 1.000
  • refusal_quality: 1.000
```

说明：

- 上面是 `@langfuse/client` 5.13.0 `format()` 的**默认格式**：不传 `includeItemResults: true` 时不打印逐项明细，只打印实验名、run 名、描述、item 数、指标名和平均分。`Evaluations` 的顺序按各 item 返回的 score 收集，可能随并发顺序变化；数值是示意。
- **Average Scores 的分母因指标而异**：`intent_match` 9 个样本、`hit_at_5` 3 个、`rewrite_loop` 1 个、`refusal_quality` 2 个（见 4.3 的表）。不要把它们当成同一批题的横向对比，更不要把平均分直接相加。
- 没有 `Dataset Run` 链接，因为 `data` 是本地数组，不是 Langfuse Dataset；run 名里带 ISO 时间戳，每次运行都不同。

在 Langfuse UI 里看什么：

1. 打开项目 → **Experiments**（不同版本菜单名可能略有差异）→ 找到 `agentic-rag - <时间戳>` 这次 run；
2. 列表里能看到 9 个 item 的分数；点开某一项进入对应 trace，根 observation 是 `experiment-item-run`，下面能看到 Agent 的模型调用、工具调用，以及 `intent-classify` / `retrieve-grade` / `retrieve-and-grade` / `rewrite-query` 这些自定义 observation；
3. trace 上挂着 score（`intent_match` / `hit_at_5` / `groundedness` 等），带 `comment`；tags 里能看到 `agentic-rag`、`eval`、意图（如 `kb`），userId 是 `eval-admin`（或你的 `EVAL_USER_ID`）；
4. 线上请求的 trace 在 **Tracing** 视图：启动 `pnpm start:dev` 并配好同一组 Key，调 `/ai/chat/stream` 会生成带 `sessionId` 的 trace；调 `/ai/chat` 会生成 `ai-chat` 根 observation 的 trace。它们和实验 trace 共用同一套 observation 命名，便于对比「评测里」与「线上」的同一步。

> 如果 UI 里找不到实验 trace：先确认终端是否打印了 `Langfuse tracing 已启动`、是否有 `LANGFUSE_PUBLIC_KEY` 拼错、`LANGFUSE_BASE_URL` 是否与你的项目区域一致。SDK 的 span 导出是批量异步的，脚本末尾 `await shutdownLangfuseTracing()` 和 `await langfuse.flush()` 就是为了在退出前把数据送出去。

### 5.4 只跑子集：`EVAL_FILTER`

`EVAL_FILTER` 按 `metadata.id` 或 `metadata.suite` 精确匹配。Git Bash 写法：

```bash
EVAL_FILTER=kb-hit pnpm eval:rag
EVAL_FILTER=kb-annual-party pnpm eval:rag
EVAL_FILTER=kb-empty pnpm eval:rag
```

期望：

| 命令 | 跑几条 | 题目 |
|---|---|---|
| `EVAL_FILTER=kb-hit pnpm eval:rag` | 3 | `kb-travel-signoff`、`kb-vpn-account`、`kb-release-window` |
| `EVAL_FILTER=kb-annual-party pnpm eval:rag` | 1 | `kb-annual-party` |
| `EVAL_FILTER=kb-empty pnpm eval:rag` | 2 | `kb-annual-party`、`kb-intern-defense` |

`kb-hit` 子集的终端汇总会只出现 6 个指标（`intent_match`、`tool_policy`、`hit_at_5`、`precision_at_5`、`completeness`、`groundedness`），`items` 数为 3；`kb-annual-party` 只出现 `intent_match`、`tool_policy`、`refusal_quality`、`false_hit`、`groundedness`。如果 `EVAL_FILTER` 写错（比如 `kb_hit`），过滤结果为 0 条：Langfuse 分支打印 `No experiment results to display.`，终端分支只打印 warning，不会报错——用 `EVAL_FILTER=kb-hit` 这种精确值。

### 5.5 改坏一个检索阈值，观察指标下降

先留基线：

```bash
EVAL_FILTER=kb-hit pnpm eval:rag
```

记录 3 条题的 `hit_at_5` / `precision_at_5`（以及回答是否切题）。然后编辑 `.env`，把 rerank 最低分改成几乎不可能通过的值：

```dotenv
RAG_MIN_SCORE=0.99
```

重跑同一条命令（脚本是独立进程，会重新读取 `.env`）：

```bash
EVAL_FILTER=kb-hit pnpm eval:rag
```

期望看到：

- 日志里 `检索过滤：rerank=..., minScore=0.99, best=..., kept=0, return=0`（`kept=0` 说明所有 rerank 命中都被阈值过滤）；
- `rawHits` 为空 → `hit_at_5=0  Top5=空`，`precision_at_5=0  无召回`；
- `gradeHits` 收到空数组，直接返回 `{ ok: false, reason: 'empty', text: '未检索到资料' }`，不调评估模型；
- Agent 可能尝试 `rewrite_query` 再查一次，仍然 `empty`；最终回答承认没有；
- `completeness` 通常掉到 0（要点没覆盖），`groundedness` 可能仍是 1（「承认没有」不算编造）。

一个值得亲手验证的细节：把 `RAG_MIN_SCORE` 调到中间值（比如 `0.85`），可能只剩 1 条相关文档。这时 `precision_at_5` 会从 `相关 1/5 = 0.2` 变成 `相关 1/1 = 1.0`，看起来「更准了」；但 `hit_at_5` 仍然是 1，且返回条数从 5 缩到 1，实际召回覆盖变窄。因为 `precision_at_5` 的分母是 `top.length`，不是固定 5——这正是为什么两个指标要一起看，并且要关注实际返回条数。

还可以试：

- `RAG_HYBRID_TOP_K=1`：每路只召回 1 条，rerank 候选池变小，观察 hit/precision 变化；
- `RAG_RERANK_ENABLED=false`：走 RRF 降级，**`RAG_MIN_SCORE` 不再生效**；日志里不会出现 `检索过滤：...`。这能验证「阈值只在 rerank 路径生效」；
- 改完记得把 `.env` 恢复为 `RAG_MIN_SCORE=0.4`、`RAG_RERANK_ENABLED=true`，再跑一次基线确认回升。

### 5.6 验收清单

- [ ] 不配 `LANGFUSE_*` 时 `pnpm eval:rag` 正常退出，打印 `未配置 LANGFUSE_*，只在终端打印分数`，9 条题逐条输出分数；
- [ ] 跳过指标（如 `chitchat-hello` 的 `hit_at_5`）不出现在输出里；
- [ ] 配 Key 后终端出现 `Langfuse tracing 已启动 baseUrl=...`，末尾打印 `🧪 Experiment: agentic-rag` 汇总；
- [ ] 在 Langfuse UI 的 Experiments 看到本次 run、9 个 item、各指标 score；点开一项能看到 `experiment-item-run` trace 与自定义 observation；
- [ ] `EVAL_FILTER=kb-hit pnpm eval:rag` 只跑 3 条；`EVAL_FILTER=kb-annual-party` 只跑 1 条；
- [ ] `RAG_MIN_SCORE=0.99` 时 `hit_at_5` 下降/变 0，恢复 `0.4` 后回升；
- [ ] 能解释为什么 `RAG_MIN_SCORE` 调高后 `precision_at_5` 可能从 0.2 变成 1.0（分母变小），而 `hit_at_5` 不一定下降；
- [ ] 知道 judge 失败/未配 Key 时指标会「静默消失」，并能通过本应出现的指标反查配置。

---

## 6. 对照答案

### 6.1 两条万能命令

```bash
# 看单个文件的最终形态
git show 66bce3f:src/ai/eval/evaluators.ts

# 看 v18 → v19 的增量（只看某个文件）
git diff 8f78a3b 66bce3f -- src/ai/eval/evaluators.ts

# 看全部改动规模
git diff 8f78a3b 66bce3f --stat
```

### 6.2 行号地图（以 `66bce3f` 为准）

| 文件 | 行号 | 内容 |
|---|---|---|
| `src/ai/eval/eval.types.ts` | L1~L63 | `ChatEvalHit`、`ChatEvalSnapshot`、`GoldenExpected`、`GoldenItem` |
| `src/ai/eval/golden-dataset.ts` | L1~L116 | 头注释 L1~L9；`GOLDEN_DATASET` 9 条题 L10~L116 |
| `src/ai/eval/evaluators.ts` | L1~L45 | `EvalScore`、`EvalArgs`、`titlesOf` / `matchesGold` / `hitMatchesGold` / `formatKbContext` |
| 同上 | L48~L111 | `intentMatch` L48~L64；`toolPolicy` L67~L89；`rewriteLoop` L92~L111 |
| 同上 | L113~L216 | `refusalQuality` L113~L150；`hitAt5` L153~L170；`precisionAt5` L173~L193；`falseHit` L199~L216 |
| 同上 | L218~L307 | `completeness` L218~L271；`groundedness` L273~L307 |
| 同上 | L309~L395 | `JudgeResult` / `getJudgeLlm` / `invokeJudge` L309~L364；`toLangfuseEvaluator` / `AGENT_EVALUATORS` L366~L395 |
| `src/ai/eval/run-experiment.ts` | L1~L49 | 导入、`logger`、`evalUser`；`main` 前半（tracing、Nest 上下文、过滤、`task`） |
| 同上 | L51~L95 | Langfuse Experiment 分支 L51~L65；终端分支 L66~L86；shutdown / `app.close` / `main().catch` L88~L95 |
| `src/observability/langfuse.ts` | L14~L35 | `isLangfuseEnabled` L14~L18；`startLangfuseTracing` L20~L29；`shutdownLangfuseTracing` L31~L35 |
| 同上 | L37~L61 | `withObservation` L37~L49；`withTraceAttrs` L51~L61 |
| `src/ai/ai-stream.service.ts` | L54~L59 | `AgentEvalTrace` |
| 同上 | L384~L462 | `runForEval`；辅助函数 `silentWriter` / `formatWebSnippet` / `toEvalHit` / `lastAssistantText` / `messageText` 在 L705~L755 |
| `src/ai/ai-chat.service.ts` | L30~L42 | `ChatOptions` / `ChatResult` |
| 同上 | L94~L227 | `chat` 包装 L94~L131；`snapshot` 与 `finish` L184~L227 |
| `src/ai/agentic-retrieve.ts` | L39~L45 | `RetrieveLoopResult` |
| 同上 | L61~L168 | `retrieveAndGrade` L61~L116；`retrieveUntilRelevant` L122~L168 |
| `src/ai/chat-query-rewrite.service.ts` | L219~L352 | `classify` L219~L257；`gradeHits` L269~L305；`rewriteAfterRetrieve` L311~L352 |
| `src/main.ts` | L1~L26 | 启动 tracing / shutdown hooks / beforeExit |

### 6.3 自检问题

- [ ] 为什么评测走 `runForEval` 而不是 HTTP `/ai/chat`？它和 `streamChat` 共用哪一段代码？
- [ ] `rawHits` 和 `gradedHits` 分别喂给哪些指标？为什么 `false_hit` 只看 `gradedHits`？
- [ ] `hit_at_5` 和 `precision_at_5` 的跳过条件是什么？为什么空数组 `[]` 与字段缺省含义不同？
- [ ] `precision_at_5` 的分母为什么不是固定 5？这会导致什么反直觉现象？
- [ ] 哪 6 个指标是确定性的？哪 3 个用 LLM judge？为什么拒答不用关键词？
- [ ] `value=null` 为什么会被 `toLangfuseEvaluator` 过滤？judge 失败时用户能看到什么？
- [ ] `runForEval` 的 `rawHits` 为什么只取最后一次检索？`gradedHits` 为什么要 `flatMap` 所有轮次？
- [ ] `isLangfuseEnabled()` 检查哪两个变量？没有 Key 时 `withObservation` 做了什么？
- [ ] 为什么 `startLangfuseTracing()` 要在 `NestFactory.create` 之前？`app.close()` 为什么不能省？
- [ ] 改 `RAG_MIN_SCORE` 为什么在 `RAG_RERANK_ENABLED=false` 时无效？

---

## 7. 踩坑点 & 方舟适配

### 7.1 方舟适配：`EVAL_JUDGE_MODEL` 只改 `.env`，不改代码默认值

`getJudgeLlm()` 的配置解析链（对应源码）：

```ts
apiKey  = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || process.env.DASHSCOPE_API_KEY
model   = process.env.EVAL_JUDGE_MODEL || process.env.MODEL_NAME || process.env.LLM_MODEL || 'qwen-plus'
baseURL = process.env.OPENAI_BASE_URL || process.env.LLM_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'
timeout = Number(process.env.AI_QUERY_REWRITE_TIMEOUT_MS ?? 20000)
temperature: 0, maxRetries: 0, useResponsesApi: false
```

所以：

- 如果主链路已经切到方舟（`OPENAI_API_KEY` 是方舟 Key、`OPENAI_BASE_URL` 是方舟兼容地址、`MODEL_NAME` 是方舟模型/端点 ID），**不改任何东西**，judge 自动用方舟模型；
- 如果想让 judge 用另一个方舟模型（比如更快/更便宜的模型），只在 `.env` 加一行 `EVAL_JUDGE_MODEL=<方舟模型或接入点 ID>`，**不要改代码里的 `'qwen-plus'` 默认值**；
- `EVAL_JUDGE_MODEL` 只影响 judge，不影响主模型（`AiStreamService` 用 `MODEL_NAME` / `LLM_MODEL`）和改写/评估模型（`ChatQueryRewriteService` 用自己的配置）；judge 的 Key 和 baseURL 与主模型共用，不能单独配 Key；
- 方舟模型必须支持 `withStructuredOutput`（底层走工具调用 / JSON Schema）。如果模型不支持，judge 会失败并**静默消失**（见 7.2）；优先选支持 function calling / JSON 输出的模型；
- 方舟排队或长 prompt 可能导致 judge 超过 20s；把 `AI_QUERY_REWRITE_TIMEOUT_MS` 调大（如 30000）即可，注意它同时影响改写/评估模型的超时；`maxRetries: 0` 表示 judge 超时不重试，直接算失败。

### 7.2 judge 输出 JSON 不稳定时的容错

代码的容错分三层：

1. **Schema 约束**：`refusalSchema` / `completenessSchema` / `groundednessSchema` 用 Zod 定义字段与类型；`withStructuredOutput(schema)` 要求模型返回可解析的结构化对象。缺字段、类型不对（比如 `refused` 返回字符串）会抛错；
2. **异常捕获**：`invokeJudge` 的 `try/catch` 把任何异常转成 `{ ok: false, error: 'judge 失败：...' }`，不会让整个评测中断；
3. **分数降级**：evaluator 收到 `!judged.ok` 时返回 `{ name, value: null, comment: judged.error }`；`toLangfuseEvaluator` 过滤掉 `null`，所以该指标在终端和 Langfuse 里都不出现。

这意味着「judge 输出不稳定」的表现不是报错，而是**指标缺失**。排查顺序：

1. 跑 `EVAL_FILTER=kb-annual-party pnpm eval:rag`，看 `refusal_quality` 和 `groundedness` 是否出现；没出现就说明 judge 没跑成功；
2. 检查 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `EVAL_JUDGE_MODEL` 是否与方舟控制台的模型 ID 一致；
3. 换一个明确支持 function calling / JSON 输出的模型；避开会把 JSON 包在思考文本或代码块里的模型；
4. 调大 `AI_QUERY_REWRITE_TIMEOUT_MS`，排除超时；
5. 如果仍不稳定，可以临时在 `invokeJudge` 的 `catch` 里 `console.error(error)` 看原始异常（属于调试改动，不要提交）。

注意：`judgeLlmReady` 是进程级缓存，第一次调用时没 Key 就不会再初始化；所以不要指望在评测过程中动态补环境变量，必须在启动脚本前配好 `.env`。

### 7.3 embedding 维度与检索配置

评测不直接算 embedding，但 `runForEval` 走的 `HybridRetrievalService.retrieve` 会：

1. 用 `EmbeddingService.embed(query)` 把问题向量化；
2. 在 ES 的 `kh_chunk` 上做 kNN（维度必须等于索引 mapping 的 `dims`，默认 `EMBEDDING_DIMENSION=1024`）+ BM25；
3. RRF 融合 → rerank → `RAG_MIN_SCORE` 过滤 → 取 topK=5。

所以评测前要保证：

- `EMBEDDING_DIMENSION` 与 ES 索引、已写入文档的向量维度一致；改 embedding 模型/维度后必须重建索引并重新上传 6 篇 PDF，否则 kNN 报维度不匹配或召回为空，`hit_at_5` 会全掉；
- `EMBEDDING_BASE_URL` / `EMBEDDING_MODEL` / `EMBEDDING_API_KEY`（或 `DASHSCOPE_API_KEY`）可用；embedding 失败时 `HybridRetrievalService` 会退回关键词通道（`embedQuery` catch 返回 `null`），召回质量下降但不是崩溃；
- `RAG_RERANK_ENABLED=true` 且 rerank 调用成功时，`RAG_MIN_SCORE` 才生效；方舟主线没有 DashScope rerank，通常设 `RAG_RERANK_ENABLED=false` 走 RRF 降级，此时 `score` 是 RRF 分（0.01~0.05 量级），**不要拿它和 rerank 的 0~1 分比较**，也不要调 `RAG_MIN_SCORE` 指望过滤；
- judge 与 embedding 无关；embedding 挂了只影响检索层指标，不影响 judge 配置本身。

### 7.4 Langfuse 云端网络不通时的降级

- **最稳的降级**：注释掉 `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`，`isLangfuseEnabled()` 返回 false，评测走终端分支，不创建 SDK、不发网络请求；
- **线上服务**：`startLangfuseTracing()` 启动 SDK 是异步导出；Langfuse 不通时应用仍能启动和回答，但 exporter 会重试/打印网络错误。如果不需要 tracing，去掉 Key 即可；
- **评测脚本**：有 Key 时会走 `langfuse.experiment.run`，它需要调用 Langfuse API 创建 experiment/score；云端不通可能表现为超时、报错，最终由 `main().catch` 退出 1。`LANGFUSE_TIMEOUT`（`LangfuseClient` 默认 5 秒）控制 API 超时，可按需调大，但网络完全不通时调大只会更慢；
- **自建**：把 `LANGFUSE_BASE_URL` 指向可达的 Langfuse 实例（Docker 自建或公司内网部署），SDK 会自动用该地址上报；
- **区域**：Langfuse Cloud 有 EU / US 区域，key 与 baseURL 必须匹配；EU 默认 `https://cloud.langfuse.com`，US 用 `https://us.cloud.langfuse.com`。

### 7.5 其他容易踩的坑

- **只配一个 Key**：`isLangfuseEnabled` 要求 public 和 secret 同时存在；只配一个等于没配，终端只会看到「未配置 LANGFUSE_*」。
- **`EVAL_FILTER` 是精确匹配**：`kb-hit` 是 suite，`kb-travel-signoff` 是 id；写 `kb` 不会匹配任何题（没有叫 `kb` 的 suite/id），结果是 0 条。
- **`EVAL_CONCURRENCY=0`**：Experiment Runner 的 worker 数是 `Math.min(maxConcurrency, data.length)`，0 会导致没有任何 item 被执行；默认 2，建议 1~2，避免同时打太多模型请求触发限流。
- **终端分支 task 抛错**：Langfuse 分支会跳过失败 item 继续；终端分支没有 try/catch，异常会让整个脚本退出 1。单题复现时优先用 `EVAL_FILTER=<id>`。
- **`precision_at_5` 的「假好看」**：分母是 `top.length`，返回条数变少时 precision 会上升（1/5 → 1/1），但召回覆盖变窄；一定要和 `hit_at_5` 一起看。

### 7.6 已知限制与生产化改进

| 限制 | 代码事实 | 影响 | 改进方向 |
|---|---|---|---|
| `rawHits` 只取最后一次检索 | `runForEval` 里 `const last = trace.retrieves.at(-1)` | 首轮命中、改写后丢失时，检索层指标会低估首轮召回 | 记录每轮 `rawHits`，或取并集/首轮 |
| `precision_at_5` 分母不固定 | `relevant / top.length` | 召回变少时 precision 可能虚高 | 改为固定 5（空位算不相关），或同时报告 Recall@5 |
| judge 失败静默 | `value=null` 被 `toLangfuseEvaluator` 过滤 | 没配 Key / 模型不兼容时指标消失，无报错 | 区分「跳过」与「失败」，失败写 0 或单独 status/score |
| 没有 CI 门禁 | 没有 `runEvaluators`，不检查平均分阈值 | 分数下降不会让流水线失败 | 加 `runEvaluators` + 阈值断言 + `process.exit(1)` |
| 没有远程 Dataset / run 对比 | `data` 是本地数组，`runName` 自动时间戳 | 无法在 SDK 层做 dataset versioning | 用 Langfuse Dataset 或自建结果 JSON 对比 |
| 金标只有 9 条 | `GOLDEN_DATASET` 固定 9 项 | 覆盖面有限，容易过拟合 | 扩充题库、按 suite 分层、定期加线上 badcase |
| 标题子串匹配脆弱 | `matchesGold` 双向 `includes` | 文档改名/重名会误判 | 改用稳定 docKey 或语义匹配 |
| 不评图谱/联网质量 | 只有 `tool_policy` 检查是否调用 | 图谱答错、网页内容差不会被扣分 | 增加 `graph_evidence` / `web_citation` 指标 |
| `runForEval` 仍读长期记忆 | `longMemory.search(user.userId, undefined, trimmed)` | 用真实用户 ID 评测会受记忆影响 | 评测用户固定为无记忆 ID，或加开关跳过 |
| 快照 excerpt 截断 400 字；HTTP 不返回 `eval` | `toEvalHit` 截 400 字；`AiController.chat` 未传 `includeEval` | 长资料可能被截断；前端拿不到快照 | 按需调大；加查询参数或调试接口 |

### 7.7 方舟适配清单（只改 `.env`）

| 变量 | 方舟建议 | 说明 |
|---|---|---|
| `OPENAI_API_KEY` | 方舟 API Key | 主模型与 judge 共用 |
| `OPENAI_BASE_URL` | 方舟 OpenAI 兼容地址（以附录 A 为准） | 不要带多余路径 |
| `MODEL_NAME` | 支持 function calling 的模型/端点 ID | Agent 工具循环依赖它 |
| `EVAL_JUDGE_MODEL` | 可选；填方舟上结构化输出稳定的模型 | 不填则跟随 `MODEL_NAME`；只影响 judge |
| `AI_QUERY_REWRITE_TIMEOUT_MS` | 20000~30000 | judge 超时也用它 |
| `EMBEDDING_*` | 按方舟 embedding 配置，维度与 ES 一致 | 改模型需重建索引 |
| `RAG_RERANK_ENABLED` | `false`（方舟主线无 DashScope rerank） | 关掉后 `RAG_MIN_SCORE` 不生效 |
| `LANGFUSE_*` | 可选 | 不配则只打终端；配了需保证网络可达 |
| `EVAL_CONCURRENCY` / `EVAL_FILTER` / `EVAL_USER_ID` | 按需 | 只影响评测，不影响线上问答 |

---

## 8. 课后练习

### 8.1 不改代码：跑通终端模式并解释缺失指标

不配 Langfuse Key，跑 `pnpm eval:rag`，抄下至少 5 条题的输出。对每条题回答：哪些指标没出现？是「金标没要求」还是「judge 没配 Key / 失败了」？

### 8.2 不改代码：用 `EVAL_FILTER` 跑子集

分别跑 `EVAL_FILTER=kb-hit`、`EVAL_FILTER=kb-annual-party`、`EVAL_FILTER=kb-empty`，记录 item 数与指标集合。再故意写错 `EVAL_FILTER=kb_hit`，观察 0 条时的输出。

### 8.3 不改代码：改坏阈值再恢复

按 5.5 把 `RAG_MIN_SCORE` 改成 `0.99`，记录 `hit_at_5` / `precision_at_5` 的变化；再试 `RAG_RERANK_ENABLED=false`，确认阈值不生效。最后恢复配置并重跑基线。

### 8.4 改代码：让终端打印逐项明细

把 `run-experiment.ts` 的 `console.log(await result.format())` 改成 `console.log(await result.format({ includeItemResults: true }))`，观察终端是否出现每题 input/expected/actual/scores 与 trace 链接（本地数据没有 Dataset Item 链接，但有 Trace 链接）。思考：为什么默认不打印明细？

### 8.5 改代码：加一个回归门禁

在 `langfuse.experiment.run` 的参数里加 `runEvaluators`，例如：计算 `hit_at_5` 的平均分，低于 0.8 时 throw 或 `process.exit(1)`。先在终端分支之外验证，再思考：门禁阈值应该基于哪些指标？judge 指标波动大时怎么办？

### 8.6 改代码：给黄金集加一条题

基于 `05-customer-data-classification.pdf`（客户数据分级与脱敏规范，负责人刘洋）新增一条 `suite: 'kb-hit'` 的题：写 `input.question`、`relevantDocTitles`（标题子串）、`keyPoints`、`judgeGroundedness`。用 `EVAL_FILTER=<新 id>` 单独跑，确认新题能产出 `hit_at_5`、`precision_at_5`、`completeness`、`groundedness`。

### 8.7 改代码：让检索指标看到首轮结果

当前 `rawHits` 只取最后一次检索。修改 `AgentEvalTrace` 与 `runForEval`，记录每轮检索的 `rawHits`，让 `hit_at_5` 取「首轮」或「任一轮」的并集。用一条「首轮命中、改写后没命中」的构造题验证差异，并说明哪种口径更符合你的评测目标。

### 8.8 改代码：让 judge 失败可见

当前 judge 失败返回 `value: null`，被 `toLangfuseEvaluator` 过滤。设计一种不把「跳过」和「失败」混在一起的做法（例如失败时 `value: 0` 并加 `comment: 'judge 失败：...'`，或额外输出一个 `judge_ok` 指标）。改完用错误的 `EVAL_JUDGE_MODEL` 验证失败可见。

### 8.9 思考题

- 为什么 `runForEval` 不直接用 `AiChatService.chat(..., { includeEval: true })` 来做评测？两条路径的 Agent 行为有哪些差异？
- 如果 `groundedness` 是 1 但 `completeness` 是 0，最可能的原因是什么？应该先改 Prompt 还是先改检索？
- 如果 `hit_at_5` 是 1 但 `groundedness` 是 0，问题出在哪一层？为什么说「检索对了不代表生成对了」？
- 为什么 `judge` 的 `temperature` 设为 0、`maxRetries` 设为 0？这和「评测要稳定」有什么关系？

**本章小结**：v19 没有新增业务功能，但装上了两把尺子：**离线评测**（`GOLDEN_DATASET` → `runForEval` → `ChatEvalSnapshot` → `AGENT_EVALUATORS` → 终端 / Langfuse Experiment）与**线上可观测**（`NodeSDK` + `LangfuseSpanProcessor` + `withObservation` / `withTraceAttrs` + `CallbackHandler`）。记住三句话：检索指标看 `rawHits`，生成指标看 `gradedHits`；`value=null` 是跳过而不是 0 分，judge 失败也会静默变成跳过；没有 Key 也能评测，云端不通时最稳的降级是去掉 Key。下一章进入 [第 20 章 · MinerU 精准解析](20-MinerU精准解析.md)：扫描件 PDF、公式和表格怎么进流水线；之后每加一个功能，都可以回到本章的评测集做一次回归。
