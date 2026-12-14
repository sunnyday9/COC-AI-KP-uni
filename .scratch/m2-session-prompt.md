你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 feature/kp-dossier-workflow（实验分支，**未合未推**，HEAD=ee1e76d，工作树干净）。

上一会话完成了 RAG 改革 M1 的票链 #47 T4 → #49 T5 → #50 T6 → #51 T7 → #52 T8（全部 CLOSED），
并做了一次语料修正。本会话任务是 **M1 收尾：补语料复现 + 修一个已立票的缺陷 + 合并决策**。

# 先读这些（按顺序，都在仓库里）
1. `docs/experiments/m1-supplement-ab-2026-09-11.md` —— **M1 验收报告，本会话的单一事实来源**。
   注意置顶的「语料修正」节：古城秘史是模组集、其数据已排除，有效语料只剩 1 篇。
2. `docs/adr/0007-dossier-primary-standard-rag-supplement.md` —— 全部决策（含 M1 落地状态段）。
3. issue **#53**（新，ready-for-agent）—— 档案房场景错配缺陷，本会话待修。
4. `CONTEXT.md` 词条：档案 / 原文查证 / 检索补充层 / 场景归属。
5. 需要时：`.scratch/rag-simplification-grill-state.md`（三轮 grilling 的 Q1–Q17 决策原文）。

# M1 现状（已交付，别重做）
- 六个 commit：`aae8d49` T4 场景归属+query 构造 · `db71d01` T5 检索编排+注入装配 ·
  `27bdbe8` T6 提示词+开关接线 · `a3ad0ed` T7 删 GraphRAG 全链 · `09c956a` T8 验收 ·
  `ee1e76d` T8 语料修正。
- 代码落点：`server/src/rag/sceneAttribution.ts` / `queryBuild.ts` / `supplementAssembly.ts`（纯装配）/
  `supplementService.ts`（IO 编排，两模式 supplement|plain）/ `dossier/regions.ts` / `dossier/sceneLookup.ts` /
  `modelGuard.ts`；总开关 `rag.supplement`（默认开，三处同步已完成）。
- 测试基线：**server 735 绿（+1 skip）/ client 112 绿**，双端 tsc 净。
  跑法 `cd server && npx vitest run`、`cd client && npx vitest run`；类型 `npx tsc --noEmit`
  （client 用 `-p tsconfig.json`）。
- T8 验收数字（有效语料＝火焰交织的盛夏单篇）：事实 **dos 3.60 vs rag 1.00**；
  隔离臂（同篇 `rag.supplement` ON/OFF）**3.60 vs 2.40 = +1.20**（噪声 0.40，用"同配置 RAG 房两臂分差"测得）；
  延迟 p50 **56.4s ≤ rag 66.9s**；纹理隔离臂 +0.33 **小于**噪声 0.67 → 未获证实、不作结论。

# 任务（按优先级）

**任务 1（最高）：补语料，把"事实不退化"从单篇证据变成多篇。**
- 从这些**单篇**候选里挑 2 篇跑 A/B（`AI-COC-KP Story Document/stories/`）：
  奈落之蛹 23k、无知的幸福 42k（建议这对：一中一大，顺带看长度对档案完整性的影响）；
  备选 早八要迟到了 17k、重返黑色校园 19k、猫是我 26k、-营一日的恐怖 13k。
- **跑前必须核过是单篇**：判据＝正文里 `在《模组名》中，…` 这类逐模组介绍句数量 > 1 即模组集。
  （已知模组集：古城秘史 8 个、巫 2 个 —— `ab-compare.mjs` 会显式警告，别忽略该警告。）
- 跑法（每篇约 40 分钟，含索引重建 + 档案生成 + 两房 10 回合 + 5 事实问）：
  ```bash
  . scripts/eval/llm-env.sh
  MOCK_AI=0 AB_AI_MODEL=mimo-v2.5 OPENCODE_SESSION=ab-m2-runtime E2E_PORT=3405 \
    PREFETCH_INLINE_MS=30000 node scripts/eval/ab-compare.mjs \
    --file "AI-COC-KP Story Document/stories/奈落之蛹_20220810.pdf" \
    --file "AI-COC-KP Story Document/stories/无知的幸福_20231101.pdf" \
    --turns 10 --out training/eval/reports/ab-runtime-m2.json
  node scripts/eval/ab-runtime-summary.mjs --compare=training/eval/reports/ab-runtime-m2.json
  ```
- 把结果并进 `m1-supplement-ab-2026-09-11.md`（新增一节即可，别重写已有结论），
  并把 TL;DR 里"有效语料只有 1 篇"的诚实说明更新为 n 篇。

**任务 2：修 issue #53（档案房场景错配）。**
按该票的验收标准走 TDD；核心是**区分两种回落**：`this.scene` 为空 → 保留回落 `scenes[0]`；
有值但匹配不上 → 不注入别的场景的块，改为显式"档案未覆盖该场景"提示。
用 `findScene` 做归一化匹配替换裸 `s.name === this.scene`。位置 `server/src/services/roomService.ts:747-766`。

**任务 3：合并决策素材（用户拍板，你只准备）**
把"是否合并 main / 纹理是否作为验收项 / `userGraphStore` 保留与否 / 预取（P27）存废"
四个决策点的现状与证据摆给用户。**不要自己合**——分支未合未推是刻意的。

# 铁律（违反即返工）
1. **LLM 只用 mimo-v2.5**（`AB_AI_MODEL=mimo-v2.5`；-pro 无视觉/上游 404）。代码/脚本对 model 加守卫拒绝 -pro。
2. 凭据只从 `F:\zcode-harness\appdata\.zcode\v2\config.json` 读（provider 前缀 fc365be1 的 options.apiKey）
   或环境变量；不落源码/测试/命令行字面量。新的 fs 代码沿用白名单 + `resolveFileInDir` 双保险。
3. `training/eval/reports`、`dossier-cache`、`vision` 已 gitignore，报告数据 JSON 不提交（**报告 MD 要提交**）。
4. 提交：conventional commit + 后缀 `(experiment: dossier-workflow M2…)`；**不 push**。
5. 开工前试读 `CONTEXT.md` 探盘（F 盘偶发硬件 I/O error：Read 报错就停手等用户，勿重试）。
6. **Mimosa 门禁**：Bash 直写源码/配置会被拦 → 一律用 Write/Edit；`re.exec` 之类形态可能被误报"命令注入"（用 `matchAll`）。
7. 审查/侦查用 subagent 隔离上下文；给审查 agent 的提示词里**明确写"不要跑 vitest、不要下载模型"**，并要求给行号证据。

# 环境情报（上一会话实测，省你踩坑）
- **reranker 模型已缓存**在 `server/data/models/onnx-community/bge-reranker-base-ONNX/`（279MB q8）
  —— **不要触发下载**；冷启 10–20s（单例）。取分必须 sigmoid（`reranker.ts` 已处理）。
- **A/B harness 上一会话修了三处度量缺陷，别退回去**（细节见报告 §6）：
  ① `waitTurnBatch` 曾只等"任意 appended + 静默"→ 本回合叙事被算进下一回合，
  **造成"档案房 2.80→1.00 退化"的假结论**（与 P27 同题回复逐字比对才识破）；
  现要求等到本回合 kp 叙事/失败消息。② 档案房注入 token 曾被"场景块近似"无条件覆盖（漏补充层）→ 现 wire 实测优先。
  ③ 补充小节统计字段名曾取错。跑出反常数字时**先怀疑度量**，再怀疑产品。
- 新环境变量：`AB_SUPPLEMENT=0` 关 `rag.supplement`（隔离实验用）；`KP_CHUNK_STREAM=1` 开流式（TTFT 测）；
  `PREFETCH_INLINE_MS` 调预取内联上限；`KP_LLM_DEBUG=1` 打注入诊断。
- 进程纪律：后台批量被 TaskStop 后可能残留 orphan node；重跑前用 `powershell` 查 CommandLine 匹配
  `ab-compare` 并清干净（上一会话踩过）。
- 真实 LLM 环境：`. scripts/eval/llm-env.sh`（读 config.json，只回显非敏感信息）。
  上游偶发 400/503/空响应 → LLM 调用带重试 ≥3 + max_tokens 充足。
- 单篇档案生成约 5–8 分钟；142k 的模组集要 40 分钟（这也是它值得排除的原因之一）。

# 完成判据（本会话）
- 任务 1 出数（≥2 篇单篇）并更新报告，明确"事实不退化"现在有几篇证据；
- 任务 2：#53 关闭（单测 + 全量绿 + tsc 净 + 审查修复 + commit + 验收评论）；
- 给用户留合并决策包（见任务 3），说明每项的证据强度。

# 已知风险 / 别踩
- **纹理 rubric 目前顶格**（rag 三次全 5 分，5 分档定义过宽）。若用户要求纹理强结论，
  需先细档化（感官维度计数）+ 多篇均值，当前噪声 0.67 需要更大效应量。
- `userGraphStore` 是 ADR-0002 决策 4 的 **A3 延后特性**（本局线索/到访场景的会话级记录），
  **不是 GraphRAG**，T7 刻意保留。别当死代码删掉。
- "模组集"（一个文档多个模组）是**产品侧**未支持形态：当前静默按单篇处理。
  支持与否是 M2 决策，不在本会话范围；但若用户提出，读记忆里的 `dossier-multimodule-threshold`
  （含筛选手法、逐模组位置表、以及"整篇门禁 vs 逐场景回退"的拆分分析）。
- 决策点上用户已表态的两条，别重开：①古城按模组集排除、不参考其测试数据；
  ②单篇前提下**不做"低于阈值就让 RAG 当主证据"的机制**（用户判断：单篇下档案主+rag 兜底已更好，无需阈值）。
