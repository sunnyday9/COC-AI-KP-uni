# 开发者指南

从 [README](../README.md#快速开始) 跑通一次调查，再沿需要的流程读代码。本文解释领域、模块与测试。接口的字段和错误码以 [API 契约](api-contract.md) 为索引，运行参数以 [部署指南](DEPLOYMENT.md) 为入口。

## 目录

| 我想了解 | 阅读路径 |
| --- | --- |
| 新功能放在哪 | [模块地图](#四monorepo-结构与模块地图) · [领域术语](../CONTEXT.md) · [开始读代码](#十七新手指南从哪里开始读代码) |
| 玩家行动怎样变成守密人回合 | [客户端与回合链路](#九前端核心roomclient-与服务端回合链路adr-0002-现行架构) · [守密人状态机](#五后端核心kp-agent-工作流langgraph-状态机) |
| 剧本内容怎样进入模型 | [线索门控](#六线索门控剧本结构化与程序化判定) · [知识供给](#七知识供给档案--检索补充双轨adr-0007) · [AI 适配](#八ai-协议适配层与-mock_ai) |
| 断线、进程退出和存量恢复怎样处理 | [平台与 WebSocket](#十平台抽象层-bridge-与-websocket) · [数据模型](#十一数据模型与持久化) · [扩容决策](adr/0010-scale-out-deployment.md) |
| 怎样验证修复 | [测试体系](#十四测试体系) · [共享部署实测](scale-out-staging-results.md) |
| 为什么演进到现有架构 | [项目沿革](#一项目立项) · [实现决策](DEVELOPMENT-LOG.md) · [历史版本分析](history/PROJECT-ANALYSIS.md) |

## 一、项目立项

这是一个「克苏鲁的呼唤第七版（COC 7th）」规则 AI 跑团助手——玩家导入剧本（模组），与一个由大语言模型驱动的 AI 守密人（Keeper，简称 KP）进行文字冒险。KP 不只是聊天，它用一套 **LangGraph 状态机 + 24 个 COC 规则工具**（另有 4 个档案查证工具按需挂载）驱动探索、战斗、理智检定、线索收集与结局结算，知识供给走 **档案 + 检索补充双轨**（ADR-0007：档案为事实权威，RAG 只作纹理补充）并做剧透防护。

### 项目沿革

以下为 Electron 到 Web 的早期重构记录。对应设计见 [历史迁移计划](history/MIGRATION-PLAN.md)。

- 项目最初是一个 **Electron 单机桌面应用**（Vue 3 + Vite + Electron），仓库 `sunnyday9/COC-AI-KP`。渲染进程通过 `window.electronAPI`（约 40 个 IPC 方法）与主进程通信，主进程承载 AI 对话（OpenAI SDK）、KP Agent（LangGraph 状态机）、三层 RAG、文档解析（PDF/OCR/DOCX/EPUB）等全部逻辑。
- 重构动机：**Electron 单机形态无法支持多端、多用户与云端化**。settingsStore 里预留的 `syncServerUrl` 字段证明团队早有「同步服务器」的伏笔。
- 2026-08-15 立项重构：将 Electron 版重写为 **server / client / shared 三包 monorepo**，后端 Express 承载原主进程全部逻辑，前端 uni-app 支持 **H5 + 微信小程序 + App** 三端，Electron 完全替换。
- 编写本文时（2026-08-19）所在分支 `feature/coc7-rules-perf-optimization` 的最新提交（e2c522a）标志着 **COC 7th 规则书合规 + 工作流性能优化** 这一阶段的完成：36 个真实 LLM 测试用例全部通过，7 个改进点全部闭环，又新增了 7 个门控回归用例。此后项目经 ADR-0002（服务端权威单轨）等多轮架构演进，见 §3/§9。

**git 历史时间线**（重要节点）：

```
af440a7 chore: 清理 mimosa hook 状态/死测试/字面量夹具，加路径守卫
6cc0efd chore: v0.1.0，加 GitHub Actions CI + release 工作流
c9c800e ci: release 工作流幂等化
bb29e30 docs: 设备端测试（小程序自动化 + Android 模拟器）结果与工具
e2c522a feat(agent): COC-7th 规则书合规 + 工作流性能优化 ← 编写本文时 HEAD
```

---

## 二、需求（Functional / Non-Functional）

### 2.1 Functional Requirements（功能需求）

| 编号 | 需求 | 实现位置 |
|---|---|---|
| FR-1 | 用户注册/登录，多用户数据隔离 | `server/src/routes/auth.routes.ts`，JWT 30 天 |
| FR-2 | 导入剧本（txt/md/json/pdf/docx/epub/html），PDF 支持 OCR | `server/src/rag/storyParsers.ts` |
| FR-3 | 剧本知识索引：向量索引 + 档案预生成（双轨知识供给，ADR-0007；GraphRAG 已删除） | `server/src/rag/*`（`vectorStore.ts` + `dossier/`） |
| FR-4 | 创建 COC 7th 角色（职业/属性投骰/技能/姓名） | `client/src/pages/character/*` + `shared/coc/coc7Character.ts` |
| FR-5 | 与 AI 守密人文字对话（WS 房间事件流，叙事整段回灌） | `client/src/stores/roomStore.ts` + `server/src/services/roomService.ts`（`flushTurn`）+ `kpTurnService.ts` |
| FR-6 | 工具链驱动规则：检定/战斗/SAN/幸运/医疗/场景/线索/结局等 24 个 COC 工具 | `shared/tools/cocTools.ts`（定义）+ `server/src/rule-engine/`（服务端图内执行） |
| FR-7 | 确定性兜底：SAN 超阈值强制疯狂、结局表达强制 end_game、停滞强制推进 | `server/src/agent/kpGraph.ts` |
| FR-8 | 线索门控：结构化与规范化条件程序化判定场景/线索解锁 | `server/src/agent/scriptContext.ts` |
| FR-9 | 存档/读档 —— 已退役（2026-09-13，#92 / ADR-0008）：`/api/saves*` 全链下线，续玩 = 重进房间（房间快照） | — |
| FR-10 | 结局结算 + 结局报告（含关键事实/回顾） | `client/src/pages/game/game-end/` |
| FR-11 | AI 设置（provider/baseUrl/key/model）服务端持久化 | `server/src/services/settingsService.ts` |
| FR-12 | 三端一致：H5 / 微信小程序 / App | `client/src/platform/bridge.ts` |
| FR-13 | 调试观测（RAG 检索调试页、KP trace 随房间事件下发） | `client/src/pages/rag-inspector/`（H5 only）+ `client/src/stores/roomStore.ts`（trace 帧消费） |

### 2.2 Non-Functional Requirements（非功能需求）

| 类别 | 需求 | 实现 |
|---|---|---|
| NFR-1 安全 | API Key 在服务端加密保存，读取设置时省略。鉴权、出站 URL 和文件路径统一校验。 | 见 §12 |
| NFR-2 可测试性 | 无真实 LLM 也能全链路测试（确定性脚本）；CI 全自动 | `MOCK_AI=1` + `e2e/`，见 §14 |
| NFR-3 性能 | 分别测量网关、存储、房间执行和模型时延。容量验收使用单独的参考预算。 | [扩容方案](scale-out-staging.md) · [实测证据](scale-out-staging-results.md) |
| NFR-4 Node 运行环境 | 本地数据库使用 Node.js 24 的 `node:sqlite`，安装时使用工作区锁文件。模型和文档解析另有运行依赖。 | [环境要求](DEPLOYMENT.md#1-环境要求) |
| NFR-5 鲁棒性 | 输入强校验；LLM 坏输出可自纠；工具循环失败不卡死 | `normalizeMessages` + validate→forceTools + 8 轮上限 |
| NFR-6 可维护性 | 前后端契约单一来源（`shared/` + `docs/api-contract.md`）；工具定义单一来源 | §4 |
| NFR-7 部署 | 默认本地 SQLite 与可选共享 PostgreSQL 部署。GitHub Actions 执行测试、构建与发布。 | [部署指南](DEPLOYMENT.md) · [工作流](../.github/workflows) |

---

## 三、技术选型与对比

| 层面 | 选型 | 对比过什么 / 为什么 | 备注 |
|---|---|---|---|
| 后端框架 | Express + TypeScript (ESM) | NestJS（重）、Fastify（生态）——原主进程代码是 CJS/MJS，Express 迁移成本最低，路由级迁移可直接对应原 IPC handlers | `server/src/app.ts` |
| 数据库 | 默认 SQLite，共享预发布使用 PostgreSQL | SQLite 支持零外部服务开发。PostgreSQL 为共享账号、目录、房间租约、回执和事件提供持久状态。 | 共享部署见 [ADR-0010](adr/0010-scale-out-deployment.md) |
| 状态机 | LangGraph（`@langchain/langgraph`） | 纯手写状态机（难维护）、LangChain 全量（重）——LangGraph 提供图式声明 + 条件边，且与原 Electron 版一脉相承 | 5 个 agent 变体共享 validate/forceTools |
| WebSocket | `ws` | Socket.IO（协议重、小程序不友好）——原生 WS 协议 + 自定义 JSON 帧，小程序 `uni.connectSocket` 直接兼容 | 单连接多 streamId 并发 |
| 认证 | JWT + bcrypt | Session（有状态、跨端难）——无状态、30 天有效期、WS 用 `?token=` 复用 | |
| AI 协议 | 四协议一等公民（ADR-0003）：openai_chat / openai_responses / anthropic_messages / google_compatible | provider→protocol 两级模型已废除——`settings.ai.protocol` 是唯一协议真源，`shared/constants/providers.ts` 提供 4 协议定义与默认端点 | 全部出站请求过 SSRF 防护 |
| 前端框架 | uni-app (Vue 3 + Pinia + Vite) | 原生小程序（三端三套代码）、Flutter（学习成本）——一套代码三端编译 | Tailwind → UnoCSS 保留 utility-first |
| 向量检索 | 自研 TF-IDF + 字符 n-gram（中文分词） | Python rag-service（原仓库遗留，重）、向量数据库（部署成本）——纯 JS 实现，字符 1-3 gram + 英文单词 token，余弦相似度 | 详见 §7 |
| 图谱检索 | ~~自研 GraphRAG~~（已按 ADR-0007 决策 3 删除） | 图与社区摘要在档案（dossier）落地后已无消费方，索引期 LLM 成本与查询期无上限扩展是负资产——图代码全部删除 | 档案取代了「关系情报块」角色，见 §7 |
| Embedding | transformers.js 本地模型优先，OpenAI 兼容 API 回退 | 多用户后端本地推理是瓶颈（计划书 R2）——默认可切换 | |
| 测试 | vitest + playwright-core + miniprogram-automator + 自研 test-agent | 见 §14 | |

**核心架构决策：服务端权威单轨（ADR-0002 现行）**。重构初期（e2c522a 时代）曾采用「工具循环在客户端」设计——服务端每次 invoke 只跑一次 LangGraph 返回 `{content, toolCalls}`，客户端本地执行工具后回传、最多 8 轮。**该设计已被 ADR-0002 整体反转**：上下文注入（提示词组装 / RAG / 记忆编排）与工具循环**全部服务端收口**，`kpTurnService.runKpTurn` 在服务端图内完成 ≤8 轮循环（LLM 调用与工具执行同进程，不再经网络往返，见 §9.2）。现行形态：

- ✅ 规则与状态真源在服务端。默认模式通过活跃实例和 SQLite 快照恢复，共享模式通过 PostgreSQL 已提交状态、回执与事件恢复。
- ✅ 客户端零领域状态：RoomClient 纯视图模型（§9.1），不执行规则、不组装提示词；
- ✅ 单人游戏 = 单成员房间（`kind='solo'`），与多人共用同一 wire 协议，**没有独立的回合协议**。

> 旧「工具循环在客户端」叙述保留在 `docs/history/ARCHITECTURE-MULTIPLAYER.md` / `docs/history/MIGRATION-PLAN.md` 的历史章节中，仅作迁移史实。

---

## 四、Monorepo 结构与模块地图

```
AI-COC-KP/
├── server/                    # Node.js/Express + TypeScript 后端
│   └── src/
│       ├── app.ts             # Express 工厂：cors + json(1mb) → 9 组路由 → 404 → 错误处理；直跑时 listen + WS
│       ├── config.ts          # 环境变量（PORT/JWT_SECRET/MOCK_AI/DATA_DIR/KP_CHUNK_STREAM/…）
│       ├── db/index.ts        # node:sqlite 单例，懒建 7 张表（见 §11）
│       ├── middleware/auth.ts # JWT 签发/校验 + requireAuth
│       ├── agent/             # ★ KP 状态机与门控
│       │   ├── kpGraph.ts     #   LangGraph 状态机（1097 行，见 §5）
│       │   └── scriptContext.ts # 剧本结构化加载 + 线索门控（见 §6）
│       ├── rule-engine/       # ★ COC 工具服务端执行：orchestrator + 6 handlers + toolContextFactory + characterMutators
│       ├── routes/            # auth / settings / ai / stories / rag / dossier / rooms / roomSettings / characters（9 组；/api/scripts 已随 #97 退役）
│       ├── services/          # roomService（房间领域）/ roomStorage / roomStateCodec / startGate / kpTurnService（图内工具循环）/ kpAgentService（getSharedGraph/normalizeMessages 由 kpTurnService 生产复用；invokeKp/invokeKpStream 单发入口 = 零生产调用方的测试 harness，DEVELOPMENT-LOG D-35 T4）/ kpPromptService / turnKnowledge / roomMemory / wireSampleService / aiService + llm/（4 协议适配器）/ settings / story / mockAi（script 服务已随 #97 退役）
│       ├── rag/               # chunker / embedding / reranker / supplementService / supplementAssembly / sceneAttribution / queryBuild / storyParsers / dossier/（档案域：dossierCore / dossierGenerate / originalLookup / dossierLookupTools / prefetch …）
│       ├── ws/                # index（鉴权 + 帧分派）/ rooms（JSON 编解码 adapter）/ roomLedger（订阅簿 + 帧规划）/ progress（rag:progress）
│       └── utils/             # errors / logging / crypto / outboundUrl(SSRF) / pathSafety / fileNames / fsSafe
├── client/                    # uni-app (Vue 3 + Pinia)
│   └── src/
│       ├── pages/             # home（新调查启动台）/ scripts / settings / rag-inspector(H5 only) / game(hub + 会话 + game-end + rooms) / character(occupation 三步建卡向导)
│       ├── stores/            # roomStore(RoomClient 视图模型，§9.1) / settingsStore / storyStore —— 零领域状态
│       ├── services/          # ai/（设置/模型列表）+ ragService（索引/查询）
│       ├── platform/          # bridge(三端抽象 + 房间帧收发) / ws(单连接 + 房间帧路由) / config / token
│       └── composables/       # useToast
├── shared/                    # 纯 TS 源码包（无构建），两端相对路径引用
│   ├── coc/                   # 规则纯函数：coc7Rules / diceService / insanityTables / coc7Character / coc7（职业与技能数据）等（客户端旧 logic/、data/ 已上收至此）
│   ├── types/                 # bridge / room / storyContext / ending / game / character / script / settings
│   ├── tools/cocTools.ts      # 24 个 COC 工具 schema ★单一来源 + kpValidation（校验规则单源）/ storyLookupTools（4 个档案查证工具定义）
│   └── constants/providers.ts # LLM 协议清单（4 协议一等公民，ADR-0003）
├── e2e/                       # 端到端旅程（h5 / rooms / multiroom / dossier，MOCK_AI）
├── training/                  # KP 自训模型工作区（distill 数据管线 + eval 评测，ADR-0006）
├── test-agent/                # 当前 room:* 协议真实 LLM 黑盒旅程（历史脚本另有标注）
├── tools/mp-test/             # 微信小程序自动化（miniprogram-automator）
└── docs/                      # 领域开发指南、部署、API、决策与证据
```

**关键原则**：
- **shared/ 是契约的单一来源**：工具定义（`cocTools.ts`）、档案查证工具定义（`storyLookupTools.ts`）、校验规则单源（`kpValidation.ts`，kpGraph validate 与训练评测共用）、规则纯函数（`coc/`）、全部跨端类型。服务端图内工具执行从这里取定义与校验。
- **房间状态由服务端管理**。SQLite 默认部署通过房间实例和快照保存状态；共享模式通过租约、持久回执、快照与事件记录恢复。客户端根据服务器的快照和事件更新视图。 [房间领域边界](adr/0001-rooms-domain-seam.md) · [共享部署](adr/0010-scale-out-deployment.md)

客户端导航按 ADR-0004 收敛为四个 tab：`首页`只启动新调查，`故事`负责导入/索引，`游戏`打开 `client/src/pages/game/hub.vue` 汇总未结束的 solo 与多人房间，`设置`承载身份与 AI 配置。`client/src/pages/game/index.vue` 是带 `roomId` 的沉浸式会话页，不能作为无参数的导航目标。

---

## 五、后端核心：KP Agent 工作流（LangGraph 状态机）

文件：`server/src/agent/kpGraph.ts`（1097 行）。这是整个项目的心脏。每个节点职责分明，**只有 2 个节点调 LLM，其余全部是程序化逻辑**——这是性能与确定性的根基。

### 5.1 图拓扑

```
START → analyzeInput → routeByIntent ─条件边→ {generic|combat|sanity|narrative|resource}Plan
      → Generate → validate ─条件边→ END | forceTools → validate（最多 1 次重试）
```

`createKPGraph(invokeLLM, userId?)` 把 5 个 agent 变体（generic/combat/sanity/narrative/resource）实例化为 5 组 Plan/Generate 节点，共享同一个 validate 与 forceTools。`routeByIntentEdge` 条件边按意图路由。

### 5.2 节点详解

**① analyzeInput（意图分析）**——三层短路，尽可能跳过分类 LLM：

1. **工具续接检测**（`analyzeToolContinuation`）：消息尾部是连续 `role:'tool'` 消息 → 直接置意图 `tool_continuation`，跳过分类。这是多轮工具链（skill_check → roll_dice → adjust_hp）能跑通的关键。
2. **结局检测**（`detectEndgameIntent`）：正则匹配玩家文本（`结束冒险/团灭/永久疯狂/成功逃离/真相大白/终止游戏/结局吧/到此为止`…）→ 意图 `endgame`。词表刻意收窄，普通移动（"离开房间"）绝不误伤。
3. **SAN 历史检测**（`extractSanStateFromHistory` + `shouldTriggerInsanity`）：扫描历史全部 `san_check` 工具结果，累计损失 ≥5 或 ≥⌊当前SAN/5⌋ → 意图 `san_encounter`（planTools 会强制 `trigger_insanity`）。

都没命中才调分类 LLM（9 意图，maxTokens 32、不挂工具），失败兜底 `narrative`。此外还有 **关键词规则短路**（`classifyIntentByRules`，`INTENT_RULES_ORDER` 表）——正则命中直接返回意图，连分类 LLM 都不调。这条规则表与 mockAi 的 `INTENT_RULES` 刻意保持一致，保证 MOCK 模式与真实模式行为对齐。

**② routeByIntent（程序化路由）**：combat→combat；san_encounter→sanity；investigate/explore/talk_npc/move/tool_continuation/narrative/endgame→narrative；use_item→resource；其余→generic。

**③ PlanTools（程序化，无 LLM）**——`TOOL_PLANS` 表给出每意图的 `required` 工具清单 + 自然语言计划，再叠加 6 个阶段增强：

- **工具续接**：把上轮已调用工具 + 本轮应继续的工具合入 required，并生成【工具续接】提示（防重复调用/防漏步）；
- **停滞强制**：`computeStallLevelFromHistory` 数历史连续无进展回合（进展工具 = grant_clue/transition_scene，**单个 skill_check 不重置计数**）——≥2 强制 `grant_clue`，≥4 强制 `transition_scene`（这是修复"调查只检定不给线索"的核心，§13）；
- **endgame 强制**：`end_game` 必调；
- **SAN 自动检定**（storyContext.sanity.autoCheck）；
- **外部防停滞标志**（storyContext.forceTransitionScene）；
- **sanity agent 阈值**（storyContext.sanity 或历史推导）→ 强制 `trigger_insanity`；
- **resource agent 结构化映射**（文本含"幸运"→spend_luck、"MP/魔法"→adjust_mp、"SAN/理智"→adjust_san）；
- **线索门控**（Phase 3.5，narrative agent + userId + storyContext.scriptId 时加载剧本判定，§6）；
- **generic 护栏**：generic agent 的 required 剔除 transition_scene/grant_clue/end_game 等高影响工具（规则问答不得擅自推剧情）。

**④ Generate（唯一主 LLM 调用）**：把 hintBlock（行动计划 + 必调工具清单 + 故事上下文 + 各 agent 守则 + 输出规则）注入 system 消息，一次调用返回 `{content, toolCalls}`。战斗/sanity/narrative 各有专属守则（"禁止在文字中编造骰子结果"是反复强调的红线）。

**⑤ validate（程序化，无 LLM）**：

- **缺工具检测**：required 工具必须出现在 toolCalls 中。`TOOL_EQUIVALENTS` 处理单向等价——`melee_attack` 隐式满足 skill_check+roll_dice+adjust_hp（反向不成立）；
- **文本模拟检测**（`hasTextSimulation`）：正则扫描 LLM 回复是否在文字里编造了骰子/数值（`d100: 45`、`HP 降至 4`、`受到 5 点伤害`…）——这是防止 LLM"文字作弊"的最后防线；
- 缺工具或模拟 → `missing_tools` → forceTools；重试 ≥1 次 → `max_retries` 放行（`cleanTextSimulation` 先把模拟文本从回复里洗掉再放行，避免污染对话）。

**⑥ forceTools（第二个 LLM 调用）**：工具专用提示词，要求"只输出工具调用，不输出文字"，把缺失工具补齐后合并 toolCalls。**注意**：对历史 assistant 消息的 tool_calls 做规范化（坏 arguments JSON 降级 `'{}'`），防止坏 JSON 在重试路径把上游 LLM 调用打成 400（AW-R-09）。

### 5.3 性能设计（perf 优化重点）

- **图实例缓存**（`kpAgentService.getSharedGraph`）：`createKPGraph` 每次重建整个 StateGraph，而图本身无状态 → 10s TTL 缓存，key 含 invokeLLM 闭包（配置变更→新闭包→新缓存项，绝不串配置）。**流式路径永不缓存**（闭包捕获 per-request onChunk，复用会流向死连接）。
- **120s 图超时**（`GRAPH_TIMEOUT_MS`）+ **60s 非流式 LLM 请求超时**（`LLM_REQUEST_TIMEOUT_MS`）：非流式调用共享图预算，单次挂死不会吃掉整个图；流式以 chunk 活跃度为存活信号，不设固定时钟。
- **trace 事件**：每次 invoke 恰好 6 个 trace（intent_classified / agent_routed / tool_plan_created / llm_generate_start / llm_generate_end / validation_result），随房间事件下发、由 RoomClient 消费（§9.2），并供 test-agent 断言。

---

## 六、线索门控：剧本结构化与程序化判定

文件：`server/src/agent/scriptContext.ts`。解决的核心问题：**剧本推进不再依赖 LLM 自觉**。

### 6.1 条件格式与兼容策略

原剧本 schema 的 `clues[].obtainCondition` / `scenes[].transitionCondition` 是自由文本，不能安全地由程序解释。本项目支持结构化字段，并只接受一种明确的自由文本语法：

```jsonc
{
  "scenes": [{ "id": "s2", "name": "地下密室", "requiredClues": ["c1"] }],
  "clues":  [{ "id": "c1", "description": "铜钥匙", "requiredClues": ["c0"] }]
}
```

自由文本字段也可写为 `requires_clues: c0, c1`（前缀不区分大小写；线索 ID 不含空格或逗号；列表按 AND 语义判定）。条件规则：

- 非空 `requiredClues` **优先**于对应的旧文本字段，保持现有结构化剧本语义；
- 没有非空结构化条件、且文本为空 → 无门控；规范 `requires_clues:` → 按已获得线索确定性判定；
- 其他非空文本、格式错误或引用不存在的线索 ID → **失败关闭**：场景/线索保持锁定，不交由 LLM 猜测，也不授予高影响工具；KP 提示会说明锁定原因并要求向玩家解释；
- 将旧自由文本迁为 `requires_clues: ...` 或结构化 `requiredClues` 后才能自动解锁。不要把自然语言描述当作可执行条件。

除 KP 提示与 required-tools 约束外，`kpTurnService` 在执行叙事工具前还会再次检查脚本条件；模型即使仍输出被锁定的 `grant_clue` / `transition_scene`，服务端也不会修改房间状态。按剧本描述授予线索时，服务端会补齐规范线索 ID，供后续前置条件判定。房间的 `openClues` 由服务端房间线索状态生成，不能由客户端覆盖。

### 6.2 判定函数

| 函数 | 作用 |
|---|---|
| `parseScriptContent` | 剧本 JSON → ScriptContext（宽容解析，坏字段跳过） |
| `loadScriptContext(userId, scriptId)` | 经 storyService.readStory 读取 + 60s TTL 缓存 |
| `findScene(ctx, nameOrId)` | id/名称精确 → 文本包含匹配，**最长名优先**（防"地下"误匹配"地下室"） |
| `sceneUnlocked(scene, obtainedIds, ctx?)` | `{unlocked: true\|false\|null, missing[], reason?}`；传入 `ctx` 时会校验线索 ID 是否存在；生产门控始终传入，无法解析/无效引用会安全锁定 |
| `clueUnlocked(clue, obtainedIds, ctx)` | 判定线索前置条件；无法解析/无效引用会安全锁定 |
| `getAvailableClues(scene, obtainedIds, ctx)` | 场景内未获 + 前置满足的线索清单（reason: open / unlocked-by-clue） |
| `getBlockedClues(scene, obtainedIds, ctx)` | 被前置线索、歧义文本或无效线索 ID 锁定的线索及原因 |
| `getSceneNpcs` | 场景 NPC 列表（prompt 渲染用） |

### 6.3 注入点（kpGraph planTools Phase 3.5）

仅 narrative agent 且带 storyContext（房间路径提供 `{scriptId, openClues, sceneId}`；图也兼容 `sceneName`）时执行：

1. **移动目标门控**：玩家文本点名一个非当前场景的已知场景 → 锁闭则说明缺失/无效条件 + **从 required 里移除 transition_scene**；解锁则提示可切换。工具执行层会再次校验目标条件，拒绝模型越权切场景；
2. **探索门控**：当前场景中可获线索注入清单；锁定线索会说明缺少的前置、歧义条件或配置错误；全部线索锁定时从 required 里移除 `grant_clue`。服务端执行器同样拒绝锁定线索，并将获准线索规范化为剧本 ID。

与停滞强制（≥2 强制 `grant_clue`）配合，优先推动线索产出；但若当前场景存在被门控线索且没有可授予线索，会移除强制调用并解释阻塞原因，因此探索回合不保证一定产出线索。

**数据来源**：服务端自持（ADR-0002 决策 2/4，客户端不上传任何状态）——房间路径由 `RoomService` 组装 `{scriptId, sceneId, openClues, workflow, terminalEndings}`；`openClues` 是服务端房间状态中的已获得线索 ID，当前场景也取自房间状态。脚本门控据此加载剧本并解析线索/场景条件；知识块由 TurnKnowledge 装配（§9.2）。

---

## 七、知识供给：档案 + 检索补充双轨（ADR-0007）

目录 `server/src/rag/`。知识供给分两轨（ADR-0007）：**档案（dossier）= 事实权威框架**——场景/线索/NPC/切换边/事件/真相/结局的结构化预生成摘要，运行时按当前场景整块注入；**检索补充（supplement）= 纹理层**——只供环境描写、原文措辞、具体数字，不承担事实权威。原 GraphRAG（LLM 抽图 + union-find 社区 + 2 跳扩展）在档案落地后已无消费方，随 ADR-0007 决策 3 **整体删除**。

### 7.1 文档解析（storyParsers.ts）

txt/md 直读；docx 用 mammoth；epub 用 epub2；html 用 jsdom；**pdf 用 pdf-parse 提取文本层，扫描页（无文本层）走 tesseract.js OCR**（chi_sim+eng 语言包在 `server/assets/tesseract`）。

### 7.2 向量索引（chunker.ts + vectorStore.ts，服务端切块）

- **分块**：服务端递归语义切块（标题→段落→句末，~800 字符/重叠 100）——`POST /api/rag/index` 只报 scriptId，服务端自读自切（ADR-0007 决策 4，客户端切块器已删除）；
- **块只存字符偏移**：场景归属在查询期用 `coverageGaps` 的场景锚点现算（`sceneAttribution.ts`）——索引与档案生成的先后解耦，档案重生成后归属自动跟随；
- **rag 开局门闩**：除了已索引，还须已有未降质档案与 `.gaps.json` 原文锚点；truth 层至少有一条，每条 dossier `truths[].revealScene` 必须能匹配到有有效偏移的 `matched` scene anchor，否则 solo / 多人都拒绝开局（服务端 409）。当前 schema 没有显式 no-spoiler 标记，空 truth 层不能作为“无剧透”放行。
- **分词**：中文按字符 1-3 gram + 英文按单词（`[a-z]{2,}`），停用字符表过滤标点；
- **权重**：TF-IDF（`idf = ln((N+1)/(df+1)) + 1`）；
- **混合检索**：始终计算 TF-IDF 余弦；同时有 query 与块 embedding 时按 `0.7 × dense + 0.3 × TF-IDF` 融合，缺 embedding 或单块嵌入失败时回退该块的 TF-IDF 分数；
- **持久化**：`RAG_DATA_DIR/<userId>/rag_index/<uuid>.json`，每用户隔离；外部 `scriptId` 保存在 JSON 元数据中，查询按元数据反查，不进入文件名。

### 7.3 档案域（`rag/dossier/`，按重量切两条 seam）

- **生成期**（`dossierGenerate.ts`，重生成器）：LLM 从剧本原文抽取结构化档案落盘；**质量门**（#55）：低覆盖（sceneText 覆盖率 < 30%，仅对 >5000 字符剧本，阈值 `DOSSIER_MIN_COVERAGE_PCT` 单源 schema.ts）或分节解析失败 → quality 快照随档案落盘，开局门闩（startRoom / createSoloRoom）据此 409 提示重新生成——**残档不再静默放行**；
- **查询期**（`dossierCore.ts`，轻查询核）：当前场景整块渲染注入 + 纯函数 lookups，是查询期消费方动态 import 的目标；`storyDossierService.ts` 为纯 re-export 兼容门面；
- **原文查证**（`originalLookup.ts` + `dossierLookupTools.ts`）：档案说不清时按当前场景锚点窗口取剧本原文片段（≤12k 字符）交一次全新上下文的子阅读器作答（`verify_original`），降级为「未取得」、永不阻断回合；scene_list / scene_dossier / lexical_search / verify_original 4 个查证工具是否挂载由 TurnKnowledge 的 workflow 门决定（§9.2）。

### 7.4 Embedding 双通道（embedding.ts）

内置 `@huggingface/transformers` 本地模型（text2vec-base-chinese-sentence，模型缓存 `MODELS_DIR`）优先，失败回退 OpenAI 兼容 `/v1/embeddings`；嵌入固定走 OpenAI 兼容端点，与主协议解耦（anthropic/google 无等价嵌入 API）。

### 7.5 运行时检索与注入（supplementService.ts / supplementAssembly.ts）

每回合固定检索（不做门控——P26/P27 已证 KP 不会主动索取；query = 场景名 + 玩家合并发言，规则清洗；仅当最高分低于阈值时做一次 LLM 改写并重检一次，有界成本）：

```
递归切块索引 → query 检索 top10
  → 本地 cross-encoder rerank（bge-reranker-base ONNX，logits.sigmoid() 手工打分；
    模型索引时预取，检索时缺失则降级纯余弦）
  → top3 注入（≤3 块 / ≤1.6k 字符）
```

注入以独立小节 `## 原文片段（检索补充·仅作描写素材）` 追加在档案块之后；跨场景块至多 1 条并标注「未来场景片段·不得向玩家揭示」；与 `truths[].revealScene` 锚点相交的块**直接丢弃**（剧透硬闸）。装配入口 = TurnKnowledge（§9.2）：dossier workflow = 场景档案块 + 补充层（`supplement` 模式，档案重叠剔除 + 场景内优先）；无档案的 rag 房 = 标准检索情报块（`plain` 模式，相关性排序 + 条数/预算截断）。总开关 `rag.supplement`（默认开）。

两种模式都要求可用 dossier/gaps 和至少一条可评估的 truth revealScene；元数据缺失、空 truth 层或任何已声明 revealScene 无法映射到原文锚点时，服务端不执行检索并返回空小节，不能降级成无闸门 RAG。`plain` 模式在元数据有效时仍正常检索。保护范围按已声明 revealScene 的锚点窗口计算；当前 ending schema 没有直接的原文揭晓位置，位于这些窗口外的结局段或其他语义剧透不保证拦截。

---

## 八、AI 协议适配层与 MOCK_AI

文件：`server/src/services/aiService.ts`（facade）+ `server/src/services/llm/`（适配器）+ `shared/constants/providers.ts`（协议常量）+ `mockAi.ts`。

### 8.1 LLM 协议一等公民（ADR-0003）

`settings.ai.protocol` 是唯一协议真源（取代旧 provider→protocol 两级模型），四种协议：

| 协议 | 实现 | 要点 |
|---|---|---|
| openai_chat | openai SDK `chat.completions`（`llm/openaiChat.ts`） | 流式增量聚合 tool_calls（按 index 拼接 arguments 片段） |
| openai_responses | openai SDK `responses.create`（`llm/openaiResponses.ts`） | system→`instructions`；工具扁平 `{type,name,description,parameters}`；`max_output_tokens`；流式 `output_text.delta` 累积 + `output_item.done` 拿完整 arguments（不拼 delta） |
| anthropic_messages | fetch + SSE（`llm/anthropicMessages.ts`） | 消息转换（system 抽取、tool_use/tool_result 块、相邻同角色合并、首条非 user 补 `（继续）`）；SSE 解析 content_block_start/delta/stop |
| google_compatible | fetch + SSE（`llm/google.ts`） | OpenAI schema → Gemini `functionDeclarations` 递归转换；functionCall/functionResponse 往返；**`_thoughtSignature` 双向透传**（从原 aiHandlers.cjs 恢复的行为） |

`llm/index.ts` 的 `dispatch(config, params)` 按 `config.protocol` 分派；各适配器私有转换（system 抽取、tool_calls ↔ tool_use、工具结果回填），无跨协议统一转换层。`deepseek_compatible` 合并进 openai_chat（deepseek 用户选 openai_chat + 自填 `https://api.deepseek.com/v1`）。模型列表：三协议统一 `GET {baseUrl}/models`，anthropic 失败回退静态列表（`llm` 未涉及，在 `aiService.listModels`）。

**统一安全门**：`resolveAiConfig` 在**任何出站请求之前**调用 `assertSafeOutboundUrl(baseUrl)`（§12）。

**统一超时**：非流式 60s（`withRequestTimeout`）；流式不限时。

### 8.2 MOCK_AI 确定性脚本（mockAi.ts）—— 项目可测性的基石

`MOCK_AI=1` 时所有 AI 入口短接到 mockAi：**这不是图的 stub，LangGraph 状态机照跑**，只是每个 LLM 节点由确定性脚本应答：

- 意图分类调用 → 关键词 → 意图词（词表与 kpGraph 的 `INTENT_RULES_ORDER` 一致）；
- 新回合生成 → 关键词 → 工具链起点："战斗"→skill_check(格斗)、"侦查"→skill_check(侦查)→grant_clue(铜钥匙)、"撬锁"→skill_check(机械维修)；
- **工具续接调用** → 按上轮工具结果推下一步（combat skill 检定成功→roll_dice→adjust_hp），让服务端 8 轮图内工具循环被端到端真实走一遍；
- force-tools → 每个请求的工具名一个 toolCall；
- 流式 → 叙事拆两段 chunk，顺带验证 WS 流式路径；
- listModels → 固定 `mock-model`。

契约保证：**MOCK 模式图拓扑与真实模式完全一致**（有单测证明），因此 H5 E2E / CI 可以零配置全链路跑通。

---

## 九、前端核心：RoomClient 与服务端回合链路（ADR-0002 现行架构）

> 本节描述现行形态（ADR-0002 之后）；决策原文与删除面清单见 `docs/adr/0002-solo-room.md`。

### 9.1 RoomClient（`client/src/stores/roomStore.ts`）——客户端唯一的房间视图模型

本 store **不产生任何房间状态**，状态真源是服务端 RoomService（每房间单实例，seq 全序广播）。RoomClient 只做三件事：

```
① 订阅 room:event 增量，按 seq 顺序应用到本地视图模型（消息/角色组/线索/场景/结局）；
② 首次加入或断线重连缺口过大时，接收 room:state 全量快照，整体替换本地状态；
③ 把页面动作发往服务端——治理动作（建房/邀请码加入/绑卡/开局/就绪…）走 REST
   （RoomService 领域方法，ADR-0001），回合发言走 WS room:action（type:'chat'）。
```

**唯一乐观面 = 自己发出的消息**：本地置 `pending` 标记，服务端 `message_appended` 回灌后移除；其余一切以服务端事件为准。

**生命周期**（joinRoom 幂等）：`idle ──joinRoom──▶ joining ──room:state──▶ joined`；断线重连按 seq 游标 `room:sync` 增量补齐，缺口过大退回全量快照；被移出（kicked）或房间解散（dissolved）有成员资格自检。页面不持有领域状态、不组装提示词、不拉取 RAG（ADR-0002 决策 5）。

### 9.2 服务端回合链路：一条 wire 协议，solo 与 multi 同路径

房间创建后，客户端携带房间 ID 订阅。收到快照或增量同步终点之后，显示已确认的房间状态。聊天发送 `room:action`，支持回执时附上本次操作的行动编号。

```text
RoomClient → PlatformBridge / WSService → WS 房间处理
  → direct RoomService，或 gateway → PostgreSQL 命令队列 → room worker
  → 命令校验与回执 → 守密人回合 → 规则与状态提交
  → room:event / 回执 → RoomClient
```

- 本地的房间执行在游戏进程中完成。共享部署的 worker 需要持有房间租约，接管时取得新的 epoch。共享模式在同一个受保护的提交中写入行动回执、快照与按序事件。
- 守密人执行前读取房主的 AI 配置，装配房间剧本知识与近期对话，由 `kpTurnService.ts` 组织图和服务端工具循环。共享房间按开局固定的版本获取剧本知识。规则执行写入角色卡、场景、线索、消息与结局状态。
- 客户端按 `seq` 应用事件。重连可从已应用的序号恢复。超出重放范围时，服务端提供快照；更早的聊天按页读取。
- 单次模型请求、操作等待与最后提交属于不同阶段。收到 `pending` 表示行动已有持久回执。重连后可重发同一个行动编号和内容查询结果。

从 [WS 处理](../server/src/ws/rooms.ts)、[RoomService](../server/src/services/roomService.ts) 和 [回合编排](../server/src/services/kpTurnService.ts) 跟代码。回执、重放窗口和客户端协议细节见 [API 契约](api-contract.md#聊天行动回执)。

### 9.3 规则引擎（`server/src/rule-engine/`）——COC 工具的服务端执行

原客户端 `toolCalling/` 的 orchestrator + 6 个 handler **整体迁到服务端**，由 kpTurnService 在图内调用（`processToolCalls` + `buildToolContext`）；工具集 = 全部 COC 规则工具（`shared/tools/cocTools.ts` 的 `COC_KP_TOOLS`，24 个）+ 按需挂载的 4 个档案查证工具（scene_list / scene_dossier / lexical_search / verify_original，是否供给由 TurnKnowledge 的 workflow 门决定，见 CONTEXT.md「TurnKnowledge」）：

- **orchestrator**：JSON.parse 参数 → `NAME_TO_HANDLER` 路由 → 异常捕获返回 `error: 原因`（**回喂 LLM 让其自纠**，而不是中断流程）→ 逐条 trace `tool_executed`。

**6 个 handler 的规则实现**（COC 7th 规则书合规的核心）：

| Handler | 工具 | 规则要点 |
|---|---|---|
| checkHandler | skill_check / opposed_check / roll_dice | d100 vs 技能值；regular/hard/extreme（÷1/2/5）；奖惩骰（0-2，十位数取高/低，互消）；大失败 96+/100（技能<50 时）；孤注一掷 isPush；对抗等级链 critical > extreme > hard > regular > failure > fumble，同级比技能值 |
| combatHandler | melee_attack / ranged_attack / adjust_hp / apply_major_wound / first_aid / medicine | 命中→伤害骰+伤害加值DB−护甲；**贯穿武器极难成功伤害取满+额外再骰一份**；重伤（≥半HP，CON 检定昏迷）/濒死/即死；急救稳定 1HP；医学 1D3 |
| sanityHandler | san_check / trigger_insanity / adjust_san / reset_day | 大失败 SAN 损失取最大骰；**疯狂三级判定**：SAN≤0 永久 / 当日累计 ≥⌊SAN/5⌋ 不定性 / 单次损失 ≥5 → INT 检定（成功临时失败压抑）；1D10 发作表（9=恐惧症、10=躁狂症，从 `shared/coc/insanityTables.ts` 表抽取）；克苏鲁神话值下调 SAN 上限（99−mythos）；reset_day 重置当日损失 |
| resourceHandler | adjust_mp / spend_luck | 幸运 1:1 改骰（不可用于幸运/SAN/伤害骰）；MP 增减 |
| narrativeHandler | transition_scene / grant_clue / end_game | 场景切换（防重复入栈）、线索授予（去重、可选 clueId）、结局快照 |
| rulesHandler | 剩余规则扩展 | 见 `rulesHandler.ts` |

**规则纯函数上收 `shared/coc/`**：coc7Rules（检定公式）、diceService、insanityTables、coc7Character 等纯函数层由两端共享，服务端消费（`server/test/coc/`、`server/test/rule-engine/` 承载其用例）。`toolContextFactory` + `characterMutators` 把角色卡更新回调组装成 `ToolHandlerContext` 注入 handler，更新落房间会话角色（sessionCharacter 快照）——**规则纯逻辑与持久化状态解耦**的设计不变。

---

## 十、平台抽象层 Bridge 与 WebSocket

### 10.1 PlatformBridge（`client/src/platform/bridge.ts`）

用 `uni.request / uni.uploadFile / uni.connectSocket` 一套实现三端（H5 / mp-weixin / app），实现 shared `Bridge` 接口（1:1 对应 api-contract 端点）：

- token 存 `aikp_token`（uni storage），每请求带 `Authorization: Bearer`；
- **401 统一处理**：除 login/register（401=凭据错误）外，清 token + `emitUnauthorized` 事件，页面层决定跳转；
- **KP 回合只走房间协议**（ADR-0002）：`sendRoomFrame` / `onRoomFrame` 收发 room:* 帧（join/leave/sync/action ↔ state/event/sync:done/error）——旧 `kpInvokeStream`/`onKpStream`/streamId 多路复用已随 kp:invoke 帧整体删除；
- 上传走 `uni.uploadFile`（multipart 字段 `file`）；
- `BridgeError`：统一错误类型（只带 message，不含栈）。

### 10.2 WSService（`client/src/platform/ws.ts`）

- 单连接复用：全部房间帧走同一条 WS；
- 指数退避重连（1s→30s）+ 30s 心跳；重连成功后通知订阅者（roomStore 重新 room:join 补同步）；
- 帧路由 `room:state` / `room:event` / `room:sync:done` / `room:error`，逐帧转发给 RoomFrameHandler 订阅者（roomStore）。

### 10.3 服务端 WS（`server/src/ws/index.ts`）

- `ws://host/ws?token=<JWT>`，无效关 4001；心跳 ping→pong；
- 客户端帧仅 4 种：`room:join` / `room:leave` / `room:sync` / `room:action`（JSON 编解码 adapter 在 `ws/rooms.ts`，订阅注册与帧规划在 `ws/roomLedger.ts`）；服务端 → 客户端推 `room:state` / `room:event` / `room:sync:done` / `room:error`；
- `rag:progress` 服务端→客户端推送（索引进度，按 userId 注册表）；未知客户端帧类型忽略。

---

## 十一、数据模型与持久化

### 默认 SQLite 部署

SQLite 连接在 `server/src/db/index.ts` 初始化。`server/src/db/migrations.ts` 在服务开始监听前推进 schema 版本。下表列出主要业务表，完整结构以迁移代码为准。

| 表 | 用途 |
|---|---|
| `users` | id / username(unique) / password_hash(bcrypt) / created_at |
| `settings` | user_id 主键 + data(JSON 文档：ai 配置含 protocol + 加密 apiKey + rag 开关) |
| `stories` | 故事元数据（实际文件落盘） |
| `rooms` | 房间（room_id / owner_id / invite_code / story_id / kind='solo'\|'multi' / phase / state JSON 快照 / version）——DB 权威（ADR-0001） |
| `characters` | 角色卡（id / user_id / name / sheet JSON） |
| `room_members` | 成员资格（room_id + user_id 主键 / role='owner' / character_id 绑卡） |
| `kp_wire_samples` | 完整模型消息、工具调用与 RAG 注入文本的采样。保存策略见部署指南。 |
| `story_artifact_locations`、`indexed_story_catalog`、`indexed_story_catalog_state` | 制品定位与可分页的本地索引目录。 |

**存储约定**：DB 存元数据与 JSON 文档；故事实体文件按 `UPLOADS_DIR/<userId>/stories/` 落盘（`pathSafety` 防护；scripts 目录随 #97 退役不再新增）。

### 共享预发布部署

- 网关从 `server/src/app.ts` 启动，处理 HTTP 和 WebSocket，将共享房间命令写入 PostgreSQL 供 worker 领取，并从已提交的事件流恢复客户端视图。
- 房间 worker 也从 `server/src/app.ts` 启动。命令队列在 `server/src/services/roomMailbox.ts`，房间表和迁移定义在 `server/src/db/postgresRoomsSchema.ts`。排查回合恢复时先核对房间租约、行动回执和持久事件，再检查客户端订阅。
- 剧本准备 worker 从 `server/src/workers/storyPreparation.ts` 启动。PostgreSQL 保留账号范围内的目录、任务和修订，私有对象存储保留原文和制品。房间固定已发布的版本。

角色配置及升级顺序见 [部署指南](DEPLOYMENT.md)。已有 SQLite 数据的导入与恢复见 [迁移演练](MIGRATION-REHEARSAL.md)。

---

## 十二、安全设计

| 层 | 实现 | 文件 |
|---|---|---|
| 认证 | JWT（30 天）+ bcrypt（cost 10）；WS `?token=` 校验，无效关 4001 | `middleware/auth.ts` |
| API Key | AES-256-GCM 加密落库（密钥 = `sha256(JWT_SECRET)`），GET 设置不回传 | `utils/crypto.ts` + `settingsService` |
| SSRF | `assertSafeOutboundUrl`：仅 http/https，拒绝 localhost/回环/私网/保留地址/IPv6 回环；**所有出站 AI 请求 + listModels fetch 前必经** | `utils/outboundUrl.ts` |
| 路径安全 | `assertId` 消毒 + realpath 防符号链接逃逸 + 按 userId 隔离目录；上传/读取一律经 `pathSafety.ts` | `utils/pathSafety.ts` + `fsSafe.ts` |
| 输入校验 | 回合消息严格校验（非数组 400、结构校验、坏 arguments JSON 降级 `'{}'`）；temperature/maxTokens 数值校验 | `kpTurnService.runKpTurn` → `kpAgentService.normalizeMessages` + `aiService.validateMessages` |
| 错误不泄栈 | 统一 `{error}` JSON，未知错误 500 通用文案；错误码映射 BadRequest 400 / Unauthorized 401 / NotFound 404 / Conflict 409 / Upstream 502 | `utils/errors.ts` + `app.ts` |
| 工具参数 | 服务端 handler 对参数做数值钳制（clamp 0-99 等），越界不崩 | `server/src/rule-engine/handlers/*` |

---

## 十三、Agent 工作流调优：从问题到修复

这一节是项目的"成长史"——`test-agent/REPORT.md` 记录的 7 个改进点与修复闭环，理解它们就理解了这套确定性护栏为什么长成这样。

### 13.1 实测暴露的问题（真实 LLM，mimo-v2.5）

**调查链（12 用例）**：
- 场景探索/NPC 对话/场景切换/SAN 检定全部正常 ✅；
- **致命弱点：grant_clue 触发率极低**——12 轮只授 1 次线索。mimo-v2.5 在"调查→发线索"衔接上偏保守，倾向只调 skill_check 不给线索；
- 弱结局表达（"破坏仪式"）未触发 end_game——LLM 未识别结局意图。

**战斗链（5 用例）**：工具链完整（san_check→roll_dice→adjust_san→adjust_hp），但长链轮次耗时 50-106s。

**鲁棒性（8 用例）**：发现坏 arguments JSON 会在 forceTools 重试路径把上游 LLM 打成 400（AW-R-09）；非数组 messages 静默返回空 200（AW-R-01）。

### 13.2 修复方案（对应提交 e2c522a）

| # | 改进点 | 修复 |
|---|---|---|
| 1 | grant_clue 触发率低 | **停滞检测重写**（`computeStallLevelFromHistory`）：原来每 invoke 新图实例导致 stallLevel 永远从 0 开始、且 planTools 在 generate 前看不到本轮 toolCalls → 改为从对话历史推导：连续无进展回合（仅 skill_check 不重置）≥2 强制 grant_clue、≥4 强制 transition_scene |
| 2 | SAN 疯狂依赖客户端上报 | 客户端不再发 storyContext.sanity → 服务端从历史 san_check 结果推导（`extractSanStateFromHistory`），≥5 或 ≥1/5 强制 trigger_insanity（`shouldTriggerInsanity` 阈值与客户端 sanityHandler 对齐） |
| 3 | 结局弱表达 | 新增 `ENDGAME_PATTERNS` 强意图正则短路（刻意收窄词表防误伤"离开房间"）+ planTools 强制 end_game |
| 4 | 工具续接遗漏 | `analyzeToolContinuation` 前向推导 follow-up 工具（combat skill 成功→roll_dice；roll_dice 结果→adjust_hp）+ 【工具续接】提示注入，防漏步/防重复 |
| 5 | 长对话劣化 | 工具结果回传 600 字符截断 + `【结果摘要】` 头（120 字符）；摘要间隔自适应（20/40 回合后缩短）；单轮失败 break 不烧重试 |
| 6 | 性能 | 意图分类规则短路（`INTENT_RULES_ORDER`）跳过分类 LLM；图实例 10s TTL 缓存；流式路径永不缓存 |
| 7 | 鲁棒性 | normalizeMessages 全结构校验（非数组/坏结构 400）+ arguments JSON 降级 `'{}'`；forceTools 历史 tool_calls 规范化 |

**回归结果**：全部 7 项闭环；新增门控回归 7/7 通过（含"缺前置线索时禁止切场景"、"探索轮注入可授线索清单"等）。

---

## 十四、测试体系

从仓库根目录选择与改动相关的入口。Node.js 版本要求见 [快速开始](../README.md#快速开始)。

| 检查 | 入口 | 需要的环境 |
| --- | --- | --- |
| 服务端、客户端、训练与评估 | `npm run test:all` | 本地 SQLite 单元测试及各 workspace 的运行依赖。按需单跑 `test:server`、`test:client`、`test:training` 或 `test:training:eval`。 |
| 合成负载工具 | `node --test "e2e/staging/*.test.mjs"` | 对计数、回执和故障注入做回归测试。运行这组测试无需启动 staging。 |
| 房间协议 | `MOCK_AI=1 node test-agent/run-all.mjs` | 确定性守密人。真实提供商模式及凭据配置见 [协议旅程说明](../test-agent/README.md)。 |
| H5 浏览器 | `npm run test:e2e:h5` | 已安装的 Chrome 或 Edge。按 [runner](../e2e/h5.journey.mjs) 配置 `E2E_BROWSER`。 |
| 多人及档案旅程 | `node e2e/multiroom.journey.mjs`、`node e2e/rooms.journey.mjs`、`node e2e/dossier.journey.mjs` | WS 双客户端、浏览器双上下文和档案工作流。参数以脚本为准。 |
| PostgreSQL 与私有对象存储 | [部署指南第 6 节](DEPLOYMENT.md#6-启动)中的集成测试 | 配置可销毁的临时数据库及对应私有桶。 |
| 规模测量和故障演练 | [扩容验收方案](scale-out-staging.md) | 专用合成数据，记录拓扑、版本、负载和未测项目。 |

PowerShell 中，先用 `$env:MOCK_AI = '1'` 设置环境变量，再运行协议旅程。Windows 上的路径安全测试需要创建符号链接的权限，CI 的 Linux 运行覆盖这组测试。普通 CI 运行 SQLite 与 PostgreSQL 集成测试、确定性协议旅程、多端构建和 E2E。实际执行范围见 [CI 工作流](../.github/workflows/ci.yml)，发布由版本标签触发。 [发布工作流](../.github/workflows/release.yml)

真实 OCR 和 reranker 验证由独立的 [模型冒烟工作流](../.github/workflows/rag-model-smoke.yml)执行。在 `server/` 目录手动运行时，OCR 使用语言数据，reranker 使用 `MODELS_DIR` 中的预取模型。

```bash
REAL_OCR_SMOKE=1 npx vitest run src/rag/__tests__/realOcr.smoke.spec.ts
MODELS_DIR="$PWD/data/models" RERANK_SMOKE=1 npx vitest run src/rag/__tests__/reranker.spec.ts
```

历史小程序与安卓设备记录见提交 `bb29e30`。

---

## 十五、性能特征与已知瓶颈

共享模式需要分别观察网关、命令队列、房间执行、存储和模型。历史本地混合负载观察到命令排队、尾延迟和集中重连压力。分布式容量及真实 BYOK 的验收由 [#126](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126) 跟踪。 [扩容计划](scale-out-staging.md) · [测量证据](scale-out-staging-results.md)

实测数据（`test-agent/perf-results.json`，mimo-v2.5）：

| 指标 | 数值 | 说明 |
|---|---|---|
| 单轮普通叙事 | ~9-14s | 几乎全部为 LLM 推理时间（AW-P-01/03） |
| 单工具链轮次 | ~12s / 2 轮 | skill_check 链（AW-P-02） |
| 多工具链长轮次 | 60-106s | 链长 × 推理时间线性放大（战斗链最坏） |
| trace 事件 | 每次 invoke 恰好 6 个 | 供调试/断言 |

**瓶颈本质**：LLM 推理主导。工具循环已服务端收口（§9.2）：一轮内的多轮工具链在同进程完成，不再有客户端↔服务端的逐轮网络往返；上表 60-106s 长链轮次实测于 e2c522a（客户端循环时代），现行主要耗时 = 链长 × LLM 推理时间。已做缓解：意图规则短路、图缓存、工具结果截断、摘要自适应、失败快速退出；服务端记忆编排（roomMemory：记忆要点 + 摘要收缩）与近轮对话窗已落地（§9.2）。

---

## 十六、遗留项与技术债

| 类别 | 项 | 现状/建议 |
|---|---|---|
| 🔴 性能 | 长工具链耗时 = 链长 × LLM 推理时间 | 已缓解（§13）；服务端记忆编排（roomMemory）+ 近轮对话窗已落地（§9.2） |
| 🟡 确定性 | 弱结局表达（如"破坏仪式"）仍依赖 LLM 自觉 | 已修强意图词；可考虑「门控场景完结时服务端强制 end_game」 |
| 🟢 已消亡 | storyContext 由客户端上传的兼容性问题 | 客户端状态上传入口已随 ADR-0002 整体删除，上下文注入服务端收口（§9.2） |
| ✅ 已退役 | `scripts` 路由/桥接/scriptService/建表语句已于 2026-09-13 随 #97 全链退役（ADR-0008）；剧本库语义由 stories 面承载 | 无 |
| 🟢 遗留 | 自然语言 obtainCondition/transitionCondition 不作为可执行条件；仅支持 `requires_clues` DSL | 迁移旧条件到 DSL 或结构化 `requiredClues`；未迁移文本失败关闭 |
| ✅ 已修复 | DB schema 版本化迁移（#109） | `server/src/db/migrations.ts`；失败事务回滚并在监听前中止启动，数据库备份用于回滚 |
| 🟢 测试 | test-agent 真实 LLM 旅程受 provider 延迟影响 | 长步骤上限为 240s；CI 运行同一 room-protocol 旅程但使用 `MOCK_AI=1`，不覆盖真实 provider 延迟 |

---

## 十七、新手指南：从哪里开始读代码

- **看房间同步。** 从 [RoomClient](../client/src/stores/roomStore.ts) 经过 [WS 路由](../server/src/ws/index.ts) 和 [RoomLedger](../server/src/ws/roomLedger.ts)，再读 [独立网关](../server/src/ws/gatewayRooms.ts) 如何发送快照、重放事件和恢复序号缺口。
- **看守密人如何做出判定。** 从 [工具 schema](../shared/tools/cocTools.ts)、[剧本门控](../server/src/agent/scriptContext.ts) 和 [回合知识装配](../server/src/services/turnKnowledge.ts) 入手，再读 [守密人状态机](../server/src/agent/kpGraph.ts)、[回合编排](../server/src/services/kpTurnService.ts) 和 [服务端规则执行](../server/src/rule-engine/orchestrator.ts)。
- **排查超时或恢复。** 先按房间、用户和行动编号核对 [回执契约](api-contract.md#聊天行动回执)，再区分客户端重连、[命令队列](../server/src/services/roomMailbox.ts)超时、[租约与持久化](../server/src/services/roomStorage.ts)，以及 Keeper 执行中的失败。 [本地诊断记录](scale-out-staging-results.md#paced-action-reply-observation-2026-11-30)
- **验证变更。** 优先选一个最接近入口的协议或集成测试，再按 [测试体系](#十四测试体系) 扩大验证。
