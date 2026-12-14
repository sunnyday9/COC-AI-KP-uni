# M3 会话提示词（复制整段给新会话）

你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 main（HEAD=`abd688c`，已推送、CI 绿）。RAG 改革 M1+M2 已全部合并 main：档案为权威框架 +
标准 RAG 纹理补充（ADR-0007），验收 A/B 已出 3 篇复现数据。

# 先读这些（按顺序）
1. issue #55（ready-for-agent，本会话主任务）——档案生成静默降质：分节解析失败/低覆盖产物
   照常落盘可开局。票内有实测证据（2 场景/3% vs 18 场景/56.2%）与四条验收标准。
2. docs/experiments/m1-supplement-ab-2026-09-11.md 的 §10.6（残档实例 + 延迟劣化 70%）
   与 §10.2（有效档对照数据）。
3. server/src/rag/dossier/storyDossierService.ts（generateDossier / assessDossier 调用点 /
   renderSceneUncovered）+ server/src/rag/dossier/schema.ts（parseDossierJson / assessDossier /
   coveragePct —— 质量警告的产地，grep「分节解析失败」找到计数控）。
4. server/src/services/roomService.ts 的 startRoom（开局门闩 dossier 分支：目前只查"档案存在"，
   #55 的可见提示要加在这里或故事列表）。
5. CONTEXT.md 词条：档案 / 原文查证 / 检索补充层 / 场景归属；docs/adr/0007（背景）。

# 现状（已交付，别重做）
- 测试基线：server 747 绿（+1 skip）/ client 112 绿 / training 48 绿，双端 tsc 净，CI 绿（run 34672669583）。
- 档案生成链路：POST /api/dossier/:id/generate → generateDossier（按分节 batch 调 chatForRag →
  parseDossierJson → mergeDossierParts）→ assessDossier 产出 warnings + coveragePct → 落盘。
  **warnings 只记录不阻断——这就是 #55 的病根**。
- 残档的真实代价（A/B 实测）：事实分没崩但无优势（2.00 vs 有效档 2.20），
  **延迟劣化 70%**（整回合 p50 84.0s vs rag 房 49.3s；TTFT 48.1 vs 24.7）——KP 反复查档案空转补漏。

# 任务（按优先级）

任务 1（最高）：修 #55，按票面验收标准走 TDD。
- 两条腿（可分开提交）：
  ① **生成期**：分节解析失败 → 该节重试 ≥1 次（重发或抬 max_tokens；历史先例：reasoning
     吃预算曾把 maxTokens 8k→16k）；重试仍失败才降级为部分档案；
  ② **产物期**：低覆盖产物（建议阈值 coveragePct<30%，放常量+单测钉住）不再静默放行——
     开局门闩或故事列表给可见提示（「档案覆盖不足 X%，建议重新生成」）。
     注意区分两条 409 文案：「未生成档案」（现有）vs「生成了但覆盖不足」（新增），别搅在一起。
- 测试：vi.mock chatForRag 模拟节解析失败（storyDossierService.spec.ts 有现成 mock 模式）；
  **改完生成链路必须跑 e2e/dossier.journey.mjs**（MOCK_AI 有确定性档案 JSON，是它的地基）。
- 真实验证：用 无知的幸福_20231101.pdf 再生成一次，确认不再静默降质（或提示可见）。
  跑法：. scripts/eval/llm-env.sh 起服务后 POST /api/dossier/<id>/generate（单篇 10–17 分钟）。
- 完成判据：#55 关闭（单测 + server/client/training 全量绿 + 双端 tsc 净 + subagent 审查修复
  + conventional commit + 验收评论）。提交**不带** experiment 后缀（已出实验期，fix(dossier): …）。

任务 2（可选，任务 1 顺利再做）：预取 ON/OFF 隔离臂出数。
- 背景：预取存废复议缺"事实分隔离臂"（这是存废判断真正要补的证据）。harness 已有
  AB_SUPPLEMENT=0 关补充层；预取无开关。
- 做法：给 prefetchVerification 加实验开关（server env `KP_PREFETCH=0`，与 isKpChunkStreamEnabled
  同风格，默认开；harness spawnServer 用 `...process.env` 会自动传透，不用改 harness）。
  然后同篇两跑（ON/OFF）对比 5 问事实分与延迟，出数写进报告 §10 新小节。
- 跑法同 docs/experiments/m1-supplement-ab-2026-09-11.md §10.7（E2E_PORT 换新端口，
  OPENCODE_SESSION=ab-m3-prefetch-on / -off）。若触发率太低两臂无差异，换火焰交织的盛夏
  （它的判定曾命中 4/10）。

任务 3（可选）：补语料加厚——早八要迟到了（15k）+ 重返黑色校园（17k）两篇单篇 A/B，
把"事实不退化"从 3 篇加到 5 篇。跑前照例核单篇（判据：正文 `在《模组名》中，…` 介绍句
去重 >1 即模组集；脚本 .scratch/m2-corpus-check.mts 未入库，丢了就按 §10.1 重写）。

# 铁律（违反即返工）
1. LLM 只用 mimo-v2.5（AB_AI_MODEL=mimo-v2.5；-pro 无视觉/上游 404）。modelGuard 已拒 -pro，别绕。
2. 凭据只从 F:\zcode-harness\appdata\.zcode\v2\config.json 读（provider 前缀 fc365be1 的
   options.apiKey）或环境变量；不落源码/测试/命令行字面量。新的 fs 代码沿用白名单 +
   resolveFileInDir 双保险。
3. training/eval/reports、dossier-cache、vision 已 gitignore，报告数据 JSON 不提交（报告 MD 要提交）。
4. 提交：conventional commit；**push 前 CI 必须绿**（上会话教训：分支从未推过，合并时才暴露
   training 断链——新代码落 main 前把 server/client/training 三个套件都跑一遍）。
   建议开分支 feature/dossier-gen-robustness，CI 双绿后快进合并（仓库惯例）。
5. 开工前试读 CONTEXT.md 探盘（F 盘偶发硬件 I/O error：Read 报错就停手等用户，勿重试）。
6. Mimosa 门禁：Bash 直写源码/配置会被拦 → 一律用 Write/Edit；re.exec 形态可能被误报
   "命令注入"（用 matchAll）。
7. 审查/侦查用 subagent 隔离上下文；给审查 agent 的提示词里明确写"不要跑 vitest、
   不要下载模型"，并要求给行号证据。

# 环境情报（前两会话实测，省你踩坑）
- A/B harness 已有三道度量守卫，别退回去：① waitTurnBatch 必须等到本回合 kp 叙事/失败消息；
  ② factRound 空回复守卫（事实分按臂标 ragValid/dosValid，summary 打 ⛔invalid 并按臂剔除）；
  ③ 游玩段内房间 ended 立即告警并跳过后续回合。**跑出反常数字先怀疑度量，再怀疑产品**
  ——单篇同配置噪声实测 ±1.0（两次"档案房退化"假读数都是度量问题）。
- reranker 模型已缓存在 server/data/models/onnx-community/bge-reranker-base-ONNX/（279MB q8）
  ——不要触发下载；取分必须 sigmoid（reranker.ts 已处理）。
- 真实 LLM 环境：. scripts/eval/llm-env.sh（读 config.json，只回显非敏感信息）。上游偶发
  400/503/空响应 → LLM 调用带重试 ≥3；单次调用超时 LLM_TIMEOUT_MS（real 模式默认 240s），
  harness 侧 generate 调用超时 7.2M ms。
- 进程纪律：后台批量被 TaskStop 后可能残留 orphan node；重跑前用 powershell 查
  CommandLine 匹配 ab-compare 并清干净。
- 预取触发率 0–4/10 波动（机制成立但不可依赖）；PREFETCH_TRACE=<path> 落 JSONL 追踪判定；
  PREFETCH_INLINE_MS 调内联上限（前跑用 30000）。

# 完成判据（本会话）
- 任务 1：#55 关闭（票面四条验收全过 + 真实验证一次）；
- （若做任务 2/3）出数并入报告并 commit；
- server / client / training 三套件全绿 + 双端 tsc 净 + CI 绿后 push。
