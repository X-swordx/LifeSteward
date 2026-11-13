# 进度看板

状态：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已验收

## 阶段 A · 数据进得来

- [x] v1 NestJS 骨架 + 文档 CRUD + PG/Mongo + 雪花 ID（commit cd677ce · tag learn-v1）
- [ ] v2 文件上传/解析 + RustFS
- [ ] v3 RabbitMQ + 分块 + Embedding + ES 向量
- [ ] v4 ES 文档全文索引
- [ ] v5 LLM 抽取 + Neo4j 图谱
- [ ] v6 审核/发布状态机

## 阶段 B · 权限管得住

- [ ] v7 JWT + 角色守卫
- [ ] v8 用户/角色管理 + 邮件 + Redis
- [ ] v9 RBAC 权限 + 团队
- [ ] v10 读取/搜索/图谱接口 + ACL

## 阶段 C · RAG 与对话

- [ ] v11 混合检索 + RRF + rerank + 非流式问答
- [ ] v12 图谱查询/建图改进
- [ ] v13 会话与消息落库
- [ ] v14 SSE 流式 + 联网搜索

## 阶段 D · Agent 与记忆

- [ ] v15 全链路 ACL
- [ ] v16 短期/长期记忆 + 查询改写
- [ ] v17 Agentic RAG 工具循环
- [ ] v18 图谱与检索调优

## 阶段 E · 上线能力

- [ ] v19 金标评测 + Langfuse
- [ ] v20 MinerU 精准解析
- [ ] v21 分类/评论/点赞/收藏/分享/版本/通知

---

## 当前任务

**v1 已完成** ✅ — `commit cd677ce` + `tag learn-v1`

- T1–T8 全部完成，五接口 HTTP 验收 23/23 通过
- build / lint / test 全绿（lint 仅 4 条 `no-misused-spread` 提示，属有意为之）
- 未提交的临时文件：`README copy.md`、`t7-check.mjs`（脚手架副本与 T7 自测脚本，故意排除）
- 尚未 push 到远端

**下一步：v2 文件上传/解析 + RustFS** — 任务卡：`docs/v2-*.md`（待生成）

卡住时把你已经尝试的命令、完整报错、相关文件路径发我。
