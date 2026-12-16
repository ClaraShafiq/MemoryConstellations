// routes/recall.js — 记忆检索（读侧），供外部机器人回复前查询
//
// POST /api/recall
//   body: { "query": "今天好累", "limit": 8 }
//   → 返回相关的记忆碎片/叙事/实体，formatted 是拼好可塞进 LLM prompt 的文本。
//
// 配合 routes/ingest.js（写侧 /api/messages）形成完整闭环：
//   收到消息 → POST /api/messages 攒记忆
//   回复前   → POST /api/recall 查记忆 → 拼 prompt → LLM 回复
//
// ⚠️ 本接口无鉴权，仅供内网/localhost 使用。

const express = require('express');
const { searchHybrid, formatHybridContext } = require('../services/librarian');
const { getDb } = require('../database');
const readMode = require('../services/memoryReadMode');
const verifiedSearch = require('../services/memorySearchProjection');
const chatPacket = require('../services/memoryChatPacket');
const verifiedVectors = require('../services/memoryVectorProjection');
const continuity = require('../services/memoryContinuity');
const router = express.Router();

function vectorTimeoutMs(value = process.env.MEMORY_VECTOR_QUERY_TIMEOUT_MS) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(100, Math.min(Math.trunc(parsed), 5000)) : 600;
}

async function within(promise, timeoutMs) {
    let timer;
    try {
        return await Promise.race([promise, new Promise(resolve => {
            timer = setTimeout(() => resolve([]), timeoutMs);
        })]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

router.post('/recall', async (req, res) => {
    const { query, limit } = req.body || {};
    const q = String(query || '').trim();
    if (!q) {
        return res.status(400).json({ success: false, error: '需提供 query（检索关键词或短句）' });
    }

    try {
        const n = Math.min(parseInt(limit, 10) || 8, 20);
        const db = getDb();
        const mode = readMode.get(db);
        if (mode === 'blocked') {
            return res.status(503).json({ success: false, error: 'verified_memory_temporarily_unavailable',
                message: '现代记忆发布物未通过门禁；请检查 /api/health 或显式回滚。' });
        }
        if (mode === 'verified') {
            const gate = require('../services/memoryForegroundGate');
            const lease = gate.acquire(db, { owner: 'verified-recall', ttlMs: 30000 });
            try {
                const candidates = Math.min(n * 3, 60);
                const timeoutMs = vectorTimeoutMs();
                const sqlRows = verifiedSearch.search(db, q, candidates);
                const vectorRows = await within(verifiedVectors.query(db, q, candidates).catch(() => []), timeoutMs);
                const rows = verifiedSearch.fuse(sqlRows, vectorRows, n, { query: q });
                const packet = chatPacket.build(rows);
                const cont = continuity.recallContext(db, q, { tokenBudget: 520 });
                const baseFormatted = chatPacket.format(packet);
                const formatted = cont.text ? `${baseFormatted}\n\n${cont.text}`.trim() : baseFormatted;
                return res.json({ success: true, query: q, count: packet.units.length,
                    formatted, packet, continuity: cont,
                    retrieval: { strategy: 'reciprocal_rank_fusion', vector_timeout_ms: timeoutMs } });
            } finally {
                gate.release(db, lease.token);
            }
        }
        const memories = await searchHybrid(q, n);
        const cont = continuity.recallContext(db, q, { tokenBudget: 520 });

        let formatted = memories.length > 0
            ? `【记忆库检索结果】\n${formatHybridContext(memories)}`
            : '记忆库中没有找到相关记忆。';
        if (cont.text) formatted += `\n\n${cont.text}`;

        res.json({
            success: true,
            query: q,
            count: memories.length,
            continuity: cont,
            formatted,
        });
    } catch (e) {
        console.error('[recall] 检索失败:', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

module.exports = router;
module.exports.vectorTimeoutMs = vectorTimeoutMs;
module.exports.within = within;
