## 验收（commit `32e74d8`，实验分支 feature/kp-dossier-workflow）

| 验收标准 | 结果 | 证据 |
|---|---|---|
| 单测：`end_game` → DB 列 phase 为 `'ended'`；继续游戏列表剔除该局 | ✅ | `roomEndedPhase.spec.ts`「setEnding 后：列 phase=ended、继续游戏列表剔除、getRoomDetail 报 ended」 |
| 单测：restore 后内存 phase 为 `'ended'`，玩家消息不再触发 KP 回合 | ✅ | 同文件「restore 往返…不触发回合」，带**正对照**（playing 房同样路径确实触发一次，证明桩接线有效，不是假绿） |
| `GET /api/rooms/:id` 对已结束房间报 `ended` | ✅ | 同上第①条用例的 `getRoomDetail` 断言 |
| 既有 server 全量测试保持绿；tsc 净 | ✅ | server 747 passed / 1 skipped、client 112 passed、双端 tsc 净 |

### 修法

1. `roomStorage.updateRoomPhase(roomId, phase)`——参数化 UPDATE（照 `updateRoomStart` 形态，不 bump version）；
2. `RoomService.persistPhase`（同步 try/catch，写失败只记日志）——**不用 async**：`endGame` 回调链是同步签名（`characterMutators.ts` → `narrativeHandler.ts`），改 async 无人 await 反而变 unhandled rejection；阶段广播已发生，游玩流程不该因一次写失败中断；
3. `setEnding` / `setPhase` 各调一次；
4. **`flushTurn` 与它的 finally 补触发都拦住结束态**——本回合内 KP 调了 `end_game` 时，缓冲里的消息**不再**补触发新回合（否则"已完结的局还能继续跑回合"这条症状只堵了一半）；
5. **`startRoom` 加门闩 0**：已结束的房间不得被 start 写回 `playing`（否则 REST 面就是另一条复活路径）；
6. **restore 自愈旧数据**：列=`playing` 但快照 `ending != null` → 判 `ended` 并回写列。`ending` 只有 `setEnding` 写、没有取消路径，可安全反推；修复前留下的坏行正是这个形态。

### 顺带：A/B 度量守卫（本轮踩坑的直接教训）

这条缺陷是本轮补语料时**度量被污染**的根因：某篇档案房在游玩第 10 回合 `end_game`，随后 5 个事实追问全部 240s 超时零产出，judge 把"没作答"判成 1 分并标 fabrication，读起来像一次"档案房退化"。harness 侧已加两道守卫：

- `ab-compare`：记录 `factRound.valid`（空回复数）并显式告警；游玩段内房间 ended → 立即告警 + 跳过后续回合（此前 phase 列不落库，检测读不到 ended）；
- 事实分**按臂**标记 `ragValid`/`dosValid`，summary 逐条打 `⛔invalid` 并**按臂**剔除均分——一臂 invalid 不该连带抹掉另一臂的数据。

> 注意：`rooms.phase` 列本身在 #54 之前是"从不写 ended"，所以**存量库里修复前结束的房间**仍是坏行（列=playing + 快照 ending!=null）——第 6 条自愈会在这些房间下次物化时修正它们。
