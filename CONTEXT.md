# CONTEXT.md — 领域词汇表

单上下文仓库（消费规则见 `docs/agents/domain.md`）。术语按「领域概念 → 代码落点」组织；术语被敲定或修正时同步更新本文件。

## 词汇表

### 房间（Room）
承载一场调查的会话单元，包含阶段、成员资格、选定的剧本、回合状态和聊天记录。单人调查同样使用房间。

### 房间存储（RoomStorage）
房间领域保存和恢复持久状态的接口，包含房间、成员、行动回执、事件和聊天记录。默认部署使用 SQLite，共享部署使用 PostgreSQL。房间业务决策归领域执行层所有（ADR-0001、ADR-0010）。

### RoomService（房间领域）
房间领域的唯一 interface：REST 与 ws 只通过它的领域方法（`createRoom` / `joinRoomByInviteCode` / `getRoomDetail` / `startRoom` / `bindRoomCharacter` / `setRoomTurnWindow` / `joinRoom` / `submitPlayerChat`…）触碰房间。每房间一个实例承载运行时状态。

### 活跃实例（active instance）
在执行期间持有房间状态、回合队列和事件序号的实例。共享部署中，持有有效租约的 worker 可在玩家重连前恢复已接受的行动和未完成的开场。

### 房间租约与所有权代次（room lease and epoch）
共享部署中房间 worker 获得的限时写入权。接管房间会取得递增的所有权代次，旧代次的执行结果无法提交。

### 行动回执（action receipt）
记录一笔聊天行动的接收和处理状态。房间内同一成员可以用原行动编号和内容重试，取回同一条消息的回执。

### 对账（reconcile）
DB 权威与活跃实例的一致化：领域方法写库后对活跃实例执行 `syncFromDb`（列优先：`story_id`/`phase` 列覆盖 state 快照）+ 成员广播。实例 materialize 时的 restore 同样列优先。

### 房间订阅簿（RoomLedger）
房间传输层用于登记连接订阅和规划 join、sync、action 回复的模块。共享网关使用房间序号跟踪实时投递与重放。缺口过大时由领域选择快照（D-16）。

### 回合窗口（turnWindowMs）
房主可调的 KP 回合合并窗口（0 = 严格排队）。运行时由活跃实例**唯一持有**；REST 设置经领域方法一次写库 + 同步实例，无每消息重读。

### 单人房间（Solo Room）
单人游戏的唯一形态：单成员房间（`kind='solo'`），不出现在多人房间列表（「游戏」tab 的调查 hub 通过 `/api/rooms/solo` 收编续玩），回合窗口恒为 0，出生即 playing；出生前仍须通过所选 workflow 的 artifact 门闩（rag 已索引，dossier 已生成且未降质）。wire 协议、持久化、事件流与多人房间完全一致——**单人没有独立的回合协议**（ADR-0002）。

### 调查导航（Investigation navigation）
客户端 `AppLayout` 的四个 tab 是：首页（新调查启动台）、故事（导入/索引）、游戏（调查 hub）、设置。首页故事卡只负责启动新的建卡流程；游戏 hub 分为「进行中的调查」与「已完结的调查」两区：上区合并未结束的 solo 调查与多人房间，下区合并已完结的 solo、多人（房主/成员）与观战存档（经 `/api/rooms/solo?includeEnded=1` 与 `/api/rooms` 获取，带 `ending` 摘要），房主可删除存档、非房主与观战者可移除自身条目。点击已完结存档或结局页入口可进入统一结局页，并分别按单格式导出完整 Markdown 战报或原始 JSON 数据（分页拉取完整历史记录）；`pages/game/index.vue` 只承载已带 `roomId` 的沉浸式会话或只读回看。多人 lobby 仍从 hub 进入 `pages/game/rooms/room.vue`，playing 房间进入统一游戏页（ADR-0004）。

### 等待室（Waiting Room / Lobby）
多人房间 `phase='lobby'` 的形态：成员经邀请码加入、创建并绑定角色卡、就绪；房主选择剧本并开局。等待室可闲聊（消息广播）但**不触发 KP 回合**。代码落点：房间页（`pages/game/rooms/room.vue`）在 lobby 阶段呈现等待室；开局后跳游戏页游玩。

### 房间剧本（room story）
多人局共用的剧本：由选中该故事的账号持有，`story_id` 存 `rooms` 表；房主转让后，房间继续用原故事所有者读取剧本与 RAG 索引，当前房主账号提供 AI 配置（成员无需拥有该故事）。房主只可从**已索引**故事中选择；rag workflow 还要求有可用的档案与 gaps 剧透定位材料（至少一条真相揭晓锚点，且均可评估；见开局门闩），避免无原文或无剧透闸的局开起来。

### 剧本准备（story preparation）
从用户上传的剧本生成可供开局与回合使用的索引、档案和原文锚点。它有独立的处理状态和容量预算。

### 固定剧本版本（pinned story revision）
一场调查选定的剧本归属、原文修订和完整准备修订。共享部署中，目录重新生成、删除或房主移交后，房间仍使用所选版本。

### 开局门闩（start gate）
`lobby → playing` 的迁移约束：多人房主已选剧本 + **每名可参演成员（owner / member）已绑定角色卡**（观战者不计入），任一不满足则开局被拒（服务端 409 带缺项提示）；单人虽无等待室/成员闩，也必须通过同一 workflow artifact 可用性检查。角色卡绑定是多人硬前提；就绪是软信号。判定单源落点 `server/src/services/startGate.ts`（`checkStartGate`：结束态终态/已选剧本/workflow 可用性/成员绑卡全收编；startRoom 与 createSoloRoom 双入口差异用 `gateFor: 'lobby-start' | 'solo-create'` 表达；dossier workflow 要求档案已生成且未降质；rag workflow 要求已索引，并且档案至少含一条 truth revealScene，各真相揭晓点均有匹配的原文锚点）。

### 就绪（ready）
成员在等待室表示「已准备好开局」的软信号（与角色卡绑定相对）：房主可借此判断全员到位，但开局不强制等待全员就绪。

### 观战者（observer）
多人房间的只读旁观角色（`room_members.role='observer'`），可在 `lobby` 或 `playing` 阶段凭邀请码加入，单房上限 `MAX_ROOM_OBSERVERS`（10），`ended` 与单人房拒绝加入。能力矩阵单源在 `shared/constants/roomRoles.ts`：不可发言、不可绑卡、不可切换就绪、不计入开局门闩、不可继承房主，可主动离开或被房主踢出。

### 房主（owner）
房间的治理者（`room_members.role='owner'`）：选剧本、开局、结束调查、踢出成员、转让房主。主动离开或最后一个有效房间订阅普通断线时，房主立即转让给剩余可参演成员（最早加入者优先，跳过观战者），无其他可参演成员则解散。网关退出和服务端重置连接只影响订阅（ADR-0010）。

### 房主转让（owner transfer）
房主权限移交：房主可主动转让给任一成员。主动离开时移除原房主的成员资格；普通断线时原房主保留成员资格。新任房主接手守秘人模型配置，房间继续读取原作者已绑定的剧本版本。

### 踢出（kick）
房主将某成员移出房间（删除其成员资格并广播）；被踢者客户端提示「已被移出房间」并回大厅。

### 房间视图模型（RoomClient）
客户端消费房间事件流的唯一视图层：事件应用 + 动作发送 + 唯一乐观面（自己发出的消息）。落点 `client/src/stores/roomStore.ts`；页面不持有领域状态、不组装提示词、不拉取 RAG（ADR-0002）。

### LLM 协议（LLM protocol）
用户可选的 LLM 接入方式，一等公民配置维度：`openai_chat`（Chat Completions）/ `openai_responses`（Responses API）/ `anthropic_messages`（Messages API）/ `google_compatible`（Gemini，遗留）。`settings.ai.protocol` 是唯一协议真源；不随 provider 推导（ADR-0003）。

### 协议适配器（protocol adapter）
把内部统一格式（OpenAI 风格 `ChatMessage[]` + `tools`）翻译成特定协议请求/响应并归一化返回 `{ content, chunks, toolCalls }` 的模块。转换（system 抽取、assistant tool_calls ↔ tool_use、工具结果回填）是各适配器私有实现，不做跨协议统一层。落点 `server/src/services/llm/*.ts`（ADR-0003）。

### 嵌入端点（embedding endpoint）
RAG 嵌入固定走 OpenAI 兼容端点 `POST {baseUrl}/v1/embeddings`，与主协议解耦——协议切到 anthropic/responses 时嵌入仍打同一 baseUrl 的 OpenAI 格式端点（anthropic/google 无等价嵌入 API）。落点 `server/src/rag/embedding.ts`（Q5-A）。

### 模板（template）
已废除的 provider 概念残留：旧 `provider` 字段（openai/deepseek/gemini/…）作为「默认 endpoint + 默认模型列表」的速填模板，不再参与协议解析，仅设置页点选时填充 `protocol + baseUrl`。自填 endpoint 后模板失去唯一性（Q1-B 删 provider，模板随之移除，仅遗留配置经映射表惰性识别）。

### KP 模型（self-trained KP model）
为「更会当守秘人」在项目回合契约上 SFT 出的自训模型：输出与现有回合管线一致（中文叙事正文 + 工具调用），上下文形态由服务端提示词构造决定。基座 Qwen3-8B；训练框架/算力分工/评测 gate 见 ADR-0006。

### 内置模型（built-in model）
服务端持有端点配置、用户无需自带 key 即可使用的守秘人模型，与 BYOK（用户自带 key）相对。**目标态**：KP 模型过三层评测 gate 后才启动 serving/配额/降级独立票；上线前自用走用户自己配置的端点。

### wire 采样日志（wire sampling log）
KP 回合管线上的唯一新增缝（T1，spec #36 / ADR-0006）：每个真实 KP 回合把完整 wire 消息序列——原始 assistant `tool_calls`（含参数 JSON）、工具结果回填（线上同形态：摘要+截断）、当轮 RAG 注入原文、最终叙事回复——落库到 node:sqlite 的 `kp_wire_samples` 表（读走 `wireSampleService.listWireSamplesForRoom`，后续导出器共用）。默认开启，`KP_WIRE_SAMPLING=0` 关闭（关闭时零额外写入）；MOCK_AI 确定性脚本回合与图中断/无叙事回合不采样；数据不进 `rooms.state`，房间快照协议零改动（ADR-0001/0002）。

### 金样本评测集（golden eval set）
三层评测的第二层资产（T3，spec #36 / ADR-0006）：57 条标准情境 → 期望工具/参数，覆盖 24 个 COC 工具主组合；评测 harness 对任意 openai_chat 端点产出格式遵循率与裁定正确率 + 可分类失败明细（未调工具/调错工具/参数错/文字骰点）。判定规则与请求形态都**单源复用产品代码**：格式判定用 `shared/tools/kpValidation.ts`（kpGraph validate 节点同源），请求构建用 `kpPromptService` 提示词纯函数 + 线上同形态工具结果回填。落点 `training/eval/`（独立工作区，不入 server 运行时依赖树）；基线报告落盘 `training/eval/reports/`，是 #42 gate 的对照基准。

### 校验规则单源（kpValidation）
`shared/tools/kpValidation.ts`：文字模拟骰子正则（TEXT_SIMULATION_PATTERNS/hasTextSimulation/cleanTextSimulation）、工具等价表（TOOL_EQUIVALENTS：melee/ranged_attack 隐含 skill_check+roll_dice+adjust_hp）与 required 覆盖判定。产品侧质量门槛（kpGraph validate 节点）与训练评测侧客观评测器（training/eval）共用这一份，防止两处漂移。

### 蒸馏数据管线（distill pipeline）
T4（spec #36 / 票 #40 / ADR-0006 决策 4）落点 `training/src/distill/`：教师（DeepSeek V4 Flash）对 context 骨架重放理想回复生成 SFT 语料。关键约定——多步工具链的工具结果由离线规则引擎真实执行（真骰子、真结算，教师不得自拟）；变量块瘦身旁数据侧（对话窗 18→8、记忆 30→12、RAG 取前 4 节、序列 cap ~6k）；validate 过滤与 #42 gate 同源 kpValidation；样本出处标注 `meta.source`（seed=真实骨架重放 / synthetic=rollout 合成 / anchor=金样本裁定锚 / human=人工示范）与 caveat（`rag_lexical_approximation_offline`=离线词面检索近似、`rag_context_unavailable_offline`=重建行无故事情报）。

### 档案（dossier）
剧本的结构化预生成摘要：场景（含原文誊抄的 sceneText）/线索/NPC/切换边/事件/真相/结局，生成期由 LLM 从剧本原文抽取落盘，运行时**按当前场景整块注入**取代逐回合检索。事实的**权威来源**——与检索补充层冲突时以档案为准。落点 `server/src/rag/dossier/`；双轨分工见 ADR-0007。生成期质量门（#55）：低覆盖（sceneText 覆盖率 < 30%，仅对 >5000 字符剧本）或分节解析失败 → quality 快照随档案落盘，开局门闩（startRoom / createSoloRoom）据此 409 提示重新生成——**残档不再静默放行**；阈值常量 `DOSSIER_MIN_COVERAGE_PCT` 单源在 schema.ts。模块布局（按重量切两条 seam）：轻查询核 `dossierCore.ts`（持久化/清单/质量门/场景块渲染/纯函数 lookups——查询期消费方动态 import 的目标，通过 `storyArtifacts.ts` 查询 SQLite 产物位置，使用文件与缓存工具及同目录轻模块）、重生成器 `dossierGenerate.ts`（storyService/aiService/annex/prompts 重依赖链，仅生成期路由）、`storyDossierService.ts` 为纯 re-export 兼容门面（静态引它 = 连带生成链）。

### 原文查证（verify_original）
档案说不清时的**事实层深挖**：按当前场景锚点窗口取剧本原文片段（≤12k 字符），交一次全新上下文的子阅读器作答，返回结论 + 逐字引用；真相/结局类问句、或命中 `truths[].revealScene` 锚点的结果，标注「仅限 KP 内部裁定」。降级为「未取得」，永不阻断回合。落点 `server/src/rag/dossier/originalLookup.ts`（KP 回合内作为查证工具的执行分派在 `dossierLookupTools.ts`）；服务端可自动触发（预取）。

### 检索补充层（retrieval supplement）
RAG 在双轨制中的角色：只供**纹理**（环境描写、原文措辞、具体数字），不承担事实权威。每回合固定检索（递归切块 → 本地嵌入 → top10 → 本地 cross-encoder rerank → top3），以独立小节 `## 原文片段（检索补充·仅作描写素材）` 注入；跨场景块至多 1 条并标注，与 `revealScene` 锚点相交者丢弃。缺少档案/gaps、truth 层为空、或任一已声明 revealScene 没有有效原文锚点时，两模式均不检索、不注入；rag 开局门闩在索引外也要求至少一条可用揭晓锚点。当前 dossier schema 没有显式的“无剧透”标记，因此 truth 层为空的剧本暂不能进入 rag workflow。该硬闸按 dossier 声明的 revealScene 场景区域判定，不是对所有语义上可能剧透的原文位置做分类；当前 ending schema 没有直接原文揭晓位置，未落在 truth revealScene 区域内的结局原文不由此保证拦截。落点 `server/src/rag/`（标准管线，无图）；见 ADR-0007。总开关 `rag.supplement`（默认开）。

装配有两种模式（检索同一套，排序闸门不同）：**`supplement`** = 档案房的纹理补充，走"档案重叠剔除 + 场景内优先 + 跨场景限额/前缀"；**`plain`** = rag 房的标准情报块，因没有档案块（按重叠剔除会清空它唯一的知识来源）而只做相关性排序 + 条数/预算截断。两模式都要求 dossier/gaps 有效、至少一条 truth revealScene 锚点可评估，且每条 truth 的揭晓点均能映射到有效原文偏移；缺失、空真相层或不可评估时返回空节。`plain` 开局门闩因此是“索引 + 可用剧透定位材料”，仍保留有完整元数据时的 RAG 检索。当前 schema 无显式 no-spoiler 信号；并且该闸只按已标注揭晓场景窗口过滤，未标注或位于窗口外的语义剧透（包括部分结局段）不保证过滤。

### 回合知识装配（TurnKnowledge）
「KP 本回合看到什么知识」的唯一 interface（deep module）：workflow 分派（rag = 玩家发言当 query 的标准检索情报块 `plain` 模式；dossier = 当前场景档案块——含「场景未覆盖」分支——+ 检索补充层 `supplement` 模式）、P27 预取触发（仅玩家回合；opening 不触发）、PREFETCH_TRACE/SUPPLEMENT_TRACE JSONL 落盘、dossier 查证工具供给决策（scene_list/scene_dossier/lexical_search/verify_original——workflow 门在本模块，执行器本体单源落档案域 `rag/dossier/dossierLookupTools.ts` 工厂，此处薄委托）、wire 采样「注入列」拼装（`[sceneBlock, supplement].filter(nonEmpty).join('\n\n') || ragContext`——**全仓唯一口径**，ab-compare 报告按此格式统计注入量）。无状态：房间运行时状态（roomId/ownerId/storyId/scene/玩家合并发言）由 RoomService 在 flushTurn 与 opening 两个回合入口以参数传入（opening 走 `stage:'opening'`：rag query 退化为开场固定 query、补充层 query 退化为纯场景名）。任何失败静默降级为空串，回合不中断。落点 `server/src/services/turnKnowledge.ts`；对知识层实现保持动态 import（Mimosa 门禁安全边界），测「KP 本轮看到什么」只需桩这一个模块。

### 场景归属（scene attribution）
检索块"属于哪个场景"的判定：块只落盘**字符偏移**，查询期用 `coverageGaps` 的场景锚点现算——索引与档案生成的先后解耦，档案重生成后归属自动跟随。区域 = `[首锚点-300, 末锚点+2500)`（与 coveragePct 同口径）。**场景内**另收窄到"末锚点+300 之内"：信封尾巴的 2500 字符有 2.5–8 个块宽，常已是下一场景的正文，按眼前景象喂出去会把未来场景的描写当成现况（安全侧收窄）。

## 不重议的决策

- ADR-0001：房间 schema 只归 RoomService（经 roomStorage）所有，REST/ws 不接触。
- ADR-0002：单人游戏 = 单成员房间（`kind='solo'`），单人无独立回合协议；kp:turn 一侧全删，上下文注入服务端收口。
- D-09：外部 id 不参与 fs 路径；上传文件由 DB 映射到 uuid 文件名，RAG/档案
  JSON artifact 也使用服务端生成的 uuid 文件名，并按 JSON 元数据解析外部 id。
  所有文件 sink 同时做 lexical boundary + realpath 校验，拒绝符号链接逃逸。
- D7/D-10：SQLite 部署使用单进程注册表、节流快照和 TTL 回收。共享部署通过房间租约和代次约束单写者，见 ADR-0010。
- 服务端权威单轨：客户端无规则、无工具循环（`docs/history/ARCHITECTURE-MULTIPLAYER.md` §四）。
- ADR-0003：LLM 接入协议一等公民（协议模型 / 适配器 / 本地端点不豁免 / Responses 流式策略）。
- ADR-0007：知识供给双轨——档案为权威框架，标准 RAG 只作纹理补充；放弃 GraphRAG；分块搬服务端；本地 cross-encoder rerank（禁用 pipeline text-classification 取分）。
