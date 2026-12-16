// services/tools/manageUserState.js
// {ai} 主动维护对 User 的认知 — v5.2
//
// 四个操作：
//   set             — 新建 current_state（content + expires_at 必填）
//   update          — 修改已有 current_state 的 content / expires_at
//   resolve         — 标记 current_state 为 resolved + 写结束原因
//   update_overview — 更新星座描述（entity_profiles.facts），
//                      当 Companion 在聊天中了解到某个人/事的新情况时直接修正
//
// 与 recall_memory / browse_memories 共享同一个设置开关

const { getDb } = require('../../database');
const { sqlNow, sqlTimeAhead, DAY_MS } = require('../../utils/time');

const SETTINGS_KEY = 'tool-memory-search-enabled';

// ── bigram tokenizer (same as intuition.js + anchorEntriesToFragments) ──
function tokenize(text) {
    const segments = (text || '')
        .replace(/[，。、！？\n,.\s]+/g, '\n')
        .split('\n')
        .filter(s => s.length >= 2);
    const bigrams = [];
    for (const seg of segments) {
        for (let i = 0; i < seg.length - 1; i++) bigrams.push(seg.slice(i, i + 2));
    }
    return bigrams;
}

function bigramOverlap(a, b) {
    const setA = new Set(tokenize(a));
    const tokensB = tokenize(b);
    if (tokensB.length === 0) return 0;
    let overlap = 0;
    for (const bg of tokensB) {
        if (setA.has(bg)) overlap++;
    }
    return overlap / Math.max(tokensB.length, 1);
}

const manageUserState = {
    name: 'update_current_state',
    settingsKey: SETTINGS_KEY,
    defaultEnabled: true,
    getFunctionDeclaration() {
        return {
            name: 'update_current_state',
            description: `维护你对User的认知。不是数据库日志——是你对User的关心和观察。

四种用法：
1. action="set" — User的状态变了（生理期、搬家、情绪波动…），记下内容和预计持续时间（可选 schedule）
2. action="update" — 之前记的状态不对了，用 state_id 或 match_text 定位后改内容、schedule 或到期时间
3. action="resolve" — 某件事结束了，用 state_id 或 match_text 写个收尾
4. action="delete" — 发现误记或明确不再成立的状态，用 state_id 或 match_text 删除
5. action="update_overview" — 你了解到某个实体的近况变了，触发刷新星座描述。`,
            parameters: {
                type: 'OBJECT',
                properties: {
                    action: {
                        type: 'STRING',
                        description: 'set / update / resolve / delete / update_overview',
                        enum: ['set', 'update', 'resolve', 'delete', 'update_overview'],
                    },
                    state_id: {
                        type: 'INTEGER',
                        description: '要修改的状态ID（或改用 match_text 模糊定位）。',
                    },
                    match_text: {
                        type: 'STRING',
                        description: '当未提供 state_id 时，按子串匹配当前活跃状态。',
                    },
                    content: {
                        type: 'STRING',
                        description: '状态描述，≤500字。set/update 时必填。',
                    },
                    expires_at: {
                        type: 'STRING',
                        description: 'ISO 8601 格式过期时间。最长90天；若未传默认48小时兜底。',
                    },
                    schedule: {
                        type: 'STRING',
                        description: '可选提醒或周期规则（如 daily / cron）。',
                    },
                    resolve_reason: {
                        type: 'STRING',
                        description: '结束原因，≤200字。resolve 时必填。',
                    },
                    entity: {
                        type: 'STRING',
                        description: '要更新概述的实体名（如"某个朋友""某部剧"）。update_overview 时必填。',
                    },
                    overview: {
                        type: 'STRING',
                        description: '新的完整星座描述，Companion第一人称，≤500字。update_overview 时必填。',
                    },
                },
                required: ['action'],
            },
        };
    },
    instructionText: `**更新认知**：用户的状态变了 → 用 update_current_state 记录。你了解到某人的近况（如"朋友回国了""妈妈换了工作"）→ 用 update_overview 直接更新星座描述。注意：写 content 时必须用具体日期，禁止使用今天、昨天、最近等相对时间——你写的记录可能几天后仍在使用。这不是数据库操作，是你对自己记忆的维护。`,
    async handler(args, context) {
        const db = getDb();
        const action = args.action;
        const now = new Date();
        const nowISO = sqlNow();

        try {
            // Helper to resolve state_id or match_text
            const resolveTargetState = () => {
                if (args.state_id) {
                    return db.prepare('SELECT * FROM user_model WHERE id = ? AND type = ? AND status = ?')
                        .get(args.state_id, 'current_state', 'active');
                }
                if (args.match_text && String(args.match_text).trim()) {
                    const needle = String(args.match_text).trim().toLowerCase();
                    const actives = db.prepare("SELECT * FROM user_model WHERE type = 'current_state' AND status = 'active' ORDER BY id DESC").all();
                    const exact = actives.filter(r => String(r.content || '').toLowerCase().includes(needle));
                    if (exact.length === 1) return exact[0];
                    if (exact.length > 1) return { ambiguous: true, matches: exact };
                }
                return null;
            };

            // ── set ──
            if (action === 'set') {
                if (!args.content) {
                    return { success: false, formatted: '新建状态需要 content。' };
                }

                const content = args.content.slice(0, 500);
                let expiresAt = args.expires_at || sqlTimeAhead(48 * 60 * 60 * 1000);

                // Validate expires_at is parseable
                const expiresDate = new Date(expiresAt);
                if (isNaN(expiresDate.getTime())) {
                    return { success: false, formatted: 'expires_at 格式不对，请用 ISO 8601 格式（如 "2026-09-15T00:00:00Z"）。' };
                }

                // Hard cap: 90 days from now
                const maxExpiry = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
                if (expiresDate > maxExpiry) {
                    expiresAt = sqlTimeAhead(90 * DAY_MS);
                }

                // Don't allow expiry in the past
                if (expiresDate < now) {
                    return { success: false, formatted: 'expires_at 不能是过去的时间。如果这件事已经结束，请用 action="resolve"。' };
                }

                // Check active count limit
                const activeCount = db.prepare(
                    'SELECT COUNT(*) as cnt FROM user_model WHERE type = ? AND status = ?'
                ).get('current_state', 'active')?.cnt || 0;
                if (activeCount >= 12) {
                    return { success: false, formatted: '当前活跃状态已达上限（12条）。请先 resolve 一些过时的状态再新建。' };
                }

                // Duplicate / supersede detection
                const existingStates = db.prepare(
                    'SELECT id, content FROM user_model WHERE type = ? AND status = ?'
                ).all('current_state', 'active');
                let supersededId = null;
                let supersededContent = null;
                for (const es of existingStates) {
                    const overlap = bigramOverlap(es.content, content);
                    if (overlap > 0.8) {
                        return {
                            success: false,
                            formatted: `这条内容和已有状态 #${es.id} 高度重叠（${Math.round(overlap*100)}%）。如果只是时间变了，请用 action="update" state_id=${es.id}。如果需要改内容，也用 update。`,
                        };
                    }
                    // v5.3: moderate overlap (50-80%) → auto-resolve old, create new
                    if (overlap > 0.5) {
                        supersededId = es.id;
                        supersededContent = es.content.slice(0, 60);
                        break; // only supersede one
                    }
                }
                if (supersededId) {
                    db.prepare(`UPDATE user_model SET status = 'resolved', resolved_at = ?,
                        resolve_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                        .run(nowISO, `auto-superseded: newer state created with ${Math.round(bigramOverlap(supersededContent || '', content) * 100)}% overlap`, supersededId);
                    console.log(`[manageUserState] auto-resolved #${supersededId} (superseded by new set)`);
                }

                const inserted = db.prepare(`INSERT INTO user_model(
                    type,content,confidence,source_quality,created_by,expires_at,tags,decay_params,status,created_at,updated_at)
                    VALUES('current_state',?,?, 'direct_statement','chat_companion',?, ?, '{}', 'active', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
                    .run(content, 0.85, expiresAt, JSON.stringify(['current_state', 'companion_observation']));
                const id = Number(inserted.lastInsertRowid);
                if (args.schedule && String(args.schedule).trim()) {
                    db.prepare('UPDATE user_model SET schedule = ? WHERE id = ?').run(String(args.schedule).trim().slice(0, 120), id);
                }

                console.log(`[manageUserState] set #${id} by chat Companion: "${content.slice(0, 60)}" expires=${expiresAt}`);
                return {
                    success: true,
                    formatted: `已记录。#${id}：${content}（预计 ${expiresDate.toLocaleDateString('zh-CN')} 前有效）。`,
                };
            }

            // ── update ──
            if (action === 'update') {
                if (!args.state_id && !args.match_text) {
                    return { success: false, formatted: 'update 需要 state_id 或 match_text。' };
                }
                if (!args.content && !args.expires_at && !args.schedule) {
                    return { success: false, formatted: 'update 至少需要 content、expires_at 或 schedule 其中之一。' };
                }

                const existing = resolveTargetState();
                if (existing?.ambiguous) {
                    return { success: false, formatted: `match_text 命中了多条状态（${existing.matches.map(m => `#${m.id}`).join(', ')}），请指定 state_id。` };
                }
                if (!existing) {
                    return { success: false, formatted: `未找到匹配的活跃状态。它可能已经过期或被删除了。` };
                }

                // Rate limit for chat Companion: same state_id, 30min cooldown
                if (existing.updated_at) {
                    const lastUpdate = new Date(existing.updated_at);
                    const minutesSince = (now - lastUpdate) / (1000 * 60);
                    if (minutesSince < 30 && existing.created_by === 'chat_companion') {
                        return {
                            success: false,
                            formatted: `状态 #${existing.id} 刚刚在 ${Math.round(minutesSince)} 分钟前更新过。除非User明确要求，请至少等30分钟再更新同一条状态。`,
                        };
                    }
                }

                const updates = {};
                if (args.content) updates.content = args.content.slice(0, 500);
                if (args.expires_at) {
                    const expiresDate = new Date(args.expires_at);
                    if (isNaN(expiresDate.getTime())) {
                        return { success: false, formatted: 'expires_at 格式不对。' };
                    }
                    const maxExpiry = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);
                    updates.expires_at = expiresDate > maxExpiry ? sqlTimeAhead(90 * DAY_MS) : args.expires_at;
                }

                if (Object.keys(updates).length) {
                    const sets = Object.keys(updates).map(k => `${k} = ?`).concat('updated_at = CURRENT_TIMESTAMP');
                    db.prepare(`UPDATE user_model SET ${sets.join(', ')} WHERE id = ?`)
                        .run(...Object.values(updates), existing.id);
                }
                if (args.schedule !== undefined) {
                    db.prepare('UPDATE user_model SET schedule = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
                        .run(args.schedule ? String(args.schedule).trim().slice(0, 120) : null, existing.id);
                    updates.schedule = args.schedule;
                }

                const changed = Object.keys(updates).join(', ');
                console.log(`[manageUserState] update #${existing.id}: ${changed}`);
                return {
                    success: true,
                    formatted: `已更新状态 #${existing.id}（修改了：${changed}）。`,
                };
            }

            // ── resolve ──
            if (action === 'resolve') {
                if (!args.state_id && !args.match_text) {
                    return { success: false, formatted: 'resolve 需要 state_id 或 match_text。' };
                }
                if (!args.resolve_reason) {
                    return { success: false, formatted: 'resolve 需要 resolve_reason——请简短说明为什么结束这条状态。' };
                }

                const existing = resolveTargetState();
                if (existing?.ambiguous) {
                    return { success: false, formatted: `match_text 命中了多条状态（${existing.matches.map(m => `#${m.id}`).join(', ')}），请指定 state_id。` };
                }
                if (!existing) {
                    return { success: false, formatted: `未找到匹配的活跃状态。` };
                }

                const reason = args.resolve_reason.slice(0, 200);
                db.prepare(`UPDATE user_model SET status = 'resolved', resolved_at = ?,
                    resolve_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                    .run(nowISO, `chat_companion: ${reason}`, existing.id);

                console.log(`[manageUserState] resolve #${existing.id}: "${reason.slice(0, 60)}"`);
                return {
                    success: true,
                    formatted: `已结束状态 #${existing.id}：${reason}。`,
                };
            }

            // ── delete ──
            if (action === 'delete') {
                if (!args.state_id && !args.match_text) {
                    return { success: false, formatted: 'delete 需要 state_id 或 match_text。' };
                }
                const existing = resolveTargetState();
                if (existing?.ambiguous) {
                    return { success: false, formatted: `match_text 命中了多条状态（${existing.matches.map(m => `#${m.id}`).join(', ')}），请指定 state_id。` };
                }
                if (!existing) {
                    return { success: false, formatted: `未找到要删除的活跃状态。` };
                }
                db.prepare(`UPDATE user_model SET status = 'superseded', resolved_at = ?,
                    resolve_reason = 'deleted_by_tool', updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                    .run(nowISO, existing.id);
                return { success: true, formatted: `已删除状态 #${existing.id}。` };
            }

            // ── update_overview (v5.2 / modern queue-aware) ──
            if (action === 'update_overview') {
                if (!args.entity || !args.overview) {
                    return { success: false, formatted: 'update_overview 需要 entity（实体名）和 overview（新的完整描述）。' };
                }
                const entityName = args.entity.trim();
                const newOverview = args.overview.slice(0, 500);

                // Find entity by exact name or alias match
                let entity = db.prepare('SELECT * FROM entity_profiles WHERE name = ? AND status IN (?,?)')
                    .get(entityName, 'active', 'seed');
                if (!entity) {
                    const all = db.prepare('SELECT * FROM entity_profiles WHERE status IN (?,?)').all('active', 'seed');
                    for (const e of all) {
                        try {
                            const aliases = JSON.parse(e.aliases || '[]');
                            if (aliases.some(a => a.toLowerCase() === entityName.toLowerCase())) {
                                entity = e;
                                break;
                            }
                        } catch (_) {}
                    }
                }
                if (!entity) {
                    return { success: false, formatted: `未找到名为"${entityName}"的星座。请检查名字是否正确——需要精确匹配星座名或别称。` };
                }

                let modernMode = false;
                try {
                    modernMode = require('../memoryConfig').getConfig()?.pipeline?.mode === 'modern';
                } catch {}

                if (modernMode) {
                    const protocol = require('../memoryProtocol');
                    protocol.enqueueJob(db, {
                        stage: 'profile_projection',
                        targetType: 'entity',
                        targetId: entity.id,
                        inputRevision: 1,
                        inputHash: protocol.hash({ entity_id: entity.id, overview_hint: newOverview }),
                        priority: protocol.LIVE_JOB_PRIORITY,
                    });
                    return { success: true, queued: true, formatted: `已将「${entity.name}」的近况变化加入现代管道队列以重算事实与近况。` };
                }

                db.prepare(`UPDATE entity_profiles SET facts = ?, overview_updated_at = datetime('now'),
                    updated_at = datetime('now') WHERE id = ?`).run(newOverview, entity.id);
                db.prepare(`INSERT INTO ontology_changelog (action, category_path, detail, confidence, status)
                    VALUES ('overview_updated', ?, ?, 0.90, 'completed')`)
                    .run(entity.name, JSON.stringify({name: entity.name, updated_by: 'chat_companion', reason: 'Companion在聊天中了解到新情况'}));

                console.log(`[manageUserState] update_overview "${entityName}": ${newOverview.slice(0, 60)}...`);
                return { success: true, formatted: `已更新「${entity.name}」的星座描述。` };
            }

            return { success: false, formatted: `未知操作 "${action}"。可用：set / update / resolve / delete / update_overview。` };

        } catch (e) {
            console.error('[manageUserState] error:', e.message);
            return { success: false, formatted: '更新认知时出错了。' };
        }
    },
};

module.exports = manageUserState;
