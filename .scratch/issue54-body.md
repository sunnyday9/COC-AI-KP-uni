## 问题

`end_game` 工具把房间置为结束（`RoomService.setEnding`：内存 `phase='ended'` + 广播 `room_meta`），
但**从不写 `rooms.phase` 列**——该列的唯一写入者是 `updateRoomStart`（→ `'playing'`）。

位置：`server/src/services/roomService.ts:264`（`setEnding`）、
`server/src/services/roomStorage.ts:111`（仅 `updateRoomStart` 写 phase）。

## 影响（三处，均可复现）

1. **`GET /api/rooms/:id` 对已结束房间报 `phase: 'playing'`**——`getRoomDetail` 读的是
   **DB 列**（`roomStorage.getRoomRow` 的 `r.phase`），不是内存 phase，也不是快照。
   客户端据此拿到一个"还在进行"的房间。
2. **"继续游戏"列表仍列出已结束的单人局**——`listSoloRoomsForUser` 的过滤条件是
   `AND r.phase != 'ended'`（`roomStorage.ts:92`），列里永远是 `'playing'`，所以结束的局
   一直挂在首页入口上；点进去是一个**再也推不动回合的死房间**。
3. **进程重启后已结束的房间被复活为进行中**——`getOrCreateRoom` 的 restore 是
   **列优先**（`syncFromDb`/restore 都用 `r.phase` 覆盖快照里的 phase），于是重启后
   内存 phase 回到 `'playing'`，`submitPlayerChat` 的 `if (this.phase !== 'playing') return`
   守卫失效，**已完结的局还能继续跑 KP 回合**。

## 实测证据（M1 收尾补语料时踩到）

`无知的幸福_20231101` 的档案房在游玩第 10 回合调用了 `end_game`，随后 5 个事实追问
**全部 240s 超时、零回合产出**（`waitTurnBatch timeout`、`wireAdded=0`）。原因正是
内存 phase 已 `'ended'` → `submitPlayerChat` 直接 return（这部分行为**是对的**），
而 A/B harness 靠 `GET /api/rooms/:id` 的 `phase === 'ended'` 判断"该跳过后续回合"，
**读到的却是列里的 `'playing'`**，于是一路空等到超时，judge 把"没作答"判成 1 分并标
fabrication——读起来像"档案房退化"。

（harness 侧已加守卫：事实回合空回复 → 该臂该篇数据标记 invalid 并剔除，见
`ab-compare.mjs` / `ab-runtime-summary.mjs` 的 `factRound`。但**产品侧的根因仍需修**，
否则线上"继续游戏"入口与重启复活两个问题都还在。）

## 建议修法

1. `setEnding` 落库 phase：新增 `roomStorage.updateRoomPhase(roomId, phase)`（照
   `updateRoomStart` 的形态，一条参数化 UPDATE），`setEnding` 调它写 `'ended'`。
   注意失败语义——落库失败不应打断回合（与既有 state_patch/快照同调性）。
2. 顺带核对 `setPhase`（`roomService.ts:272`）是否也需要落库：它目前只广播不落库，
   同样在 restore 时被列覆盖。
3. 单测（TDD）：
   - `end_game` 后 `getRoomRow(roomId).phase === 'ended'`，且 `listSoloRoomsForUser` 不再列出该局；
   - `GET /api/rooms/:id` 报 `phase: 'ended'`；
   - restore 往返后内存 `phase` 仍是 `'ended'`（`submitPlayerChat` 不再触发回合）。

## 验收标准

- [ ] 单测：`end_game` → DB 列 phase 为 `'ended'`；继续游戏列表剔除该局；
- [ ] 单测：restore 后内存 phase 为 `'ended'`，玩家消息不再触发 KP 回合；
- [ ] `GET /api/rooms/:id` 对已结束房间报 `ended`；
- [ ] 既有 server 全量测试保持绿；tsc 净。

## 备注

- 与本票无关地暴露出来的：它是 A/B 度量被污染的根因，属**产品缺陷**（单人闭环的
  "结束"语义没有落到权威列上），不是 harness 问题。
- 与 #53（档案房场景错配）独立：那条是场景归属，这条是房间阶段持久化。
