## Parent

#99（docs 重组 spec）执行票 3/3。**硬约束：只改 docs，不动任何代码/配置/CI；文件移动用 git mv 保历史。**

## What to build

建立史实归档层并一次搬到位：

1. 新建 `docs/history/`，移入 5 份死文件：MIGRATION-PLAN.md、DEPENDENCY-AUDIT-2026-09-04.md、ARCHITECTURE-MULTIPLAYER.md、design/（token map + 全部 preview 图）、PROJECT-ANALYSIS.md（移入时正文头部加「已被 ONBOARDING-GUIDE 取代（#99）」指针）。
2. **全量链接更新**：CONTEXT.md「不重议的决策」的 ARCHITECTURE-MULTIPLAYER §四引用、ADR-0001/0002/0005 的 ARCH 引用、ADR-0004 的 design/ 引用、README/其余文档指向被移文件的全部引用——一律更新为 history/ 新路径（ADR 用追记文风，不改写史实正文）。
3. **README 文档索引重建**：覆盖现行区全部文档（CONTEXT/AGENTS/ONBOARDING/DEVELOPMENT-LOG/DEPLOYMENT/api-contract）+ 指引层（adr/、agents/、experiments/、research/、history/）；roadmap 节保留原位。
4. **ADR-0009**：登记 docs 结构决策——单一真源原则、history/ 死文件归档层、experiments//research/ 活档案原地 + 索引、README 索引原则（三要素检验：难逆转/无上下文会困惑/真实取舍，均满足）。

## Acceptance criteria

- [ ] 链接健康零断链：docs 内互链、根文档（README/AGENTS/CONTEXT）指出链接、代码注释引用的 docs 路径（api-contract/experiments 引用）grep 全部存在
- [ ] history/ 恰含 5 项（4 文件 + design/ 目录），现行区 docs/ 根仅剩 ONBOARDING/DEVELOPMENT-LOG/DEPLOYMENT/api-contract + 子目录 adr/agents/experiments/research/history
- [ ] ADR-0009 落地且符合仓库 ADR 格式（参照 0008）
- [ ] README 索引覆盖现行区全部文档，无漏项（对照 #99 分配表）
- [ ] CONTEXT.md 除 ARCH 引用路径外零改动；被移文件正文零改写（仅 PROJECT 加取代指针）
- [ ] 推送后 CI 绿；存疑留档不硬改
