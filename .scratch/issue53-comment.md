## 验收（commit `01a7e40`，实验分支 feature/kp-dossier-workflow）

按票面五条逐条核过，全部达成：

| 验收标准 | 结果 | 证据 |
|---|---|---|
| 房间 scene 为空 → 仍取第一个场景（保留既有行为） | ✅ | `dossierSceneMismatch.spec.ts`「房间还没场景（新局）」——块**与**场景名都回落首场景 |
| 房间 scene 有值但档案无此场景 → 不注入任何**其他**场景的块 + 含「未覆盖」提示 + 覆盖率不冒充 | ✅ | 同文件「房间场景有值但档案没有」：断言块头行、块正文、`computeSceneCoverage`/`loadGaps` **零调用**、`renderSceneUncovered` 调用参数 |
| 大小写 / 包含变体正确匹配 | ✅ | 「chapel」→「Chapel」（大小写）、「贾司的别墅二楼」→「贾司的别墅」（包含） |
| 该回合 wire 采样注入列可见「未覆盖」状态（非静默空块） | ✅ | 断言 `wire_messages[0]` 含「档案未覆盖当前场景「废弃的地窖」」 |
| 既有 server 全量测试保持绿；tsc 净 | ✅ | server 743 passed / 1 skipped、client 112 passed、双端 tsc 净 |

### 修法

1. **归一化匹配**：裸 `s.name === this.scene` → `findScene(dossier, this.scene)`（大小写 + 包含，与检索补充层 / `verify_original` 共用同一套口径）；
2. **两种回落分开**：
   - `this.scene` 为空 → 保留回落首场景，且 **id 与 name 取自同一个已解析场景**（审查发现：只回落到 id 会让补充层的 query 锚与预取的定位窗口一起丢——补了回归用例）；
   - 有值但匹配不上 → **不注入任何场景块**，注入新的 `renderSceneUncovered` 提示，并**完全不取覆盖率**（`loadGaps` 都不读），不给别的场景的数据冒充；
3. **下游不再指错**：未匹配时回传的 `sceneName` 是房间自己的场景名（不是首场景名），检索补充层与 `prefetchVerification` 拿到的即该名，不再按首场景锚点定位；
4. **可见诊断**：`KP_LLM_DEBUG=1` 打 `[dossier-scene]` 行（房间 / 剧本 / 房间场景名 / 档案场景数）；另外给 `fetchDossierContext` 的 catch 补了日志——它原先静默返回空块，连「mock 缺导出」这类编程错误都无从发现（本次调试中真的踩到，导致两个既有 spec 的档案块凭空消失）。

### 提示文案（`renderSceneUncovered`）

> 【场景归属提示】档案未覆盖当前场景「X」。档案中的场景：…。不要按别的场景推测当前状况——若确认当前实际位于档案中的某场景，用 transition_scene 以档案里的写法更正场景名；也可用 scene_list 查看场景清单。需要原文级细节时可用 verify_original 在剧本原文中查证。

首行的 `【场景归属提示】` 标记是必需的：该文本落在 `## 当前场景档案` 标题下，而提示词又说那里是「当前所在场景的权威描述」——没有醒目标记时「未覆盖」会被读成「这就是当前场景的档案」。

### 顺带清理

删掉了 `fetchDossierContext` 的 `currentSceneId` 返回字段：它在三个分支里都只等于场景名（未匹配时还是个档案里不存在的名字），唯一消费点的 `?? currentSceneId` 因 `sceneName` 恒为字符串而永不生效。

### 明确**未**修（记录在案）

**反向包含**不命中：房间场景名比档案场景名**短**时（房间「别墅」 vs 档案「贾司的别墅」）仍判「未覆盖」。`findScene` 只做 `target ⊇ name`，扩到反向会同时影响 T4/T5 补充层与 `verify_original` 的定位口径（三个消费方共用），影响面超出本票，留作后续单独评估。当前行为是**安全侧降级**（不注入别的场景块 + 显式提示），已用「短名」用例把现状固化，将来改口径那条例会红。
