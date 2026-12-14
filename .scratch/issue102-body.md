## Parent

#99（docs 重组 spec）执行票 2/3。**硬约束：只改 docs，不动任何代码/配置/CI。**

## What to build

按 spec 分配表落实「每类知识单一 canonical」：

1. **api-contract.md 瘦身**：定位改为「以代码为准的导览」（头部声明），只保留「面」级清单（模块分组+端点存在性+指向代码的导览）；**§10 安全约束原文逐字节保留**（fileNames/pathSafety/outboundUrl 的代码注释引用它为 D-09 红线文档）；既有退役节（§6/§7/§8 注记）保留；不重排节编号。
2. **ONBOARDING-GUIDE 去重**：删对 ADR-0002 的第三次复述（压成一行指针指向 ADR 原文）；确认对其余 ADR 无同类三度复述。
3. **docs/experiments/README.md 新建**：一页索引——目录定位一句话（append-only 实验证据链）、13 份实验记录清单（各一行：票号/主题/结论去向）、**judge 口径与 P10 无区分度教训摘要**（全仓仅 experiments 承载，索引里必须可发现）；明确新实验报告经 ab-report 默认落在本目录的惯例。

## Acceptance criteria

- [ ] 单一真源对账：重复标志性句子 grep 不再命中两份现行文档（回合链路/模块地图等 7 类重复聚类的现行侧只留 ONBOARDING 或 spec 分配表指定落点）
- [ ] api-contract §10 原文逐字节未动（git diff 验证），瘦身后面级清单与 app.ts 实挂路由组对上
- [ ] experiments/README 索引覆盖全部 13 份记录，judge 口径与 P10 教训可被检索到
- [ ] ONBOARDING 对 ADR 的复述最多一次（指针化后 grep 验证）
- [ ] 推送后 CI 绿；存疑留档不硬改
