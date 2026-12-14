你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 feature/kp-dossier-workflow（实验分支，未合未推，**HEAD=a91880d**）。
上一会话完成了 M1 票链的 **T1/T2/T3（#45/#46/#48 已关）**；本会话任务 = **继续 M1 票链：T4 → T5 → T6 → T7 → T8**。

# 先读这些（按顺序，都在仓库里）
1. `docs/adr/0007-dossier-primary-standard-rag-supplement.md` —— 本轮全部决策的单一来源（双轨分工/标准管线/放弃 GraphRAG/参数）。
2. `.scratch/rag-simplification-grill-state.md` —— 两轮 grilling 的 Q1–Q17 全文（含已核实的现状事实与 rerank 选型核查表）。**决策已在其中，不要重新讨论方向。**
3. GitHub issue **#44**（spec）与 **#47 #49 #50 #51 #52**（剩余五票）——`gh issue view <n>`。每票的「验收标准」就是该票的完工判据。
4. `docs/experiments/dossier-prefetch-p27-2026-09-10.md` —— T8 验收要对接的最近一轮 A/B 基线（事实问 dossier 2.80/2.80/1.20 vs rag 1.00/1.60/1.60；延迟档案房 p50 90.6s（30s 预取档）vs rag 46.0s）。
5. `CONTEXT.md` —— 术语（档案 / 原文查证 / 检索补充层 / 场景归属）。

# 票链状态（`gh issue list --state open` 复核）
| 票 | 标题 | 状态 |
|---|---|---|
| #44 | Spec（M1） | OPEN（父，**不要关**） |
| #45 | T1 服务端递归切块器 | **CLOSED**（17e554f + 521ec58） |
| #46 | T2 本地 cross-encoder 重排器 | **CLOSED**（bcc406d + d5c2a79） |
| #48 | T3 索引编排与 API 断代 | **CLOSED**（16b0002 + a91880d） |
| #47 | **T4 场景归属 + query 构造/低分改写** | OPEN，**无阻塞 → 下一票** |
| #49 | T5 检索编排与注入装配 | OPEN，阻塞于 #47（#46 已满足） |
| #50 | T6 提示词与开关接线 | OPEN，阻塞于 #49（#48 已满足） |
| #51 | T7 删除 GraphRAG 全链 | OPEN，阻塞于 #50 |
| #52 | T8 验收 A/B | OPEN，阻塞于 #50/#51 |

# 铁律（违反即返工）
1. **LLM 只用 mimo-v2.5**（`AB_AI_MODEL=mimo-v2.5`；-pro 无视觉/上游 404）；任何代码/脚本对 model 参数加守卫拒绝 -pro。
2. 凭据只从 `F:\zcode-harness\appdata\.zcode\v2\config.json` 读（provider 前缀 fc365be1 的 options.apiKey）或环境变量；不落源码/测试/命令行字面量。新 fs 代码沿用白名单 + `resolveFileInDir` 双保险。
3. `training/eval/reports`、`dossier-cache`、`vision` 已 gitignore，报告数据 JSON 不提交。
4. 提交：conventional commit + 后缀 `(experiment: dossier-workflow M1-Tx…)`；**不 push**。
5. 开工前试读 `CONTEXT.md` 探盘（F 盘偶发硬件 I/O error：Read 报错就停手等用户，勿重试）。
6. **Mimosa 门禁**：Bash 直写源码/配置会被拦 → 一律用 Write/Edit；`re.exec` 之类形态可能被误报"命令注入"（用 `matchAll`）。

# 环境情报（上一会话实测，省你踩坑）
- **reranker 模型已下载缓存**：`server/data/models/onnx-community/bge-reranker-base-ONNX/`（279MB q8 + config/tokenizer）——**不要再触发下载**；冷启约 10–20s（单例，进程内只一次）。
- **rerank 取分必须 sigmoid**：该模型 ONNX 输出 `[batch,1]` 单 logit，`pipeline('text-classification')` 内部 softmax 会**恒返回 1.0（静默失效）**。实现已在 `reranker.ts` 用 `AutoModelForSequenceClassification` + `logits.sigmoid()` 处理；冒烟测试 `RERANK_SMOKE=1 npx vitest run src/rag/__tests__/reranker.spec.ts`（默认 skip）。
- **模块图冷启动**：索引链（storyService/vectorStore/chunker/reranker）曾静态导入 `ragService` 导致 roomService 模块图 +1.1s，撞上 `roomTurnContext.spec` 的 `vi.waitFor` 1s 默认超时 → 已改**动态导入**（`ragService.index` 内 `await import('./indexOrchestration.js')`）。新增重依赖请沿用此模式。
- 测试规模：**server 614 绿（+1 skip）/ client 113 绿**，双端 tsc 净。跑法 `cd server && npx vitest run`、`cd client && npx vitest run`；类型 `npx tsc --noEmit`（client 用 `-p tsconfig.json`）。
- 真实 LLM 环境：`. scripts/eval/llm-env.sh`（读 config.json，只回显非敏感信息）。上游偶发 400/503/空响应 → LLM 调用带重试 ≥3 + max_tokens 充足。
- 进程纪律：后台批量被 TaskStop 后可能残留 orphan node；重跑前用 `powershell` 查 CommandLine 匹配 `ab-compare`/`ab-reconstruct` 并清干净。
- A/B harness：`scripts/eval/ab-compare.mjs`（真实模式 env：`MOCK_AI=0 AB_AI_* OPENCODE_SESSION=... E2E_PORT=...`；**已改新索引契约，只发 scriptId**）；汇总 `scripts/eval/ab-runtime-summary.mjs`。每篇含现场档案生成约 25–40 分钟。

# 已有资产（T1–T3 产物，直接复用）
- `server/src/rag/chunker.ts` —— `chunkStoryText(text, opts)` 递归切块（标题→段落→句末，~800 字符/重叠 100），产物 `{content, start}`（**字符偏移**，可 `text.slice` 还原）。18 单测。
- `server/src/rag/reranker.ts` —— `rerank(query, passages, {scorer?, topN?})` → `{ok, ranked?: {index,score}[], error?}`；`selectTop` 便捷入口（失败返 null → 调用方退化纯余弦）；`loadRerankModel()` 供索引期预取；**加载失败不缓存**（下次重试）。13 单测 + 1 冒烟。
- `server/src/services/indexOrchestration.ts` —— `indexStoryForRag(userId, scriptId, storyMeta?, {getEmbedding?})` → `{ok, indexed, error?, warning?}`；**永不抛出**；落盘块 metadata 含 `{storyId, chunkIndex, start}`。6 单测。
- 已删除：`client/src/services/storyService.ts`（三个切块器整文件）、`makeChunks`（ab-compare）。契约文档 `docs/api-contract.md` 与 `shared/types/bridge.ts` 已同步。

# 工作方式（上一会话验证有效的流程）
每票按：**TDD（先失败测试）→ 实现 → 单测绿 → `cd server && npx vitest run` 全量 + tsc → `/code-review` 双轴（Standards + Spec）→ 修 valid 发现 → 提交 → `gh issue comment` 写验收核对 + `gh issue close`**。
- 审查/侦查用 subagent 隔离上下文（用户明确允许）。给审查 agent 的提示词里**明确写"不要跑 vitest、不要下载模型"**（上次有 agent 因长任务中断），并要求它给行号证据。
- 审查代理两次都抓到真 bug（T1 静默丢字、T2 失败永久化、T3 "永不抛出"被打破）——**不要跳过这一步**。
- 提交信息用 `-F <文件>` 传（消息里有中文标点时 shell 易出错）。

# 任务（按票推进）
**T4（#47，先做，无阻塞）**：两个纯函数组件——
1. **场景归属**：候选块（含字符偏移）+ 档案场景锚点（`coverageGaps` 的 `sceneAnchors.starts[]`）→ 每块归属该场景 / 无归属 / 跨场景。**查询期现算**（索引只存偏移，档案重生成后归属自动跟随）。无档案/gaps 时安全降级为"全部无归属"。
2. **query 构造 + 低分改写**：默认 = 当前场景名 + 玩家合并发言（剥 `【玩家名】` 前缀 + 规则清洗）；无玩家文本（开局）退化为纯场景名；**仅当检索最高分低于阈值时**做一次 LLM 改写并重检一次（一次为限，改写失败回退原结果）。
验收与其后（T5 装配消费这两个函数）见 issue #47 / #49 的验收清单。

**后续**：T5 装配（剧透硬闸：与 `truths[].revealScene` 锚点相交块直接丢弃；跨场景 ≤1 条带前缀；预算 1.6k）→ T6 接线（`rag.supplement` 开关 + wire 采样）→ T7 删 GraphRAG（含 `useGraphRAG`/`extractionModel` 设置项、客户端图面板、相关测试）→ T8 A/B 验收（事实 5 问 judge + **新增纹理 rubric** + 延迟不得超过 rag 房；2–3 篇）。

# 完成判据（本会话）
- T4–T8 逐票关闭（每票：单测绿 + 全量绿 + tsc 净 + 审查修复 + commit + issue 验收评论），或如实记录卡点；
- T8 出数并落报告 `docs/experiments/`（事实分不退化 + 纹理分可区分 + 延迟达标，未达标给瓶颈定位）；
- 不 push；结束前给用户留决策点（合并 main / 换默认 workflow / 下一轮方向）。
