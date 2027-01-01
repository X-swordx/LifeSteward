# 附录 A · 火山方舟（Ark）适配手册

> 课程答案默认用阿里云 DashScope（通义千问）。本手册说明如何用**火山引擎方舟**的模型完成全部章节。
> 策略：能用配置解决的不改代码；协议不兼容的（rerank）先关闭、到第 11 章再动手写适配器。

---

## 1. 总览：三类模型能力与课程 env 对照

| 能力 | 课程用的 DashScope | 方舟对应 | 接入方式 | 首次需要 |
|---|---|---|---|---|
| 对话 / 函数调用 | qwen-plus | 豆包对话模型 | 只改 env（OpenAI 兼容） | 第 05 章 |
| 文本向量 | text-embedding-v3（1024 维） | 豆包向量模型 | 只改 env（OpenAI 兼容） | 第 03 章 |
| 精排 rerank | qwen3-rerank（DashScope 私有协议） | 方舟 rerank 模型 | v3~v10 关闭；v11 选做适配器 | 第 11 章 |

课程的对话/向量调用都基于 LangChain 的 OpenAI 兼容客户端，底层只是标准 HTTP：

```
POST https://ark.cn-beijing.volces.com/api/v3/chat/completions
POST https://ark.cn-beijing.volces.com/api/v3/embeddings
```

所以**把 base URL 指向方舟、model 填你的模型 ID、Key 换成方舟 Key** 即可。

### 课程 env 变量 → 方舟填法

```bash
# 对话 / 图谱抽取 / Agent（第 05 章起）
OPENAI_API_KEY=你的方舟Key
OPENAI_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
MODEL_NAME=你的对话模型ID

# 向量（第 03 章起）
EMBEDDING_API_KEY=你的方舟Key
EMBEDDING_BASE_URL=https://ark.cn-beijing.volces.com/api/v3
EMBEDDING_MODEL=你的向量模型ID
EMBEDDING_DIMENSION=第00章实测的向量维度       # ⚠️ 必须与 ES 索引 dims 一致

# 精排（第 03~10 章先关闭，第 11 章再看选做）
RAG_RERANK_ENABLED=false
```

> 课程代码里 Embedding 会按 `EMBEDDING_API_KEY → DASHSCOPE_API_KEY → OPENAI_API_KEY` 的顺序找 Key，所以你也可以只填一个 `OPENAI_API_KEY` 让三处共用。

---

## 2. 对话与结构化输出（第 05、11、17 章用）

课程通过 LangChain 的 OpenAI 集成创建模型，等价于：

```ts
new ChatOpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  configuration: { baseURL: process.env.OPENAI_BASE_URL },
  model: process.env.MODEL_NAME,
});
```

**结构化输出**（第 05 章知识图谱抽取，用 `.withStructuredOutput(schema)` 让模型返回实体/关系）依赖 function calling / JSON schema 能力。豆包主力对话模型支持工具调用，通常能直接工作。

如果第 05 章实测发现模型不接受 LangChain 传的 schema（报参数错误），用下面的**降级方案**：JSON mode + zod 校验。思路：

1. 不使用 `.withStructuredOutput()`，改为在 prompt 里明确要求"只输出 JSON，不要任何多余文字"；
2. 调用时开启 JSON 输出（OpenAI 兼容参数 `response_format: { type: 'json_object' }`）；
3. 拿到字符串后 `JSON.parse`，再用课程第 05 章的 zod schema（`kg-extraction.schema.ts`）做 `.safeParse()`；
4. 解析失败时记录日志并重试一次，仍失败则该 chunk 跳过抽取（流水线不能被一个坏响应打断）。

第 05 章 `ExtractionService` 的可替换降级写法（去掉 `withStructuredOutput`，其余 prompt/归一化逻辑不变）：

```ts
// 普通 Chat 模型 + 强制 JSON 输出，然后手工 parse + zod 校验
const parsed = await this.llm.invoke(
  [new SystemMessage(system), new HumanMessage(user)],
  { response_format: { type: 'json_object' } }, // OpenAI 兼容参数，方舟豆包模型支持
);
const text = parsed.content.toString();
const raw = JSON.parse(text.replace(/^```json\s*|```$/g, '')); // 顺带剥掉可能的 markdown 围栏
const checked = kgExtractionResultSchema.safeParse(raw);
if (!checked.success) {
  throw new Error(`抽取结果校验失败: ${checked.error.message}`);
}
return this.toExtractionResult(checked.data); // 后续归一化/过滤逻辑完全复用
```

> 第 05 章实操时请先按教程 5.2 跑一次：能看到 `KG 图谱构建完成` 即"直接可用"；报 schema/response_format 相关错误再换上面的降级。

**超时**：抽取 prompt 很长，课程给 KG 单独配了 `KG_LLM_TIMEOUT_MS`（v5 默认 20000ms，**v6 起放宽为 60000 并设 `maxRetries: 0`**，超时由块级容错处理）；按方舟模型实际速度在 .env 调大。普通问答超时是 `AI_CHAT_TIMEOUT_MS`（默认 60s）。另注：v6 起 `withStructuredOutput` 去掉了 `method: 'jsonMode'`（走默认 jsonSchema），若方舟模型不兼容则加回该参数或用上面的手写降级。

---

## 3. 向量 Embedding（第 03 章起，最容易踩坑）

课程的 ES 索引在创建时写死了向量维度（`dense_vector.dims`）。**索引维度、`EMBEDDING_DIMENSION`、模型实际输出三者必须相等**，任何一个对不上，写入或检索都会报错。

操作纪律：

1. 以**第 00 章实测维度**为准填 `EMBEDDING_DIMENSION`；
2. 第 03 章建索引前先确认该值；
3. 之后如果换了向量模型导致维度变化：**必须先删除旧索引再重建**（旧向量无法与新维度共存）：

```bash
# 删除旧的 chunk 索引（数据可通过重新跑流水线生成）
curl -s -X DELETE http://localhost:9200/kh_chunk
```

如果方舟向量模型支持在请求里指定维度（部分模型支持 `dimensions` 参数），课程 `EmbeddingService` 已传 `dimensions: EMBEDDING_DIMENSION`；若你的模型不接受该参数导致报错，第 03 章会带你在创建 `OpenAIEmbeddings` 时去掉该参数，并直接用模型的固定维度。

另外课程为适配 DashScope 把批量大小钳制为 10（`EMBEDDING_BATCH_SIZE`）。方舟的限额通常更宽松，但保持 10 也能正常工作，不需要改。

---

## 4. Rerank 精排（第 11 章，选做）

课程的 `RerankerService` 调用的是 **DashScope 私有路径**：

```
POST {RERANK_BASE_URL}/api/v1/services/rerank/text-rerank/text-rerank
body: { model, input: { query, documents }, parameters: {...} }
```

方舟的 rerank 走 OpenAI 风格路径 `/api/v3/rerank`，请求/响应结构不同，**只改 env 不能适配**。

两条路：

- **主线（推荐先走）**：`.env` 设 `RAG_RERANK_ENABLED=false`。检索链路降级为 RRF 融合排序（向量分 + 关键词分的倒数排名融合），第 11 章主流程、第 15 章权限、第 17 章 Agent 全部不受影响；
- **选做加分项（第 11 章）**：自己写一个方舟 rerank 适配器——实现和 `RerankerService` 相同的对外接口（`isEnabled()`、`rerank(query, candidates, topN): Promise<ChunkHit[] | null>`），内部改调方舟 `/api/v3/rerank`，并把候选块映射成方舟需要的 documents、把返回的序号/分数映射回 `ChunkHit`。约 30 行，是"同一个业务抽象支持多家模型厂商"的典型实践，也是很好的简历素材。

> 📌 适配器骨架已写进 [第 11 章 · RAG 对话](../11-RAG对话.md) 的 **7.8.5 节**（选做/骨架，含 `isEnabled/rerank` 同接口的结构与 `TODO` 标注）。方舟 `/api/v3/rerank` 的**请求与响应确切字段**以官方文档和你第 00 章的实测为准；字段确认后把 `TODO` 替换即可，完整行为仍以 `RerankerService` 源码为对照。

---

## 5. 联网搜索（第 14 章）

课程的 `web-search.service.ts` 对接 Bocha 搜索（`BOCHA_API_KEY`）。这是一个普通 HTTP 工具调用，不是方舟能力：

- 没有 Bocha Key：工具会返回一句提示，第 14 章主流程照常跑通；
- 想用真实联网搜索：第 14 章会说明如何换成任意带 HTTP API 的搜索服务（改 endpoint/请求体/结果解析三处），思路和第 4 节 rerank 适配器相同。

---

## 6. 追踪观测（可选）

课程预留了 LangSmith 环境变量（`LANGSMITH_TRACING / LANGSMITH_API_KEY / LANGSMITH_PROJECT`），不配就不上报，不影响运行。第 17 章调试 Agent 多步检索时配一个可观测后台会很有帮助，届时可按需开启。

第 19 章另加 **Langfuse**（`LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY / LANGFUSE_BASE_URL`）用于对话 tracing 与 `pnpm eval:rag` 评测上报；不配 Key 时只打终端报告、不上报，主流程照常运行。`EVAL_JUDGE_MODEL` 是 LLM-as-judge 用的模型，可通过 `.env` 换成方舟对话模型，不必改代码默认值。

---

## 7. 排错速查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 401 AuthenticationError | Key 错/没生效 | 检查 env 是否加载、Key 是否复制完整 |
| model not found / 404 | 模型 ID 错或未开通 | 用第 00 章的 curl 单独验证该模型 ID |
| 维度不匹配类报错 | ES dims ≠ EMBEDDING_DIMENSION ≠ 模型输出 | 三者对齐；换模型后删索引重建 |
| 结构化抽取报参数错误 | 模型不认 LangChain schema | 用第 2 节 JSON mode + zod 降级 |
| 超时（timeout/aborted） | 长 prompt + 模型慢 | 调大 KG_LLM_TIMEOUT_MS / AI_CHAT_TIMEOUT_MS |
| 中文回答里夹英文/风格异常 | 模型差异 | 在 system prompt 里明确"使用简体中文回答"（第 11 章会加） |
