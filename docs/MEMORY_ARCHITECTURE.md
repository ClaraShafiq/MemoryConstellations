# 受控记忆管线架构

## 核心不变量

1. 原始消息是证据，不是自动成立的事实。
2. Scribe 只提取可独立消费的最小完整语义观察、主体和逐字引文，不提前完成星座准入、人格判断或关系推断。
3. 模型只能提交闭集 action；宿主是正式表的唯一写入者。
4. 来源指纹、revision、租约和 CAS 任一不匹配都必须 fail-closed。
5. Facts、Status、Judgment 独立发布、独立历史、独立回滚。
6. 非空 Judgment 只能由绑定 persona 的写作者生成，且必须有 assistant 态度证据或审核 seed。
7. 实时任务与历史回补分车道；在线 runner 只消费实时车道。
8. maintenance running 与 verified read mode 是两个独立状态。
9. modern 模式启用后，旧 Scribe、Archivist、Skills、Insight、Flash 和认知融合写入口必须停用。
10. Fragment 是权威观察；新写入不得重建 Claim/Review/Duty/Recovery 层。
11. Profile 与 verified 检索只消费来源仍有效的 Fragment 证据、确定性职责和当前 Node Review 归属。

## 从消息到 Fragment 证据

`memoryScribe.js` 使用 `(picked_up_at/timestamp, message_id)` 复合游标读取消息。每条观察保存：

- 中性、脱离聊天仍能理解的完整语义正文；
- `fact / preference / event / intention / state / observation / reflection` 用途类型；
- `user / assistant / third_party / unknown` 主体；
- domain 与时间状态；
- 消息 ID、逐字引文、speaker、来源时间和消息指纹。

assistant 自我陈述不能被标成 user 事实。主体若不是来源 speaker，必须由引文中的显式角色名支持。`replayMessages()` 可对最多 20 条明确消息精确重放，且不推进主游标。

角色扮演、小说设定和参考材料必须保留 `fiction/reference material` 范围，不能转成用户现实经历。亲密互动不统一丢弃：只允许以 `interaction` 保存非图形化、高层语义和最小安全引文。消息 ID、来源指纹和引文绑定由宿主从数据库完成，模型不能自行发明编号。

Scribe 会先把同一聊天、同一说话者、同一时间戳的相邻消息作为一个表达批次理解。相同对象的背景、动作、结果、感受和解释应在未来会共同检索或更新时保留为一个完整单元；domain 或时间状态不同本身不是拆分理由。不同对象且各自能独立消费时才拆分。首次结果若把同一批次过度切碎，宿主会带审计意见重试一次。

观察正文不得只剩没有对象的动作，也不得把具体解释退化为“某件事”“奇怪的东西”等含糊占位。一个 entry 对同一消息只能保留一条 evidence；多个精确片段由宿主收拢为覆盖它们的最小连续逐字引文，无法精确定位则 fail-closed。关系不安与对方的具体回应可作为一个 `interaction` 单元保留双方证据；公共主体闭集无法由单一对象代表整段互动时使用 `unknown`，不据此推断关系标签。

提取成功直接写入 active/quoted Fragment，并以结构化 `observation_json` 保存主体、domain、时间和逐字来源；随后并行排入 `fragment_classification` 与 `possession_sync`。提取失败不会写 Fragment 或成功游标。同一游标连续稳定失败时，批量依次从 60 缩到 30、15；15 仍失败后冷却一小时。成功推进后恢复正常批量。

`WORLD_CONTEXT` 不再是硬编码私人 persona。`worldContext.js` 提供可替换 provider；公共默认只描述 user/assistant 的通用边界。

## Fragment 适配、分类与证据池

新 Fragment 的来源支持、主体和时间由 Scribe 的宿主校验直接确定；职责由 `memory_type`、domain 和时间状态确定性推导。后续依次执行：

- `memoryClassification.js`：关联实体、topic only、无独立节点或需要继续裁决；
- `memoryNodeReview.js`：对每个候选实体/role 做逐项证据审查。

`memoryFragmentEvidence.js` 是兼容适配层。新 Fragment 使用 `1000000000 + fragment_id` 作为证据 ID；v124 以前的 Claim ID 则保存在 `memory_fragment_evidence_refs` 账本中。下游仍有 `claim_id` / `claim_ids` 字段名以保持既有 Episode/Profile payload 和 input hash 稳定，但它们表示证据锚，不代表 Claim 表仍存在。

Duty 固定十类：`stable_fact / core_trait / partner_pattern / current_state / event / preference / opinion / fiction / third_party / unresolved`。情境范围固定五类：`general / with_draco / specific_event / reference_material / unknown`。其中 `with_draco` 是历史兼容的协议值，在公共部署中表示与配置的 assistant/persona 有明确证据的关系情境。单次评价不能自动升级为偏好；`partner_pattern` 和关系范围必须有显式关系证据；对象材料的保留推测可以作为 qualified stable fact，但正文必须继续保留不确定措辞。

Classification 只提出 `subject / participant / location / organization / work / topic / mention` 候选。Node Review 决定最终角色。只有同一 Fragment 中唯一、明确命名的物件，才允许把已核验的类型、颜色、材质、质感、长期用途和相关事件组成闭集送审；锚点不唯一时禁止聚合。事件仍保持 `event` Duty，因此可以归属对象和进入 Episode，但不会进入 Facts。

Classification 与后续 Node Review 继承原 job priority。来源变化或不合格 Fragment 在分类前置检查中零模型结束。旧 `memoryClaimReview.js`、`memoryClaimDuty.js` 与 `memoryClaimRecovery.js` 只保留迁移期代码形状，不在 v125 运行时调度中使用；对应正式表已物理删除。

`memoryEvidenceResolution.js` 保存状态与明确 reason code：`ineligible / needs_resolution / deferred / unassigned / topic_only / node_candidate / grounded`。相同证据指纹的重复 `needs_resolution` 会转为 `deferred`；时间流逝本身不触发重开。来源或上游结论变化后，新的指纹才允许重新裁决。

## 结构化纠错

`POST /api/memory/corrections` 只接收消息 ID、逐字引文、纠正文和可选目标 Fragment/兼容证据 ID。`memoryCorrection.js` 将其保存为收件箱 receipt 并排入实时审查车道。

对话角色不能直接改成品 Profile。审查通过后，宿主创建 domain=`correction` 的新 active/quoted Fragment，并以 CAS 让旧证据锚失效。Facts/Status 的 `revise` 或 `withdraw` 必须引用 correction 证据；未被操作的字段项原样保留。

## Active Possessions

`memoryPossessions.js` 是面向“当前仍在役、排他且可替换的实体设备/器材”的轻量状态层，不替代 Fragment、Episode 或 Profile。消耗品、收藏、普通配件、服务、虚构物和第三方持有物不进入该层。

每张卡使用稳定 `slot_key` 表示角色槽位而不是产品名；数据库以 partial unique index 保证同一 scope/slot 同时最多一张 active 卡。模型只能在当前 Fragment 与宿主给出的 active 卡闭集中提出 `ignore/create/update/replace/retire`。宿主重验主体/domain、来源指纹、Fragment revision/input hash、目标卡 revision/input hash 和候选 ID。`replace` 在同一事务内先退役旧卡、再建立新卡，并用 `superseded_by` 保留链路。

卡片保存来源证据锚的 revision 与 fingerprint。任一来源变化会让卡片立即不可读；SQL 投影与向量 receipt 随后由确定性刷新移除。迁移只排入低优先级回补任务，不从旧正文自动猜测当前状态，也不携带任何部署数据。

## 星座

星座分为发现、身份、准入三个阶段：

1. `memoryConstellationDiscovery.js` 只接受可用证据池 Fragment 证据，并要求候选名称出现在正文或引文中。发现快照从锚 Fragment 提取书名号、间隔号、ASCII 专名和汉字结构词元，按词元分别搜索；最多进行两轮有界扩展，使同时含译名与原名的 Fragment 可以桥接仅含另一名称的证据。同步快照只提供当前仍合格的闭合证据 ID，跨 Fragment 提案必须回传 cluster hash；事务外再异步查询 verified Profile 向量，并对有界的 pending/identity-resolved 候选名称做缓存 embedding 相似度召回。语义结果只用于已有身份/在途候选防重，不进入证据闭包；向量或 embedding 不可用时保留词面快照继续审查。
2. `memoryConstellationIdentity.js` 解析身份和逐字有据的别名；核心 user/assistant 身份以及同时包含两者名称的组合壳，都不能作为普通第三方 Profile 创建。
3. `memoryConstellation.js` 决定 admitted、contained 或 rejected；普通细节不能以 admitted 方式独立成星。

身份 resolved 不等于准入完成。`same_as / part_of / related` 的正式关系发布仍是 Roadmap；保留旧表不代表已经有权威关系 writer。

发现合同要求候选使用证据中逐字出现的稳定本体名词，而不是一次性动作短语；中英文等价名称应合并为一个实体，其他名称只能作为有逐字来源的别名。词元抽取只做语言结构识别，不用人物、设备或作品词表替模型做模糊语义判断。

## Episode 与 Saga

`memoryEpisodeCandidates.js` 只接受 grounded 或 unassigned 的合格 Fragment 证据。没有实体或仍在进行中的内容标为 transient；其他候选进入 `episode_publish` 受控审查。

`episodeWriter.js` 校验 candidate input hash 和完整证据锚清单后，发布版本化 Episode 并保留历史。`memorySagaProjection.js` 只能引用已发布且未归档的 Episode；混合输入会在计算指纹和发布时剔除已归档项，全部归档则 fail-closed。Saga 是叙事组织层，不替代 Fragment 证据或星座身份。

## Profile 三字段

`memoryProfileProjection.js` 只组装当前仍 eligible、职责当前、且由当前 `subject` Node Review grounded 到目标实体的 Fragment 证据。核心 user/assistant 身份走独立配置，不落普通第三方 Profile。

- Facts：基于现有可信 items 与新增/纠正 Claim 执行 `add/revise/withdraw`；不会因一次生成遗漏而删除未触及事实；event/current state 不得混入，带“可能”的稳定属性不得去掉不确定性。
- Status：同样差量更新，但只允许 current state/event，并拒绝历史、取消或过旧 completed 证据。
- Judgment：最多三个稳定态度 facet，支持 `add/reinforce/revise/withdraw`。普通事实再多也不能创建态度。

每个字段按自己的证据集合计算独立 input hash，并有独立 revision、producer、model role、persona hash、证据锚清单和 history。新增 Facts 不会仅因共享总指纹而让旧 Judgment 失效。空 Judgment 可由 evidence gate 发布为 tombstone；非空值要求 `producer=persona_writer`、`model_role=companion_persona` 和合法 persona hash。客观 Agent 的任何 Judgment action 都在 policy 层被拒绝。

## 受控维护 Agent

`memoryCodexExecutor.js` 为每个 job 生成最小只读证据快照，再调用适配器的 `propose({ job, input })`。适配器只能返回 `memoryCodexReviewPolicy.js` allowlist 中的 action；不能提交 SQL、shell 或命令。

宿主随后再次检查：

- action 类型与 job stage/target 是否一致；
- expected revision 与 input hash；
- 来源指纹和逐字引文；
- producer/model role；
- 当前租约 token；
- 每日模型调用预算。

`memoryCodexBackend.js` 提供当前已实现的 Codex CLI 只读适配器。其他 Agent 可实现相同 `propose` 接口。Codex 也可作为部署和管线工程助手，但部署权限不等于运行期正式写权限。

## 调度、车道与自愈

- priority 100 及以上：实时消息与实时纠错。
- priority 100 以下：导入、存量修复和显式 backfill。
- `memoryBackgroundSupervisor.js` 每次只启动一个短生命周期子进程；`memoryMaintenanceRunner.js` 在子进程中执行 Scribe、当前车道受控审查、确定性推进和向量同步，避免模型与向量工作阻塞 Web 事件循环。
- 外部聊天宿主可用前台租约覆盖完整回复窗口；租约存续和结束后一分钟冷却期间，不会启动新的后台阶段。
- 没有配置审查 backend 时，runner 保留 model job 并在结果/健康状态中暴露 backlog，不伪造完成。
- 过期租约进入 retry；连续尝试达到上限后进入 needs_review，不无限自旋。
- 向量 receipt 同样在崩溃后回收过期租约，五次失败后进入 `needs_review`；维护 runner 会把过期 `running` 计入待处理积压。
- `memoryModelBudget.js` 以 UTC 日和角色计数。默认 limit=0，模型调用禁用；预算耗尽 fail-closed。

历史回补必须显式使用 `priorityBand=backfill` 的维护操作，在线 runner 不会自然消费它。单对象 canary 使用精确 `targetId/targetType` 过滤，不会顺带租用其他积压任务。

## SQL、向量与 verified 门禁

`memorySearchProjection.js` 只投影可读 Fragment 证据、Active Possessions、已发布 Episode/Saga 和非空 Profile 字段。每个 projection key 带 revision 与 source hash。SQL 搜索和向量命中在返回前都会重新核验来源、职责、Node 归属和字段输入是否仍为当前值。

`memoryVectorProjection.js` 为每次 upsert/delete 保存租约、尝试次数和 acknowledged receipt。Chroma 使用独立 collection `memory_constellations_verified`；远端对象的 `projection_key / revision / source_hash` 必须与 SQL manifest 一致。查询结果也会再次按本地 receipt 过滤。

`memoryReleaseGate.js` 的流程是：

1. `prepare`：SQL manifest 完整、所有 receipt 完成、远端 metadata 逐项一致；
2. `activate`：manifest digest 未变化时才把 requested mode 设为 verified；
3. 消费：`memoryReadMode.get()` 每次确认 release 仍 ready；若 requested=verified 但门禁失效，则 effective=`blocked`，读取接口 fail-closed；
4. `rollback`：只有显式 rollback 才恢复 legacy，不删除现代发布历史。

`memoryChatPacket.js` 最终生成有长度上限并带 revision/input hash 的注入包。`/api/recall` 对 SQL 与向量各自扩展候选，再用 ACT-R 激活度（Fan Effect + 基础激活度幂律衰减 + 孤岛盲盒双轨混排）与 reciprocal-rank fusion 统一排序；语义候选不再因 SQL 先占满 limit 被整体否决。向量默认最多等待 600ms，可配置在 100–5000ms；不可达时仍返回 SQL 候选。maintenance running 只描述写入链；只有有效 read mode 为 verified 才表示聊天消费者正在读取现代发布物。

## ACT-R 记忆激活与双轨混排（v129）

`memoryActivation.js` 把认知心理学 ACT-R 的联想扇形效应（Fan Effect）与基础激活度（Base-Level Activation）接入 `memorySearchProjection.js` 与 `librarian.js`：

1. **状态隔离**：激活账本独立存储在 `memory_activation_stats`（`kind`, `object_id`, `access_count`, `recent_timestamps_json` 定长 10 个时间戳, `last_activated_at`, `last_activation_source`），不修改权威发布内容、revision 或 input hash，只读维护 Worker 不感知也不会因激活统计而重建投影。
2. **扇形效应（Fan Effect）**：词元权重按 `0.25 + 4.25 * (max(0.05, s_max - ln(1 + df)) / s_max)^1.6` 压制高频泛词，实体权重按 `1 / (1 + 0.65 * ln(1 + fan))` 削弱中心泛化实体的联想辐射，让稀有专属词与低频实体主导联想推力。
3. **幂律间隔衰减与近因归一化**：按 `B(m) = ln(birth_anchor * t_birth^-0.5 + sum(t_i^-0.5) + Petrov_tail)` 计算基础激活，通过 Sigmoid 映射到 `A_norm ∈ [0, 1]`，并以有界乘法 `R(m) * (1 + gamma * A_norm)` 调制相关性分，取代会与 `B(m)` 诞生先验叠加的独立加性时间加分（显式日期/时间查询时仍保留精确时间优先）。
4. **切断复读机马太效应（双零开销记账点 + 分级冷却）**：
   - 自动浮现（`POST /api/recall`、`formatHybridContext`、`formatForContext`）只读取排序，**绝不递增** `access_count` 或写入激活时间戳；
   - **记账点 A**：Companion 主动调用 `recall_memory` / `browse_memories` 命中返回条目时记录有效激活（同条目 **30 分钟**冷却，不被记账点 B 的长冷却误拦）；
   - **记账点 B**：`POST /api/recall` 在内存会话缓存本次注入的自动回忆候选；当 `POST /api/messages` 写入 AI 回复或显式调用 `POST /api/recall/confirm` 时，先做毫秒级低扇形稀有词指纹匹配，未直接命中再在 `setImmediate` 后台把回复按自然段/长句切分（过滤短语气词），与未命中候选通过本地 `/embed_batch` 取分段最大余弦相似度 `>= 0.75` 时记录一次真实引用激活（同条目 **6 小时**冷却，避免单次长聊反复刷权）。
5. **孤岛盲盒双轨、返回抑制 IOR、轻量 MMR 与显著性先验**：
   - **返回抑制（IOR）**：无表改动，在内存按 `chat_id` 维护最近 4 轮自动浮现环形缓冲（45 分钟 TTL），按 `0.60 / 0.75 / 0.85 / 0.92` 温和衰减连续复现（显式日期与精确事实问句自动豁免）；
   - **轻量 MMR**：在选槽阶段基于扇形加权词元 Jaccard 与主实体重合度做贪心多样性挑选，防止近义碎片垄断上下文名额（枚举与偏好画像问句自动豁免）；
   - **显著性（Salience）**：结合 `emotional_weight`、`priority='high'` 及纠错来源调高高权重记忆的诞生先验；
   - **盲盒与回滚开关**：常规对话轮次固定保留 1 个低激活席位（`access_count <= 1` 且满足基本相关门槛，叠加少量高斯噪声）；遇到显式日期查询或严格字符预算仅剩 1 席时自动让渡。`user_settings.memory_actr_mode` 支持 `'off' | 'shadow' | 'on'`（v129 迁移默认 `'on'`）以便随时回滚。

## 派生状态健康与确定性修复

`memoryDerivedStateHealth.js` 把本地投影新鲜度、Scribe/job 积压、过期租约、向量 receipt 和 legacy FTS（仅 legacy 模式）汇总为三态：

- `healthy`：已检查范围与权威发布物一致；
- `drift`：检查成功但发现可定位的不一致；
- `unverifiable`：依赖不可达或无法可靠完成检查，不能当成健康。

本地 receipt/manifest blocker 与聊天读模式无关：即使当前读取 legacy，账目不齐仍报告 drift。报告同时声明 coverage 边界；它验证结构、新鲜度和派生一致性，不验证正文语义、模型判断质量或未知的设计缺口。

旧兼容纠错链以 `source_msg_ids_json` 保存纠错发生时的来源快照，并用独立 `feedback_applied_at` 保证同源降权最多应用一次。`status` 只保留纠错合并生命周期，不能再兼任“反馈已处理”标记。v120 以前的历史记录迁移时标记为已处理，避免升级后重复降权。

`memoryVectorProjection.js` 同时核验 upsert 和 delete receipt，并分页列出 verified 专用 collection 的 ID，因此能发现远端缺失、metadata 陈旧、应删除仍存在以及无本地来源的多余向量。release prepare 会阻止过期租约、未完成 receipt 和正在运行的维护批次；prepare 结果在激活前还有短时有效期。

`memoryProjectionReconciler.js` 只从活跃 Fragment 证据、旧 ID 账本、Active Possessions、Episode、Saga、Profile publication 重建 SQL 搜索投影，再按 revision/source hash 安排向量操作。它不调用模型，也不从旧 FTS 或旧向量库反向制造事实。修复命令默认 dry-run，必须显式 `--execute` 才写入。

旧 FTS 和现代检索不会合并为双权威：legacy 模式下检查并以 active Fragment/legacy Memory 重建旧 FTS；modern 模式下旧索引标记为不适用，正式读取只由发布物、SQL 投影、向量 receipt 和 release gate 决定。

## 当前边界

公共控制面与虚构数据回归已实现，维护者参考部署也已实际完成自己的 verified 消费切换；默认安装不会自动继承该状态。仍未完成：正式关系发布、Status 重要经历沉降的完整验收、Macro Insight 真实聊天路由、每周健康检查的自动调度、月度复核、assistant 长期演化 PT，以及其他具体部署的旧数据全量回补和自然聊天最终验收。
