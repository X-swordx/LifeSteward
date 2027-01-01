# 从零构建 Agentic RAG 知识库 · 学习地图

> 面向：会 JavaScript/TypeScript 的前端工程师，零后端 / 零 Agent 经验。
> 方式：你在独立的练习仓库里**从零亲手敲出**一个企业知识库问答后端，本系列是你的"私教讲义"。

> 🎨 **关于图示**：本教程大量使用彩色 Mermaid 流程图。GitHub 网页可直接渲染；VS Code 里安装插件 **Markdown Preview Mermaid Support**（扩展市场搜这个名字）后，`Ctrl+Shift+V` 预览即可看到彩色图。
>
> 🎓 **知识点卡片**（长这样）随时穿插，讲的都是本项目实际用到的 RAG/Agent 概念，可以跳读但建议看。

---

## 一、这门课在做什么？

想象公司里有几百份制度文档：报销制度、请假流程、发布 SOP、信息安全规定……新人遇到问题只能到处问人、翻群聊。我们要做的系统，让员工直接**用自然语言提问**，系统从文档里找到依据，给出**带来源的回答**。

最终系统跑通的主链路（💡 这张图现在看不懂很正常，学完 21 章回头看会无比清晰）：

```mermaid
flowchart TB
  subgraph OFFLINE["① 离线索引 · 文档上传后自动发生（v1-v5）"]
    direction TB
    F["📄 PDF / Word / PPT / Excel"] --> PARSE["🔧 解析 + 切分成块 Chunking"]
    F --> RUST[("🗂️ RustFS<br/>对象存储")]
    PARSE --> EMB["🔢 Embedding 向量化"]
    PARSE --> KW["🔍 关键词索引 BM25"]
    PARSE --> EX["🧠 LLM 抽取实体关系"]
    EMB --> ES[("🔵 Elasticsearch<br/>向量 + 关键词")]
    KW --> ES
    EX --> NEO[("🟣 Neo4j<br/>知识图谱")]
  end

  subgraph ONLINE["② 在线问答 · 用户每次提问时（v11-v21）"]
    direction TB
    Q["🙋 用户提问"] --> REW["✏️ 查询改写<br/>+ 记忆"]
    REW --> RET["🔀 混合检索<br/>RRF 融合 → Rerank 精排"]
    ES --> RET
    NEO --> RET
    RET --> ACL{"🛡️ 权限过滤<br/>这个人能看哪些文档？"}
    ACL --> CTX["📝 组装上下文 Prompt"]
    CTX --> LLM["🧠 大模型"]
    LLM --> ANS["💬 带引用来源的回答"]
  end

  MQ["🟡 RabbitMQ<br/>异步任务队列"] -. 驱动 .-> PARSE
  PG[("🟢 PostgreSQL<br/>元数据 / 用户 / 权限 / 互动")] -. 支撑 .-> ACL
  MONGO[("🟢 MongoDB<br/>文档正文")] -. 支撑 .-> PARSE
  EVAL["📊 离线评测集<br/>+ Langfuse Trace"] -. 观测打分 .-> RET

  classDef input fill:#FFE0B2,stroke:#F57C00,color:#333
  classDef proc fill:#BBDEFB,stroke:#1976D2,color:#0d47a1
  classDef store fill:#C8E6C9,stroke:#388E3C,color:#1b5e20
  classDef ai fill:#E1BEE7,stroke:#7B1FA2,color:#4a148c
  classDef mq fill:#FFF9C4,stroke:#FBC02D,color:#5d4037
  classDef sec fill:#FFCDD2,stroke:#D32F2F,color:#b71c1c
  classDef out fill:#B2EBF2,stroke:#0097A7,color:#006064
  class Q input
  class PARSE,KW,REW,RET,CTX proc
  class RUST,ES,NEO,PG,MONGO store
  class EMB,EX,LLM ai
  class MQ mq
  class ACL sec
  class ANS,F,EVAL out
```

> 🎓 **知识点 · RAG 到底是什么？**
>
> 大模型本身像一个**背了很多书但不了解你们公司、且记忆会过期**的员工。直接问它"公司报销额度多少"，它只能瞎编——这叫**幻觉（Hallucination）**。
>
> RAG（Retrieval-Augmented Generation，检索增强生成）的思路是**开卷考试**：先从公司文档库**检索（Retrieve）**出真正相关的段落，再把这些段落塞进给模型的 Prompt，让模型**基于材料生成（Generate）**答案。模型不需要"记住"公司制度，只需要读懂你递给它的那几段话。
>
> | | 直接问大模型 | RAG |
> |---|---|---|
> | 知识来源 | 训练时背的（会过时、没有你司资料） | 你自己的文档库（文档一更新答案就跟着变） |
> | 可信度 | 可能编造 | 可附来源、可核查 |
> | 前端类比 | 内容写死在组件里的静态页 | 先请求最新数据再渲染的页面 |
>
> 课程 v11 实现"固定流水线 RAG"；v17-v18 升级为 **Agentic RAG**——模型像一个会用工具的研究员，**自己决定搜几次、搜向量还是搜图谱、信息够不够、要不要再搜一轮**。

这件事有个正式名字：**RAG 与 Agentic RAG**（检索增强生成及其 Agent 化）。

## 二、为什么值得学这 21 章

你将亲手接触到当前 Agent 后端工程师的完整技术栈，而不是停留在调 API：

- **NestJS**：后端工程框架（思想和 Angular 同源，前端上手很快）
- **七个真实中间件**：PostgreSQL、MongoDB、Elasticsearch、RabbitMQ、Neo4j、Redis、RustFS
- **RAG 核心算法**：分块、Embedding、混合检索、RRF 融合、Rerank 精排
- **知识图谱 GraphRAG**：实体关系抽取、Neo4j、社区摘要
- **Agent 能力**：function calling、工具循环、流式输出（SSE）、短期/长期记忆、查询改写
- **企业级地基**：JWT 认证、RBAC 权限、团队、文档级访问控制
- **评测与可观测**：黄金评测集、Hit@K/Precision@K、LLM-as-judge、Langfuse Trace
- **产品化能力**：文档分类、点赞/收藏/评论、带密码的分享链接、版本历史、站内通知

## 三、21 章路线

| 章 | 对应分支 | 主题 | 本章引入的新概念 | 建议学时 |
|---|---|---|---|---|
| [00](00-环境准备与学习方法.md) | — | 环境准备与学习方法 | Docker Compose、火山方舟 Key 实测 | 1.5h |
| [01](01-NestJS骨架与文档CRUD.md) | v1 | NestJS 骨架 + 文档 CRUD | 依赖注入、PostgreSQL+Mongo 双库、雪花 ID | 3h |
| [02](02-文件上传解析与对象存储.md) | v2 | 文件上传解析 + 对象存储 | RustFS(S3)、多格式解析、策略模式 | 2.5h |
| [03](03-RabbitMQ异步流水线.md) | v3 | 异步处理流水线 | RabbitMQ、分块、Embedding、ES 向量索引 | 4h |
| [04](04-关键词索引与双通道索引.md) | v4 | 关键词索引 | BM25、IK 中文分词、双通道索引 | 2h |
| [05](05-知识图谱抽取.md) | v5 | 知识图谱抽取 | Neo4j、LLM 结构化输出 | 3.5h |
| [06](06-文档审核状态机.md) | v6 | 文档审核状态机 | 状态机、审核留痕 | 2h |
| [07](07-JWT认证与RBAC.md) | v7 | 认证与角色 | JWT、Passport、Guard、RBAC | 3h |
| [08](08-用户中心与邮件.md) | v8 | 用户中心 | Redis、SMTP 邮件、DTO/VO | 2.5h |
| [09](09-细粒度权限与团队.md) | v9 | 细粒度权限 + 团队 | 权限表模型、守卫链、团队 | 3h |
| [10](10-搜索与图谱查询API.md) | v10 | 搜索/图谱查询 API | 检索接口、权限收口 | 2h |
| [11](11-RAG对话.md) | v11 | RAG 对话 | 混合检索、RRF、Rerank、Prompt 组装 | 4h |
| [12](12-图谱全景查询.md) | v12 | 图谱全景查询 | 全景聚合查询、图谱合并 | 2h |
| [13](13-会话持久化.md) | v13 | 会话持久化 | 会话/消息表、历史回填 | 2h |
| [14](14-流式对话与联网搜索.md) | v14 | 流式对话 + 联网搜索 | SSE、AI SDK stream、工具型搜索 | 3h |
| [15](15-文档级访问控制.md) | v15 | 文档级访问控制 | ACL 在检索全链路落地 | 3h |
| [16](16-对话记忆系统.md) | v16 | 对话记忆系统 | 短期记忆、长期记忆(Mem0)、查询改写 | 3.5h |
| [17](17-Agentic-RAG.md) | v17 | Agentic RAG | Agent 循环、工具调用、自主检索 | 4h |
| [18](18-图谱社区增强与收官.md) | v18 | 图谱社区增强与收官 | 社区摘要、全链路复盘、进阶路线 | 2h |
| [19](19-RAG评测与Langfuse可观测.md) | v19 | RAG 评测与可观测 | 黄金评测集、Hit@K/Precision@K、LLM-as-judge、Langfuse、OTEL | 3h |
| [20](20-MinerU精准解析.md) | v20 | MinerU 精准解析 | 云端解析 API、异步轮询、扫描件 OCR、图片回填 | 2h |
| [21](21-分类互动分享版本与通知.md) | v21 | 分类·互动·分享·版本·通知 | 分类树、幂等互动、分享 token+bcrypt、版本快照、通知中心 | 3.5h |

> 📌 第 18 章是 v18 的里程碑复盘（此时 Agentic RAG 主链路已完整）；第 19~21 章是后续的工程化扩展——评测/可观测、云端精准解析、产品化互动。主线跟到 18 章即可跑通完整问答，19~21 章建议接着做，它们是简历上最能体现"工程成熟度"的部分。

合计约 **58 小时**。建议节奏：工作日每天 1-2h（一周两章），周末做 v3/v11/v17 这类重头章。一次只做一章，做完再翻篇。

### 分支与 commit 的关系

远程有 `origin/v1` ~ `origin/v21` 共 21 个分支，每个分支指向一节课的代码；main 分支是一条线性历史，每个 commit 对应一节课（**main 目前到 v20，v21 在 `origin/v21` 分支**）。本系列对照答案时统一使用 main 链上的 commit hash，v21 用 `origin/v21`（在各章「对照答案」小节给出），你不需要去切换这些分支。

## 四、怎么使用这套教程（学习方法）

**每章固定八段，按顺序做，不要跳：**

1. **本章地图** —— 知道这章要去哪
2. **概念课** —— 先搞懂"为什么"，配了大量前端类比
3. **设计讲解** —— 看清文件职责和数据流再动手
4. **动手实现** —— 教程给骨架和难点讲解，**代码你亲手敲**
5. **运行验证** —— 看到"什么现象"才算真的跑通
6. **对照答案** —— 自己的代码和课程答案 diff
7. **踩坑点 & 方舟适配** —— 前辈踩过的坑 + 火山方舟模型配置
8. **课后练习** —— 检验是不是真懂了

> ⚠️ 第 4 段**不会**把完整代码贴给你复制。普通 CRUD 给你签名和注释骨架，你自己填；只有"不看答案几乎写不对"的关键难点才给完整片段和逐行讲解。这是刻意的——照着全文敲一遍，你只会是打字员。

### 两个仓库的角色

| 仓库 | 路径 | 角色 | 你要做的 |
|---|---|---|---|
| 答案仓库 | `f:\knowledge-hub-backend`（当前） | 参考答案，已同步到 v21 | **只读**，不改动；用 git 命令查阅各版本代码 |
| 练习仓库 | `f:\knowledge-hub-lab`（第 00 章创建） | 你亲手写的项目 | 所有代码在这里写、在这里跑、在这里 commit |

### 两条对照答案的万能命令（在答案仓库执行）

```bash
# 看某节课的某个文件长什么样
git show <commit-hash>:src/document/document.service.ts

# 只看某节课相对上节课改了什么（增量学习的精华）
git diff <上一commit> <本节commit> -- src/
```

### 卡住了怎么办

1. 先看该章「踩坑点」小节和[附录 D](appendix/D-术语表与常见报错.md)；
2. 自己读报错栈的**第一行你代码里出现的文件**（90% 的问题在这）；
3. 提问时带上四样东西：**章号 + 执行的命令 + 完整报错 + `docker compose ps` 的状态**。

## 五、端口与中间件速查

所有服务跑起来后占用的端口（随章节逐步启动，**不用一开始全起**）：

| 端口 | 服务 | 首次需要 | 说明 |
|---|---|---|---|
| 3000 | NestJS 应用 | v1 | 你的后端 API |
| 5432 | PostgreSQL | v1 | 元数据主库 |
| 8088 | pgAdmin | v1 | PG 的网页 GUI（浏览器打开） |
| 27017 | MongoDB | v1 | 文档正文库 |
| 8081 | mongo-express | v1 | Mongo 的网页 GUI |
| 9000 / 9001 | RustFS | v2 | S3 API / 管理控制台 |
| 5672 / 15672 | RabbitMQ | v3 | AMQP 协议 / 管理 UI |
| 9200 / 5601 | Elasticsearch / Kibana | v3 | 检索引擎 / 网页控制台 |
| 7687 / 7474 | Neo4j | v5 | Bolt 协议（代码连）/ 浏览器 GUI |
| 6379 / 5540 | Redis / RedisInsight | v8 | 缓存 / 网页 GUI |

想搞懂"为什么需要这么多中间件"，见 [附录 C：中间件职责图](appendix/C-中间件职责图.md)。

## 六、附录

- [附录 A · 火山方舟适配手册](appendix/A-火山方舟适配手册.md) —— 用方舟模型替代课程默认的通义千问
- [附录 B · NestJS 前端速查表](appendix/B-NestJS前端速查表.md) —— 后端概念 ↔ 前端概念对照
- [附录 C · 中间件职责图](appendix/C-中间件职责图.md) —— 七个中间件各管什么
- [附录 D · 术语表与常见报错](appendix/D-术语表与常见报错.md) —— RAG/Agent 名词解释 + 报错排查

---

准备好了就从 [第 00 章：环境准备与学习方法](00-环境准备与学习方法.md) 开始。
