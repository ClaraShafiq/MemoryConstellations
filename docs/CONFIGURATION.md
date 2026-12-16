# 配置说明

## `.env`

必需：

- `SANCTUARY_ENCRYPTION_KEY`：64 位十六进制 AES-256-GCM 密钥。
- `SESSION_SECRET`：Web session 随机密钥。
- `LOGIN_PASSWORD`：本地 UI 登录密码。
- `MEMORY_LLM_PROVIDER`：`gemini` 或 `openai_compatible` 请求协议。
- `MEMORY_LLM_ENDPOINT`、`MEMORY_LLM_MODEL`、`MEMORY_LLM_API_KEY`：部署者自己的模型连接。

常用可选项：

- `DB_PATH`：SQLite 路径，默认 `sanctuary.db`。
- `PORT`：HTTP 端口，默认 3000。
- `TZ`：IANA 时区；无法识别时回退 UTC。
- `CHROMA_URL`：向量服务地址，默认 `http://127.0.0.1:7707`。
- `MEMORY_SCRIBE_BATCH_SIZE`：Scribe 正常批量上限，默认 60。
- `MEMORY_SCRIBE_MIN_MESSAGES`：Scribe 最小积压，默认 1。
- `MEMORY_DAILY_MODEL_CALL_LIMIT`：所有角色的每日调用兜底上限。
- `MEMORY_SCRIBE_DAILY_CALL_LIMIT`：Scribe 独立上限。
- `MEMORY_MAINTENANCE_DAILY_CALL_LIMIT`：客观维护 Agent 独立上限。
- `MEMORY_VECTOR_QUERY_TIMEOUT_MS`：verified 召回等待向量候选的上限，默认 600ms，限制为 100–5000ms。
- `MEMORY_MAINTENANCE_BACKEND`：可选自定义维护适配器模块路径（导出 `{ propose }` 或 `{ createAdapter }`）。默认不设置（留空），便于部署方自由接入 API、AGY、Codex CLI 或自定义执行器。
- `ALLOW_MEMORY_CODEX_CLI=1`：显式允许 Codex CLI 运行期适配器。
- `MEMORY_CODEX_ISOLATED_CWD`：Codex CLI 的隔离只读工作目录；启用适配器时必需。
- `MEMORY_CODEX_EXECUTABLE`：可选 Codex 可执行文件名，默认 `codex`。
- `MEMORY_LLM_NAME`：保存到 `api_configs` 的本地连接名。
- `MEMORY_ARCHIVIST_LLM_CONFIG`、`MEMORY_ARCHIVIST_VERIFY_CONFIG`：可选的 Archivist 主任务/校验任务连接名称（也接受当前数据库内的 ID）。不设置时都使用本部署的 default 连接；公共代码不会假定任何固定数字 ID。
- `MEMORY_LLM_ALLOW_LOOPBACK`：默认关闭。开启后允许 `MEMORY_LLM_ENDPOINT` 指向**本机回环**的 OpenAI 兼容服务（例如 `http://127.0.0.1:7863/v1`），用于把记忆管线接到本机模型或本机反代。这是管理员在部署时写死的端点入口，不是允许对话内容或模型输出提供任意 URL：开启后仍只放行解析结果**全部**为回环地址（`127.0.0.0/8`、`::1`）的目标；`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、`100.64/10` 等私网与保留段、以及非回环的明文 `http:` 继续拒绝；`localhost` 只有在解析结果全为回环时才放行，混入任一非回环地址即整体拒绝。
- `HTTPS_PROXY / HTTP_PROXY / NO_PROXY`：可选出站代理设置。

模型调用预算默认是 0。未显式设置正整数时，Scribe 或维护 Agent 的 live 调用会以 `memory_model_calls_disabled` 失败，不会偷偷使用额度。项目不提供固定价格或额度估计。

填好后运行：

```bash
DB_PATH=./memory_constellations.db npm run setup:llm
```

API key 会加密保存。不要在 Issue、日志、截图或提交中公开 `.env`、key、Cookie 或登录目录。

## `memory_config.json`

从 `memory_config.example.json` 复制。`user`、`ai`、`relationship`、`project` 和 `ui` 是每个部署自己的角色配置；公共仓库只提供占位例子。

`pipeline`：

- `mode=legacy`：启用旧 Archivist/Scribe 调度。
- `mode=modern`：启用完整语义观察和受控维护 runner，并停止旧语义写入旁路。
- `chat_read_mode` 与 `semantic_maintenance` 只是配置文件中的部署说明；权威值在数据库 `user_settings`，通过仓库命令切换。
- `persona_writer` 描述部署方的人格写作者集成意图；公共仓库不会因填了模型名就自动授予 Judgment 写权限。

安装不会自动切到 modern、running 或 verified。维护链使用：

```bash
DB_PATH=./memory_constellations.db npm run memory:maintenance:status
DB_PATH=./memory_constellations.db npm run memory:maintenance:start
DB_PATH=./memory_constellations.db npm run memory:maintenance:pause
```

聊天读侧使用：

```bash
DB_PATH=./memory_constellations.db npm run memory:release:status
DB_PATH=./memory_constellations.db npm run memory:release:prepare
DB_PATH=./memory_constellations.db npm run memory:release:activate
DB_PATH=./memory_constellations.db npm run memory:release:rollback
```

统一健康与确定性修复：

```bash
DB_PATH=./memory_constellations.db npm run memory:health:check
DB_PATH=./memory_constellations.db npm run memory:health:verify
DB_PATH=./memory_constellations.db npm run memory:health:repair
DB_PATH=./memory_constellations.db npm run memory:health:repair -- --execute
```

`check` 不访问远端；`verify` 还检查 verified 专用向量 collection。修复默认 dry-run，执行模式只从正式发布物重建派生索引，不调用模型。requested=verified 但 release 不再 ready 时，读取会 blocked；不会自动降级到 legacy，必须显式 rollback。

## 模型与适配器合同

Scribe 必须输出可独立消费的最小完整语义观察、合法主体、闭集 domain/时间状态和逐字引文；同一表达批次不能仅因句子、domain 或时间状态不同而机械切碎。结构化维护者必须实现 `propose({ job, input })` 并返回 allowlist action。人格写作者必须独占非空第一人称 Judgment。聊天主模型只消费发布后的聊天包。

v128 公共示例默认开启 `pipeline.mode = "modern"`，而维护执行器（`configuredBackend`）默认保持 `null`（留空），支持按 `options.maintenanceBackend`、`MEMORY_MAINTENANCE_BACKEND` 或 `ALLOW_MEMORY_CODEX_CLI=1` 插入任意模型/代理执行器。`profile_status` 阶段由零 LLM 确定性模块 `memoryConstellationStatus.recompute` 直接重算，不消耗模型额度。

`input` 是宿主从正式表生成的最小只读快照，不包含任意 SQL 能力。无论模型或 IDE 如何替换，都不能绕过证据指纹、revision/CAS、租约、预算、producer role 和唯一写入者校验。

## 可插拔角色上下文

`services/worldContext.js` 暴露 `setWorldContextProvider(fn)`。集成方可以按用途返回公共或私有角色上下文，但私人 persona 应保留在部署环境，不进入仓库、fixture 或错误日志。未设置 provider 时使用中性的 user/assistant 边界说明。

## HTTP 边界

星图 UI 与服务端共同使用 `shared/memoryRoutes.js`。新增 `/api/memory` UI 端点时要同步更新该合同。

`/api/messages`、`/api/recall`、`/api/memory/corrections` 和 `/api/memory/runtime/*` 是 loopback/受信集成接口，不自带面向公网的 API token 方案。公网部署必须在外层补 TLS、鉴权、速率和请求大小限制。

外部聊天宿主若在 recall 后还会长时间调用聊天模型，应在整个回复窗口持有 `/api/memory/runtime/foreground/start` 返回的 token，并在 `foreground/end` 释放。租约最长十分钟；异常退出后会自动过期，正常释放会触发一分钟后台冷却。
