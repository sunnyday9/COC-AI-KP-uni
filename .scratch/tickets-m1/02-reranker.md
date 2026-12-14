## Parent

#44（Spec：知识供给双轨——档案为权威框架 + 标准 RAG 纹理补充 M1）

## What to build

**本地 cross-encoder 重排器**（服务端模块，打分器可注入）：给定 query 与候选块，返回相关性分数，
供"top10 → 重排 → top3"使用。模型 `onnx-community/bge-reranker-base-ONNX`（q8，约 279MB），
在首次使用时惰性加载并常驻单例。

**关键约束（实测确认的静默失效坑）**：该模型 ONNX 输出是 `[batch, 1]` 单 logit，
transformers.js 的 `pipeline('text-classification')` 内部会做 softmax——单元素 softmax 恒等于 1.0，
**所有候选得分全变 1、排序完全失效且不报错**。必须用 `AutoModelForSequenceClassification`
直接取 logits 并做 **sigmoid**；pair 输入走 tokenizer 层（`text_pair` 需为等长数组）。

**降级**：模型不可用（未下载/加载失败）→ 返回空结果信号，调用方退化为纯余弦排序（下一票消费），
绝不抛出、绝不阻断回合；`MOCK_AI` 模式完全跳过加载与下载。

## Acceptance criteria

- [ ] 打分器接口可注入（单测用确定性假打分器，不下载模型）。
- [ ] 真实模型路径：一对 (query, passage) 产出可比较的相关性分数，同 query 下相关段落得分高于无关段落（真实模型冒烟测试，可跳过当模型未下载）。
- [ ] 排序语义：分数与相关性单调（假打分器验证明细顺序与截断）。
- [ ] 降级：模型不可用 → 返回"不可用"信号且不抛异常；调用方可据此退化。
- [ ] `MOCK_AI=1` 下不触发任何模型加载/下载（单测断言）。
- [ ] 单测覆盖：假打分器排序 / 截断 / 空候选 / 降级信号 / 模型缺失路径。
- [ ] 既有 server 全量测试保持绿；tsc 净。

## Blocked by

- None (can start immediately)
