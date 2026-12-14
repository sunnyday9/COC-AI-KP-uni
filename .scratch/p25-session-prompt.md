你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 feature/kp-dossier-workflow（实验分支，P1–P24 相对 main 共 28 commit 未合未推，HEAD=be3fe56；main 的 embedding RAG 原样保留作对照）。
上一会话完成了 P21 原文回退原型、P22 coverage gaps 标记、P23 定位器对比、P24 提示修复；本会话任务 = **P25：运行时"原文查证"工具 + 回合级 A/B**。

# 先读这些背景（都在 docs/experiments/）
- dossier-p24-prompt-fix-2026-09-10.md：最新（提示修复：sceneText 誊抄规则把三篇低覆盖 4.8-8.9%→33.9-63.5%、火焰 +1.0/模组集 +1.2、巫 truth fab 消除；质量门落地）
- dossier-fallback-prototype-2026-09-09.md（P21）：触发规则（T1 缺失表述/T2 judge≤2/T3 覆盖<15）与回退效果（触发子集 2.64→3.32、复合 3.19→3.54、fab 6→4）
- dossier-fallback-locator-p23-2026-09-09.md：gaps 锚点/缺口窗 vs 固定网格**统计平手**；结论=离线"问题→20k 窗"有上限，运行时必须场景级定向
- dossier-v2.1-annex-batch-2026-09-09.md（P18-P20）：annex 图通道与 10 篇批量基线（直答 pooled 3.19）
- dossier-vs-rag-real-2026-09-08.md：P10 真实 A/B（对局后追问探针失效——**不要再用它当主度量**）

# 铁律（违反即返工）
1. **LLM 只用 mimo-v2.5**（AB_AI_MODEL=mimo-v2.5；mimo-v2.5-pro 不支持视觉/上游 404）；任何代码/脚本对 model 参数加守卫拒绝 -pro。
2. 图片信息筛选沿用铁律 2：封面/插画/其他、无标签地图、过短转录（<12 字符）不入 dossier/annex；被丢弃项留档。
3. 凭据只从 F:\zcode-harness\appdata\.zcode\v2\config.json 读（provider 前缀 fc365be1 的 options.apiKey；baseUrl https://opencode.ai/zen/go/v1）或环境变量；不写进源码/测试/命令行字面量。新 fs 代码沿用白名单 + resolveFileInDir 双保险。
4. training/eval/reports、dossier-cache、vision 已 gitignore，报告数据 JSON 不提交。
5. 提交沿用：conventional commit + 后缀 (experiment: dossier-workflow P25…)；不 push。
6. 开工前试读 CONTEXT.md 探盘（F 盘偶发硬件 I/O error：Read 报错就停手等用户，勿重试；已提交内容在 git 安全）。

# 环境情报（上一会话实测）
- 真实 LLM 环境装载：`. scripts/eval/llm-env.sh`（读 config.json，只回显非敏感信息）；请求必须带 header x-opencode-session（OPENCODE_SESSION 由 loader 设默认值）。
- 上游偶发瞬时 400/503/空响应（reasoning 吃光 budget）→ 所有 LLM 调用带重试 ≥3（指数退避 3s 起）+ max_tokens 充足；空内容按失败。
- **进程纪律（上一会话踩坑）**：跑后台批量的驱动 shell 被 TaskStop 后可能残留（orphan bash+node 双跑烧预算）；重跑前先 `tasklist | grep node` 与 powershell 查 bash CommandLine 匹配 ab-annex-batch/ab-reconstruct 并清干净；批量驱动逐篇用递增 port（脚本已内置，3281 起）。
- 批量驱动：`OUT_PREFIX=ab-recon-p25 bash scripts/eval/ab-annex-batch.sh <key...>`（输出 training/eval/reports/<prefix>-<key>.json + .log；日志含 "== <key> 平均" 即完成、重跑自动跳过已完成；"--probes=0/--story-file=/--annex=1" 见 ab-reconstruct.mjs 头注）。
- ab-reconstruct 已内置质量门：coverage<10% 或（分节失败且 <20%）→ 跳过探针留待重试（巫 生成 flake 是已知顽疾，需要时多跑一轮）。
- pdf-parse 的 getText() 返回 **{ pages, text, total }**（取 .text）；报告 JSON 不含 refQuote（judge 需要时回 scripts/eval/ab-facts/ 取）。
- Mimosa 门禁：Bash heredoc 写源码会被拦（改用 Write/Edit）；`re.exec` 之类形态可能被误报"命令注入"（用 matchAll）。

# 已有资产（复用别重造）
- **server/src/rag/dossier/**：schema.ts（v2.1 + annex/coverageGaps 摘要）、prompts.ts（P24 规则版）、storyDossierService.ts（generate/quality gate/落盘）、annex.ts（抽图→mimo-v2.5 视觉→铁律 2→保守并入 tr_map_/clue_map_）、coverageGaps.ts（computeCoverageGaps 纯函数：gap spans + sceneAnchors.starts[] 多窗锚点；persist/load/delete .gaps.json）。单测 4 个 spec，server 全量 **524 绿**（跑法 `cd server && npx vitest run`，tsc `npx tsc --noEmit`）。
- **数据（gitignored）**：training/eval/dossier-cache/1/<key>_pdf.json + .annex.json + .gaps.json（10 篇，-营/火焰/模组集/巫 为 P24 新提示词版）；reports/ab-recon-annex-*.json（P20，10 篇基线）、ab-recon-p24-*.json（P24 四篇）、ab-fallback-20260909.json（P21）、ab-fallback-gaps-20260910.json（P23）。
- **scripts/eval/**：ab-annex-batch.sh（批量驱动）、ab-reconstruct.mjs（gen+annex+直答探针）、ab-fallback.mjs（回退：--input 重放/--locator grid|gaps；导出 locateRelevant）、ab-annex-report.mjs（聚合 digest）、ab-compare.mjs（房间 A/B harness，real 模式 env：MOCK_AI=0 + AB_AI_* + OPENCODE_SESSION）、ab-facts/（10 篇×5 问 + v2 分类问）。
- 运行时查证工具现状：kpAgentService + shared/tools/cocTools.ts（scene_list/scene_dossier/lexical_search 等 19 工具；dossier workflow 房/单人房走这份）。**P25 开工先侦查**：工具注册/执行面、kpPromptService 注入路径（truths/endings 防剧透：只注入当前场景块，无整档序列化）、rooms workflow 开关（'dossier'）。

# 任务（P25）
1. **运行时"原文查证"工具（TDD，server 侧）**：
   - 设计：KP 查证工具 `原文查证`（名字自定），输入 { question, scene? }；服务端按场景取**锚点窗口**（coverageGaps 的 sceneAnchors.starts[] → start-300..start+2500 + 与该场景相交的 gap spans），≤~12k 字符；无场景锚点时兜底 gap spans 词面筛选（复用 ab-fallback 的 locateRelevant 思路）。
   - 执行 = 一次全新上下文 LLM 调用（原文问答器 system prompt，参考 ab-fallback 的 ORIGINAL_SYSTEM），返回事实答案+引用片段；**剧透 gate**：truths/endings 相关查询（或命中 revealScene 的原文段）默认拒绝/降级为"仅 KP 裁定用"，实现时把口径写进工具描述与提示。
   - 缓存（scriptId+scene+question → 答案，进程内 TTL）；失败/超时/无定位 → 降级返回明确"未取得"，不阻断回合。
   - TDD：定位（锚点/gap 合并/预算）、gate、缓存、降级、工具注册响应。
2. **回合级 A/B**：用 ab-compare.mjs 真实模式跑 dossier 房（启用新工具）vs rag 房（同 10 回合脚本）。注意 P10 结论：**对局后追问不能当主度量**；度量用 (a) KP 回合中查证工具的调用/命中率与回合延迟，(b) 对局后的**档案直答式**核对（或按 ab-compare 现有产出定，先读它的用法再定口径，如实写进报告）。
3. 报告 docs/experiments/dossier-runtime-fallback-ab-2026-09-10.md：工具设计/单测、A/B 结果、与 P20-P24 离线数据的口径衔接、结论与遗留。
4. 若发现设计矛盾（如工具面与防剧透/工具循环冲突），记录并回退到最小可用形态（如只做场景级原文查证、暂不做 gate 自动判定），不要卡死。

# 完成判据
- 原文查证工具有单测且 server 全量绿、tsc 净；
- A/B（或如实记录未跑成的原因）出数：dossier+工具 vs rag 至少各一篇剧本对照，含延迟/调用统计；
- 报告落盘；提交齐全（代码/单测/文档分提交）、不 push；结束前给用户留决策点（是否合并 main / 替换默认 workflow / 继续迭代）。
