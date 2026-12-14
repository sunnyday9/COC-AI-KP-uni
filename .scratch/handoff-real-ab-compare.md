# 真实 LLM 全剧本 A/B 对比——新会话执行提示词（handoff）

> 由上一会话（feature/kp-dossier-workflow 实验）产出。复制下方「提示词」块到新会话即可执行。
> 前置：本提示词假定新会话在 **F:\zcode-harness\AI-COC-KP** 工作区、当前在 `feature/kp-dossier-workflow` 分支。

---

## 提示词（复制以下全部内容到新会话第一条消息）

```
你在仓库 F:\zcode-harness\AI-COC-KP（COC AI KP 游戏，Node/TS 服务端 + uni-app 客户端，BYOK LLM）。
当前分支 feature/kp-dossier-workflow（实验分支，main 的 embedding RAG 原样保留作对照）。

# 任务
用真实 LLM（oc/mimo-v2.5）对 **全部 9 篇剧本** 逐篇做 rag workflow vs dossier workflow 的
真实质量 + performance A/B 对比，产出整合报告。上一会话已实现双轨（见下「已有资产」），
mock 链路已验证 7/7 绿；本会话只做真实 LLM 对局 + 数据采集 + 报告。

# 真实 LLM 端点情报（已探明）
- 端点: https://opencode.ai/zen/go/v1（OpenAI 兼容）
- 模型: mimo-v2.5（支持 function calling、reasoning 输出）
- 关键: 请求必须带 header `x-opencode-session: <任意稳定会话id>`（客户端自生成即可，
  文档 https://opencode.ai/docs/go/ 明示非预注册；不带则 400 MissingSessionID）
- 凭据: apiKey 在 `F:\zcode-harness\appdata\.zcode\v2\config.json` 的 provider 对象里，
  id 前缀 fc365be1 的 options.apiKey（**只从该文件或环境变量读取，不要写进源码/测试/
  命令行字面量**——Mimosa 约束）。建议: 新会话第一步把它 export 成 shell env 再使用。
- mimo 无 embeddings 端点（返回 HTML）→ rag workflow 的真实检索走 ragService 内置回退
  text2vec 本地模型（首次自动下载到 MODELS_DIR，需几分钟；见 settings rag.provider='builtin'）

# 需要你做的改动（最小前置）
1. aiService OpenAI 兼容适配器加可选自定义 header 支持（x-opencode-session）。
   建议: settings.ai 加可选 extraHeaders/ocSession 字段（服务端校验白名单要同步），
   或读 env OPENCODE_SESSION；请求经 openaiChat.ts dispatch 时附加。
   MOCK_AI=1 路径不受影响。改完跑 server 单测确认零回归。
2. 流式 chunk 广播（TTFT 前置）: 现在 KP 回合 onChunk 是空函数（流式延后，spec Out of
   Scope）。TTFT 要真实测，需 roomService.runKpTurnForRoom 的 onChunk 广播 ws chunk 帧
   （协议对齐 message/chunk 帧现有形态）。若不想动房间协议，可退而求其次: 用 LLM 直连
   脚本（不经房间）测 TTFT——但用户要的是 workflow 体验对比，建议做房间流式。
3. 扩展 scripts/eval/ab-compare.mjs → 支持: (a) 任意剧本路径参数（现写死 demo-story.txt）;
   (b) 多剧本循环; (c) 真实模式（已有: MOCK_AI=0 + AB_AI_* env + configureRealAi）;
   (d) 每回合 TTFT/总延迟埋点; (e) 事实一致性 spot 追问清单驱动。
   9 篇剧本在 `AI-COC-KP Story Document/stories/`（真实对局前需上传到用户 story 库）:
   -营一日的恐怖_20231103.pdf（注意文件名以 - 开头）、古城秘史_20230330.pdf（36MB 最大）、
   奈落之蛹_20220810.pdf、巫_20220928_nocom.pdf、无知的幸福_20231101.pdf、
   早八要迟到了.pdf、模组集-古城诡秘_2011b.pdf、火焰交织的盛夏_220819_compressed.pdf、
   猫是我_20250723.pdf、重返黑色校园.pdf
   （10 个文件，其中 9 个剧本——逐个确认；demo-story.txt 是 e2e fixture 可作第 0 篇冒烟）

# 对比设计（每篇剧本都跑，输出按剧本分节 + 汇总表）
A. 质量对比（剧本理解 + 用户对话）:
   - 对局脚本: 每篇剧本先让 mimo 读剧本（或读 dossier 档案）生成 N=10 轮代表性输入
     （覆盖: 开场侦查、NPC 对话、场景移动、线索发现、结局逼近），rag/dossier 两房跑同一脚本
   - 事实一致性: 每篇预写 5 个 ground-truth 事实问题（从剧本原文出），对局后追问两房，
     比对回答是否忠于剧本（防剧透/编造/NPC 名正确）
   - 对话质量 rubric: 氛围/采纳玩家行动/线索推进/防剧透（可 LLM-as-judge 用 mimo 打分
     或人工抽样，报告注明口径）
B. performance 对比（每回合采集，报告 p50/p95/p99）:
   - TTFT（首 chunk 到达，需流式改造）/ 整回合延迟
   - 每回合 prompt token 消耗（system 注入量 + 对话历史）与完成 token
   - 知识注入形态: rag 每回合 embedding 检索注入 vs dossier 档案块（量、是否为空）
   - 工具调用分布（dossier 查证工具触发率 vs rag 无查证）
   - 索引/档案生成成本（每剧本一次: rag embedding 索引时长 vs dossier LLM 生成时长+token）
C. 报告: docs/experiments/dossier-vs-rag-real-<date>.md——按剧本分节对比表 + 汇总结论
   （哪个 workflow 剧本理解更好/对话更好/更省 token/首字更快），数据 JSON 落
   training/eval/reports/。真实对局消耗 mimo 额度（用户已同意）; 先跑 1 篇（demo-story
   或最短剧本）冒烟全链，再批量。

# 已有资产（复用，别重造）
- 双轨已实现: 房间 workflow:'rag'|'dossier'（createSoloRoom body.workflow）;
  rag 路径逐字节未动（对照基准）; dossier = rag/dossier/* 服务 + 查证工具
- scripts/eval/ab-compare.mjs: 已有 mock/real 双模式 + 报告框架（读 wire 采样算指标）
- e2e/dossier.journey.mjs: 链路冒烟参考（REST+WS 驱动模式）
- wire 采样: 真实回合自动落 kp_wire_samples 表（rag_context/tool_calls/wire_messages）—
  从 server data DB 读（harness 已有 readWireSamples）
- 已知坑: 查证工具已计入 STALL_PROGRESS_TOOLS（别回退）; classifier 查证词→narrative
- Mimosa 门禁: 新代码 fs 路径须白名单 sanitize+resolveFileInDir; 凭据勿入源码
- 上一会话报告（背景）: docs/experiments/dossier-vs-rag-2026-09-07.md

# 完成判据
9 篇剧本 × (rag 房 + dossier 房) 真实对局全部跑通; TTFT/token/注入/工具分布数据齐;
docs/experiments/dossier-vs-rag-real-<date>.md 报告含逐剧本对比 + 汇总结论 + 推荐。
若某篇剧本对局失败（超时/格式问题），记录原因并继续其余篇，报告注明。
```

---

## 给新会话的补充上下文（提示词之外的背景，不用粘贴）

- **为什么 mimo 之前被认为不可用**：直连缺 `x-opencode-session` header → 400。实测带任意稳定 session id 即 200 正常（含 reasoning 字段）。项目 aiService 需加 header 支持（这是新会话第一个代码改动）。
- **rag workflow 真实对局可行性**：mimo 无 embedding → ragService 自动回退内置 text2vec（transformers.js 本地模型，首次下载 ~100MB 到 MODELS_DIR）。真实对局 rag 房会真实检索。
- **9 篇剧本的 rag 索引成本**：古城秘史 36MB PDF 约 17 万字符（侦查数据），embedding 索引 + dossier LLM 生成都是大头；建议先跑小剧本（营一日的恐怖 1.6MB / 重返黑色校园 1.2MB）冒烟。
- **TTFT 的诚实口径**：若流式改造超范围，报告需标注 TTFT 为"整回合延迟"替代并说明原因，不可假装测了首字。
- 真实对局脚本（每剧本 N 轮输入）建议用 mimo 生成后**人工过一眼**再驱动，避免脚本质量污染对比。
