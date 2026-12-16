# 测试与验收

所有记忆回归都应使用新的临时 SQLite 文件和完全虚构的 fixture。测试库已存在时换路径；不要指向个人或生产数据库。

## 现代主链

```bash
DB_PATH=/tmp/memory-modern.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-modern
```

覆盖空库 v126、Scribe 逐字引文和主体、Fragment 直读/Classification/Node Review、证据池、星座身份/别名/准入、Episode、Saga、Facts/Status、Judgment 证据门、Codex Judgment 禁令、搜索投影、CAS 和租约。

## 最新语义合同与后台隔离

```bash
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) npm run test:memory-latest-contracts
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) npm run test:memory-background
```

第一组覆盖 Claim 表物理删除、Fragment 直接证据、旧写接口 fail-closed、fiction 现实域隔离、来源变化失效和下游 fragment target。第二组覆盖前台租约、一分钟冷却、精确 target 不消费全库积压、子进程入口和有限失败状态。两者会自行创建并清理临时库。

## Scribe 完整语义单元

```bash
DB_PATH=/tmp/memory-scribe-units.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-scribe-units
```

覆盖同一表达批次的 sibling 审计与重试、最小连续逐字引文收拢、缺对象动作和含糊对象拒绝。fixture 是新建的虚构港口手册与灯具事件，不来自任何部署消息。

## 车道、失败停点与旧旁路

```bash
DB_PATH=/tmp/memory-lanes.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-lanes
```

覆盖实时/回补租约隔离、Fragment 分类下游继承车道、来源变化在分类前零模型结束、Scribe 失败不推进游标、60→30→15 缩批与冷却，以及 modern 模式下旧写入旁路 fail-closed。

## 扩展安全合同

```bash
DB_PATH=/tmp/memory-extensions.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-extensions
```

覆盖：

- 精确消息重放不推进主游标，assistant 自我陈述不能误归 user；
- 不变证据进入 deferred，分类变化后重开；
- 星座发现类型门槛和核心身份隔离；
- 纠错先入收件箱，不直接改 Profile；
- Facts 差量 revise 保留未触及事实；
- Judgment `add/reinforce/revise/withdraw` 与态度证据；
- Agent 收到解密后的最小只读快照而非 SQL 能力；
- 向量 receipt、远端 metadata 核验、release prepare/activate、投影变化 fail-closed 和显式 rollback；
- 每日模型预算、单飞和过期租约恢复。

## 跨 Fragment 星座发现

```bash
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-discovery-intuition
```

使用完全虚构的创作者与器材名，验证间隔号/ASCII 词元、按词元跨日召回、译名与原名的两跳桥接、闭合证据 ID、cluster CAS、verified Profile 与在途候选语义防重、embedding 缓存、异步依赖失败降级，以及逐字别名阻止同一实体重复建星座。

## 派生状态健康与修复

```bash
DB_PATH=/tmp/memory-derived-state.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-derived-state
```

覆盖 status-aware legacy FTS、SQL 投影 dry-run/执行修复、远端多余向量发现与删除、三态健康、legacy 下本地 manifest blocker、过期向量租约唤醒及五次失败转人工检查。fixture 全部为新建的中性虚构内容。

## Active Possessions、检索融合、纠错反馈与 v126 升级

```bash
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-possessions

DB_PATH=/tmp/memory-correction-feedback.sqlite \
SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-correction-feedback

SANCTUARY_ENCRYPTION_KEY=$(openssl rand -hex 32) \
npm run test:memory-v126-upgrade
```

第一组验证持有物排他槽位、目标 CAS、事务替换、来源变化失效、搜索/向量 tombstone、RRF 融合和向量等待配置。第二组验证 fragment 纠错按来源消息交集降权、无关碎片不受影响、即时处理与后台重试不会重复应用，并拒绝没有正确内容的普通纠错。第三组构造带旧 Claim、Episode/Profile 发布与固定 input hash 的 v124 库，验证 v125 物理拔表和 v126 状态卡迁移后旧证据 ID、逐字来源和发布历史原地保留。

## 其他定向测试

```bash
npm run test:llm-config
npm run test:contracts
npm run test:ssrf
```

- `test:llm-config` 使用虚构 endpoint 和临时库，验证代理、`NO_PROXY`、API key 加密与空配置；不发模型请求。
- `test:contracts` 验证时区入口和前后端路由合同。
- `test:ssrf` 验证现有 URL/IP 安全规则。

## 文档与隐私

```bash
npm run check:docs
npm run check:privacy
```

文档检查验证相对 Markdown 链接。自动隐私检查只扫描相对 HEAD 的新增文本与新增文件，可发现私人绝对路径、数据库产物、常见 secret、邮箱和非示例域名；它不能替代人工审阅。提交前仍要人工检查 fixture 是否为全新虚构事件，以及文档是否泄露部署状态、规模或 persona。

## 运行时核验

`GET /api/health` 应分别报告：

- schema version；
- effective 与 requested chat read mode；
- semantic maintenance 状态；
- maintenance runner 是否 active；
- Fragment、兼容证据锚、证据池、Episode、Profile、Active Possessions、搜索单元计数；
- verified release 和向量 manifest blocker。
- 派生状态三态、积压新鲜度、过期租约与 legacy FTS（仅 legacy 模式）。

`npm run memory:release:status` 用于更详细地检查 receipt 数、manifest digest 和有效读模式。
`npm run memory:health:verify` 会额外核对远端向量；`npm run memory:health:repair` 默认只预演，只有追加 `-- --execute` 才执行确定性修复。

## 最终真实验收

自动回归不等于部署验收。具体部署至少要完成：

1. 新自然消息进入 Scribe，主体与逐字引文正确。
2. 受控审查、证据池、星座、Episode 和 Profile 字段真实发布。
3. Judgment 只有在 assistant 态度证据充分时由 persona writer 生成；失败保旧。
4. SQL/向量 manifest 追平，`release:prepare` 通过。
5. 激活后实际聊天模型召回正确内容。
6. 修改投影会让 verified 读取 fail-closed，并成功演练显式 rollback 到 legacy。

维护者参考部署已完成自己的第 5 步并切到 verified；这不构成其他部署的验收。任何新部署在自己的第 5 步完成前，都不能写“现代管线已全面上线”。
