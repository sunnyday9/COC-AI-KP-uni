已修复并合并 main（`62cc92b`，分支 feature/dossier-gen-robustness，CI 双绿：feature run 34679857043 / main run 34680168080）。两条腿都落在这一提交。

## 验收对照

**① 分节解析失败 → 该节重试 ≥1 次；重试后仍失败才降级为部分档案** ✓
- 侦查发现重试循环其实已存在（P9 cd129f1）但有两个致命缺口，正是生成 A「3/5 节 4 次重发全灭」的根因：
  1. `chatForRag` **抛错**（上游 400/503/超时）直接逃出内层循环，零重试——现纳入重试预算（每节最多 4 次尝试，parse 失败与抛错同口径）；
  2. temp=0 下原样重发近似复现同一截断，自愈不了确定性失败——第 3/4 次尝试把 maxTokens 16k→**32k**（沿用 8k→16k 先例；端点拒绝更大值则计入失败，不劣于现状）。
- 单测：`storyDossierService.spec.ts` 钉住抛错重试/解析失败重试/尝试次数/maxTokens 逐次抬升/耗尽降级（failedBatches 落盘）/健康生成五类路径。

**② 低覆盖产物 → 门闩可见提示，不再静默放行** ✓
- `assessDossier` 新增 `degraded` 判定：coveragePct < `DOSSIER_MIN_COVERAGE_PCT`（**30**，常量+单测钉住）且剧本 >5000 字符（小剧本不判，避免"重生成也过不了"死循环；与既有 15% 欠抽告警线留缓冲）；
- 生成完成后 quality 快照 `{coveragePct, degraded, failedBatches, at}` 随档案落盘；`GenerateResult.degraded`、档案清单 `GET /api/dossier` 透传（故事列表可据此预告）；
- 开局门闩：`startRoom`（dossier 分支门闩 2b）与 `createSoloRoom`（solo 出生即 playing 不经 startRoom——**A/B harness 走的正是 POST /api/rooms/solo**，残档证据就是在那条链上被静默消费的）都调 `dossierGateNotice`，命中则 409 conflict「档案质量不足（sceneText 覆盖率仅 X%；N 个分节解析失败）……建议在「我的故事」中重新生成档案后再开局」——与「该剧本尚未生成档案……」两条 409 **严格分开**；
- 旧档案（快照引入前生成）：清单扫描时读同目录**兄弟** `.gaps.json` 估算覆盖（仅当前 GAPS_VERSION，v1 gapPct 偏高宁放行；≤5000 字符不判）；
- 单测：`dossierStartGate.spec.ts`（startRoom/solo ×残档/健康/旧档/未生成/rag 不查）+ `schema.spec.ts`（阈值钉 30/边界 30.0 不降质/小剧本不判/快照往返防御解析）。

**③ 既有 server 全量保持绿、tsc 净** ✓
- server 765 绿（+18 用例，1 skip）/ client 112 绿 / training 48 绿；server/client tsc 净（training eval/lib 为存量披露）；e2e `dossier.journey.mjs` 7/7（MOCK_AI 小剧本走 ≤5000 豁免，门闩不误伤）；`createSoloRoom` 改 async 的连带（route .then 链 + 5 个 spec 补 await）全收口。

**④ 真实验证（同一篇 无知的幸福_20231101.pdf）** ✓
重新生成一次（mimo-v2.5，19 分钟）：**20 场景 / 64 线索 / coveragePct 54.7% / degraded=false 显式落盘**（对照：生成 A 残档 2 场景 / 3%）；warnings 仅剩孤儿引用类质量注记，无分节失败；清单带 `coveragePct/degraded` 字段；随后 `POST /api/rooms/solo`（workflow=dossier）**200 放行**（门闩对健康档案不误伤）。

## 备注
- 门禁插曲：startRoom 可达链上引入 keyed fs 读（loadDossier/loadGaps 以请求 id 为键）触发 Mimosa path-traversal 高危拦截（白名单+resolve 双保险在跨动态 import 链上不被静态分析采信）。终案：门闩判定改为**档案清单（readdir 磁盘扫描）+ 纯函数**，REST 可达链上不再出现请求-id 为键的 fs 读，污点链断根。
- 客户端目前未暴露 dossier workflow 选项（仅 harness/API 走该路径），故事列表 UI 展示降质标记留待客户端接线时消费（API 字段已就绪）。
- 报告 §10.6 已补后记；CONTEXT.md 档案词条已更新质量门语义。
