# AI-COC-KP

面向《克苏鲁的呼唤》第七版（COC 7th）的 AI 跑团助手。支持单人调查和多人联机。玩家导入剧本、创建调查员，由 AI 守密人（Keeper）推进探索、战斗、理智检定和结局。规则执行和房间状态由服务端管理。

## 快速开始

安装 Node.js 24 或更新版本，再从仓库根目录安装依赖。

```bash
npm ci
```

在两个终端分别启动后端和 H5。`MOCK_AI=1` 使用确定性守密人，试玩时可以跳过模型配置。

| 终端 | Bash / zsh | Windows PowerShell |
| --- | --- | --- |
| 后端 | `MOCK_AI=1 npm run dev:server` | `$env:MOCK_AI = '1'`，再运行 `npm run dev:server` |
| 前端 | `npm run dev:h5` | `npm run dev:h5` |

打开 [本地 H5](http://localhost:5175)。Vite 默认将 `/api` 和 `/ws` 转发到 `localhost:3000`。

1. 注册账号，在「故事」中导入剧本并完成所选工作流需要的准备。
2. 在「首页」选剧本并建卡，开始单人调查。也可以创建多人房间，用邀请码邀请成员，等成员绑定角色卡并就绪后开局。
3. 从「游戏」继续已有调查。完整对话可通过房间历史分页读取。

使用真实守密人时，以 `MOCK_AI=0` 重新启动后端。在「设置 → AI 提供商」选择协议，填写模型、Base URL 和自己的 API Key，保存后测试连接。多人局由当前房主提供模型配置，房主转让后仍由原剧本所有者提供剧本。共享房间使用开局时固定的剧本版本。支持 OpenAI Chat、OpenAI Responses、Anthropic Messages 和 Google Gemini 兼容协议。 [BYOK 配置](docs/DEPLOYMENT.md#41-byok玩家自带-api-key使用引导)

## 客户端

| 平台 | 入口 |
| --- | --- |
| H5 | `npm run dev:h5` 启动，`npm run build:h5` 构建到 `client/dist/build/h5` |
| 微信小程序 | `npm run build:mp-weixin --workspace=client`，在微信开发者工具导入 `client/dist/build/mp-weixin` |
| App | 使用 uni-app 的 App 打包流程，构建时配置可访问的后端地址 |

小程序与 App 通过 `VITE_API_BASE` 配置绝对 API 地址，例如 `https://example.com/api`。线上部署使用 HTTPS 和 WSS。 [构建与代理配置](docs/DEPLOYMENT.md#2-构建)

## 当前架构

本地模式默认由一个 Node.js 后端处理 HTTP、WebSocket、房间执行和剧本准备。账号、房间等结构化数据存入 SQLite，剧本原文和准备产物保存在本地文件系统。共享预发布启用下图的拆分部署，网关、房间 worker 和剧本准备 worker 可以按各自的负载独立增加实例。

```mermaid
%%{init: {"flowchart": {"nodeSpacing": 30, "rankSpacing": 28, "wrappingWidth": 245}}}%%
flowchart TB
    accTitle: AI-COC-KP 共享预发布架构
    accDescr: 网关通过 PostgreSQL 与房间和剧本准备 worker 协作。剧本文件和准备产物存入私有 S3 兼容存储。
    Client["H5 · 微信小程序 · App"]
    Proxy["反向代理 / 负载均衡"]
    Gateway["HTTP / WebSocket 网关<br/>ROOM_RUNTIME=gateway"]
    Pg[("共享 PostgreSQL<br/>账号与剧本目录<br/>房间状态 · 命令与任务")]
    Room["房间 worker<br/>ROOM_RUNTIME=worker"]
    Prep["剧本准备 worker<br/>OCR / 索引 / 档案"]
    Objects[("私有 S3 兼容存储<br/>原文与版本化产物")]
    Model["模型提供方<br/>BYOK"]

    Client <-->|HTTPS / WSS| Proxy
    Proxy <-->|/api 和 /ws| Gateway
    Gateway <-->|目录、命令与事件| Pg
    Gateway <-->|上传与预览原文| Objects
    Pg <-->|领取命令、提交结果| Room
    Pg <-->|领取任务、发布剧本版本| Prep
    Room -->|读取固定版本| Objects
    Prep <-->|读取原文、写入产物| Objects
    Room -->|Keeper 回合| Model
    Prep -->|档案生成| Model
```

| 路径 | 当前实现 |
| --- | --- |
| **房间行动与重连** | 网关把行动交给 PostgreSQL 命令队列。每个房间由持有效租约的 worker 执行。租约代次（epoch）防止旧 worker 在失去所有权后写入。已接受的行动先持久化，回合的状态和按序事件一起提交。客户端重连时按最后收到的序号补发事件，游标过旧时改发有大小上限的快照。重试同一行动沿用原 `actionId`。 |
| **剧本目录与准备** | PostgreSQL 按剧本所有者和游标查询目录元数据，私有对象存储保留原文与准备产物。准备 worker 从独立的持久队列领取任务，完成所有产物并核验后才发布版本。房间开局时固定剧本所有者、原文版本和准备版本，后续再处理或转让房主时继续读取该版本。 |
| **负载隔离** | 网关承担客户端连接和事件投递，房间 worker 承担 Keeper 回合，准备 worker 承担文档处理。房间命令和剧本准备分别限制排队量，准备队列同时限制单账号和全局用量。PostgreSQL 连接池和模型调用也有独立上限。 |

[架构决策](docs/adr/0010-scale-out-deployment.md) · [共享部署配置](docs/DEPLOYMENT.md#多房间进程故障恢复预发布120) · [API 与事件契约](docs/api-contract.md)

## 部署与验收状态

| 部署形态 | 现状 |
| --- | --- |
| 本地模式 | 默认启用。一个 Node.js 进程承载 HTTP、WebSocket 和房间执行，使用 SQLite 与本地剧本文件。 |
| 共享部署 | 可选的受控预发布。使用共享 PostgreSQL 和私有 S3 兼容存储，可独立运行网关、房间 worker 和剧本准备 worker。已完成隔离环境功能验证与迁移回滚演练。 |
| 分布式容量验收 | [Issue #126](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126) 仍开放。本地混合负载出现过延迟、重连或应用失败预算未达标。参考环境的容量、目标网络恢复和获批的真实 BYOK 检查仍待验证。 |

本地混合负载曾在 90 秒内覆盖 2,000 个连接、1,000 个活跃房间和 100 万条合成剧本元数据，行动延迟和重连预算未达标。另一次 300 万条合成元数据测试验证了轻量游戏流量下的目录分页。 [混合负载记录](docs/scale-out-staging-results.md#integrated-million-row-mixed-rerun-2026-11-27) · [目录分页记录](docs/scale-out-staging-results.md#local-three-million-row-catalog-smoke-2026-11-27)

源码分支与 GitHub 发布包各有对应文档。部署时使用所选版本的说明。 [部署指南](docs/DEPLOYMENT.md) · [扩容验收方案](docs/scale-out-staging.md) · [实测记录](docs/scale-out-staging-results.md) · [GitHub Releases](https://github.com/sunnyday9/COC-AI-KP-uni/releases)

## 开发与验证

| 位置 | 职责 |
| --- | --- |
| `server/` | Express 服务端、房间执行、守密人工作流、剧本准备和持久化 |
| `client/` | uni-app 前端、房间视图、平台适配 |
| `shared/` | COC 规则、工具 schema 和跨端协议类型 |
| `e2e/`、`test-agent/` | 浏览器、WebSocket 和守密人协议旅程，以及 staging 工具 |
| `training/` | 守密人训练样本导出和评估 |
| `tools/` | 微信小程序等设备测试工具 |

在仓库根目录按需运行以下检查。

```bash
npm run test:all
node --test "e2e/staging/*.test.mjs"
npm run test:e2e:h5
```

`test:all` 包含服务端、客户端、训练与评估测试。staging 工具测试覆盖负载计数、回执和故障注入，运行时无需启动负载生成器。H5 旅程需要本机 Chrome 或 Edge。多人协议、设备检查与模型测试的入口见开发者指南。 [开发者指南](docs/ONBOARDING-GUIDE.md#十四测试体系) · [CI](https://github.com/sunnyday9/COC-AI-KP-uni/actions/workflows/ci.yml)

## 文档索引

| 任务 | 文档 |
| --- | --- |
| 认识领域术语，开始读代码 | [领域术语](CONTEXT.md) · [开发者指南](docs/ONBOARDING-GUIDE.md) |
| 对接 HTTP 和 WebSocket | [API 契约](docs/api-contract.md) |
| 部署、升级或回滚 | [部署指南](docs/DEPLOYMENT.md) · [SQLite 迁移与回滚演练](docs/MIGRATION-REHEARSAL.md) |
| 查扩容目标、预算和证据 | [扩容验收方案](docs/scale-out-staging.md) · [实测记录](docs/scale-out-staging-results.md) |
| 理解设计沿革 | [架构决策 ADR](docs/adr) · [开发决策记录](docs/DEVELOPMENT-LOG.md) |
| 运行协议旅程或训练评估 | [守密人协议测试](test-agent/README.md) · [训练与评估](training/README.md) |
| 处理 Issue 或维护领域文档 | [仓库协作约定](AGENTS.md) · [协作细则](docs/agents) |
| 查原始实验和历史材料 | [实验索引](docs/experiments/README.md) · [研究档案](docs/research) · [历史归档](docs/history) |

## 路线图

共享部署的下一项验收是目标环境的小规模演练，随后才是 5,000 个并发连接、2,500 个活跃房间和 300 万条剧本元数据的参考负载。生产容量以 [#126 的验收证据](https://github.com/sunnyday9/COC-AI-KP-uni/issues/126) 为准。可独立处理的维护项见 [GitHub Issues](https://github.com/sunnyday9/COC-AI-KP-uni/issues)。
