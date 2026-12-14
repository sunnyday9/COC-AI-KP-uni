# A 选项执行提示词——map annex（Vision）集成 + 10 篇 v2.1 批量 + 全量报告（handoff）

> 由 2026-09-09 会话（feature/kp-dossier-workflow 实验，P1–P17）产出。复制下方「提示词」块到新会话第一条消息即可执行。
> 前置：新会话在 **F:\zcode-harness\AI-COC-KP** 工作区、当前在 `feature/kp-dossier-workflow` 分支（工作区除 .scratch/ 未跟踪外应干净）。

---

## 提示词（复制以下全部内容到新会话第一条消息）

```
你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 feature/kp-dossier-workflow（实验分支，P1–P17 未合未推；main 的 embedding RAG 原样保留作对照）。

# 任务（A 选项）：map annex（Vision 图信息）集成 → 10 篇 v2.1 档案批量重生成 → 全量报告

先读这四份背景文档（都在 docs/experiments/）：
- dossier-vs-rag-real-2026-09-08.md：真实 A/B 全通与"对局后追问探针失效"结论
- dossier-schema-v2-prototype-2026-09-08.md：schema v2（图关系层）+ 重建测试
- dossier-schema-v2-1-truth-layer-2026-09-09.md：v2.1 truths/endings 层（早八 3.78 / 巫 4.00）
- dossier-vision-images-2026-09-09.md：Vision 原型（P16）与 annex 建议

# 铁律（违反即返工）
1. **LLM 只用 mimo-v2.5**：AB_AI_MODEL 一律 =mimo-v2.5；mimo-v2.5-pro 不支持视觉（上游 404），任何代码/脚本对 model 参数加守卫拒绝 -pro。
2. **图片信息筛选**：封面/插画/其他、无地点无连接的无标签地图、过短转录（<12 字符）→ 不入 dossier/annex（不把无关信息强塞进档案）；被丢弃项留档供复核。
3. 凭据只从 F:\zcode-harness\appdata\.zcode\v2\config.json 读取（provider key 前缀 fc365be1 的 options.apiKey；baseUrl https://opencode.ai/zen/go/v1）或环境变量；不写进源码/测试/命令行字面量（Mimosa 约束）。新 fs 代码沿用白名单 + resolveFileInDir 双保险。
4. training/eval/reports、dossier-cache、vision 目录已 gitignore，报告数据 JSON 不提交。
5. 提交沿用实验惯例：conventional commit + 后缀 (experiment: dossier-workflow P18/P19/…)；不 push。
6. 开工前试读 CONTEXT.md 探盘（F 盘 09-09 复发过一次：Read 报硬件错就停手等用户，勿反复重试；已提交内容在 git 安全）。

# 环境情报
- mimo-v2.5 @ https://opencode.ai/zen/go/v1（OpenAI 兼容；function calling/vision/reasoning）；请求必须带 header `x-opencode-session: <任意稳定会话id>`（env OPENCODE_SESSION，非预注册）。
- 视觉消息：content 数组 [{type:'text',...},{type:'image_url',image_url:{url:'data:image/jpeg;base64,...'}}]；mimo-v2.5 实测可用。
- 上游偶发瞬时 400 / 空响应（reasoning 吃光 budget）→ LLM 调用统一带重试 ≥3 次（指数退避 3s 起）+ max_tokens 充足（答案/转录 1500+、judge/JSON 4000）+ 空内容按失败处理。
- rag 对照 workflow 用 ragService 内置 text2vec 本地嵌入（mimo 无 embedding 端点）。

# 已有资产（复用别重造）
- schema v2.1：server/src/rag/dossier/{schema,prompts,storyDossierService}.ts（scenes/clues/npcs + transitions/events/relations/meta/truths/endings；assessDossier 质量门 warnings/coveragePct/orphans；生成 maxTokens 16384；merge 跨批去重+名字引用 resolveRefs）。单测基线 490 绿。
- scripts/eval/ab-vision-map.mjs：按页抽图（每页≤2、跨页去重、尺寸过滤、横幅排除、--dry/--pick）+ vision 结构化 + 铁律 1/2 已实现（model 守卫 + kept/dropReason 筛选），输出 training/eval/vision/<story>/ 与 reports/ab-vision-*.json。
- scripts/eval/ab-reconstruct.mjs：档案直答重建测试（spawn server→上传→generate→读档→探针→judge；--skip-gen=1 复用缓存）；探针=scripts/eval/ab-facts/（10 篇×5 问）+ ab-facts/v2/（早八 3+1、巫 4 分类问）。
- scripts/eval/ab-dossier-metrics.mjs（dossier 注入量回填参考）；ab-compare.mjs（房间 A/B harness，真实模式 env：MOCK_AI=0 + AB_AI_* + OPENCODE_SESSION）。
- 档案缓存 training/eval/dossier-cache/1/（早八/巫 v2.1 已存在，批量将覆盖为 v2.1+annex 新版）；图片候选 training/eval/vision/ 可抽查。
- 对照数据：training/eval/reports/ab-real-20260908.json（rag 房结果可用作对照；dossier 房为 v1 旧档）。

# 实施步骤
## P18 map annex 集成（server 侧，TDD：先写测试再实现）
1. 在 server/src/rag/dossier/ 下实现 annex 生成（独立模块 annex.ts 或并入 storyDossierService）：
   - 输入：story 原始文件（PDF 为主；txt/md 无图→空 annex）→ 抽图候选（把 ab-vision-map 的抽取逻辑 port 进 server：pdf-lib 逐页 XObject、JPEG/PNG 解码、每页≤2、跨页字节去重、尺寸过滤 ≥600×600 或长边≥1000 且短边≥400、排除宽高比 >3.2）→ 每候选一次视觉调用（mimo-v2.5，铁律 1/3）→ 解析 {kind,places,connections,transcript} → 铁律 2 筛选 → annex JSON。
   - 落盘 DOSSIER_DATA_DIR/<uid>/<sanitizeScriptId>.annex.json：{scriptId, storyName, generatedAt, images:[{page, kind, places, connections, transcript?, kept, dropReason?}], pending:[{type:'unmatched-place'|'name-drift', name, note}], merged:[{type:'transition'|'alias'|'card', detail}]}
2. 与 dossier 合并（保守——不自动新建场景/真相/结局）：
   - places.name 与 scenes[].name 精确匹配 → 无事（记 merged alias 可选）；不匹配 → pending unmatched（不建场景）
   - 相似名（互相包含/公共子串 ≥2 且非通用词）→ pending name-drift（如 露营营地 vs 露营区域），不自动合并
   - connections 两端都解析到场景（含 pending 裁决前不并）→ 并入 transitions（id 前缀 tr_map_，condition:'地图标注'）；与现有边 from|to 去重
   - 线索卡 transcript（kept 的线索文字图）→ 追加 clues[]（id clue_map_*，description:'【线索卡·第N页】'+transcript，location:'附图 第N页'）
   - assessDossier/GenerateResult 增加 annex 统计字段（annexImages/annexDrops/pending 数），warnings 不因 annex 阻断
3. 单测覆盖：抽取 util（尺寸/去重/横幅）、筛选规则表（封面 drop/无标签地图 drop/短转录 drop/正常保留）、合并（精确命中/漂移/缺失/重复边去重/线索卡追加）、annex 落盘与读取。跑 server 全量 490+ 绿、tsc 净。
4. 路由层不动或最小（generate 响应带 annex 计数即可）。

## P19 冒烟（先小后大）
- demo-story.txt：无图，annex 空、流程不崩（跑一次 generate）
- 猫是我_20250723.pdf：生成 v2.1+annex → 抽查 annex：kept/dropped 是否符合铁律 2（封面海报应被 drop）、places/connections 内容、pending 清单（对照已知：后藤宅/田代诊所等应在 scenes 命中；此前 Vision 原型没跑过此篇 dossier，别预设具体缺失）
- 跑 server 全量测试确认零回归；必要时修 annex 逻辑再冒烟

## P20 批量 + 报告
1. 10 篇全部（重）生成 v2.1+annex：-营一日的恐怖/古城秘史/奈落之蛹/巫/无知的幸福/早八要迟到了/模组集-古城诡秘/火焰交织的盛夏/猫是我/重返黑色校园（文件在 'AI-COC-KP Story Document/stories/'）。每篇记录 gen：ok/warnings/coveragePct/scenes/clues/npcs/transitions/events/truths/endings + annex kept/drops/pending。失败篇按既有重试（16384 maxTokens）后仍失败则记录原因继续其余篇。
2. 全量档案直答重建测试：ab-reconstruct 对 10 篇跑现有探针（facts 50 + v2 问），输出每篇 avg/fab/judge 明细；早八/巫 可直接与 v2.1 分数对照（3.78/4.00）。
3. dossier 房房间对局重跑（预算允许时；rag 房数据 ab-real-20260908.json 已有可作对照——如实标注口径差异：rag=旧 run、dossier=新档案）。若预算不足，报告注明"房间对局未重跑，结论基于档案直答重建测试"。
4. 报告 docs/experiments/dossier-v2.1-annex-batch-2026-09-<date>.md：逐篇 gen 质量表（coverage/warnings/orphans/truths/endings/annex kept-drops/pending 类型计数）、重建直答得分表（对照 v1 在场/v2/v2.1 已知分）、annex 价值分析（补出的缺失场景数、命名漂移清单、线索卡数、并入 transitions 数）、结论与遗留（如：是否自动建场景、vision 每篇调用预算、truth 抽取正确性下一轮）。
5. 提交 P18/P19/P20…（代码/文档/单测分提交）；结束前给用户留决策点。

# 完成判据
annex 集成有单测且 server 全量绿；10 篇 v2.1+annex 全部生成（warnings 不阻断；失败记录原因）；重建直答测试全篇跑完出分；报告含 annex 影响分析；提交齐全、不 push。若某步发现设计矛盾（如 annex 合并与现有 dossier 工具面冲突），记录并回退到最小可用形态继续，不要卡死。
```

---

## 给新会话的补充上下文（提示词之外的背景，不用粘贴）

- **为什么 annex 合并要保守**：场景/真相层的完整性由 assessDossier + 重建探针度量；vision 自动建场景会引入"图上有但剧本不开放/命名错"的噪音。把 unmatched/name-drift 收进 pending 清单、由报告呈现，比自动建更可控。
- **已知分数锚点**（对照用）：v1 在场（对局追问）早八全 1、巫 1.0/4fab；v2 直答早八 3.38、巫 2.78；v2.1 直答早八 3.78（9 问）、巫 4.00（9 问，安息问 1→5）。judge 为 1-5 + fabrication，同轮波动 ±2 属正常，看趋势。
- **schema v2.1 已知弱点**（批量报告里如实呈现即可，不必这轮修）：truth 抽取偶发语义错（巫 truth 因果写反、早八 truth 混入"传染病"表象措辞）；events/truths 的 scene 引用偶发 prose（"神社"）——孤儿告警会抓。
- **spawn server 模式**（ab-reconstruct/ab-dossier-metrics 现成可抄）：`spawn(node, ['--import','tsx','src/app.ts'], {cwd: server/, env: {MOCK_AI:'0', PORT:3280, JWT_SECRET:'ab-secret-change-me', DATA_DIR/RAG_DATA_DIR/UPLOADS_DIR 临时, DOSSIER_DATA_DIR: training/eval/dossier-cache, LLM_TIMEOUT_MS:'240000', KP_WIRE_SAMPLING:'0'}})` → register/login → PUT /api/settings（openai_compatible + builtin embedding）→ 上传 /api/stories/upload → GET /api/stories/:id/rag 取文本 → POST /api/dossier/:id/generate → 从 DOSSIER_DATA_DIR/<uid>/<sanitize id>.json 读档。
- **批量的真实成本参考**：dossier 生成每篇 5–19 分钟（16k maxTokens 后稳定）；vision 每篇 ~4–6 张 × 20–60s ≈ 2–5 分钟；直答探针每篇 8–10 问 × 2 次调用 ≈ 5–8 分钟；全量 ≈ 2.5–4h。房间对局重跑（若做）另加 ~4h。可中途用 `--skip-gen` 分段。
- **F 盘 09-09 复发一次**（读路径全断 1–2h）：Recovery 后 git status 核验 + 试读改动文件；已提交内容安全。
- **本会话已交付**：P16 Vision 原型（ab-vision-map.mjs + 文档）；P17 model 守卫（仅 mimo-v2.5）+ 信息筛选（kept/dropReason）。图片筛选规则已实现在 ab-vision-map.mjs（port 到 server 时照搬语义）。
- 相关记忆：dossier-workflow-experiment、f-drive-read-errors、mimosa-gate-workarounds（Bash 直写源码会被拦，用 Write/Edit）。
