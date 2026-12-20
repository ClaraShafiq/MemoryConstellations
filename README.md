# Memory Constellations

[中文](README.md) | [English](README.en.md)

一个本地优先、面向长期伙伴记忆的 **现代碎片优先记忆库与星图可视化系统**（Node.js + SQLite / WAL + ChromaDB + Starlight Vault 星环藏品柜）。

它围绕 **“可追溯、不脑补、先验证再沉淀”** 构建完整的四层记忆链路：

```text
对话原文 (Messages)
  └─▶ Scribe（书记员）：逐字引文锚定、去重、Active Horizon 预检、结构化 Projections
        └─▶ Fragment-first 证据账本 & 星座引擎：Seed 毕业门槛、核心词干去重、1-hop 事件聚合
              └─▶ Profile 增量合并（Facts Merge 三月法则 + 零 LLM 确定性 Status + 可选人格私语 Judgment）
                    └─▶ Hybrid Recall（SQLite FTS5 + 向量融合 + 持有物与星环藏品 + 520-token 连续性上下文）
```

---

## 核心特性（v128 · Modern Pipeline）

- **默认启用 `pipeline.mode = "modern"`**：完整启用 Fragment-first 证据链与受控后台维护管线，同时支持按需回切。
- **默认留空且零配置阻塞（Model-Agnostic · 4 级可插拔执行链）**：公共仓库不绑定任何单一供应商；若未配置模型则安全留空并停止写库。配置好 `MEMORY_LLM_*` 后，维护审查器按优先级自动解析：
  1. 代码传入的 `options.maintenanceBackend`；
  2. 外部插件模块 `MEMORY_MAINTENANCE_BACKEND`（可接任意自定义路由器、AGY 或其他 Agent）；
  3. Codex CLI（`ALLOW_MEMORY_CODEX_CLI=1`）；
  4. **可选内置轻量 HTTP 审查器**（[services/memoryDefaultLlmBackend.js](services/memoryDefaultLlmBackend.js)，当数据库已配好默认 `api_configs` 时复用 `services/llm.js` 自动跑通全部 modern 审查阶段；也可设 `MEMORY_MAINTENANCE_ALLOW_DEFAULT_LLM=0` 禁用）。
- **Scribe 提取质量护栏**：
  - 头脑风暴收敛（跳过推翻草稿，只保留拍板方案）、过滤瞬间新闻与一次性评价、跳过当场模式/设备控制指令。
  - 结构化残句拦截（未闭合分隔符 / 截断句尾）、`《》` 书名/作品名编造剥除与残句保护、第三方猜测泄露检查。
  - 零 LLM `memoryActiveHorizon` 预检注入近期记忆与待跟进承诺。
- **Episode 与 Saga 叙事聚合**：
  - 1-hop 有界实体/时间邻域扩展、10 分钟沉淀窗口（满 3 条或含状态流转提前触发）、兼容 `in_progress + completed` 的时态校验。
  - 支持同事件规范追踪（`append_to` / `merge_episode_ids`）及 `memory_story_threads` 故事线（自动排除核心双星本体）。
  - 协议层全局 `attempts >= 5` 熔断自动转 `needs_review`，实况车道不被低优先级回补堵塞。
- **星座准入与 Profile 演进**：
  - `Seed` 聚合并自动毕业（`approved >= 3 && distinct_days >= 2` 或事件类达标），跨天无链碎片按周期聚簇发现。
  - 单轨增量 **Facts Merge**（"三个月检验"新陈代谢、防过度缩水保护、`>= 7天` / 增量防抖）+ **零 LLM 确定性 Status 重算** + Judgment 按态度原话自动排队。
- **状态管理、记忆纠错、持有物与星环藏品（Collections）**：
  - 实时状态工具 `update_current_state` 支持 `match_text` 模糊定位、`delete`、`schedule`、`modern` 模式队列重算与 48 小时兜底。
  - 持有物状态机（`memory_possessions`）支持排他槽位与退役替换链追踪。
  - 连续性收藏系统（`memory_collections` / `memberships` / `state_events` / `memory_working_items`），支持 `considering / ordered / in_transit / owned / removed` 五态流转、`browse_collection` / `update_collection_member` 工具及 `/api/recall` 紧凑注入。
- **升级版星图与星环藏品柜（`memory.html`）**：
  - 静谧统一的底部胶囊观测台：当前状态 · 直觉记忆（直觉 + 规律）· 在役持有物 · 观星手记，点击单抽屉优雅展开，兼顾窄屏抽屉适配。
  - 星座三维分页标签（事实 · 近况 · 私语），为包含收藏的星座在星海画布绘制 **行星星环与环绕微光**，点击「展开星环星表 →」可在列表（含状态轨迹与记忆碎片溯源）与 **同心轨道星盘视图** 间切换。

---

## 快速开始（3 步启动）

```bash
git clone https://github.com/ClaraShafiq/MemoryConstellations.git
cd MemoryConstellations
bash scripts/setup.sh
npm start
```

`bash scripts/setup.sh` 会自动完成：
1. 复制 `.env`、`memory_config.json`、`core-prompt.txt` 模板，并自动生成随机 64 位 `SANCTUARY_ENCRYPTION_KEY` 与 `SESSION_SECRET`；
2. 交互式引导填写 `LOGIN_PASSWORD` 与你的 LLM 连接（`openai_compatible` 或 `gemini`，也可先写入 `.env` 免交互跑完）；
3. 初始化 SQLite v128 数据库，并在已配置模型时自动开启后台语义维护与运行 [scripts/doctor.js](scripts/doctor.js) 体检。

启动后打开 `http://127.0.0.1:3000/memory.html` 即可进入星图与星环藏品柜；随时可运行 `npm run doctor` 检查部署状态。详见 [OSS_SETUP.md](OSS_SETUP.md) 与 [CONFIGURATION.md](docs/CONFIGURATION.md)。

---

## 文档索引

- [OSS 部署上手指南 (OSS_SETUP.md)](OSS_SETUP.md)
- [记忆架构与数据流 (docs/MEMORY_ARCHITECTURE.md)](docs/MEMORY_ARCHITECTURE.md)
- [配置与可插拔适配器边界 (docs/CONFIGURATION.md)](docs/CONFIGURATION.md)
- [数据库迁移与表结构约定 v104–v128 (docs/MIGRATIONS.md)](docs/MIGRATIONS.md)
- [测试说明与运行矩阵 (docs/TESTING.md)](docs/TESTING.md)
- [成本与配额控制 (docs/COST.md)](docs/COST.md)
- [故障排查 (docs/TROUBLESHOOTING.md)](docs/TROUBLESHOOTING.md)
- [同步与移植状态 (docs/PORTING_STATUS.md)](docs/PORTING_STATUS.md)
- [常见工程陷阱 (docs/MEMORY_PITFALLS.md)](docs/MEMORY_PITFALLS.md)
- [贡献者与署名说明 (CONTRIBUTORS.md)](CONTRIBUTORS.md)

---

## 运行验证

```bash
PATH="/usr/bin:$PATH" SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) node tests/memory_v128_sync.js
npm run test:contracts
npm run check:docs
npm run check:privacy
```

> 使用多版本 Node 时，确保所用 `node` 主版本与编译 `better-sqlite3` 的 ABI 版本一致。
