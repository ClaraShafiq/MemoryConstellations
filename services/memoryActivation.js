'use strict';

// =================================================================
// ACT-R Memory Activation, Fan Effect & Dual-Track Blind Box Ranking
// =================================================================
// 1. 激活状态独立存储在 memory_activation_stats 表，不污染记忆正文或发布哈希。
// 2. 被动召回（/api/recall 或上下文注入）绝不记账，切断“复读机马太效应”。
// 3. 仅在主动工具检索命中（记账点 A）或回复确认后命中低扇形稀有词指纹 /
//    分段本地向量最大余弦 >= 0.75（记账点 B）时记录有效激活时间戳。
// 4. user_settings.memory_actr_mode 支持 'off' | 'shadow' | 'on' 一键回滚。

const SETTING_MODE = 'memory_actr_mode';
const VALID_KINDS = Object.freeze([
    'claim', 'fragment', 'episode', 'saga', 'profile', 'possession', 'collection', 'memory',
]);
const MAX_RECENT_TIMESTAMPS = 10;
const ACTIVATION_COOLDOWN_MS = 30 * 60 * 1000;
const REPLY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const IOR_DECAYS = Object.freeze([0.60, 0.75, 0.85, 0.92]);
const EXPOSURE_RING_TURNS = 4;
const EXPOSURE_RING_TTL_MS = 45 * 60 * 1000;
const MMR_LAMBDA = 0.72;
const SALIENCE_SCORE_FLOOR = 0.94;
const SALIENCE_SCORE_MAX = 1.08;
const RECALL_SESSION_TTL_MS = 15 * 60 * 1000;
const DECAY_EXPONENT = 0.5;
const MIN_AGE_DAYS = 1 / 24;
const BIRTH_PRIOR_WEIGHT = 0.55;
const BIRTH_ANCHOR_WEIGHT = 0.35;
const ACTR_SIGMOID_SLOPE = 0.85;
const ACTR_SIGMOID_OFFSET = 0.80;
const ACTR_GAMMA = 0.55;
const VECTOR_SIMILARITY_THRESHOLD = 0.75;
const MAX_REPLY_VECTOR_SEGMENTS = 12;
const ISLAND_MAX_ACCESS_COUNT = 1;
const ISLAND_NOISE_SIGMA = 0.35;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_activation_stats (
    kind TEXT NOT NULL CHECK(kind IN ('claim','fragment','episode','saga','profile','possession','collection','memory')),
    object_id INTEGER NOT NULL CHECK(object_id > 0),
    access_count INTEGER NOT NULL DEFAULT 0 CHECK(access_count >= 0),
    recent_timestamps_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(recent_timestamps_json)),
    last_activated_at INTEGER,
    last_activation_source TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, object_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_activation_lookup
    ON memory_activation_stats(kind, object_id);
`;

const readyCache = new WeakMap();
const recallSessionCache = new WeakMap();
const exposureRingCache = new WeakMap();

const GENERIC_FINGERPRINT_STOP = new Set([
    'user', 'assistant', 'the', 'and', 'for', 'that', 'with', 'from', 'this',
    'have', 'has', 'had', 'was', 'were', 'are', 'not', 'but', 'you', 'your',
    'our', 'they', 'them', 'their', 'just', 'into', 'over', 'after', 'before',
    'near', 'will', 'would', 'could', 'should', 'about', 'what', 'when', 'where',
    'which', 'there', 'here', 'been', 'also', 'very',
    '我们', '你们', '他们', '她们', '自己', '这个', '那个',
    '这些', '那些', '什么', '怎么', '为什么', '可以', '不能', '应该', '觉得', '知道',
    '喜欢', '不喜', '今天', '明天', '昨天', '现在', '最近', '以前', '之前', '时候',
    '事情', '东西', '地方', '一下', '一点', '有点', '真的', '其实', '已经', '正在',
    '还是', '不是', '就是', '因为', '所以', '但是', '如果', '可以做', '不知道', '不确定',
    '记不得', '还记得',
]);

const FILLER_SEGMENT_RE = /^(?:哼|哈+|嗯+|哦+|噢+|啊+|唉+|切|啧+|喂|行吧|好吧|好啦|行了|知道了|听见了|明白|收到|ok|okay|yes|no|sure|alright)+$/iu;

function isDb(db) {
    return !!db && typeof db.prepare === 'function' && db.open !== false;
}

function tableExists(db, tableName) {
    if (!isDb(db)) return false;
    try {
        return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
    } catch (_) {
        return false;
    }
}

function tableReady(db) {
    if (!isDb(db)) return false;
    if (readyCache.get(db) === true) return true;
    const exists = tableExists(db, 'memory_activation_stats');
    if (exists) readyCache.set(db, true);
    return exists;
}

function mode(db, overrideMode = null) {
    if (overrideMode === 'off' || overrideMode === 'shadow' || overrideMode === 'on') return overrideMode;
    if (!tableReady(db)) return 'off';
    try {
        const raw = db.prepare('SELECT setting_value FROM user_settings WHERE setting_key=?')
            .get(SETTING_MODE)?.setting_value;
        if (raw == null || String(raw).trim() === '') return 'on';
        const val = String(raw).trim().toLowerCase();
        if (['off', '0', 'false', 'disabled', 'no'].includes(val)) return 'off';
        if (val === 'shadow') return 'shadow';
        return 'on';
    } catch (_) {
        return 'on';
    }
}

function rankingEnabled(db, overrideMode = null) {
    return mode(db, overrideMode) === 'on';
}

function accountingEnabled(db, overrideMode = null) {
    const current = mode(db, overrideMode);
    return current === 'on' || current === 'shadow';
}

function parseTimestampMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    if (!value) return null;
    const str = String(value).trim();
    if (!str) return null;
    if (/^\d{10,13}$/.test(str)) {
        const n = Number(str);
        return str.length === 10 ? n * 1000 : n;
    }
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(str)
        ? `${str}T12:00:00Z`
        : str.includes('T') ? str : `${str.replace(' ', 'T')}Z`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function seedInitialClicks(db, { now = Date.now() } = {}) {
    if (!tableReady(db) || !tableExists(db, 'memory_fragments')) return { seeded: 0 };
    try {
        const cols = new Set(db.prepare('PRAGMA table_info(memory_fragments)').all().map(r => r.name));
        if (!cols.has('access_count')) return { seeded: 0 };
        const rows = db.prepare(`
            SELECT id, access_count, last_accessed_at, created_at
            FROM memory_fragments
            WHERE access_count > 0
        `).all();
        if (!rows.length) return { seeded: 0 };
        const insert = db.prepare(`
            INSERT OR IGNORE INTO memory_activation_stats
                (kind, object_id, access_count, recent_timestamps_json, last_activated_at, last_activation_source, updated_at)
            VALUES ('fragment', ?, ?, ?, ?, 'manual_ui', ?)
        `);
        let seeded = 0;
        for (const row of rows) {
            const count = Math.max(1, Math.min(100, Number(row.access_count) || 1));
            const ts = parseTimestampMs(row.last_accessed_at || row.created_at) || now;
            seeded += insert.run(Number(row.id), count, JSON.stringify([ts]), ts, now).changes;
        }
        return { seeded };
    } catch (_) {
        return { seeded: 0 };
    }
}

function migrate(db) {
    db.exec(SCHEMA);
    const seeded = seedInitialClicks(db);
    if (tableExists(db, 'user_settings')) {
        db.prepare('INSERT OR IGNORE INTO user_settings (setting_key, setting_value) VALUES (?, ?)')
            .run(SETTING_MODE, 'on');
    }
    readyCache.set(db, true);
    return seeded;
}

// =================================================================
// 一、分词与扇形效应（Fan Effect）
// =================================================================

function extractTerms(text) {
    const result = new Set();
    for (const run of String(text || '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []) {
        if (/^[\u3400-\u9fff]+$/.test(run)) {
            for (let i = 0; i + 1 < run.length; i++) result.add(run.slice(i, i + 2));
            if (run.length < 2) result.add(run);
        } else {
            result.add(run);
            for (const part of run.match(/[\u3400-\u9fff]+|[a-z0-9_]+/g) || []) {
                if (/^[\u3400-\u9fff]+$/.test(part)) {
                    for (let i = 0; i + 1 < part.length; i++) result.add(part.slice(i, i + 2));
                } else {
                    result.add(part);
                }
            }
        }
    }
    return [...result].filter(t => t.length >= 2 && !GENERIC_FINGERPRINT_STOP.has(t));
}

function termFanWeight(df, totalDocs = 1000) {
    const docs = Math.max(20, Number(totalDocs) || 20);
    const freq = Math.max(0, Number(df) || 0);
    const sMax = Math.log(docs + 2);
    const sTerm = Math.max(0.05, sMax - Math.log(1 + freq));
    const ratio = Math.min(1, Math.max(0, sTerm / sMax));
    return 0.25 + 4.25 * Math.pow(ratio, 1.6);
}

function computeDocTermStats(docsTexts, tokens) {
    const unique = [...new Set((tokens || []).filter(Boolean))];
    const totalDocs = Math.max(1, Array.isArray(docsTexts) ? docsTexts.length : 1);
    const frequencies = {};
    for (const token of unique) frequencies[token] = 0;
    for (const text of docsTexts || []) {
        const compact = compactLower(text);
        if (!compact) continue;
        for (const token of unique) {
            if (compact.includes(token)) frequencies[token] += 1;
        }
    }
    return { documents: totalDocs, frequencies };
}

function entityFanWeight(fanCount) {
    const fan = Math.max(0, Number(fanCount) || 0);
    return 1 / (1 + 0.65 * Math.log(1 + fan));
}

function loadEntityFanMap(db, entityIds) {
    const map = new Map();
    if (!isDb(db) || !Array.isArray(entityIds) || !entityIds.length) return map;
    const ids = [...new Set(entityIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return map;
    const marks = ids.map(() => '?').join(',');
    for (const id of ids) map.set(id, 0);

    try {
        if (tableExists(db, 'fragment_entities')) {
            const rows = db.prepare(`
                SELECT entity_id, COUNT(DISTINCT fragment_id) AS cnt
                FROM fragment_entities
                WHERE entity_id IN (${marks})
                GROUP BY entity_id
            `).all(...ids);
            for (const r of rows) map.set(Number(r.entity_id), (map.get(Number(r.entity_id)) || 0) + (Number(r.cnt) || 0));
        }
        if (tableExists(db, 'entity_profiles')) {
            const rows = db.prepare(`
                SELECT id, COALESCE(fragment_count, 0) AS cnt
                FROM entity_profiles
                WHERE id IN (${marks})
            `).all(...ids);
            for (const r of rows) {
                const cur = map.get(Number(r.id)) || 0;
                if (cur === 0 && Number(r.cnt) > 0) map.set(Number(r.id), Number(r.cnt));
            }
        }
    } catch (_) {}
    return map;
}

// =================================================================
// 二、ACT-R 基础激活度（Base-Level Activation）
// =================================================================

function computeSalience({
    emotionalWeight = null,
    emotional_weight = null,
    priority = null,
    source = null,
    type = null,
    isCorrection = false,
} = {}) {
    const rawEw = emotional_weight ?? emotionalWeight;
    const ew = rawEw == null || !Number.isFinite(Number(rawEw))
        ? 0.5
        : Math.min(1, Math.max(0, Number(rawEw)));
    const correction = Boolean(isCorrection || source === 'chat_correction' || type === 'correction');
    const highPriority = Boolean(priority === 'high' || correction);
    const birthFactor = Math.min(1.35, Math.max(0.70, 1.0 + 0.55 * (ew - 0.5) + (highPriority ? 0.25 : 0)));
    const salienceBoost = Math.min(1, ew + (highPriority ? 0.20 : 0));
    const scoreFactor = Math.min(SALIENCE_SCORE_MAX, Math.max(SALIENCE_SCORE_FLOOR, SALIENCE_SCORE_FLOOR + 0.14 * salienceBoost));
    return { ew, highPriority, correction, birthFactor, scoreFactor };
}

function loadFragmentSalienceMap(db, items) {
    const out = new Map();
    if (!isDb(db) || !Array.isArray(items) || !items.length || !tableExists(db, 'memory_fragments')) return out;
    const ids = [...new Set(
        items
            .filter(item => (item?.kind || item?.target_type || item?.source_table) === 'fragment')
            .map(item => Number(item?.id ?? item?.target_id ?? item?.object_id))
            .filter(id => Number.isSafeInteger(id) && id > 0)
    )];
    if (!ids.length) return out;
    try {
        const marks = ids.map(() => '?').join(',');
        const rows = db.prepare(`
            SELECT id, emotional_weight, priority, source, type
            FROM memory_fragments
            WHERE id IN (${marks})
        `).all(...ids);
        for (const r of rows) {
            out.set(Number(r.id), {
                emotionalWeight: r.emotional_weight,
                priority: r.priority || null,
                source: r.source || null,
                type: r.type || null,
            });
        }
    } catch (_) {}
    return out;
}

function computeBaseLevelActivation({
    accessCount = 0,
    timestamps = [],
    createdAt = null,
    nowMs = Date.now(),
    d = DECAY_EXPONENT,
    salience = null,
} = {}) {
    const n = Math.max(0, Math.floor(Number(accessCount) || 0));
    const createdMs = parseTimestampMs(createdAt);
    const birthAgeDays = createdMs
        ? Math.max(MIN_AGE_DAYS, (nowMs - createdMs) / 86400000)
        : 180;
    const salFactor = salience && typeof salience === 'object' && Number.isFinite(salience.birthFactor)
        ? salience.birthFactor
        : computeSalience(salience || {}).birthFactor;

    const validTs = (Array.isArray(timestamps) ? timestamps : [])
        .map(parseTimestampMs)
        .filter(ts => ts !== null && ts <= nowMs + 60000)
        .sort((a, b) => b - a)
        .slice(0, MAX_RECENT_TIMESTAMPS);

    if (n === 0 || validTs.length === 0) {
        return Math.log(Math.max(1e-6, BIRTH_PRIOR_WEIGHT * salFactor * Math.pow(birthAgeDays, -d)));
    }

    let recentSum = 0;
    for (const ts of validTs) {
        const ageDays = Math.max(MIN_AGE_DAYS, (nowMs - ts) / 86400000);
        recentSum += Math.pow(ageDays, -d);
    }

    const k = validTs.length;
    let tailSum = 0;
    const oldestRecordedDays = Math.max(MIN_AGE_DAYS, (nowMs - validTs[k - 1]) / 86400000);
    const lifetimeDays = Math.max(
        oldestRecordedDays + MIN_AGE_DAYS,
        birthAgeDays,
        oldestRecordedDays * (n / k)
    );

    if (n > k) {
        const span = Math.max(MIN_AGE_DAYS, lifetimeDays - oldestRecordedDays);
        tailSum = ((n - k) * (Math.pow(lifetimeDays, 1 - d) - Math.pow(oldestRecordedDays, 1 - d)))
            / ((1 - d) * span);
    }

    const birthAnchor = BIRTH_ANCHOR_WEIGHT * salFactor * Math.pow(Math.max(birthAgeDays, oldestRecordedDays), -d);
    return Math.log(Math.max(1e-6, recentSum + Math.max(0, tailSum) + birthAnchor));
}

function normalizeActivation(baseLevel) {
    if (!Number.isFinite(baseLevel)) return 0;
    return 1 / (1 + Math.exp(-ACTR_SIGMOID_SLOPE * (baseLevel + ACTR_SIGMOID_OFFSET)));
}

function normalizeKind(kind) {
    const k = String(kind || '').trim();
    return VALID_KINDS.includes(k) ? k : null;
}

function loadActivationMap(db, items) {
    const out = new Map();
    if (!tableReady(db) || !Array.isArray(items) || !items.length) return out;
    const byKind = new Map();
    for (const item of items) {
        const kind = normalizeKind(item?.kind || item?.target_type || item?.source_table);
        const id = Number(item?.id ?? item?.target_id ?? item?.object_id);
        if (!kind || !Number.isSafeInteger(id) || id <= 0) continue;
        if (!byKind.has(kind)) byKind.set(kind, new Set());
        byKind.get(kind).add(id);
    }
    try {
        for (const [kind, idSet] of byKind) {
            const ids = [...idSet];
            const marks = ids.map(() => '?').join(',');
            const rows = db.prepare(`
                SELECT object_id, access_count, recent_timestamps_json, last_activated_at
                FROM memory_activation_stats
                WHERE kind = ? AND object_id IN (${marks})
            `).all(kind, ...ids);
            for (const row of rows) {
                let timestamps = [];
                try {
                    const parsed = JSON.parse(row.recent_timestamps_json || '[]');
                    if (Array.isArray(parsed)) timestamps = parsed.map(Number).filter(Number.isFinite);
                } catch (_) {}
                out.set(`${kind}:${row.object_id}`, {
                    accessCount: Math.max(0, Number(row.access_count) || 0),
                    timestamps,
                    lastActivatedAt: row.last_activated_at ? Number(row.last_activated_at) : null,
                });
            }
        }
    } catch (_) {}
    return out;
}

function scoreActivationForItem(stat, createdAt, { nowMs = Date.now(), gamma = ACTR_GAMMA, salience = null } = {}) {
    const accessCount = stat?.accessCount || 0;
    const timestamps = stat?.timestamps || [];
    const sal = salience && typeof salience === 'object' && Number.isFinite(salience.birthFactor)
        ? salience
        : computeSalience(salience || {});
    const baseLevel = computeBaseLevelActivation({
        accessCount,
        timestamps,
        createdAt,
        nowMs,
        salience: sal,
    });
    const norm = normalizeActivation(baseLevel);
    return {
        accessCount,
        baseLevel,
        norm,
        multiplier: 1 + gamma * norm,
        salience: sal,
    };
}

// =================================================================
// 2.5 无表内存 4 轮返回抑制（IOR）+ 轻量扇形加权 MMR
// =================================================================

function recordExposureTurn(db, { chatId = 1, candidates = [], now = Date.now() } = {}) {
    if (!isDb(db) || !Array.isArray(candidates) || !candidates.length) return;
    const cid = Number(chatId) || 1;
    const keys = new Set();
    for (const item of candidates) {
        const kind = normalizeKind(item?.kind || item?.type || item?.target_type || item?.source_table);
        const id = Number(item?.id ?? item?.target_id ?? item?.object_id);
        if (!kind || !Number.isSafeInteger(id) || id <= 0) continue;
        keys.add(`${kind}:${id}`);
        if (kind === 'episode') keys.add(`memory:${id}`);
        if (kind === 'memory') keys.add(`episode:${id}`);
    }
    if (!keys.size) return;
    let ringByChat = exposureRingCache.get(db);
    if (!ringByChat) {
        ringByChat = new Map();
        exposureRingCache.set(db, ringByChat);
    }
    const existing = (ringByChat.get(cid) || []).filter(entry => (now - entry.at) <= EXPOSURE_RING_TTL_MS);
    existing.unshift({ keys, at: now });
    ringByChat.set(cid, existing.slice(0, EXPOSURE_RING_TURNS));
}

function getRecentExposureMap(db, { chatId = 1, turns = EXPOSURE_RING_TURNS, maxAgeMs = EXPOSURE_RING_TTL_MS, now = Date.now() } = {}) {
    const map = new Map();
    if (!isDb(db)) return map;
    const ringByChat = exposureRingCache.get(db);
    if (!ringByChat) return map;
    const cid = Number(chatId) || 1;
    const ring = (ringByChat.get(cid) || []).filter(entry => (now - entry.at) <= maxAgeMs).slice(0, turns);
    ringByChat.set(cid, ring);
    ring.forEach((entry, idx) => {
        const gap = idx + 1;
        for (const k of entry.keys) {
            if (!map.has(k)) map.set(k, gap);
        }
    });
    return map;
}

function iorMultiplier(exposureGap, { exempt = false } = {}) {
    if (exempt) return 1.0;
    const gap = Number(exposureGap);
    if (!Number.isSafeInteger(gap) || gap < 1 || gap > IOR_DECAYS.length) return 1.0;
    return IOR_DECAYS[gap - 1];
}

function isIorExemptQuery(query) {
    const q = String(query || '');
    return /(?:^|\D)(?:19|20)\d{2}(?:\D|$)|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?/.test(q)
        || /(?:多少|多少钱|几号|哪天|几点|地址|电话|评分|几分|哪几[样件个条种]|哪[一二两三四五六七八九十\d]+(?:件|个|样|条|种))/.test(q);
}

function isMmrExemptQuery(query) {
    const q = String(query || '');
    return /(?:^|\D)(?:19|20)\d{2}(?:\D|$)|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?/.test(q)
        || /(?:哪两样|哪几[样件个条种]|哪些|分别是什么|哪[一二两三四五六七八九十\d]+(?:件|个|样|条|种))/.test(q)
        || /饮食偏好|平时.{0,12}(?:喜欢|偏好|不吃|不喝)|(?:喜欢|偏好).{0,12}(?:什么|哪些|哪种|吃)/.test(q);
}

function extractPrimaryEntitySet(entitiesLike) {
    const set = new Set();
    if (!Array.isArray(entitiesLike)) return set;
    for (const entry of entitiesLike) {
        if (typeof entry === 'number' || typeof entry === 'string') {
            const id = Number(entry);
            if (Number.isSafeInteger(id) && id > 0) set.add(id);
            continue;
        }
        if (entry && entry.role !== 'mention' && entry.role !== 'topic') {
            const id = Number(entry.entity_id ?? entry.id);
            if (Number.isSafeInteger(id) && id > 0) set.add(id);
        }
    }
    return set;
}

function fanWeightedJaccard(tokensA, tokensB, termWeights = null) {
    if (!tokensA.size || !tokensB.size) return 0;
    const weightOf = token => {
        if (!termWeights) return 1.0;
        if (typeof termWeights.get === 'function') return Number(termWeights.get(token)) || 1.0;
        return Number(termWeights[token]) || 1.0;
    };
    let intersection = 0;
    let union = 0;
    const all = new Set([...tokensA, ...tokensB]);
    for (const t of all) {
        const w = weightOf(t);
        union += w;
        if (tokensA.has(t) && tokensB.has(t)) intersection += w;
    }
    return union > 0 ? intersection / union : 0;
}

function itemSimilarity(metaA, metaB, { termWeights = null } = {}) {
    const lexSim = fanWeightedJaccard(metaA.tokens, metaB.tokens, termWeights);
    let entityOverlap = 0;
    if (metaA.entities.size && metaB.entities.size) {
        for (const eid of metaA.entities) {
            if (metaB.entities.has(eid)) {
                entityOverlap = 1;
                break;
            }
        }
    }
    return 0.75 * lexSim + 0.25 * entityOverlap;
}

function selectWithMmr(candidates, {
    limit = 8,
    scoreOf = item => Number(item?.fusion_score ?? item?._rrf ?? item?.score ?? 0),
    textOf = item => String(item?.text ?? item?.content ?? ''),
    entitiesOf = item => item?.entity_links || item?.entityIds || [],
    termWeights = null,
    lambda = MMR_LAMBDA,
    exempt = false,
    canTake = null,
} = {}) {
    if (!Array.isArray(candidates) || !candidates.length || limit <= 0) return [];
    const safeLambda = Math.min(1, Math.max(0.1, Number(lambda) || MMR_LAMBDA));
    const metas = candidates.map((item, idx) => ({
        item,
        idx,
        score: Math.max(0, Number(scoreOf(item)) || 0),
        tokens: new Set(extractTerms(stripCandidateMetadata(textOf(item)))),
        entities: extractPrimaryEntitySet(entitiesOf(item)),
    }));
    if (exempt || metas.length <= 2) {
        const picked = [];
        for (const m of metas) {
            if (picked.length >= limit) break;
            if (canTake && !canTake(m.item, picked)) continue;
            picked.push(m.item);
        }
        return picked;
    }

    const maxScore = Math.max(1e-6, ...metas.map(m => m.score));
    const selectedMetas = [];
    const selectedItems = [];
    const remaining = [...metas];

    while (selectedItems.length < limit && remaining.length > 0) {
        let bestPos = -1;
        let bestMmr = -Infinity;
        for (let i = 0; i < remaining.length; i++) {
            const cand = remaining[i];
            if (canTake && !canTake(cand.item, selectedItems)) continue;
            const normScore = cand.score / maxScore;
            let mmrScore = normScore;
            if (selectedMetas.length > 0) {
                let maxSim = 0;
                for (const chosen of selectedMetas) {
                    const sim = itemSimilarity(cand, chosen, { termWeights });
                    if (sim > maxSim) maxSim = sim;
                }
                mmrScore = safeLambda * normScore - (1 - safeLambda) * maxSim;
            }
            if (mmrScore > bestMmr || (mmrScore === bestMmr && bestPos >= 0 && cand.idx < remaining[bestPos].idx)) {
                bestMmr = mmrScore;
                bestPos = i;
            }
        }
        if (bestPos < 0) break;
        const [winner] = remaining.splice(bestPos, 1);
        selectedMetas.push(winner);
        selectedItems.push(winner.item);
    }
    return selectedItems;
}

// =================================================================
// 三、有效激活记账 + 跨请求 Recall Session 关联
// =================================================================

function recordActivation(db, targets, {
    source = 'tool_recall',
    now = Date.now(),
    cooldownMs = ACTIVATION_COOLDOWN_MS,
    overrideMode = null,
} = {}) {
    if (!isDb(db) || db.readonly || !accountingEnabled(db, overrideMode)) {
        return { recorded: 0, cooledDown: 0, skipped: true };
    }
    if (!Array.isArray(targets) || !targets.length) {
        return { recorded: 0, cooledDown: 0, skipped: false };
    }
    const dedup = new Map();
    for (const target of targets) {
        const kind = normalizeKind(target?.kind || target?.target_type || target?.source_table);
        const id = Number(target?.id ?? target?.target_id ?? target?.object_id);
        if (!kind || !Number.isSafeInteger(id) || id <= 0) continue;
        dedup.set(`${kind}:${id}`, { kind, id });
    }
    if (!dedup.size) return { recorded: 0, cooledDown: 0, skipped: false };

    const tsNow = Number.isFinite(Number(now)) ? Math.floor(Number(now)) : Date.now();
    const selectStmt = db.prepare(`
        SELECT access_count, recent_timestamps_json, last_activated_at
        FROM memory_activation_stats
        WHERE kind = ? AND object_id = ?
    `);
    const upsertStmt = db.prepare(`
        INSERT INTO memory_activation_stats
            (kind, object_id, access_count, recent_timestamps_json, last_activated_at, last_activation_source, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(kind, object_id) DO UPDATE SET
            access_count = excluded.access_count,
            recent_timestamps_json = excluded.recent_timestamps_json,
            last_activated_at = excluded.last_activated_at,
            last_activation_source = excluded.last_activation_source,
            updated_at = excluded.updated_at
    `);

    let recorded = 0;
    let cooledDown = 0;
    const run = () => {
        for (const { kind, id } of dedup.values()) {
            const existing = selectStmt.get(kind, id);
            const lastAt = existing?.last_activated_at != null ? Number(existing.last_activated_at) : null;
            if (lastAt !== null && cooldownMs > 0 && tsNow >= lastAt && (tsNow - lastAt) < cooldownMs) {
                cooledDown += 1;
                continue;
            }
            let ring = [];
            if (existing?.recent_timestamps_json) {
                try {
                    const parsed = JSON.parse(existing.recent_timestamps_json);
                    if (Array.isArray(parsed)) ring = parsed.map(Number).filter(Number.isFinite);
                } catch (_) {}
            }
            ring.push(tsNow);
            ring.sort((a, b) => a - b);
            if (ring.length > MAX_RECENT_TIMESTAMPS) {
                ring = ring.slice(ring.length - MAX_RECENT_TIMESTAMPS);
            }
            const nextCount = Math.max(0, Number(existing?.access_count) || 0) + 1;
            upsertStmt.run(kind, id, nextCount, JSON.stringify(ring), tsNow, String(source || 'unknown'), tsNow);
            recorded += 1;
        }
    };

    try {
        if (db.inTransaction) run();
        else db.transaction(run)();
    } catch (e) {
        console.warn('[MemoryActivation] recordActivation 失败:', e.message);
        return { recorded: 0, cooledDown: 0, error: e.message };
    }
    return { recorded, cooledDown, skipped: false };
}

function registerRecallSession(db, { chatId = 1, candidates = [], now = Date.now() } = {}) {
    if (!isDb(db) || !Array.isArray(candidates) || !candidates.length) return;
    const cid = Number(chatId) || 1;
    let sessions = recallSessionCache.get(db);
    if (!sessions) {
        sessions = new Map();
        recallSessionCache.set(db, sessions);
    }
    const clean = candidates
        .map(item => ({
            kind: normalizeKind(item?.kind || item?.type || item?.target_type || item?.source_table),
            id: Number(item?.id ?? item?.target_id ?? item?.object_id),
            text: String(item?.text || '').trim(),
        }))
        .filter(item => item.kind && Number.isSafeInteger(item.id) && item.id > 0 && item.text);
    if (!clean.length) return;
    sessions.set(cid, { candidates: clean, expiresAt: now + RECALL_SESSION_TTL_MS });
}

function consumeRecallSession(db, { chatId = 1, now = Date.now() } = {}) {
    if (!isDb(db)) return [];
    const sessions = recallSessionCache.get(db);
    if (!sessions) return [];
    const cid = Number(chatId) || 1;
    const entry = sessions.get(cid);
    if (!entry) return [];
    sessions.delete(cid);
    if (entry.expiresAt < now) return [];
    return entry.candidates;
}

// =================================================================
// 四、记账点 B：回复后稀有词指纹 + 分段本地向量最大余弦核验
// =================================================================

function compactLower(value) {
    return String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
}

function stripCandidateMetadata(text) {
    return String(text || '')
        .replace(/^\[[^\]]{1,80}\]\s*/gm, '')
        .replace(/::[^:]+::/g, ' ')
        .trim();
}

function queryTermFrequencies(db, tokens) {
    const unique = [...new Set(tokens)].slice(0, 200);
    if (!unique.length || !isDb(db)) return { documents: 500, frequencies: {} };
    const frequencies = {};
    let documents = 500;
    try {
        if (tableExists(db, 'memory_search_projection')) {
            const rows = db.prepare('SELECT text_enc FROM memory_search_projection ORDER BY updated_at DESC LIMIT 500').all();
            if (rows.length > 0) {
                const protocol = require('./memoryProtocol');
                const texts = rows.map(r => { try { return protocol.decrypt(r.text_enc); } catch (_) { return ''; } }).filter(Boolean);
                if (texts.length > 0) return computeDocTermStats(texts, unique);
            }
        }
        if (tableExists(db, 'memory_fragments')) {
            documents = Math.max(50, Number(db.prepare("SELECT COUNT(*) AS c FROM memory_fragments WHERE status='active'").get()?.c) || 500);
            const stmt = db.prepare("SELECT COUNT(*) AS c FROM memory_fragments WHERE status='active' AND lower(content) LIKE ?");
            for (const token of unique.slice(0, 40)) {
                const escaped = token.replace(/[%_\\]/g, '');
                frequencies[token] = escaped.length >= 2 ? (Number(stmt.get(`%${escaped}%`)?.c) || 0) : documents;
            }
        }
    } catch (_) {}
    return { documents, frequencies };
}

function matchRareFingerprint(db, candidates, replyText) {
    const cleanReply = String(replyText || '').replace(/::[^:]+::/g, ' ').trim();
    const compactReply = compactLower(cleanReply);
    if (compactReply.length < 4 || !Array.isArray(candidates) || !candidates.length) {
        return { matched: [], remaining: candidates || [] };
    }

    const replyTokenSet = new Set(extractTerms(cleanReply));
    const prepared = candidates.map(cand => {
        const cleanBody = stripCandidateMetadata(cand.text || '');
        const sharedTokens = extractTerms(cleanBody).filter(t => replyTokenSet.has(t));
        return { cand, cleanBody, sharedTokens };
    });

    const allShared = [...new Set(prepared.flatMap(p => p.sharedTokens))];
    const stats = allShared.length ? queryTermFrequencies(db, allShared) : { documents: 500, frequencies: {} };
    const totalDocs = Math.max(50, Number(stats.documents) || 500);
    const rareDfCap = Math.max(6, Math.min(60, Math.floor(totalDocs * 0.02)));
    const ultraRareDfCap = Math.max(3, Math.min(25, Math.floor(totalDocs * 0.008)));

    const matched = [];
    const remaining = [];

    for (const { cand, cleanBody, sharedTokens } of prepared) {
        if (!cleanBody) continue;
        const rareTokens = sharedTokens
            .map(token => ({ token, df: stats.frequencies[token] ?? totalDocs }))
            .filter(item => item.df <= rareDfCap && !GENERIC_FINGERPRINT_STOP.has(item.token))
            .sort((a, b) => a.df - b.df || b.token.length - a.token.length);

        const covered = [];
        const independentRare = [];
        for (const item of rareTokens) {
            const key = compactLower(item.token);
            if (!key) continue;
            const start = compactReply.indexOf(key);
            if (start < 0) continue;
            const end = start + key.length;
            if (covered.some(r => !(end <= r.start || start >= r.end))) continue;
            covered.push({ start, end });
            independentRare.push({ ...item, start, end });
        }

        let hit = independentRare.length >= 2;
        if (!hit && rareTokens.length >= 2) {
            const compactBody = compactLower(cleanBody);
            const ultra = rareTokens.filter(item => item.df <= ultraRareDfCap);
            for (const item of ultra) {
                if (item.token.length >= 3 && compactReply.includes(item.token) && compactBody.includes(item.token)) {
                    hit = true;
                    break;
                }
            }
            if (!hit && ultra.length >= 2) {
                for (let i = 0; i < ultra.length && !hit; i++) {
                    for (let j = 0; j < ultra.length; j++) {
                        if (i === j) continue;
                        const a = ultra[i].token;
                        const b = ultra[j].token;
                        if (a.length === 2 && b.length === 2 && a[1] === b[0]) {
                            const trigram = a + b[1];
                            if (!GENERIC_FINGERPRINT_STOP.has(trigram)
                                && compactReply.includes(trigram)
                                && compactBody.includes(trigram)) {
                                hit = true;
                                break;
                            }
                        }
                    }
                }
            }
        }

        if (hit) matched.push(cand);
        else remaining.push(cand);
    }

    return { matched, remaining };
}

function isMeaningfulReplySegment(segment) {
    const cleaned = String(segment || '')
        .replace(/::[^:]+::/g, ' ')
        .replace(/\[系统[^\]]*\]/g, ' ')
        .trim();
    if (!cleaned) return false;
    const core = cleaned.replace(/[\p{P}\p{S}\s]+/gu, '');
    if (core.length < 8) return false;
    if (FILLER_SEGMENT_RE.test(core)) return false;
    const strippedFiller = core.replace(/^(?:哼|哈+|嗯+|哦+|噢+|啊+|行吧|好吧|好啦|知道了|听见了)+/u, '');
    return strippedFiller.length >= 6;
}

function splitReplySegmentsForVector(replyText, { maxSegments = MAX_REPLY_VECTOR_SEGMENTS } = {}) {
    const raw = String(replyText || '')
        .replace(/::[^:]+::/g, ' ')
        .replace(/\[系统[^\]]*\]/g, ' ')
        .trim();
    if (!raw) return [];

    const rawParagraphs = raw.split(/\r?\n+/).map(p => p.trim()).filter(Boolean);
    const segments = [];

    for (const para of rawParagraphs) {
        if (para.length <= 110) {
            if (isMeaningfulReplySegment(para)) segments.push(para);
            continue;
        }
        const clauses = para.split(/(?<=[。！？!?；;…])\s*/u).map(s => s.trim()).filter(Boolean);
        let buffer = '';
        for (const clause of clauses) {
            if (clause.length > 140) {
                if (buffer && isMeaningfulReplySegment(buffer)) segments.push(buffer);
                buffer = '';
                const subParts = clause.split(/(?<=[，,、])\s*/u);
                let subBuf = '';
                for (const sub of subParts) {
                    if ((subBuf + sub).length > 110 && isMeaningfulReplySegment(subBuf)) {
                        segments.push(subBuf);
                        subBuf = sub;
                    } else {
                        subBuf += sub;
                    }
                }
                if (subBuf && isMeaningfulReplySegment(subBuf)) segments.push(subBuf);
                continue;
            }
            if (buffer && (buffer.length + clause.length) > 110) {
                if (isMeaningfulReplySegment(buffer)) segments.push(buffer);
                buffer = clause;
            } else {
                buffer = buffer ? `${buffer}${clause}` : clause;
            }
        }
        if (buffer && isMeaningfulReplySegment(buffer)) segments.push(buffer);
    }

    const deduped = [...new Set(segments)];
    if (deduped.length <= maxSegments) return deduped;
    return deduped.sort((a, b) => b.length - a.length).slice(0, maxSegments);
}

function cosineSimilarity(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
        const va = Number(a[i]) || 0;
        const vb = Number(b[i]) || 0;
        dot += va * vb;
        normA += va * va;
        normB += vb * vb;
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom > 0 ? dot / denom : 0;
}

async function defaultEmbedBatch(texts, signal = undefined) {
    const res = await require('./memory').chromaDBOperation('embed_batch', { texts }, signal);
    if (!Array.isArray(res?.embeddings) || res.embeddings.length !== texts.length) {
        throw new Error('embed_batch_invalid');
    }
    return res.embeddings;
}

async function runAsyncVectorVerification(db, candidates, segments, {
    now = Date.now(),
    threshold = VECTOR_SIMILARITY_THRESHOLD,
    embedBatchFn = null,
    cooldownMs = ACTIVATION_COOLDOWN_MS,
    overrideMode = null,
} = {}) {
    if (!isDb(db) || db.readonly || !accountingEnabled(db, overrideMode)) return { matched: [] };
    const validCandidates = candidates
        .map(cand => ({ cand, cleanText: stripCandidateMetadata(cand.text || '').slice(0, 600) }))
        .filter(item => item.cleanText.length >= 6);
    if (!segments.length || !validCandidates.length) return { matched: [] };

    const embedder = embedBatchFn || defaultEmbedBatch;
    const texts = [...segments, ...validCandidates.map(item => item.cleanText)];
    let embeddings;
    try {
        const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(2500) : undefined;
        embeddings = await embedder(texts, signal);
    } catch (_) {
        return { matched: [] };
    }
    if (!Array.isArray(embeddings) || embeddings.length !== texts.length || !isDb(db)) {
        return { matched: [] };
    }

    const segVectors = embeddings.slice(0, segments.length);
    const candVectors = embeddings.slice(segments.length);
    const hits = [];

    for (let i = 0; i < validCandidates.length; i++) {
        const cVec = candVectors[i];
        let maxSim = -1;
        for (const sVec of segVectors) {
            const sim = cosineSimilarity(sVec, cVec);
            if (sim > maxSim) maxSim = sim;
        }
        if (maxSim >= threshold) {
            hits.push({ ...validCandidates[i].cand, _maxSim: maxSim });
        }
    }

    if (hits.length && isDb(db)) {
        recordActivation(db, hits, {
            source: 'reply_vector',
            now,
            cooldownMs,
            overrideMode,
        });
    }
    return { matched: hits };
}

function evaluateTurnReply(db, {
    candidates = [],
    replyText = '',
    now = Date.now(),
    cooldownMs = REPLY_COOLDOWN_MS,
    threshold = VECTOR_SIMILARITY_THRESHOLD,
    embedBatchFn = null,
    scheduleAsync = setImmediate,
    overrideMode = null,
} = {}) {
    if (!isDb(db) || db.readonly || !accountingEnabled(db, overrideMode)) {
        return { fingerprintHits: 0, asyncScheduled: false, asyncPromise: null };
    }
    const cleanReply = String(replyText || '').trim();
    if (!cleanReply || !Array.isArray(candidates) || !candidates.length) {
        return { fingerprintHits: 0, asyncScheduled: false, asyncPromise: null };
    }

    const mergedMap = new Map();
    for (const item of candidates) {
        const kind = normalizeKind(item?.kind || item?.type || item?.target_type || item?.source_table);
        const id = Number(item?.id ?? item?.target_id ?? item?.object_id);
        if (!kind || !Number.isSafeInteger(id) || id <= 0) continue;
        const key = `${kind}:${id}`;
        const prev = mergedMap.get(key);
        const piece = String(item?.text || '').trim();
        if (!prev) {
            mergedMap.set(key, { kind, id, text: piece });
        } else if (piece && !prev.text.includes(piece)) {
            prev.text = `${prev.text}\n${piece}`;
        }
    }
    const uniqueCandidates = [...mergedMap.values()].filter(item => item.text.length > 0);
    if (!uniqueCandidates.length) {
        return { fingerprintHits: 0, asyncScheduled: false, asyncPromise: null };
    }

    const { matched, remaining } = matchRareFingerprint(db, uniqueCandidates, cleanReply);
    if (matched.length) {
        recordActivation(db, matched, {
            source: 'reply_fingerprint',
            now,
            cooldownMs,
            overrideMode,
        });
    }

    const segments = remaining.length ? splitReplySegmentsForVector(cleanReply) : [];
    if (!remaining.length || !segments.length) {
        return { fingerprintHits: matched.length, asyncScheduled: false, asyncPromise: null };
    }

    let resolveTask;
    const asyncPromise = new Promise(resolve => { resolveTask = resolve; });
    scheduleAsync(() => {
        runAsyncVectorVerification(db, remaining, segments, {
            now,
            threshold,
            embedBatchFn,
            cooldownMs,
            overrideMode,
        }).then(resolveTask, () => resolveTask({ matched: [] }));
    });

    return {
        fingerprintHits: matched.length,
        asyncScheduled: true,
        asyncPromise,
    };
}

module.exports = {
    SCHEMA,
    SETTING_MODE,
    VALID_KINDS,
    MAX_RECENT_TIMESTAMPS,
    ACTIVATION_COOLDOWN_MS,
    REPLY_COOLDOWN_MS,
    IOR_DECAYS,
    MMR_LAMBDA,
    RECALL_SESSION_TTL_MS,
    DECAY_EXPONENT,
    MIN_AGE_DAYS,
    ACTR_GAMMA,
    VECTOR_SIMILARITY_THRESHOLD,
    ISLAND_MAX_ACCESS_COUNT,
    ISLAND_NOISE_SIGMA,
    tableReady,
    mode,
    rankingEnabled,
    accountingEnabled,
    migrate,
    seedInitialClicks,
    parseTimestampMs,
    extractTerms,
    termFanWeight,
    computeDocTermStats,
    entityFanWeight,
    loadEntityFanMap,
    computeSalience,
    loadFragmentSalienceMap,
    computeBaseLevelActivation,
    normalizeActivation,
    loadActivationMap,
    scoreActivationForItem,
    recordExposureTurn,
    getRecentExposureMap,
    iorMultiplier,
    isIorExemptQuery,
    isMmrExemptQuery,
    itemSimilarity,
    selectWithMmr,
    recordActivation,
    registerRecallSession,
    consumeRecallSession,
    stripCandidateMetadata,
    matchRareFingerprint,
    isMeaningfulReplySegment,
    splitReplySegmentsForVector,
    cosineSimilarity,
    runAsyncVectorVerification,
    evaluateTurnReply,
};
