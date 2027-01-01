# 第 11 章 · RAG 对话

> 对应分支：**v11**（commit `2b25985`，上一章 `7744dad`）
> 预计学时：4 小时
> 前置：[第 10 章 · 搜索与图谱查询 API](10-搜索与图谱查询API.md)
> 学完你能：把"整篇文档搜索"下沉到"知识块检索"；用 BM25 + 向量双通道召回并用 RRF 融合；理解并手写 `1/(k+rank)`；接上 rerank 精排并在失败时自动降级；把召回内容拼成带编号的 Prompt，让模型输出带 `[n]` 引用的回答；用 4 篇制度文档做一次可复现的 RAG 验收。

---

## 1. 本章地图

到第 10 章为止，系统已经有三套"找东西"的能力：

1. **PostgreSQL**：按 ID、分类、作者、状态查文档列表与详情；
2. **Elasticsearch `kh_document`**：按关键词查整篇文档（BM25 + IK 分词）；
3. **Neo4j**：按实体/关系查图谱。

但用户真正想问的，往往不是"把 ID 为 123 的文档给我"，而是：

> "上线前怎么做灰度？"
> "P0 故障谁指挥？"
> "新员工第一周要装什么？"

这类问题的答案散落在某篇制度的某一个小节里。直接把整篇文档丢给模型，既浪费上下文，也会让模型被无关段落干扰。本章要做的是：

> **先把文档切成块，检索出最相关的几块，再让模型"看着这几块材料"回答。**

这就是 **RAG（Retrieval-Augmented Generation，检索增强生成）**。本章一句话概括：

> 检索负责"找对材料"，模型负责"读懂材料并组织语言"。

本章新增了一个顶层模块 `src/ai/`，并且第一次把 `src/pipeline/` 里的 `EmbeddingService`、`VectorIndexService` 接到"读路径"上。v11 的改动规模是 **18 个文件、+798/−21 行**：

| 类型 | 文件 | 规模 | 说明 |
|---|---|---|---|
| 【新】 | `src/ai/ai-chat.service.ts` | 156 行 | RAG 主流程：检索 → 拼 Prompt → 调 LLM → 抽引用 |
| 【新】 | `src/ai/hybrid-retrieval.service.ts` | 59 行 | 查询向量化 + 混合召回 + rerank 编排 + 降级 |
| 【新】 | `src/ai/reranker.service.ts` | 119 行 | DashScope `text-rerank` 私有协议调用，失败返回 `null` |
| 【新】 | `src/ai/ai.controller.ts` | 32 行 | `POST /rag/search`、`POST /ai/chat` |
| 【新】 | `src/ai/ai.module.ts` | 13 行 | 装配 Service/Controller |
| 【新】 | `src/ai/dto/chat.dto.ts` | 18 行 | `content` + `topK`（1~10） |
| 【新】 | `src/ai/dto/rag-search.dto.ts` | 17 行 | `query` + `topK`（1~20） |
| 改 | `src/pipeline/vector-index.service.ts` | +178/−3（stat 181） | 新增 `keywordSearch` / `knnSearch` / `searchHybrid` / `rrfFuse` |
| 改 | `src/pipeline/types/pipeline.types.ts` | +13 行 | 新增 `ChunkHit` |
| 改 | `src/pipeline/search-index.service.ts` | +3/−15 | 去掉启动时"发现不是 IK 就删索引重建"的逻辑 |
| 改 | `src/app.module.ts` | +2 行 | 注册 `AiModule` |
| 改 | `.env.example` | +9 行 | `RAG_*` / `RERANK_*` / `AI_CHAT_TIMEOUT_MS` |
| 【新】 | `test-files/rag-*.json` | 4 篇 | 带"金丝雀问题"的可问答制度文档 |
| 【新】 | `curl-rag.md` | 117 行 | 多文档发布、`/rag/search`、`/ai/chat` 验证脚本 |
| 改 | `curl-read.md` | +30/−3 | 单篇 SOP 的三问补充 |

目录结构（只列本章相关）：

```text
src/
├── ai/                                       # 【新】RAG 对话模块（v11 首秀）
│   ├── ai-chat.service.ts                    # 【新】检索 → Prompt → LLM → 引用抽取
│   ├── hybrid-retrieval.service.ts           # 【新】混合召回 + rerank 编排
│   ├── reranker.service.ts                   # 【新】DashScope text-rerank，可降级
│   ├── ai.controller.ts                      # 【新】两个 HTTP 入口
│   ├── ai.module.ts                          # 【新】模块装配
│   └── dto/
│       ├── chat.dto.ts                       # 【新】content + topK(1~10)
│       └── rag-search.dto.ts                 # 【新】query + topK(1~20)
├── pipeline/
│   ├── vector-index.service.ts               # 改：+178/−3，双通道召回 + RRF
│   ├── search-index.service.ts               # 改：启动时不再删索引重建
│   └── types/pipeline.types.ts               # 改：+ChunkHit
└── app.module.ts                             # 改：注册 AiModule
test-files/
├── rag-canary.json                           # 【新】生产灰度发布 SOP
├── rag-incident.json                         # 【新】生产故障应急与值班手册
├── rag-onboarding.json                       # 【新】新员工入职指南
└── rag-visibility.json                       # 【新】知识库可见性与权限说明
curl-rag.md                                   # 【新】本章验收脚本
```

本章**没有**新增数据库表，**没有**新增 npm 依赖（`@langchain/openai` 与 `@langchain/core` 在之前的章节就已经装好），也**没有**改动流水线的写路径。写路径在第 03 章就已经把 `chunk + embedding` 写入 ES `kh_chunk`；本章只是第一次把这些块**读**出来。

### 1.1 两个接口

两个接口都要求权限码 `search`（管理员自动放行；种子角色 `ROLE_USER` 已带 `search`，见 `init.sql` 的 `kh_role_permission`）：

| 方法 | 路径 | 权限 | 请求体 | 返回 | 调 LLM？ |
|---|---|---|---|---|---|
| `POST` | `/rag/search` | `search` | `{ "query": "...", "topK": 5 }` | `ChunkHit[]` | ❌ |
| `POST` | `/ai/chat` | `search` | `{ "content": "...", "topK": 5 }` | `{ answer, sources[] }` | ✅ |

`ChatDto.topK` 的范围是 **1~10**，`RagSearchDto.topK` 的范围是 **1~20**。这不是随手写的：对话的 `topK` 会直接变成 Prompt 里的资料条数，越大越费 token；检索接口不调模型，放宽到 20 方便调参和排查召回。

`/rag/search` 的返回是一个 `ChunkHit` 数组（字段与源码逐字一致）：

```json
[{
  "chunkId": "9000000000000000123",
  "documentId": "8000000000000000045",
  "documentTitle": "生产灰度发布标准作业程序",
  "content": "1. 先把新版本放到金丝雀集群，流量 1%–5%……",
  "heading": "金丝雀与灰度",
  "score": 0.0327, "bm25Score": 18.42, "vectorScore": 0.83
}]
```

注意 `score` 的语义会随阶段变化：

- 没开 rerank 时，它是 **RRF 融合分**（通常 0.01~0.05 量级）；
- 开了 rerank 时，它被替换成 **rerank 相关性分**（量级由模型决定）；
- `bm25Score` / `vectorScore` 只在 RRF 融合时被记录，方便你观察"这条到底是哪一路召回的"，但它们**不参与**最终排序。

`/ai/chat` 的返回：

```json
{
  "answer": "……流量 1%–5%，观察 15 分钟[1]。……再按 20%、50%、100% 扩量[1]。",
  "sources": [{
    "index": 1,
    "documentId": "8000000000000000045",
    "documentTitle": "生产灰度发布标准作业程序",
    "heading": "金丝雀与灰度",
    "excerpt": "1. 先把新版本放到金丝雀集群……",
    "score": 0.9763
  }]
}
```

`answer` 里的 `[1]` 与 `sources[].index` 一一对应。这个编号协议是本章的灵魂之一，后面会逐行拆。

### 1.2 RAG 全链路一张图

```mermaid
flowchart LR
  U["用户问题<br/>POST /ai/chat"] --> C["AiController<br/>权限码 search"]
  C --> A["AiChatService.chat"]
  A --> H["HybridRetrievalService.retrieve"]
  H --> E["EmbeddingService.embed<br/>问题 → 1024 维向量"]
  H --> V["VectorIndexService.searchHybrid"]

  V --> BM["keywordSearch<br/>BM25 / ik_smart<br/>top 20"]
  V --> KN["knnSearch<br/>dense_vector / cosine<br/>top 20"]
  BM --> F["rrfFuse<br/>1/(k+rank+1)<br/>按 chunkId 去重累加"]
  KN --> F
  F --> CAND["候选块 20~40 条"]
  CAND --> RR{"RerankerService<br/>可用？"}
  RR -- 否 / 失败 / 未配 Key --> TOP["按 RRF 分取 topK"]
  RR -- 是 --> RK["text-rerank 逐对打分<br/>取 relevance 前 topK"]
  RK --> TOP
  TOP --> P["buildContext<br/>[n] 标题 / 小标题 + 正文"]
  P --> L["ChatOpenAI<br/>qwen-plus / temperature 0.2"]
  L --> ANS["answer + sources<br/>引用 [n]"]
  ANS --> U

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  class U,C,A,H,V,P input
  class BM,KN,F,TOP proc
  class E,L third
  class CAND store
  class RR,RK warn
  class ANS out
```

先记住这张图的三个分界：

1. **召回（Recall）**：BM25 与 kNN 各自从 ES 里捞 20 条，宁可多捞；
2. **融合（Fusion）**：RRF 把两份"排名"合成一份，不比较原始分数；
3. **精排（Rerank）与生成（Generate）**：先缩小到 5 条，再进 Prompt。

---

## 2. 概念课

### 2.1 RAG：把"闭卷考试"改成"开卷考试"

大模型有两个天生的短板：

- **知识截止**：训练数据里没有你公司上周刚发布的《灰度发布 SOP》；
- **会编**：不知道时也可能一本正经地胡说（幻觉）。

让模型"记住"公司制度有两条路：

| | 微调（Fine-tuning） | RAG（检索增强） |
|---|---|---|
| 知识放哪 | 模型参数里 | 外部知识库（ES/PG/文件） |
| 更新一条制度 | 重新训练/再微调 | 重新发布文档、重建索引 |
| 能否给出处 | 很难 | 天然可以（引用原文块） |
| 权限控制 | 模型不知道谁该看什么 | 检索层可以按用户过滤 |
| 成本 | 高 | 低（一次问答几次检索 + 一次生成） |
| 适合 | 固定风格/格式/领域语感 | 频繁变化、需要出处的企业知识 |

本章选 RAG。用前端同学最熟悉的类比：

> 模型不是一个"背下了整本员工手册"的同事，而是一个**开卷考试**的同事。每次答题前，你先从书架上抽出最相关的几页递给它；它只能根据这几页回答，并且在每句话后面标上"第几页"。

用一句话记住 RAG 的两段式：**离线把文档变成"块 + 向量"存进 ES，在线把问题变成向量、召回几块、拼进 Prompt**。离线写路径第 03 章已经完成，本章只做在线读路径与生成。

> 🎓 **知识点 · RAG 的两个阶段**
>
> - **离线索引**：第 03 章已经完成。文档发布 → MQ → 分块 → Embedding → 写入 ES `kh_chunk`。本章不碰写路径。
> - **在线检索 + 生成**：本章新增。问题进来 → 向量化 → 双通道召回 → 融合/精排 → Prompt → 生成。
>
> 前端类比：离线像"构建时把 Markdown 编译成搜索索引"，在线像"用户输入时实时查询索引并渲染结果"。RAG 的工程质量，**七成在检索**，三成在 Prompt。检索没召回对的块，再好的模型也只能编。

RAG 的失败也分三层，排查时要能对号入座：

| 现象 | 根因层 | 先看什么 |
|---|---|---|
| 回答"知识库里没有相关内容" | 召回为空 | 文档是否 `status=1`、ES 是否有块、embedding 是否失败 |
| 回答泛泛而谈、答非所问 | 召回不准/排序差 | `/rag/search` 的 `documentTitle` 对不对、RRF 参数、rerank 是否生效 |
| 召回对了但回答编造 | 生成/Prompt | system prompt、上下文截断、模型是否遵守引用协议 |

### 2.2 两条召回通道：BM25 与向量

同一句"上线前如何做金丝雀或小流量验证？"，有两种找法。

**BM25（关键词/稀疏检索）**

- 把 query 和文档都按词切（中文用 IK：`ik_max_word` 写入、`ik_smart` 查询）；
- 按"词是否出现、出现几次、这个词有多稀有、文档有多长"打分；
- 强项：**专有名词、代号、错误码、人名、数字**。比如 `P0`、`5xx`、`SRE 李明`、`RTO ≤ 10 分钟`；
- 弱项：**同义改写**。文档写"灰度"，用户问"放量"；文档写"金丝雀"，用户问"小流量"，词面不重合就可能漏。

**向量（稠密检索）**

- 用 Embedding 模型把 query 和 chunk 都压成 1024 维向量；
- 用余弦相似度找"语义接近"的块；
- 强项：**换说法也能召回**。"上线前怎么小范围试一下" 与 "先把新版本放到金丝雀集群" 在语义空间里很近；
- 弱项：**精确标识符**。`ERR_5003` 这种字符串，向量模型可能只记住"一个错误码"，分不清 `ERR_5003` 和 `ERR_5008`。

| 维度 | BM25 | 向量 |
|---|---|---|
| 匹配依据 | 词面重合 + 词频/稀有度 | 语义相似 |
| 擅长 | 人名、代号、数字、精确短语 | 同义改写、自然语言问句 |
| 不擅长 | 同义词、口语化改写 | 精确 ID、罕见专名、领域外词 |
| 索引 | 倒排索引（IK 分词） | `dense_vector` + kNN |
| 本章开关 | 始终开启 | 查询向量化失败时自动关闭 |

所以工业界的默认答案是：**两条都开，融合排序**。这就是 **混合检索（Hybrid Retrieval）**。

```mermaid
flowchart TD
  Q["query：上线前如何做金丝雀或小流量验证？"] --> B["BM25 通道"]
  Q --> V["向量通道"]
  B --> B1["命中：金丝雀、灰度、流量、发布"]
  B --> B2["漏掉：小流量验证（词面不完全重合）"]
  V --> V1["命中：语义接近的「金丝雀集群 / 1%–5%」"]
  V --> V2["可能漂移：语义相近但主题不同的块"]
  B1 --> M["混合召回"]
  V1 --> M
  M --> N["取长补短：关键词保精确，向量保语义"]

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class Q input
  class B,V,M,N proc
  class B1,V1 store
  class B2,V2 warn
  class V1 out
```

> 🎓 **知识点 · 混合召回（Hybrid Retrieval）**
>
> 混合召回不是"把两路结果拼在一起"，而是"两路各自排序，再用一个**只依赖排名**的算法融合"。为什么必须只依赖排名？因为 BM25 的 18.42 分和余弦的 0.83 根本不是一个量纲：BM25 分可以到几十上百，余弦在 0~1 之间，直接相加等于让 BM25 单方面决定结果。RRF 就是为此而生。

### 2.3 RRF：只用排名，不用分数

**RRF（Reciprocal Rank Fusion，倒数排名融合）** 的公式非常短：

```text
score(d) = Σ_r  1 / (k + rank_r(d))
```

其中：

- `d` 是某一条候选块（本章用 `chunkId` 唯一标识）；
- `r` 遍历每一路召回（关键词、向量）；
- `rank_r(d)` 是 `d` 在第 `r` 路结果里的排名；
- `k` 是一个平滑常数，本章从 `RAG_RRF_C` 读取，默认 **60**；
- 如果 `d` 没出现在某一路，那一路不贡献分数。

**推导（为什么是倒数）**

1. 每一路已经按自己的分数排好序。我们只信任"先后"，不信任"分数绝对值"。
2. 排名越靠前，贡献应该越大；但差距不能太悬殊，否则一路的第一名会碾压另一路的前几名。于是选一个随排名单调递减、且衰减平缓的函数：`f(rank) = 1/(k + rank)`。
3. 同一条块若被两路都召回，就把两份贡献**相加**——"两个独立检索器都认为它相关"是强信号。
4. 最后按总分重排。

**为什么 `k=60`**

- `k` 越大，分母越大，相邻名次的分数差越小，融合越"平权"；`k` 越小，头部名次越强势。
- `k=60` 来自 RRF 原论文的经验值，能让"某一路第 1 名"与"另一路第 3 名"的差距保持在可接受范围。
- 本章代码允许用 `RAG_RRF_C` 调；`0` 或负数会被当成默认 60。

**算一遍**

代码里的排名是 **0 开始**的，所以公式实现为 `1 / (k + rank + 1)`。取 `k=60`：

| 名次（0 基） | 贡献 |
|---|---|
| 第 1 名（rank=0） | `1/61 ≈ 0.016393` |
| 第 2 名（rank=1） | `1/62 ≈ 0.016129` |
| 第 3 名（rank=2） | `1/63 ≈ 0.015873` |
| 第 11 名（rank=10） | `1/71 ≈ 0.014085` |

假设三篇文档：

| 文档 | BM25 排名 | 向量排名 | RRF 总分 |
|---|---|---|---|
| A | 1 | 3 | `1/61 + 1/63 = 0.032266` |
| B | 1 | 1 | `1/61 + 1/61 = 0.032787` |
| C | 2 | 未召回 | `1/62 = 0.016129` |
| D | 未召回 | 2 | `1/62 = 0.016129` |

B 在两路都排第一，微弱但稳定地赢过 A；C、D 各只有一路支持，分数只有头部的一半左右。再看一个更极端的对比：

- 一路第 1 + 另一路第 50：`1/61 + 1/111 ≈ 0.025402`
- 两路都第 1：`1/61 + 1/61 ≈ 0.032787`

**"两路都靠前"通常强于"一路极好、另一路很差"**，这正是融合想要的效果。

> 🎓 **知识点 · RRF 的三个工程细节**
>
> 1. **按 `chunkId` 去重**：同一条块可能被两路同时召回，必须合并成一条，分数相加，而不是出现两次。
> 2. **先排序再算排名**：ES 返回的两路结果各自已经按 `_score` 降序，但代码仍显式 `sort((a,b) => b.score - a.score)`，避免后续改动打乱顺序。
> 3. **`k` 不是 topK**：`RAG_RRF_C` 是公式里的平滑常数；`RAG_HYBRID_TOP_K` 是每路召回条数；DTO 的 `topK` 是最终返回条数。三个数各管各的，初学最容易混。

### 2.4 Rerank：召回多，精排少

RRF 解决的是"两路排名怎么合"，但它仍然只是**粗排**：它没有真正读过 query 和 chunk 的内容，只是在数名次。于是链路再加一层 **Rerank（重排/精排）**。

两种模型的区别，可以用"相亲"打比方：

| | 双塔 / Bi-Encoder（向量召回） | 交叉 / Cross-Encoder（Rerank） |
|---|---|---|
| 怎么算 | query 和 doc **各自**变成向量，再算余弦 | query 和 doc **拼在一起**送进模型，直接输出相关性 |
| 能否预计算 | 文档向量可以离线算好 | 每一对 (query, doc) 都要现场算 |
| 速度 | 快，适合从海量里捞 | 慢，只适合对少量候选精排 |
| 定位 | 召回（Recall） | 精排（Precision） |
| 本章模型 | `text-embedding-v3` | `qwen3-rerank` |

所以工业界的标准姿势是：

```text
海量文档 --向量/BM25 召回--> 20 条候选 --rerank 精排--> 5 条进 Prompt
```

```mermaid
flowchart LR
  ALL["kh_chunk<br/>全部块"] --> R1["BM25 top 20"]
  ALL --> R2["kNN top 20"]
  R1 --> F["RRF 融合<br/>候选约 20~40 条"]
  R2 --> F
  F --> RK["Rerank<br/>query × 每条候选<br/>逐对打分"]
  RK --> T["top 5"]
  T --> P["Prompt"]
  F -. rerank 关闭/失败 .-> T

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class ALL input
  class R1,R2,F,RK proc
  class T store
  class P out
```

> 🎓 **知识点 · 为什么"召回多、精排少"**
>
> - 召回阶段的目标是**别漏**（Recall），所以每路取 20 条，宁滥勿缺；
> - 精排阶段的目标是**别错**（Precision），但逐对打分很贵，只能对少量候选做；
> - 生成阶段的目标是**别超上下文**，所以最终只留 5 条。
>
> 这三个数字（`RAG_HYBRID_TOP_K=20`、rerank `topN=topK=5`、DTO `topK`）构成一条"漏斗"。如果你把 `topK` 直接开到 20 又没开 rerank，等于把 20 条噪声一起塞给模型，回答质量通常会更差，而不是更好。

本章的 rerank 调的是 **DashScope 私有协议**：

```text
POST {RERANK_BASE_URL}/api/v1/services/rerank/text-rerank/text-rerank
Authorization: Bearer {RERANK_API_KEY | DASHSCOPE_API_KEY | OPENAI_API_KEY}
body: { "model": "qwen3-rerank",
        "input": { "query": "...", "documents": ["...", "..."] },
        "parameters": { "return_documents": false, "top_n": 5 } }
```

它**不是** OpenAI 兼容接口，所以火山方舟不能只改 `RERANK_BASE_URL` 就复用。主线做法是 `RAG_RERANK_ENABLED=false`，让链路停在 RRF；选做才是写一个方舟适配器，见第 7 节。

### 2.5 Prompt：把召回拼成"带编号的资料"

检索给出 5 条 `ChunkHit` 后，`AiChatService.buildContext()` 把它们拼成一段文本：

```text
[1] 生产灰度发布标准作业程序 / 金丝雀与灰度
1. 先把新版本放到金丝雀集群，流量 1%–5%，观察 15 分钟
2. 错误率、延迟 P99 与基线对比无恶化，再扩到 20%、50%、100%
...

[2] 生产故障应急与值班手册 / 值班
- 主值班：按月排班表轮值，企业微信「生产值班」群 @当前值班
...
```

三个设计点：

1. **编号从 1 开始，与 `sources[].index` 对齐**。模型在回答里写 `[1]`，前端就能把这句话挂到第 1 条来源上。
2. **每块最多 800 字符**。`buildContext` 里做了截断，避免单块异常长把上下文撑爆；而返回给前端的 `excerpt` 只取 200 字符，因为 UI 只需要摘要。
3. **标题 + 小标题 + 正文**。只给正文，模型不知道这段话属于哪篇制度；带上 `documentTitle / heading`，它才能区分"发布找李明"和"故障找王芳"。

System Prompt 原文（逐字）：

```text
你是企业知识库助手。只根据「检索到的资料」回答用户问题。若资料不足以回答，明确说不知道，不要编造。凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。回答简洁，必要时列出条目。
```

逐句拆开看，每一句都在堵一个失败模式：

| Prompt 约束 | 堵住的失败 |
|---|---|
| 只根据「检索到的资料」 | 模型拿训练数据里的通用知识抢答 |
| 资料不足就说不知道 | 幻觉/硬编 |
| 句末标注 `[n]` | 回答无法溯源 |
| 编号必须与资料列表一致 | 编造 `[7]` 这种不存在的引用 |
| 不要编造标题或链接 | 模型顺手编一个 URL |
| 回答简洁 | 长篇大论、重复资料 |

> 🎓 **知识点 · 上下文窗口（Context Window）**
>
> 上下文窗口是模型一次能"看见"的 token 上限，System Prompt、检索资料、用户问题、模型回答**全都算在里面**。
>
> - 太小：资料被截断，答案缺关键条件；
> - 太大：成本上升、延迟上升，且无关段落会稀释注意力（"lost in the middle"）。
>
> 本章的取舍是：每块最多 800 字符 × 5 块 ≈ 4000 字符，再叠加 system prompt 和问题，对 `qwen-plus` 来说很宽裕；但仍然保留截断，因为**单块长度不可控**（一个表格可能几千字），不能让一条脏数据决定整次请求的成本。
>
> 前端类比：这就像详情页只渲染当前屏的列表项（虚拟列表），而不是把一万条 DOM 全挂上去。不是渲染不了，而是没必要且会拖垮体验。

### 2.6 为什么本章的问答是"无状态"的

看 `AiChatService.chat()` 的签名：

```ts
async chat(question: string, topK = 5)
```

它只接收"这一轮的问题"和"要几条资料"，**没有 `sessionId`，没有历史消息，也不往数据库写任何东西**。每次请求都是一次独立的"检索 + 生成"。

这带来几个直接后果：

- 你问"灰度怎么做"，再问"那回滚呢？"，第二句里的"那"没有上下文，检索很可能跑偏；
- 服务可以随便水平扩容，因为实例之间没有会话状态；
- 评测变简单：同一个问题跑 100 次，输入完全一致（除了模型采样）。

那为什么不等一开始就做会话？因为**会话是另一个关注点**：

- 第 13 章：建 `kh_ai_session` / `kh_ai_message` 两张表，把历史消息存进 PG，下次请求回填到 `messages` 数组；
- 第 16 章：短期记忆（Redis 热窗口）、长期记忆（Mem0）、查询改写（把"那它呢"改写成完整问题）。

本章先把"单轮 RAG"做扎实。单轮都答不对，多轮只会把错误放大。

> ⚠️ 前端同学常见的误解：以为"无状态"等于"前端不用管历史"。本章确实如此——前端每次只发当前问题。等第 13 章有了 `sessionId`，前端才需要把会话 ID 带上；第 14 章流式接口再换成 SSE。

---

## 3. 设计讲解

### 3.1 模块依赖

```mermaid
flowchart TD
  APP["AppModule"] --> AI["AiModule"]
  AI --> PIPE["PipelineModule"]
  AI --> CTRL["AiController"]
  AI --> CHAT["AiChatService"]
  AI --> HYB["HybridRetrievalService"]
  AI --> RR["RerankerService"]

  HYB --> EMB["EmbeddingService"]
  HYB --> VI["VectorIndexService"]
  HYB --> RR
  CHAT --> HYB
  CHAT --> LLM["ChatOpenAI<br/>（@langchain/openai）"]
  PIPE -. exports .-> EMB
  PIPE -. exports .-> VI

  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef third fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class APP,AI,PIPE,CTRL,CHAT,HYB,RR proc
  class EMB,VI store
  class LLM third
```

`AiModule` 只 `imports: [PipelineModule]`，因为 `PipelineModule` 已经 `exports: [EmbeddingService, VectorIndexService, ...]`（第 03 章就写好了）。这体现了一个好的边界：

- `pipeline` 负责"写索引 + 提供检索原语"；
- `ai` 负责"编排检索 + 生成回答"；
- `ai` 不直接碰 ES Client，所有 ES 细节都封在 `VectorIndexService` 里。

### 3.2 检索 + RRF + Rerank 的数据流

```mermaid
flowchart TD
  Q["query"] --> QE["embedQuery(query)"]
  Q --> KW["keywordSearch(query, 20)"]
  QE -->|成功| VEC["knnSearch(vector, 20)"]
  QE -->|失败| NULL["queryVector = null"]
  NULL --> KW
  KW --> K20["关键词候选 ≤ 20"]
  VEC --> V20["向量候选 ≤ 20"]
  K20 --> FUSE["rrfFuse(keywordHits, vectorHits, C=60)"]
  V20 --> FUSE
  FUSE --> MAP["Map chunkId → ChunkHit<br/>同块两路分相加"]
  MAP --> SORT["按 RRF 总分降序"]
  SORT --> CAND["候选（最多 40，通常 20~35）"]
  CAND --> R{"rerank 可用？"}
  R -->|否| SLICE1["fused.slice(0, topK)"]
  R -->|是| RER["POST text-rerank<br/>documents = 候选文本"]
  RER -->|成功| SLICE2["按 relevance_score 取 topK"]
  RER -->|失败/空| SLICE1
  SLICE1 --> OUT["ChunkHit[]"]
  SLICE2 --> OUT

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef warn fill:#FFF9C4,stroke:#FBC02D,color:#795548
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class Q input
  class QE,KW,VEC,FUSE,MAP,SORT,RER proc
  class K20,V20,CAND store
  class NULL,R,SLICE1,SLICE2 warn
  class OUT out
```

有两个容易忽略的细节：

1. **两路是并行发的**。`searchHybrid` 用 `Promise.all([keywordSearch, knnSearch])`，而不是串行等待。检索延迟主要花在这两次 ES 请求上，并行能省掉一半。
2. **候选数不是简单的 20+20**。两路结果按 `chunkId` 去重，交集越多，候选越少。日志里的 `fused=` 就是去重后的数量。

### 3.3 一次问答的时序

```mermaid
sequenceDiagram
  autonumber
  participant U as 前端 / curl
  participant C as AiController
  participant A as AiChatService
  participant H as HybridRetrievalService
  participant E as EmbeddingService
  participant V as VectorIndexService
  participant R as RerankerService
  participant L as ChatOpenAI

  U->>C: POST /ai/chat {content, topK}
  C->>C: @RequirePermission(search) 校验
  C->>A: chat(content, topK)
  A->>A: trim + 空问题检查
  A->>H: retrieve(question, topK)
  H->>E: embed(question)
  E-->>H: queryVector（失败则 null）
  H->>V: searchHybrid({query, queryVector, hybridTopK, rrfC})
  V->>V: BM25 + kNN 并行召回
  V->>V: rrfFuse 去重 + 累加 + 排序
  V-->>H: 候选块
  H->>R: rerank(question, 候选, topK)
  R-->>H: 精排结果 / null
  H-->>A: TopK ChunkHit
  A->>A: 无命中 → 直接返回"知识库里没有相关内容"
  A->>A: buildContext（[n] + 截断 800）
  A->>L: SystemMessage + HumanMessage
  L-->>A: answer
  A->>A: 正则抽 [n] → sources（无引用则回退全部召回）
  A-->>U: {answer, sources}
```

### 3.4 关键设计决定

1. **检索与生成分成两个接口**。`/rag/search` 不调 LLM，只返回 `ChunkHit`。这是本章最重要的调试工具：回答不对时，先看检索对不对，避免把"检索差"误判成"模型差"。
2. **召回多、精排少**。`RAG_HYBRID_TOP_K=20` 给召回留余量，最终只把 `topK=5` 条交给模型。多出来的候选不是浪费，是给 rerank 挑的。
3. **RRF 在应用层做，而不是写进 ES 查询**。较新的 ES 版本已内置 RRF，但本章用两次独立查询 + 内存融合，原因有三：代码透明、能同时拿到两路原始分、便于按 `chunkId` 记录 `bm25Score/vectorScore` 做观测。
4. **rerank 是"可失败"的**。`RerankerService.rerank()` 在以下情况都返回 `null`：未启用、没有 Key、HTTP 非 2xx、返回空、抛异常。上层看到 `null` 就退回 RRF 顺序。**降级是默认路径，不是异常路径**。
5. **查询向量化失败也降级**。`embedQuery()` 捕获异常返回 `null`，`searchHybrid` 只走关键词。用户至少还能得到 BM25 的结果，而不是 500。
6. **引用协议由 Prompt 约束，代码只做校验**。模型负责写 `[n]`，`toCitedSources()` 只接受 `1 <= n <= hits.length` 的编号；如果模型一个都没标，就回退展示全部召回（并在 UI 上说明"未标注引用"）。
7. **LLM 懒初始化**。构造函数里没有 Key 就把 `this.llm` 留空，`chat()` 在真的有命中时才抛 503。这样"没有模型 Key"不会影响 `/rag/search`，也不影响"知识库为空"的提示。
8. **无状态**。不建会话表、不存历史；会话在第 13 章补，记忆在第 16 章补。

### 3.5 失败时的行为矩阵

把降级路径列成表，排查时直接对号入座：

| 故障 | 代码位置 | 行为 | 用户看到 |
|---|---|---|---|
| ES 不可用 | `keywordSearch` / `knnSearch` 返回 `[]` | 融合为空 | `知识库里没有相关内容。` |
| 索引里没数据 | 同上 | 融合为空 | 同上 |
| 查询 Embedding 失败 | `embedQuery` catch → `null` | 只走 BM25 | 仍可能得到答案，日志有 `查询向量化失败，仅走关键词` |
| rerank 未启用/无 Key | `isEnabled()` false | 跳过精排 | 按 RRF 排序，`score` 是 0.01~0.05 量级 |
| rerank HTTP 失败/超时 | `response.ok` false / catch | 返回 `null` | 同上，日志有 `Rerank ... 降级为 RRF` |
| LLM 未配置 Key | `this.llm` undefined | 抛 `ServiceUnavailableException` | 503（仅当有召回时） |
| LLM 超时 | `ChatOpenAI` timeout | 异常冒泡 | 请求失败，日志有 timeout |
| 模型不写 `[n]` | `toCitedSources` | 回退全部召回 | `sources` 仍有内容，但没有精确引用 |

> 💡 这张表也解释了为什么本章的"方舟主线"可以只关 rerank：**除了 rerank，其他环节都已经是 OpenAI 兼容协议**，换 Key/BaseURL/模型名即可；rerank 是唯一的私有协议缺口。

---

## 4. 动手实现

> 说明：本章的 🟢 核心代码块是**教程注释版**——方法名、字段名、默认值、控制流与 `git show 2b25985:<path>` 逐字一致，行内中文注释是为了讲清"为什么"而额外加的。你对照源码时会发现原注释更少，这是正常的。

### 4.1 依赖与环境变量

**不需要安装新包。** `AiChatService` 用的 `ChatOpenAI`、`SystemMessage`、`HumanMessage` 都来自第 03/05 章已经装好的依赖：

```json
{
  "@langchain/core": "^1.2.5",
  "@langchain/openai": "^1.5.6"
}
```

`.env` 追加（与 `.env.example` 逐字一致）：

```bash
# RAG 混合检索（/rag/search、/ai/chat：关键词 + 向量 → RRF → rerank）
RAG_HYBRID_TOP_K=20
RAG_RRF_C=60
RAG_RERANK_ENABLED=true
RAG_RERANK_MODEL=qwen3-rerank
# RERANK_API_KEY=
# RERANK_BASE_URL=https://dashscope.aliyuncs.com
# AI_CHAT_TIMEOUT_MS=60000
```

| 变量 | 代码默认值 | 作用 | 本章建议 |
|---|---|---|---|
| `RAG_HYBRID_TOP_K` | `20` | 每路召回条数，最终钳制在 1~50 | 保持 20 |
| `RAG_RRF_C` | `60` | RRF 公式里的平滑常数 `k` | 保持 60 |
| `RAG_RERANK_ENABLED` | `'true'`（代码判断 `!== 'false'`） | 是否启用 rerank | DashScope 用 `true`；方舟主线 `false` |
| `RAG_RERANK_MODEL` | `qwen3-rerank` | DashScope rerank 模型名 | 按账号可用模型填 |
| `RERANK_API_KEY` | 回退 `DASHSCOPE_API_KEY` → `OPENAI_API_KEY` | rerank 鉴权 | 通常不用单独填 |
| `RERANK_BASE_URL` | `https://dashscope.aliyuncs.com` | rerank 主机（末尾 `/` 会被去掉） | DashScope 默认 |
| `AI_CHAT_TIMEOUT_MS` | `60000` | ChatOpenAI 超时（毫秒） | 60s 起步 |

> ⚠️ 三个容易踩的默认值：
>
> 1. `RAG_RERANK_ENABLED` 的代码默认是**开**（只有显式写 `false` 才关），但"开"不等于"会调用"——没有 Key 时 `isEnabled()` 仍然返回 `false`，日志会打 `Reranker 未启用或未配置 Key，跳过重排`。
> 2. `RERANK_API_KEY` 不填时会回退到 `DASHSCOPE_API_KEY`，再回退到 `OPENAI_API_KEY`。所以只要你有对话 Key，rerank 默认就会尝试调用 DashScope。
> 3. `.env` 改完必须**重启**。Nest 的 `ConfigService` 在启动时读环境变量，热重载不一定能拿到新值。

### 4.2 先定数据形状：`ChunkHit`

在 `src/pipeline/types/pipeline.types.ts` 末尾追加：

```ts
/** kh_chunk 检索命中（关键词 / 向量 / RRF 融合后共用） */
export interface ChunkHit {
  chunkId: string;          // 块唯一 ID，也是 RRF 去重的 key
  documentId: string;       // 所属文档 ID（雪花，字符串）
  documentTitle: string;    // 文档标题，进 Prompt 和 sources
  content: string;          // 块正文（可能被 buildContext 截断）
  heading: string | null;   // 块所在小节标题，没有则为 null
  /** 当前阶段得分：原始检索分、RRF 分或 rerank 分 */
  score: number;
  bm25Score?: number;       // 仅 RRF 阶段记录：该块在关键词通道的原始 BM25 分
  vectorScore?: number;     // 仅 RRF 阶段记录：该块在向量通道的原始相似度分
}
```

为什么三种阶段共用一个类型？

- 关键词检索、向量检索、RRF 融合、rerank 的返回结构本质相同：都是"一条块 + 一个分"；
- 共用一个类型，`searchHybrid`、`rerank`、`buildContext` 之间不需要反复 `map` 转换；
- 代价是 `score` 的语义会变（原始分 → RRF 分 → rerank 分）。源码用注释明确写了这一点，**调用方不能跨阶段比较 `score`**。

`bm25Score` / `vectorScore` 是可选字段，只有在 RRF 融合时才会被赋值。它们不参与排序，纯粹用于观测：当你想知道"这条到底是关键词捞的还是向量捞的"，看这两个字段。

### 4.3 `VectorIndexService`：双通道召回与 RRF

`src/pipeline/vector-index.service.ts` 在第 03 章已经负责建索引和写块。本章在文件后半部分新增四个方法：`keywordSearch`、`knnSearch`、`searchHybrid`、`rrfFuse`。

先回顾索引 mapping 里与检索相关的两个字段（第 03 章就存在）：

```ts
// createIndexIfNotExists() 里的关键片段
content: {
  type: 'text',
  analyzer: 'ik_max_word',        // 写入时细切，尽量多建词
  search_analyzer: 'ik_smart',    // 查询时粗切，减少噪声
},
embedding: {
  type: 'dense_vector',
  dims: this.embeddingDims,       // 来自 EMBEDDING_DIMENSION，默认 1024
  index: true,
  similarity: 'cosine',
},
```

#### 4.3.1 `keywordSearch`：BM25 通道

```ts
/**
 * BM25 关键词检索（content + document_title，ik_smart）。
 * ES 不可用时返回 []。
 */
async keywordSearch(query: string, topK = 20): Promise<ChunkHit[]> {
  // ES 没起来就直接返回空，让上层走"无结果"分支，而不是抛 500
  if (!this.es) {
    this.logger.warn('跳过关键词检索（ES 不可用）');
    return [];
  }
  // 空查询没有任何检索意义，直接短路
  const trimmed = query.trim();
  if (!trimmed) return [];

  // 统一钳制到 1~50，防止调用方传 1000 把 ES 打爆
  const k = this.clampTopK(topK);
  try {
    const response = await this.es.search({
      index: CHUNK_INDEX,
      size: k,                          // 只要前 k 条
      query: {
        multi_match: {
          query: trimmed,
          // 标题权重 2：标题命中通常比正文命中更相关
          fields: ['document_title^2', 'content'],
          // 查询侧用粗切，避免把 query 切得过碎导致误命中
          analyzer: 'ik_smart',
        },
      },
      // 只取业务需要的字段；不取 embedding（1024 个浮点数，纯浪费带宽）
      _source: [
        'chunk_id',
        'document_id',
        'document_title',
        'content',
        'heading',
      ],
    });
    return this.mapHits(response.hits.hits);
  } catch (error) {
    // 检索失败不让整个问答挂掉：记录后返回空，由 RRF 用另一路继续
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(`关键词检索失败：${message}`);
    return [];
  }
}
```

`mapHits` 是本章新增的私有方法，负责把 ES `_source` 的蛇形字段（`chunk_id`、`document_title`）映射成 `ChunkHit`；`clampTopK` 则把条数钳在 1~50。两者都很短，对照源码即可。

要点：

- `multi_match` 是最常用的"多字段全文检索"，`document_title^2` 是字段权重；
- `size: k` 就是这一路的召回数量，本章由 `RAG_HYBRID_TOP_K` 控制；
- `_source` 白名单很关键。`embedding` 是一个 1024 维数组，若被返回，一次 20 条就是几万个数，序列化开销远超正文。

#### 4.3.2 `knnSearch`：向量通道

```ts
/**
 * kNN 检索知识块（cosine）。
 * ES 不可用或索引为空时返回 []。
 */
async knnSearch(queryVector: number[], topK = 20): Promise<ChunkHit[]> {
  if (!this.es) {
    this.logger.warn('跳过向量检索（ES 不可用）');
    return [];
  }
  // 空向量说明上游 embedding 失败；此时不应该发一个非法 kNN 请求
  if (!queryVector.length) return [];

  const k = this.clampTopK(topK);
  try {
    const response = await this.es.search({
      index: CHUNK_INDEX,
      size: k,
      knn: {
        field: 'embedding',            // 必须与 mapping 的 dense_vector 字段同名
        query_vector: queryVector,     // 长度必须等于 dims（默认 1024）
        k,                             // 最终返回的最近邻数量
        // 每个分片先考察的候选数：k 的 10 倍且至少 50。
        // 越大越准、越慢；这是"召回率 vs 延迟"的旋钮。
        num_candidates: Math.max(k * 10, 50),
      },
      _source: [
        'chunk_id',
        'document_id',
        'document_title',
        'content',
        'heading',
      ],
    });
    return this.mapHits(response.hits.hits);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    this.logger.warn(`向量检索失败：${message}`);
    return [];
  }
}
```

`num_candidates` 是 ES kNN 里最值得理解的一个参数：

- kNN 是近似算法（HNSW 图），不是精确遍历；
- `num_candidates` 表示"每个分片先取多少个候选进入精算"，最后由协调节点合并取 `k`；
- 设得太小会漏掉真正的近邻；设得太大则延迟上升。课程用 `max(k*10, 50)` 是一个偏保守的默认。

#### 4.3.3 `searchHybrid`：两路并行 + 融合

🟢 **核心代码 1：混合召回入口**

```ts
/**
 * 混合检索粗排：关键词 + 向量并行召回，再按 chunkId 做 RRF 融合。
 * 嵌入失败或未传入时只走关键词。
 */
async searchHybrid(params: {
  query: string;
  queryVector?: number[] | null;   // 允许 null：查询向量化失败时降级
  hybridTopK?: number;             // 每路召回条数，默认 20
  rrfC?: number;                   // RRF 公式里的 k，默认 60
}): Promise<ChunkHit[]> {
  // 每路召回数：调用方不传就用 20；再钳制到 1~50，避免请求过大
  const hybridTopK = this.clampTopK(params.hybridTopK ?? 20);
  // RRF 的 k 必须为正数；0/负数/NaN 一律回退到 60
  const rrfC = params.rrfC && params.rrfC > 0 ? params.rrfC : 60;

  // 关键：两路并行，而不是"先关键词、再向量"串行等待。
  // 检索延迟主要来自两次 ES 请求，并行能把这两段重叠起来。
  const [keywordHits, vectorHits] = await Promise.all([
    this.keywordSearch(params.query, hybridTopK),
    // 没有 queryVector 时不要发 kNN 请求，直接给一个已 resolve 的空数组
    params.queryVector?.length
      ? this.knnSearch(params.queryVector, hybridTopK)
      : Promise.resolve([] as ChunkHit[]),
  ]);

  // RRF 融合：按 chunkId 去重、两路分数相加、按总分降序
  const fused = this.rrfFuse(keywordHits, vectorHits, rrfC);
  this.logger.log(
    `混合检索 RRF：keyword=${keywordHits.length}, vector=${vectorHits.length}, fused=${fused.length}`,
  );
  return fused;
}
```

这段代码有三个"防御性"设计，值得单独记住：

1. `params.queryVector?.length ? ... : Promise.resolve([])`：既处理 `null`，也处理空数组。空数组如果送进 `knnSearch`，会被它内部的 `if (!queryVector.length) return []` 拦掉，但那样会多一次无意义的函数调用；这里直接短路更清晰。
2. `rrfC` 的校验用 `params.rrfC && params.rrfC > 0`。注意 `NaN` 是 falsy 的，所以 `RAG_RRF_C=abc` 也会回退到 60。
3. `clampTopK` 把每路召回钳在 1~50。即使有人把 `RAG_HYBRID_TOP_K` 写成 1000，ES 也只会被请求 50 条。

#### 4.3.4 `rrfFuse`：本章最核心的 30 行

🟢 **核心代码 2：RRF 融合（逐行注释）**

```ts
/**
 * Reciprocal Rank Fusion：score(d) = Σ 1 / (C + rank_r(d))
 * 两路各自按原始得分排序后再算排名。
 */
private rrfFuse(
  keywordHits: ChunkHit[],
  vectorHits: ChunkHit[],
  rrfC: number,
): ChunkHit[] {
  // key = chunkId；同一条块被两路召回时，只保留一条，分数累加
  const fused = new Map<string, ChunkHit>();

  const addChannel = (
    hits: ChunkHit[],
    channel: 'keyword' | 'vector',
  ) => {
    // 先按这一路自己的原始分降序排。
    // ES 返回时通常已经有序，但这里显式排序，保证"排名"的定义不依赖上游实现。
    const sorted = [...hits].sort((a, b) => b.score - a.score);

    sorted.forEach((hit, rank) => {
      // rank 是 0 基：第 1 名 rank=0。
      // 公式 score = 1/(k + rank)，若 rank 从 1 开始就是 1/(k+rank)。
      // 这里 rank 从 0 开始，所以补一个 +1，等价于论文里的 1/(k+rank_1based)。
      const rrf = 1 / (rrfC + rank + 1);

      const existing = fused.get(hit.chunkId);
      if (!existing) {
        // 第一次见到这条块：以它的内容为底，score 换成 RRF 贡献
        fused.set(hit.chunkId, {
          ...hit,
          score: rrf,
          // 记录来源通道的原始分，供观测；注意此时 score 已不是原始分
          bm25Score: channel === 'keyword' ? hit.score : 0,
          vectorScore: channel === 'vector' ? hit.score : 0,
        });
        return;
      }

      // 两路都召回：RRF 分数相加——"两个独立检索器都认为相关"是强信号
      existing.score += rrf;
      // 同时补齐另一路的原始分，方便排查"到底哪一路贡献了这条"
      if (channel === 'keyword') existing.bm25Score = hit.score;
      if (channel === 'vector') existing.vectorScore = hit.score;
    });
  };

  // 顺序不影响结果（加法可交换），但先关键词后向量更符合阅读习惯
  addChannel(keywordHits, 'keyword');
  addChannel(vectorHits, 'vector');

  // 按融合分降序返回；同分时保持 Map 的插入顺序（V8 稳定）
  return [...fused.values()].sort((a, b) => b.score - a.score);
}
```

把公式和代码一一对应：

| 公式 | 代码 |
|---|---|
| `d` | `hit.chunkId` |
| `rank_r(d)` | `sorted.forEach((hit, rank) => ...)` 里的 `rank`（0 基） |
| `k` | `rrfC`（来自 `RAG_RRF_C`，默认 60） |
| `1/(k + rank)` | `1 / (rrfC + rank + 1)`（因为 rank 是 0 基） |
| `Σ_r` | `existing.score += rrf` |

**为什么 `score` 要复用而不是新加 `rrfScore`？**

源码选择复用 `ChunkHit.score`，并在类型注释里写明"当前阶段得分"。好处是链路中所有阶段都能用同一个"按 score 排序"的约定；坏处是阅读时必须知道现在处于哪个阶段。教程保留这个设计，但你要记住：

> 看到 `score` 在 `0.01~0.05`，那是 RRF 分；看到 `score` 是 `0.9` 或 `18.4`，那是 rerank 分或原始检索分。**不要跨阶段比较。**

### 4.4 `HybridRetrievalService`：编排与降级

🟢 **核心代码 3：检索编排（全文）**

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmbeddingService } from '../pipeline/embedding.service';
import { VectorIndexService } from '../pipeline/vector-index.service';
import { ChunkHit } from '../pipeline/types/pipeline.types';
import { RerankerService } from './reranker.service';

/**
 * kh_chunk 混合检索：
 * 向量召回 + 关键词召回 → RRF 粗融合 → reranker 精排。
 */
@Injectable()
export class HybridRetrievalService {
  private readonly logger = new Logger(HybridRetrievalService.name);
  private readonly hybridTopK: number;   // 每路召回条数
  private readonly rrfC: number;         // RRF 平滑常数

  constructor(
    config: ConfigService,
    private readonly embedding: EmbeddingService,
    private readonly vectorIndex: VectorIndexService,
    private readonly reranker: RerankerService,
  ) {
    // 在构造函数里一次性读环境变量：运行期不会再变，避免每次请求重复解析
    this.hybridTopK = Number(config.get('RAG_HYBRID_TOP_K', 20));
    this.rrfC = Number(config.get('RAG_RRF_C', 60));
  }

  async retrieve(query: string, topK = 5): Promise<ChunkHit[]> {
    // 第一步：把问题变成向量。失败不抛，返回 null，后面只走关键词
    const queryVector = await this.embedQuery(query);

    // 第二步：双通道召回 + RRF。hybridTopK 是"每路捞多少"，
    // 不是最终返回多少；最终返回由 topK 决定。
    const fused = await this.vectorIndex.searchHybrid({
      query,
      queryVector,
      hybridTopK: this.hybridTopK,
      rrfC: this.rrfC,
    });

    // 第三步：两路都没捞到，直接返回空，让 AiChatService 给出"没有相关内容"
    if (!fused.length) {
      this.logger.log(`混合检索无结果：queryLength=${query.length}`);
      return [];
    }

    // 第四步：精排。rerank 返回 null 或空数组时，退回 RRF 顺序
    const reranked = await this.reranker.rerank(query, fused, topK);
    if (reranked?.length) {
      return reranked.slice(0, topK);
    }

    // 降级路径：没有 rerank，也要保证最多 topK 条
    return fused.slice(0, topK);
  }

  private async embedQuery(query: string): Promise<number[] | null> {
    try {
      return await this.embedding.embed(query);
    } catch (error) {
      // 查询向量化失败是"可降级故障"：关键词通道仍然可用
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`查询向量化失败，仅走关键词：${message}`);
      return null;
    }
  }
}
```

注意 `retrieve()` 的两处 `slice(0, topK)`：

- rerank 成功时，`RerankerService` 内部已经用 `top_n` 限制了条数，但结果可能因为过滤非法 index 而少于 `topN`，再 `slice` 一次是幂等的；
- rerank 失败时，`fused` 可能有 30 多条候选，必须在这里截到 `topK`。

### 4.5 `RerankerService`：私有协议与"失败即降级"

🟢 **核心代码 4：rerank 调用（全文）**

```ts
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChunkHit } from '../pipeline/types/pipeline.types';

// DashScope text-rerank 的响应结构（只声明用到的字段）
interface DashScopeRerankResponse {
  output?: {
    results?: Array<{
      index: number;            // 对应请求 documents 数组的下标
      relevance_score: number;  // 相关性分，越大越相关
    }>;
  };
  message?: string;
  code?: string;
}

/**
 * 文本 reranker（DashScope text-rerank）。
 *
 * <p>对 RRF 粗排后的候选块打相关性分。未配置或调用失败时返回 null，由上层降级为 RRF 顺序。</p>
 */
@Injectable()
export class RerankerService {
  private readonly logger = new Logger(RerankerService.name);
  private readonly enabled: boolean;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;

  constructor(config: ConfigService) {
    // 只有显式写 false 才关闭；默认 true，但没 Key 时 isEnabled() 仍为 false
    this.enabled =
      config.get<string>('RAG_RERANK_ENABLED', 'true') !== 'false';
    // 三级回退：专用 Key → DashScope Key → OpenAI Key
    this.apiKey =
      config.get<string>('RERANK_API_KEY') ||
      config.get<string>('DASHSCOPE_API_KEY') ||
      config.get<string>('OPENAI_API_KEY') ||
      undefined;
    this.model = config.get('RAG_RERANK_MODEL', 'qwen3-rerank');
    const host = config.get(
      'RERANK_BASE_URL',
      'https://dashscope.aliyuncs.com',
    );
    // 去掉末尾斜杠再拼路径，避免出现 //api/v1/...
    this.endpoint = `${host.replace(/\/$/, '')}/api/v1/services/rerank/text-rerank/text-rerank`;
  }

  isEnabled(): boolean {
    // 两个条件缺一不可：开关打开 + 有 Key
    return this.enabled && Boolean(this.apiKey);
  }

  /**
   * 按 query 与文档相关性重排，取 topN。
   * 失败返回 null。
   */
  async rerank(
    query: string,
    candidates: ChunkHit[],
    topN: number,
  ): Promise<ChunkHit[] | null> {
    // 没有候选就不用调模型，直接返回空数组（注意：空数组 ≠ null，
    // 上层用 reranked?.length 判断，两者都会走降级）
    if (!candidates.length) return [];
    // 未启用/没 Key：返回 null 表示"没做精排"，而不是"精排结果为空"
    if (!this.isEnabled()) {
      this.logger.warn('Reranker 未启用或未配置 Key，跳过重排');
      return null;
    }

    // 把 ChunkHit 映射成模型需要的纯文本：
    // 标题 + 小标题 + 正文，截断到 2000 字符，避免单条过长
    const documents = candidates.map((hit) => this.toDocument(hit));
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: this.model,
          // DashScope 私有协议：input 里放 query 和 documents 数组
          input: { query, documents },
          parameters: {
            // 不回传文档正文，减少响应体积（我们本地已有候选）
            return_documents: false,
            // 最多返回多少条；不能超过候选数
            top_n: Math.min(topN, candidates.length),
          },
        }),
      });

      const body = (await response.json()) as DashScopeRerankResponse;
      // 非 2xx：记录状态码和业务错误码，返回 null 让上层降级
      if (!response.ok) {
        this.logger.warn(
          `Rerank 调用失败：status=${response.status}, code=${body.code ?? ''}, message=${body.message ?? ''}`,
        );
        return null;
      }

      const results = body.output?.results ?? [];
      // 模型返回空结果也视为失败：宁可用 RRF，也不要给用户空列表
      if (!results.length) {
        this.logger.warn('Rerank 返回空结果，降级为 RRF');
        return null;
      }

      // 把模型返回的 index 映射回原候选，并把 score 换成 relevance_score。
      // 过滤掉越界 index，防止模型/网关返回脏数据导致 undefined。
      const reranked = results
        .filter((item) => item.index >= 0 && item.index < candidates.length)
        .map((item) => ({
          ...candidates[item.index],
          score: item.relevance_score,
        }));

      this.logger.log(
        `Rerank 完成：model=${this.model}, in=${candidates.length}, out=${reranked.length}`,
      );
      return reranked;
    } catch (error) {
      // 网络错误、JSON 解析失败、DNS 失败……全部降级，不把异常抛给用户
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Rerank 异常，降级为 RRF：${message}`);
      return null;
    }
  }

  private toDocument(hit: ChunkHit): string {
    // 有 heading 时单独占一行，让模型看清"这段话属于哪个小节"
    const heading = hit.heading ? `${hit.heading}\n` : '';
    const text = `${hit.documentTitle}\n${heading}${hit.content}`.trim();
    // 单条候选最多 2000 字符：rerank 模型也有输入上限，且越长越慢
    return text.length > 2000 ? `${text.slice(0, 2000)}...` : text;
  }
}
```

这段代码里有四个"工程判断"：

1. **`return null` 而不是抛异常**。rerank 是增强项，不是主链路。任何失败都应该退化成"没有精排"，而不是让整个问答 500。
2. **`top_n: Math.min(topN, candidates.length)`**。DashScope 要求 `top_n` 不大于文档数；虽然多数网关会容错，但显式取 min 更稳。
3. **`return_documents: false`**。我们只需要 `index` 和 `relevance_score`，正文本地已有。打开它会让响应体变大数倍。
4. **`fetch` 没有显式超时**。源码这里就是裸 `fetch`，依赖运行环境的网络超时。生产环境建议加 `AbortSignal.timeout(...)`（课后练习会做），否则 rerank 服务卡住会拖住整个问答请求。

> 💡 为什么 `isEnabled()` 要单独暴露？因为上层或健康检查可能想在不发请求的情况下知道"rerank 到底会不会生效"。`enabled && Boolean(apiKey)` 这个组合能区分"开关开了但没配 Key"这种情况。

### 4.6 `AiChatService`：Prompt 组装与引用抽取

🟢 **核心代码 5：RAG 主流程（全文）**

```ts
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatOpenAI } from '@langchain/openai';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { HybridRetrievalService } from './hybrid-retrieval.service';
import { ChunkHit } from '../pipeline/types/pipeline.types';

const EXCERPT_LEN = 200;                 // 返回给前端的摘录长度
const CITATION_RE = /\[(\d+)\]/g;        // 匹配回答里的 [1]、[2]……

/** 返给前端的溯源条目（摘录，不含整块正文） */
export interface ChatSource {
  /** 资料编号，与回答中的 [n] 对应 */
  index: number;
  documentId: string;
  documentTitle: string;
  heading: string | null;
  excerpt: string;
  score: number;
}

/**
 * RAG 对话：kh_chunk 混合检索（关键词 + 向量 + RRF + rerank）→ LLM 作答。
 */
@Injectable()
export class AiChatService {
  private readonly logger = new Logger(AiChatService.name);
  private readonly llm?: ChatOpenAI;

  constructor(
    config: ConfigService,
    private readonly retrieval: HybridRetrievalService,
  ) {
    // Key 三级回退，与 EmbeddingService 保持一致的优先级
    const apiKey =
      config.get<string>('OPENAI_API_KEY') ||
      config.get<string>('LLM_API_KEY') ||
      config.get<string>('DASHSCOPE_API_KEY') ||
      undefined;
    // 没有 Key 就直接返回：this.llm 保持 undefined。
    // 这样 /rag/search 和"知识库为空"的提示都不受影响。
    if (!apiKey) {
      return;
    }

    // BaseURL 两级回退，默认走 DashScope 的 OpenAI 兼容模式
    const baseUrl =
      config.get<string>('OPENAI_BASE_URL') ||
      config.get<string>('LLM_BASE_URL') ||
      'https://dashscope.aliyuncs.com/compatible-mode/v1';
    const model =
      config.get<string>('MODEL_NAME') ||
      config.get<string>('LLM_MODEL') ||
      'qwen-plus';

    this.llm = new ChatOpenAI({
      apiKey,
      model,
      // 知识问答要稳定，不要创作；0.2 已经足够低
      temperature: 0.2,
      // 超时可配，默认 60s；太短会把正常的长回答掐断
      timeout: Number(config.get('AI_CHAT_TIMEOUT_MS', 60000)),
      // 不重试：重试会把延迟和费用成倍放大，失败就让用户重试
      maxRetries: 0,
      // 显式关闭 Responses API，走 DashScope 兼容的 /chat/completions
      useResponsesApi: false,
      configuration: { baseURL: baseUrl },
    });
  }

  async chat(question: string, topK = 5) {
    // 1) 空问题直接返回，不浪费一次检索
    const trimmed = question.trim();
    if (!trimmed) {
      return { answer: '请输入问题。', sources: [] as ChatSource[] };
    }

    // 2) 检索：这里返回的已经是 rerank 后的 topK（或降级后的 RRF topK）
    const hits = await this.retrieval.retrieve(trimmed, topK);
    if (!hits.length) {
      // 3) 没有召回：不需要 LLM，直接给确定性提示
      return {
        answer: '知识库里没有相关内容。',
        sources: [] as ChatSource[],
      };
    }

    // 4) 有召回但没配 LLM Key：这才是真正的服务不可用
    if (!this.llm) {
      throw new ServiceUnavailableException(
        '未配置 OPENAI_API_KEY / LLM_API_KEY / DASHSCOPE_API_KEY，无法生成回答',
      );
    }

    // 5) 把 TopK 块拼成带编号的上下文
    const context = this.buildContext(hits);
    const response = await this.llm.invoke([
      new SystemMessage(
        '你是企业知识库助手。只根据「检索到的资料」回答用户问题。' +
          '若资料不足以回答，明确说不知道，不要编造。' +
          '凡是依据某条资料作出的陈述，必须在句末标注对应编号，如 [1]、[2]。' +
          '编号必须与资料列表一致，不要标注未使用的编号，不要编造文档标题或链接。' +
          '回答简洁，必要时列出条目。',
      ),
      new HumanMessage(
        `检索到的资料：\n${context}\n\n用户问题：${trimmed}`,
      ),
    ]);

    // 6) LangChain 的 content 可能是字符串，也可能是多模态数组；
    //    本章只处理文本，数组时退化为 JSON 字符串，保证返回值可序列化
    const answer =
      typeof response.content === 'string'
        ? response.content
        : JSON.stringify(response.content);

    // 7) 只把回答真正引用到的资料返回给前端；没引用则回退全部召回
    const sources = this.toCitedSources(answer, hits);
    this.logger.log(
      `RAG 对话完成：hits=${hits.length}, cited=${sources.length}, answerLength=${answer.length}`,
    );
    return { answer, sources };
  }

  /** 从回答中抽出 [n]，只返回实际引用的资料；未标注时回退为全部召回（摘录）。 */
  private toCitedSources(answer: string, hits: ChunkHit[]): ChatSource[] {
    const cited = new Set<number>();
    for (const match of answer.matchAll(CITATION_RE)) {
      const n = Number(match[1]);
      // 防御模型编造编号：只接受 1..hits.length
      if (n >= 1 && n <= hits.length) cited.add(n);
    }

    // 引用去重并排序；一个都没标时，回退为全部召回（index 1..n）
    const indexes =
      cited.size > 0 ? [...cited].sort((a, b) => a - b) : hits.map((_, i) => i + 1);

    return indexes.map((index) => this.toSource(index, hits[index - 1]));
  }

  private toSource(index: number, hit: ChunkHit): ChatSource {
    return {
      index,
      documentId: hit.documentId,
      documentTitle: hit.documentTitle,
      heading: hit.heading,
      excerpt: this.excerpt(hit.content),
      score: hit.score,
    };
  }

  private excerpt(content: string): string {
    // 把连续空白压成一个空格，避免摘录里出现大段换行/缩进
    const text = content.replace(/\s+/g, ' ').trim();
    if (text.length <= EXCERPT_LEN) return text;
    return `${text.slice(0, EXCERPT_LEN)}...`;
  }

  private buildContext(hits: ChunkHit[]): string {
    return hits
      .map((src, i) => {
        // 编号从 1 开始，与 sources[].index 对齐
        const heading = src.heading ? ` / ${src.heading}` : '';
        // 每块最多 800 字符：控制 Prompt 体积，防止单块异常长
        const snippet =
          src.content.length > 800
            ? `${src.content.slice(0, 800)}...`
            : src.content;
        return `[${i + 1}] ${src.documentTitle}${heading}\n${snippet}`;
      })
      .join('\n\n');
  }
}
```

逐段拆解：

**（1）构造函数与 Key 回退**

```ts
const apiKey =
  config.get<string>('OPENAI_API_KEY') ||
  config.get<string>('LLM_API_KEY') ||
  config.get<string>('DASHSCOPE_API_KEY') ||
  undefined;
```

这是课程里反复出现的"多厂商兼容"写法：同一个业务代码，先读通用名，再读课程自定义名，最后读 DashScope 名。方舟用户把 `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `MODEL_NAME` 指向方舟即可，**这一层不需要改代码**。

`useResponsesApi: false` 是专门为兼容模式加的。DashScope/方舟的兼容层通常只实现了 Chat Completions，不一定实现 OpenAI 新的 Responses API。显式关掉，确保请求走 `/chat/completions`，避免 404。

`maxRetries: 0` 是本章的一个取舍：RAG 请求已经包含检索 + rerank + 生成，链路较长；默认重试会让一次失败变成三次，延迟和费用都翻倍。失败让用户重试更划算。

**（2）先检索，再检查 LLM**

注意顺序：`retrieve()` 在 `if (!this.llm)` 之前。这不是写反了，而是有意的：

- 如果知识库为空，用户应该看到"知识库里没有相关内容"，而不是"未配置模型 Key"；
- `/ai/chat` 的职责首先是"检索"，生成是第二步；
- 没有 Key 时，至少还能通过日志看到检索有没有命中。

**（3）`buildContext` 的格式**

格式见 2.5 节：`[n] 标题 / 小标题` + 正文，块间空行。不用 JSON 的原因：编号列表的指令遵循度更好、token 更省、编号与 `sources[].index` 直接对应。

**（4）引用抽取**

```ts
const CITATION_RE = /\[(\d+)\]/g;
```

这个正则只匹配"方括号 + 纯数字"。它的边界行为值得知道：

- `[1]`、`[12]` → 匹配；
- `[1,2]` → 只匹配到 `[1]`（因为 `,` 不是数字），`[2]` 不会被识别；
- `[2024]` → 匹配到 `2024`，但 `2024 > hits.length`，会被过滤掉；
- `【1】`（中文方括号）→ 不匹配。

所以 Prompt 里明确要求"如 [1]、[2]"，而不是让模型自由发挥。如果模型坚持用中文括号或 `[1,2]`，`toCitedSources` 会认为"没有引用"，回退到全部召回——这不会报错，但引用精度会下降。这是第 7 节要讲的坑之一。

**（5）`score` 的来源**

`toSource` 直接透传 `hit.score`。这意味着：

- 开了 rerank：`score` 是 `relevance_score`，通常 0~1（取决于模型）；
- 关了 rerank：`score` 是 RRF 分，通常 0.01~0.05；
- 前端如果要展示"相关度百分比"，必须先知道当前模式，不能直接把 `score * 100`。

### 4.7 DTO：两个请求体（骨架）

✏️ `src/ai/dto/chat.dto.ts`：

```ts
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** RAG 对话请求 */
export class ChatDto {
  /** 用户问题 */
  @IsString()
  @IsNotEmpty()
  content: string;

  /** 召回块数，默认 5 */
  @IsOptional()
  @Type(() => Number)   // query/body 里的 "5" 转成数字 5
  @IsInt()
  @Min(1)
  @Max(10)              // 对话最多 10 条：再多就是烧 token
  topK?: number = 5;
}
```

✏️ `src/ai/dto/rag-search.dto.ts`：

```ts
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/** RAG 混合检索请求（不生成回答） */
export class RagSearchDto {
  @IsString()
  @IsNotEmpty()
  query: string;

  /** 精排后返回条数，默认 5 */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)              // 只检索不生成，放宽到 20 方便调参
  topK?: number = 5;
}
```

两个 DTO 的差别只有字段名（`content` vs `query`）和 `topK` 上限（10 vs 20）。为什么对话用 `content` 而检索用 `query`？

- `content` 更贴合"聊天消息"的语义，第 13 章会话表里的消息字段也叫 `content`；
- `query` 更贴合"检索词"的语义，和 `/rag/search` 的行为一致。
- 这是命名习惯，不是技术限制；但一旦定了就不要改，前端和文档都依赖它。

### 4.8 Controller：两个入口（骨架）

✏️ `src/ai/ai.controller.ts`：

```ts
import { Body, Controller, Post } from '@nestjs/common';
import { AiChatService } from './ai-chat.service';
import { HybridRetrievalService } from './hybrid-retrieval.service';
import { ChatDto } from './dto/chat.dto';
import { RagSearchDto } from './dto/rag-search.dto';
import { RequirePermission } from '../auth/decorators/require-permission.decorator';
import { PermissionCode } from '../common/constants/permissions';

@Controller()   // 注意：没有 'ai' 前缀，路径在方法上写全
export class AiController {
  constructor(
    private readonly aiChat: AiChatService,
    private readonly retrieval: HybridRetrievalService,
  ) {}

  /**
   * RAG 混合检索：关键词 BM25 + 向量 kNN → RRF → rerank。
   * 不调用 LLM，只返回 kh_chunk 命中。
   */
  @Post('rag/search')
  @RequirePermission(PermissionCode.search)
  search(@Body() dto: RagSearchDto) {
    // trim 后再检索：避免用户粘贴时带入前后空格影响 BM25
    return this.retrieval.retrieve(dto.query.trim(), dto.topK ?? 5);
  }

  /** RAG 对话：混合检索后再作答 */
  @Post('ai/chat')
  @RequirePermission(PermissionCode.search)
  chat(@Body() dto: ChatDto) {
    return this.aiChat.chat(dto.content, dto.topK ?? 5);
  }
}
```

两个细节：

1. **`@Controller()` 不带参数**。如果写成 `@Controller('ai')`，路由会变成 `/ai/rag/search` 和 `/ai/ai/chat`。源码选择不带前缀，方法上写完整路径，所以实际路由是 `/rag/search` 和 `/ai/chat`。
2. **两个接口都要 `search` 权限**。`@RequirePermission` 配合第 09 章的 `PermissionsGuard`；未登录是 401，登录但没权限是 403，管理员自动放行。

### 4.9 模块装配（骨架）

✏️ `src/ai/ai.module.ts`：

```ts
import { Module } from '@nestjs/common';
import { PipelineModule } from '../pipeline/pipeline.module';
import { AiChatService } from './ai-chat.service';
import { AiController } from './ai.controller';
import { HybridRetrievalService } from './hybrid-retrieval.service';
import { RerankerService } from './reranker.service';

@Module({
  imports: [PipelineModule],   // 为了拿到 EmbeddingService / VectorIndexService
  controllers: [AiController],
  providers: [AiChatService, HybridRetrievalService, RerankerService],
})
export class AiModule {}
```

✏️ `src/app.module.ts` 两处改动：

```ts
import { AiModule } from './ai/ai.module';   // 加在 SearchModule 后面

@Module({
  imports: [
    // ...前面章节的模块
    SearchModule,
    AiModule,        // 新增
    GraphModule,
  ],
})
```

`AiModule` 不需要 `exports`，因为目前没有其他模块依赖它。等第 17 章 Agent 接入时，可能会把 `HybridRetrievalService` 暴露出去。

### 4.10 `SearchIndexService` 的小改动

v11 顺手删掉了第 04 章的一段"自愈"逻辑。改动前，`ensureEsIndex()` 在索引已存在时会读取 mapping，发现 `title` 不是 `ik_max_word` 就**删除整个索引再重建**；改动后只剩一句：

```ts
/** 索引不存在则创建（title / summary / content 用 IK） */
private async ensureEsIndex() {
  if (!this.es) return;
  const exists = await this.es.indices.exists({ index: ES_INDEX });
  if (exists) return;   // 存在就直接用，不再做 mapping 迁移

  await this.es.indices.create({
    index: ES_INDEX,
    mappings: { properties: { /* title/summary/content 仍是 ik_max_word + ik_smart */ } },
  });
  this.logger.log(`已创建 ES 索引：${ES_INDEX}`);
}
```

为什么删掉？启动时检查 mapping 再决定"删索引"是**破坏性操作**：mapping 读取失败或 ES 短暂不可用就可能误删正在用的索引。生产环境更常见的是"索引别名 + 重建新索引 + 原子切换"，而不是启动时删了重建。本章注意力在 RAG，v11 就把这段简化了。

**代价**：如果你在第 04 章之后改过分词器配置，旧索引不会被自动迁移。需要手工删除 `kh_document` 索引，再重新发布文档：

```bash
curl -s -X DELETE http://localhost:9200/kh_document
```

> ⚠️ `kh_chunk` 是另一个索引，删 `kh_document` 不会影响 RAG 的块；但如果你要改 `EMBEDDING_DIMENSION`，就必须删 `kh_chunk` 并重新发布（见第 7 节）。

### 4.11 验收脚本

本章的完整 curl 流程放在 `curl-rag.md`（新增），单篇 SOP 的补充在 `curl-read.md`。核心步骤：

1. `.env` 设 `DOCUMENT_REQUIRE_APPROVAL=false` 并重启（否则 `status: 1` 发布会走待审）；
2. 用 `POST /documents` + `-d @./test-files/rag-*.json` 发布 4 篇；
3. 等十几秒，让 MQ 流水线完成分块、Embedding、写 ES；
4. 调 `/rag/search` 看召回，再调 `/ai/chat` 看回答与 `sources`。

下一节逐步验证。

---

## 5. 运行验证

本章的验收不靠"回答看起来像不像"，而靠三件事：

1. **检索对不对**：`/rag/search` 返回的 `documentTitle` 是不是目标文档；
2. **回答有没有依据**：`/ai/chat` 的 `answer` 是否包含 `[n]`，`sources` 是否对得上；
3. **降级是否可用**：关掉 rerank 后，链路是否仍然返回结果。

### 5.1 准备：环境、账号、4 篇文档

前置检查：`docker ps` 能看到 postgres / mongodb / redis / rabbitmq / elasticsearch / kibana；ES 可访问：

```bash
curl -s http://localhost:9200/_cluster/health?pretty | jq '{status, number_of_nodes}'
```

`.env` 确认：

```bash
DOCUMENT_REQUIRE_APPROVAL=false   # 否则 status=1 也会进待审，检索不到
ELASTICSEARCH_ENABLED=true
EMBEDDING_DIMENSION=1024         # 必须与 kh_chunk 的 dense_vector dims 一致
RAG_HYBRID_TOP_K=20
RAG_RRF_C=60
RAG_RERANK_ENABLED=true          # 方舟主线改成 false，见 7.8
# DASHSCOPE_API_KEY=...          # 对话与 rerank 都需要；没有就只验收 /rag/search
```

改完 `.env` **重启** `pnpm start:dev`。

登录并拿 Token：

```bash
export BASE=http://localhost:3000
TOKEN=$(curl -s -X POST "$BASE/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"username":"user","password":"123456"}' | jq -r '.accessToken')
echo "$TOKEN" | cut -c1-20   # 确认不是 null
```

`user` 的种子角色带 `search` 权限；如果你用的是第 09 章自建的受限账号，先确认它有 `search`。

发布 4 篇测试文档（正文在 `test-files/`，用 `-d @文件`，不要手打长正文）：

```bash
for f in canary incident onboarding visibility; do
  curl -s -X POST "$BASE/documents" \
    -H "Authorization: Bearer $TOKEN" \
    -H 'Content-Type: application/json' \
    -d @"./test-files/rag-$f.json" | jq '{id, title, status}'
done
```

期望每条都是 `"status": 1`。如果报"开启审核时请先创建草稿"，说明 `DOCUMENT_REQUIRE_APPROVAL=false` 没生效或没重启。

等流水线跑完（分块 + Embedding + 写 ES 通常十几秒）：

```bash
sleep 20
```

看日志（`pnpm start:dev` 的终端）应出现：

```text
[VectorIndexService] ES 索引创建成功：index=kh_chunk, dims=1024
[VectorIndexService] ES 批量索引成功：N chunks → kh_chunk
[PipelineOrchestrator] RAG 索引完成：documentId=..., chunks=N
```

再确认 ES 里真的有块：

```bash
curl -s http://localhost:9200/kh_chunk/_count?pretty
```

`count` 应大于 0。如果为 0，不要继续往下走，先看 7.1。

### 5.2 只验收检索：`POST /rag/search`

先看召回，不看生成。这能避免把"检索没召回"误判成"模型不会答"。

```bash
curl -s -X POST "$BASE/rag/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"query":"上线前如何做金丝雀或小流量验证？","topK":8}' \
  | jq '[.[] | {title: .documentTitle, heading, score}]'
```

四组查询与期望：

| query | 期望命中的 `documentTitle` | 关键内容 |
|---|---|---|
| `上线前如何做金丝雀或小流量验证？` | 生产灰度发布标准作业程序 | 1%–5%、观察 15 分钟、20%/50%/100% |
| `新员工第一周要装什么、VPN 连不上找谁` | 新员工入职指南（研发中心） | Node.js 20、pnpm、Docker、Buddy/IT |
| `P0 故障谁指挥、要不要先回滚` | 生产故障应急与值班手册 | 15 分钟战情、王芳、30 分钟无法定位先回滚 |
| `生产出故障是找李明还是找值班经理？` | **至少两篇**：灰度 SOP + 故障手册 | 李明=发布放行；王芳=故障指挥 |

最后一条是**跨文档**验收：如果 8 条结果全来自同一篇，说明混合检索/排序没有起到"跨文档"的作用，或者其中一篇没索引成功。不要只数条数，要看 `documentTitle` 的分布：

```bash
curl -s -X POST "$BASE/rag/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"query":"生产出故障是找李明还是找值班经理？","topK":8}' \
  | jq '[.[].documentTitle] | unique'
```

期望输出类似：

```json
[
  "生产灰度发布标准作业程序",
  "生产故障应急与值班手册"
]
```

如果还出现"知识库文档可见性与权限说明"，也不奇怪——"生产/故障/权限"在语义上有交叉；关键是目标两篇都在。

### 5.3 对话验收：`POST /ai/chat`

第一问：

```bash
curl -s -X POST "$BASE/ai/chat" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"content":"上线前如何做金丝雀或小流量验证？","topK":5}' \
  | jq '{answer, sources: [.sources[] | {index, title: .documentTitle, heading, score}]}'
```

期望 `answer` 至少包含这些事实中的大部分：

- 先放金丝雀集群，流量 1%–5%；
- 观察 15 分钟；
- 无恶化后按 20%、50%、100% 扩量；
- 李明（SRE）放行/回滚。

`answer` 里应出现 `[1]` 之类的编号；`sources` 里应有对应 `index`。

第二问（跨文档、问人）：

```bash
curl -s -X POST "$BASE/ai/chat" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"content":"P0 故障谁指挥？和日常发布的李明是不是同一人？","topK":5}' \
  | jq '{answer, sources: [.sources[] | {index, title: .documentTitle, heading}]}'
```

验收点不是"措辞完全一致"，而是**事实区分正确**：

- P0 故障指挥是**值班经理王芳**；
- 日常发布放行是 **SRE 李明**；
- `sources` 里应同时出现《生产故障应急与值班手册》和《生产灰度发布标准作业程序》（或至少前者，并在 answer 里明确区分两人）。

如果模型把两人混为一谈，先回到 5.2 看检索是否同时召回了这两篇。**检索没给的材料，模型不可能答对。**

### 5.4 关掉 rerank，确认 RRF 仍然工作

把 `.env` 改成：

```bash
RAG_RERANK_ENABLED=false
```

重启，再打一次同样的 `/rag/search`：

```bash
curl -s -X POST "$BASE/rag/search" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"query":"上线前如何做金丝雀或小流量验证？","topK":8}' \
  | jq '[.[] | {title: .documentTitle, score, bm25: .bm25Score, vec: .vectorScore}]'
```

你会看到：

1. 日志里出现 `Reranker 未启用或未配置 Key，跳过重排`；
2. `score` 变成 `0.01~0.05` 量级——这是 RRF 分；
3. 部分条目同时有 `bm25Score` 和 `vectorScore`，说明两路都召回了它；
4. `/ai/chat` 仍然能回答，只是排序可能和开 rerank 时略有不同。

这一步证明：**rerank 是增强项，不是主链路的单点依赖。** 方舟主线就是靠这条降级路径跑通的。

> 💡 如果你把 `RAG_RERANK_ENABLED` 留成 `true` 但没配任何 Key，行为与 `false` 一样，只是日志文案相同（`未启用或未配置 Key`）。`isEnabled()` 把"开关"和"Key"合并判断了。

### 5.5 在日志和 Kibana 里看召回条目

**日志**（`pnpm start:dev` 终端）：

```text
[HybridRetrievalService] 混合检索 RRF：keyword=20, vector=20, fused=31
[RerankerService] Rerank 完成：model=qwen3-rerank, in=31, out=5
[AiChatService] RAG 对话完成：hits=5, cited=2, answerLength=168
```

三个数字的含义：

- `keyword=20, vector=20`：两路各自召回了 20 条（达到 `RAG_HYBRID_TOP_K` 上限）；
- `fused=31`：按 `chunkId` 去重后有 31 条（交集 9 条）；
- `in=31, out=5`：31 条候选送给 rerank，返回 5 条；
- `cited=2`：模型实际引用了 2 条来源。

如果 `fused=20` 且 `vector=0`，说明查询向量化失败或 ES 向量字段有问题，看前面的 `查询向量化失败` / `向量检索失败` 警告。

**Kibana**（`http://localhost:5601`）→ 左侧 **Dev Tools**：

```json
GET kh_chunk/_count
```

```json
GET kh_chunk/_mapping
```

看 `embedding.dims` 是不是 1024，以及 `content` 的 analyzer 是不是 `ik_max_word` / `ik_smart`。

查"金丝雀"相关块：

```json
GET kh_chunk/_search
{
  "size": 3,
  "_source": ["chunk_id", "document_id", "document_title", "heading", "chunk_index"],
  "query": { "match": { "content": "金丝雀" } }
}
```

看不重复的文档列表：

```json
GET kh_chunk/_search
{
  "size": 10,
  "collapse": { "field": "document_id" },
  "_source": ["document_id", "document_title"]
}
```

不用 Kibana 也可以 curl：

```bash
curl -s 'http://localhost:9200/kh_chunk/_search?pretty' \
  -H 'Content-Type: application/json' \
  -d '{
    "size": 3,
    "_source": ["chunk_id", "document_title", "heading", "chunk_index"],
    "query": { "match": { "content": "金丝雀" } }
  }'
```

这里看到的 `_score` 是 **BM25 原始分**，和 `/rag/search` 返回的 RRF 分不是一回事。想在 Kibana 里复现 RRF，必须同时拿到两路的**排名**；只看 `_score` 是算不出来的（见 7.3）。

### 5.6 边界与错误码

| 场景 | 请求 | 期望 |
|---|---|---|
| 空字符串 | `{"content":""}` | 400（`@IsNotEmpty`） |
| 纯空格 | `{"content":"   "}` | 200，`answer: "请输入问题。"`（DTO 不 trim，Service trim） |
| `topK` 超上限 | `{"content":"x","topK":11}` | 400（`@Max(10)`） |
| `topK` 是字符串 | `{"content":"x","topK":"5"}` | 200（`@Type(() => Number)` 转换） |
| 无 Token | 不带 `Authorization` | 401 |
| 无 `search` 权限 | 受限账号 | 403 |
| 知识库无相关内容 | `{"content":"公司年会在哪里办？"}` | 召回为空时 `answer: "知识库里没有相关内容。"`；有噪声召回时模型应回答"不知道" |

`/ai/chat` 未配置任何 LLM Key 且**有召回**时返回 503；如果召回为空，仍然返回"知识库里没有相关内容"（因为检索在 LLM 检查之前）。这个顺序在 4.6 节解释过。

---

## 6. 对照答案

```bash
# 本章全部改动清单
git diff 7744dad 2b25985 --stat

# 新增的 ai 模块
git show 2b25985:src/ai/ai-chat.service.ts
git show 2b25985:src/ai/hybrid-retrieval.service.ts
git show 2b25985:src/ai/reranker.service.ts
git show 2b25985:src/ai/ai.controller.ts
git show 2b25985:src/ai/ai.module.ts
git show 2b25985:src/ai/dto/chat.dto.ts
git show 2b25985:src/ai/dto/rag-search.dto.ts

# 混合检索的全部实现（重点看后半部分）
git show 2b25985:src/pipeline/vector-index.service.ts

# 类型、env、模块注册、搜索索引的小改动
git diff 7744dad 2b25985 -- src/pipeline/types/pipeline.types.ts
git diff 7744dad 2b25985 -- src/pipeline/search-index.service.ts
git diff 7744dad 2b25985 -- src/app.module.ts .env.example

# 验收脚本
git show 2b25985:curl-rag.md
git diff 7744dad 2b25985 -- curl-read.md
```

对照时重点看五处：

1. **`rrfFuse` 的 `rank + 1`**：确认你能解释"为什么 rank 是 0 基还要 +1"，以及它和论文公式的等价性；
2. **`searchHybrid` 的 `Promise.all`**：两路是并行还是串行？空 `queryVector` 怎么处理？
3. **`RerankerService.rerank` 的四条降级路径**：未启用、非 2xx、空结果、异常，是否都返回 `null`；
4. **`AiChatService.chat` 的顺序**：先 `retrieve` 再检查 `this.llm`，为什么？`buildContext` 的截断长度是多少？
5. **`toCitedSources` 的兜底**：模型一个 `[n]` 都没写时，`sources` 是空数组还是全部召回？

如果你对照时发现"教程注释比源码多"，这是正常的：源码只保留必要注释，教程为了讲清"为什么"补了行内解释。**逻辑必须逐字一致**，尤其是默认值（`RAG_RRF_C=60`、`EMBEDDING_DIMENSION=1024`、`topK=5`）和阈值（`topK` 1~10/1~20、`clampTopK` 1~50、`num_candidates=max(k*10,50)`）。

---

## 7. 踩坑点 & 方舟适配

### 7.1 ES 里没有数据：先查"写路径"，再查"读路径"

现象：`/rag/search` 返回 `[]`，`/ai/chat` 一直说"知识库里没有相关内容"。

排查顺序（不要一上来就怀疑 RRF）：

1. **文档状态**：`status` 是不是 1？`DOCUMENT_REQUIRE_APPROVAL=false` 是否生效？
2. **MQ 是否消费**：日志里有没有 `RAG 索引完成`、`ES 批量索引成功`？
3. **ES 是否有索引**：
   ```bash
   curl -s http://localhost:9200/_cat/indices?v
   curl -s http://localhost:9200/kh_chunk/_count?pretty
   ```
4. **Embedding 是否整批失败**：日志里搜 `嵌入完成`、`Embedding`、`401`、`dimension`；
5. **ES 是否被禁用**：`ELASTICSEARCH_ENABLED` 是不是 `false`？启动日志有没有 `Elasticsearch 已禁用`？

常见根因：

- 发布时 `status` 还是 0/3，流水线根本没跑；
- DashScope Key 过期，Embedding 全部失败，`chunk` 没写进 ES；
- 改过 `EMBEDDING_DIMENSION` 但没删旧索引，bulk 写入报维度不匹配（见 7.7）；
- 只重启了应用，没有等 MQ 消费完就查询（本章脚本里的 `sleep 20` 不是装饰）。

### 7.2 三个 `k` / `topK` 别混

本章有五个"数量"参数，初学最容易混：

| 参数 | 位置 | 默认 | 含义 |
|---|---|---|---|
| `RAG_HYBRID_TOP_K` | env | 20 | **每一路**召回多少条 |
| `RAG_RRF_C` | env | 60 | RRF 公式里的平滑常数 `k`，不是条数 |
| `num_candidates` | `knnSearch` | `max(k*10, 50)` | ES kNN 每个分片先考察多少候选 |
| `top_n` | rerank 请求 | `min(topK, candidates.length)` | rerank 最多返回多少条 |
| `topK` | DTO | 5 | 最终返回/进 Prompt 多少条 |

典型误区：

- 把 `RAG_RRF_C` 当成"返回 60 条"——它是公式分母，改大只会让排名更平；
- 把 `RAG_HYBRID_TOP_K` 调到 100，以为回答会更全——`clampTopK` 会钳到 50，而且候选越多 rerank 越慢；
- 把 `/ai/chat` 的 `topK` 开到 20——DTO 直接 400（`@Max(10)`），即使放开，20 条噪声也会稀释 Prompt。

### 7.3 RRF 的 `k` 与 `+1`

源码：

```ts
const rrf = 1 / (rrfC + rank + 1);
```

三个必须理解的点：

1. **`rank` 是 0 基**：第 1 名 `rank=0`。所以 `k=60` 时第 1 名贡献 `1/61`，不是 `1/60`。
2. **`+1` 是为了和论文的 1 基公式对齐**：论文写 `1/(k+rank)`，其中 `rank` 从 1 开始；代码用 0 基，补 1 后完全等价。
3. **`+1` 还顺手避免了 `k=0, rank=0` 时的除零**。不过 `searchHybrid` 里已经把 `0`/负数回退成 60，所以正常不会走到除零。

想手工验证 RRF，不能只看 `bm25Score` / `vectorScore`——它们是**原始分，不是排名**。你需要：

- 在 `rrfFuse` 里临时打印 `sorted.map(h => h.chunkId)`，拿到两路排名；
- 或者分别用 Kibana 的 `match` 查询和 kNN 查询各跑一次，按 `_score` 排序后人工对排名。

RRF 分只在**同一次查询内**可比较；跨查询比较没有意义（候选集和名次都变了）。

### 7.4 rerank 看起来"没生效"

按顺序排查：

1. `RAG_RERANK_ENABLED` 是不是 `false`？
2. `RERANK_API_KEY` / `DASHSCOPE_API_KEY` / `OPENAI_API_KEY` 是否至少有一个？
3. `RERANK_BASE_URL` 是否只填了主机？代码会自己拼 `/api/v1/services/rerank/text-rerank/text-rerank`，如果你填了完整路径，会变成双路径。
4. `RAG_RERANK_MODEL` 是否是账号可用的模型名？模型名错通常返回 400/404。
5. 日志里是 `Rerank 完成`，还是 `Rerank 调用失败` / `Rerank 异常` / `未启用`？

另一个容易误判的点：**rerank 返回的顺序被直接信任**。代码没有对 `results` 再按 `relevance_score` 排序，而是按模型返回顺序 `map` 后 `slice`。DashScope 正常会按相关性降序返回；如果你换了一个不保证顺序的网关，`topK` 的顺序可能不对。遇到这种情况，在 `map` 后加一次 `sort((a,b) => b.score - a.score)` 即可（但这会偏离本章源码，属于适配改动）。

还有：`fetch` **没有显式超时**。rerank 服务网络卡住时，请求会一直挂着，直到操作系统/网关超时。生产化建议见 7.8.3 和课后练习。

### 7.5 引用为空、编号不对

现象：`answer` 看起来正常，但 `sources` 是全部召回，或者前端标不上引用。

原因与处理：

| 现象 | 原因 | 处理 |
|---|---|---|
| `sources` 条数 = `hits` 条数，但 answer 里只有少数 `[n]` | 模型用了 `【1】`、`[1,2]` 等正则不识别的格式 | 强化 Prompt；或把 `CITATION_RE` 扩展为 `/[\[【](\d+)[\]】]/g`（适配改动） |
| answer 里出现 `[7]`，但 `sources` 没有 index 7 | 模型编造编号 | 代码已过滤越界编号；Prompt 里明确"不要标注未使用的编号" |
| answer 完全没有 `[n]` | 模型没遵守格式 | `toCitedSources` 回退全部召回；UI 应提示"未标注引用" |
| `sources` 为空 | 只有一种可能：`hits` 为空，`chat` 提前返回了 | 回到 5.2 查检索 |

`toCitedSources` 的兜底策略是"宁可多给，不给空"：只要 `hits` 非空，`sources` 一定非空。这让前端永远有来源可展示，但代价是"未标注时会把没被引用的块也展示出来"。教程保留这个取舍。

### 7.6 文档明明有，模型却说"不知道"

先用 `/rag/search` 确认是"没召回"还是"召回了但模型不用"：

- **没召回**：`documentTitle` 里没有目标文档。调 `RAG_HYBRID_TOP_K`、换 query 说法、检查分块大小（`RAG_CHUNK_SIZE=512`）、检查 Embedding 模型是否适合中文；
- **召回了但模型说不知道**：看 `buildContext` 实际拼进去的内容。每块只取前 800 字符，如果关键句在第 900 字符，就被截掉了；
- **多篇制度冲突**：模型可能选择保守回答。Prompt 要求"资料不足就说不知道"，这是预期行为，不是 bug。

还有一个隐蔽原因：**问题里的指代**。本章无状态，"那回滚呢？"没有上下文，检索会跑偏。这是第 13/16 章要解决的问题，不是本章的检索参数能修的。

### 7.7 Embedding 维度不一致

`kh_chunk.embedding` 是 `dense_vector`，`dims` 在**索引创建时**就固定了（本章默认 1024）。以下操作都会导致维度不匹配：

- 改了 `EMBEDDING_DIMENSION`；
- 换了 Embedding 模型（输出维度不同）；
- 写入用的模型和查询用的模型不是同一个。

表现：

- 写入：bulk 报维度不匹配，错误信息通常包含 `dimension` / `dims` 字样；
- 查询：kNN 报维度错误，`knnSearch` catch 后返回 `[]`，于是只剩 BM25。

处理：

```bash
# 1) 确认当前 mapping
curl -s http://localhost:9200/kh_chunk/_mapping?pretty | jq '.kh_chunk.mappings.properties.embedding'

# 2) 删除旧索引（里面都是可重建的派生数据）
curl -s -X DELETE http://localhost:9200/kh_chunk

# 3) 重新发布所有文档，让流水线按新维度重建
```

删除 `kh_chunk` 不会丢原始文档（原文在 PG/Mongo/RustFS），但**必须重新发布**才能重建块。不要试图"原地改 mapping"——`dense_vector.dims` 不支持修改。

### 7.8 方舟适配

本章的方舟适配分"主线"和"选做"两条路。主线只改配置，选做才写代码。

#### 7.8.1 主线：关掉 rerank，走 RRF

```bash
RAG_RERANK_ENABLED=false
```

效果：

- `RerankerService.isEnabled()` 返回 `false`，`rerank()` 直接返回 `null`；
- `HybridRetrievalService` 用 `fused.slice(0, topK)`，按 RRF 排序；
- 不需要 `RERANK_API_KEY`，也不需要 DashScope 的私有 rerank 端点；
- `/ai/chat` 的生成仍然走 OpenAI 兼容的 Chat Completions，方舟可直接用。

这是**推荐先跑通**的路径。第 15 章 ACL、第 17 章 Agent 都不依赖 rerank，只依赖 `HybridRetrievalService.retrieve()` 的返回结构。

注意：如果你只把方舟 Key 放在 `OPENAI_API_KEY`，`RerankerService` 会拿它去请求 DashScope 的私有端点，通常会 401 后降级。功能上仍能跑，但会多一次无谓请求和一条 warning；方舟环境建议直接显式 `false`，不要依赖"失败后再降级"。

#### 7.8.2 Embedding 维度一致性

方舟的 Embedding 模型输出维度可能不是 1024。你需要：

1. 查方舟文档/实测，确认模型的输出维度（例如 1024、1536、2048）；
2. 把 `EMBEDDING_DIMENSION` 改成实际维度；
3. 删除旧 `kh_chunk`，重新发布所有文档；
4. 确认写入和查询用的是**同一个** `EMBEDDING_MODEL`、`EMBEDDING_BASE_URL`、`EMBEDDING_DIMENSION`。

如果方舟模型不接受 OpenAI 兼容层的 `dimensions` 参数，`EmbeddingService` 创建 `OpenAIEmbeddings` 时传的 `dimensions: this.dimension` 可能导致 400。处理方式是去掉该参数，直接用模型固定维度（附录 A 第 3 节有说明）。这不是本章代码的改动，但会影响 RAG 能否索引成功。

> ⚠️ 最忌讳的是"写入用 DashScope、查询用方舟"或反过来。两个模型的向量空间不通用，余弦相似度会变成噪声，表现为"召回一堆不相关块"。

#### 7.8.3 模型超时

两个超时点：

| 环节 | 配置/代码 | 说明 |
|---|---|---|
| LLM 对话 | `AI_CHAT_TIMEOUT_MS`（默认 60000） | 传给 `ChatOpenAI.timeout`；方舟长回答可适当调大 |
| rerank | 源码裸 `fetch`，无显式超时 | 网络卡住会拖住整个请求；建议自行加 `AbortSignal.timeout(5000)` |

`maxRetries: 0` 意味着 LLM 超时不会自动重试。这是有意的：RAG 一次请求已经包含检索 + rerank + 生成，重试会把延迟和费用成倍放大。失败让用户重试，或在前端做"重新生成"按钮，更可控。

#### 7.8.4 结构化输出无关

本章的 `/ai/chat` 用的是普通文本 `invoke()`：

- 没有 `withStructuredOutput`；
- 没有 JSON Schema；
- 没有要求模型返回固定字段。

所以方舟适配**不需要关心结构化输出能力**。第 05 章的知识图谱抽取才依赖结构化输出（JSON），那是另一条链路。本章只需要方舟的 Chat Completions 兼容接口能正常返回文本。

反过来，`temperature: 0.2`、`maxRetries: 0`、`useResponsesApi: false` 这些参数如果在方舟侧不支持，按报错调整即可；它们不影响本章的核心逻辑。

#### 7.8.5 选做：方舟 rerank 适配器（骨架）

> 标注：**选做/骨架**。下面只演示"同一个业务抽象支持多家厂商"的结构，**不是完整答案**。方舟 `/api/v3/rerank` 的请求/响应字段以官方文档和你第 00 章的实测为准；完整实现以第 11 章源码为准。不要把它当成"复制即用"的生产代码。

```ts
// src/ai/ark-reranker.service.ts（选做，骨架）
// 与 RerankerService 同形：isEnabled() + rerank(query, candidates, topN)
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChunkHit } from '../pipeline/types/pipeline.types';

@Injectable()
export class ArkRerankerService {
  private readonly enabled: boolean;
  private readonly apiKey?: string;
  private readonly model: string;
  private readonly endpoint: string;

  constructor(config: ConfigService) {
    this.enabled = config.get<string>('RAG_RERANK_ENABLED', 'true') !== 'false';
    this.apiKey = config.get<string>('RERANK_API_KEY') || config.get<string>('ARK_API_KEY');
    this.model = config.get('RAG_RERANK_MODEL', '<你的方舟 rerank 模型 ID>');
    const host = config.get('RERANK_BASE_URL', 'https://ark.cn-beijing.volces.com');
    this.endpoint = `${host.replace(/\/$/, '')}/api/v3/rerank`;
  }

  isEnabled() { return this.enabled && Boolean(this.apiKey); }

  async rerank(query: string, candidates: ChunkHit[], topN: number): Promise<ChunkHit[] | null> {
    if (!candidates.length) return [];
    if (!this.isEnabled()) return null;
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.model, query, top_n: Math.min(topN, candidates.length), // TODO: 字段名以方舟文档为准
          documents: candidates.map((c) => `${c.documentTitle}\n${c.heading ?? ''}\n${c.content}`.slice(0, 2000)),
        }),
      });
      if (!response.ok) return null;
      const body = await response.json();
      // TODO: 方舟返回结构/分数字段以文档为准，这里兼容 data/results 两种常见形状
      const results: Array<{ index: number; relevance_score?: number; score?: number }> =
        body.data ?? body.results ?? [];
      return results
        .filter((r) => r.index >= 0 && r.index < candidates.length)
        .map((r) => ({ ...candidates[r.index], score: r.relevance_score ?? r.score ?? 0 }))
        .slice(0, topN);
    } catch {
      return null;
    }
  }
}
```

怎么替换？**不能只把类名改掉。** Nest 的 DI 按 token 注入，`HybridRetrievalService` 构造函数里写的是：

```ts
private readonly reranker: RerankerService,
```

它找的是 `RerankerService` 这个类 token。两种可行做法：

1. **抽接口 + token**（推荐）：
   - 定义 `IReranker` 接口（`isEnabled()`、`rerank()`），两个 Service 都 `implements IReranker`；
   - `HybridRetrievalService` 构造参数改成 `@Inject('RERANKER') private readonly reranker: IReranker`；
   - `AiModule` 里 `{ provide: 'RERANKER', useClass: ArkRerankerService }`。
2. **直接替换 provider 并同步改构造类型**：把 `AiModule.providers` 里的 `RerankerService` 换成 `ArkRerankerService`，同时把 `HybridRetrievalService` 的参数类型改成 `ArkRerankerService`。只适合临时实验，不利于多厂商切换。

> 这也是"面向接口编程"的活教材：业务代码 `HybridRetrievalService` 不应该知道厂商，只应该知道"有一个能 rerank 的东西"。第 17 章 Agent 接入时，这个抽象还会再被复用。

### 7.9 SSE 留到第 14 章

本章的 `/ai/chat` 是**同步**接口：检索、rerank、生成全部完成后，一次性返回完整 JSON。生成 500 字可能要等十几秒，前端只能转圈。

第 14 章会新增 `ai-stream.service.ts`，用 SSE（`text/event-stream`）逐块推送 token。到那时：

- 路由会多一个流式端点；
- 前端用 `EventSource` / `fetch` 读流；
- 本章的检索与 Prompt 逻辑会被复用，只是"生成"从 `invoke()` 换成 `stream()`。

现在不要提前实现 SSE，否则会把"检索质量"和"流式传输"两个问题混在一起，排查困难。

### 7.10 多轮对话留到第 13/16 章

本章 `chat(question, topK)` 无状态，前端每次只发当前问题。第 13 章会增加：

- `kh_ai_session` / `kh_ai_message` 两张表；
- `sessionId`、历史消息回填到 `messages` 数组；
- 会话列表/详情接口。

第 16 章再增加短期记忆、长期记忆和查询改写。到那时，"那它呢？"才能被改写成完整问题再去检索。**不要在本章用前端拼历史的方式硬凑多轮**——那会把 token 成本和权限问题带到前端。

### 7.11 性能与成本

一次 `/ai/chat` 的固定开销：一次 query Embedding + 两次 ES 查询（并行）+ 一次 rerank + 一次 LLM 生成。优化顺序是：先看检索命中率（`/rag/search`），再看 rerank 的 `in/out`，最后才看模型和 `topK`。不要在没有评测集时凭感觉调 `RAG_HYBRID_TOP_K` / `RAG_RRF_C`；第 19 章会用 Hit@K / Precision@K / groundedness 度量。

---

## 8. 课后练习

1. **给 rerank 加超时**：在 `RerankerService.rerank` 的 `fetch` 里加 `signal: AbortSignal.timeout(5000)`，然后临时把 `RERANK_BASE_URL` 指到一个不可达地址（例如 `http://10.255.255.1`），观察请求是否在 5 秒内降级为 RRF，而不是一直挂着。思考：为什么超时后要返回 `null` 而不是抛异常？
2. **做一个"检索 vs 生成"对照实验**：同一个问题，分别调 `/rag/search` 和 `/ai/chat`。把 `/rag/search` 的前 5 条 `documentTitle` 与 `/ai/chat` 的 `sources` 对比。如果 `sources` 里出现了 `/rag/search` 前 5 条之外的文档，解释原因（rerank 重排？`topK` 不同？）。
3. **调 RRF 的 `k`**：把 `RAG_RRF_C` 分别设为 `10`、`60`、`200`，用"生产出故障是找李明还是找值班经理？"这条跨文档查询，记录 `/rag/search` 的前 8 条顺序。观察 `k` 变大后，两路都命中的块是否更稳定地排在前面。写一句话总结 `k` 的作用。
4. **验证引用兜底**：临时把 System Prompt 里的"必须在句末标注对应编号"删掉，重启，问同一个问题。观察 `answer` 是否还有 `[n]`，以及 `sources` 是否变成全部召回。改回 Prompt，确认引用恢复。
5. **（选做）写方舟 rerank 适配器**：按 7.8.5 的骨架，抽一个 `IReranker` 接口，把 `HybridRetrievalService` 改成依赖接口，用 `{ provide: 'RERANKER', useClass: ... }` 在 DashScope 与方舟之间切换。要求：不开方舟 Key 时自动降级为 RRF，主流程不受影响。
6. **（选做）加一个"慢查询日志"**：在 `HybridRetrievalService.retrieve` 里用 `Date.now()` 分别记录 embedding、searchHybrid、rerank 的耗时，拼进一条日志。跑 10 次，看看延迟主要花在哪一段。

---

> 下一章：[第 12 章 · 图谱全景查询](12-图谱全景查询.md)（把 Neo4j 里的实体/关系聚合成前端可用的全景图）。


