'use strict';

// Episode event organization:
// - 1-hop bounded evidence expansion around a seed grounded fragment
// - Settling window (10min) unless >= 3 fragments or >= 2 fragments with active lifecycle state
// - Temporal compatibility check (allows in_progress + completed; rejects historical+current or completed+cancelled)
// - Canonical Episode append/merge lifecycle (ON CONFLICT / single-track canonical memory_id)
const protocol = require('./memoryProtocol');
const fragmentEvidence = require('./memoryFragmentEvidence');
const episodeCandidates = require('./memoryEpisodeCandidates');
const episodeWriter = require('./episodeWriter');
const episodeProjection = require('./memoryEpisodeProjection');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_event_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default',
    canonical_memory_id INTEGER NOT NULL REFERENCES memories(id),
    entity_ids_json TEXT NOT NULL DEFAULT '[]',
    last_published_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_event_threads_mem
    ON memory_event_threads(canonical_memory_id);
`;

const SETTLE_WINDOW_MS = 10 * 60 * 1000;
const EXPAND_TIME_GAP_MS = 6 * 60 * 60 * 1000;
const MAX_EPISODE_CLAIMS = 12;

function temporalCompatible(states = []) {
    const clean = [...new Set((states || []).map(s => String(s || 'unknown').trim()).filter(Boolean))];
    if (clean.includes('completed') && clean.includes('cancelled')) return false;
    const hasHistorical = clean.includes('historical');
    const hasCurrent = clean.some(s => ['planned', 'in_progress', 'completed'].includes(s));
    if (hasHistorical && hasCurrent) return false;
    return true;
}

function sourceTimeMs(claim) {
    const times = (claim?.sources || []).map(s => Date.parse(s.source_time || '')).filter(Number.isFinite);
    if (times.length) return Math.max(...times);
    return 0;
}

function claimEntities(db, claimId) {
    const row = db.prepare(`SELECT entity_ids_json FROM memory_evidence_pool WHERE claim_id=? AND state='grounded'`)
        .get(claimId);
    if (!row) return [];
    try {
        return JSON.parse(row.entity_ids_json || '[]').map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
    } catch {
        return [];
    }
}

function expandSeedFragments(db, seedClaimId, { now = Date.now(), bypassSettle = false } = {}) {
    const seed = protocol.readClaim(db, seedClaimId);
    if (!seed || !protocol.eligible(db, seed.id)) protocol.fail('event_org_seed_ineligible');

    const seedEntities = new Set(claimEntities(db, seed.id));
    const seedMs = sourceTimeMs(seed) || now;
    const seedFragId = Number(seed.fragment_id || seed.id);

    // 1-hop neighbors: grounded claims sharing at least one entity, or created/occurred near the same day.
    const candidateRows = db.prepare(`SELECT id,observation_state,created_at
        FROM memory_fragments
        WHERE status='active' AND observation_state='quoted' AND id!=?
        ORDER BY id DESC LIMIT 120`).all(seedFragId);

    const grouped = [seed];
    const seen = new Set([seed.id]);
    for (const row of candidateRows) {
        if (grouped.length >= MAX_EPISODE_CLAIMS) break;
        const candidateClaimId = fragmentEvidence.syntheticId(row.id);
        if (seen.has(candidateClaimId)) continue;
        // Skip claims already published inside an active episode.
        const alreadyPublished = db.prepare(`SELECT 1 FROM memory_episode_candidates c
            JOIN memory_episode_publications p ON p.candidate_id=c.id
            JOIN memories m ON m.id=p.memory_id
            WHERE m.status IN('permanent','ongoing','completed','mature')
              AND c.claim_ids_json LIKE ?`).get(`%${candidateClaimId}%`);
        if (alreadyPublished) continue;

        let neighbor;
        try {
            if (!protocol.eligible(db, candidateClaimId)) continue;
            neighbor = protocol.readClaim(db, candidateClaimId);
        } catch {
            continue;
        }
        const nEntities = claimEntities(db, neighbor.id);
        const sharesEntity = seedEntities.size > 0 && nEntities.some(eid => seedEntities.has(eid));
        const nMs = sourceTimeMs(neighbor) || seedMs;
        const closeInTime = Math.abs(nMs - seedMs) <= EXPAND_TIME_GAP_MS;
        if (!sharesEntity && !(seedEntities.size === 0 && nEntities.length === 0 && closeInTime)) continue;
        if (!closeInTime && !sharesEntity) continue;
        if (Math.abs(nMs - seedMs) > EXPAND_TIME_GAP_MS) continue;
        const nextStates = [...grouped.map(c => c.temporal_state), neighbor.temporal_state];
        if (!temporalCompatible(nextStates)) continue;

        seen.add(neighbor.id);
        grouped.push(neighbor);
    }

    grouped.sort((a, b) => Number(a.id) - Number(b.id));
    const hasLifecycleState = grouped.some(c => ['in_progress', 'completed', 'cancelled'].includes(c.temporal_state));
    const newestMs = Math.max(...grouped.map(c => sourceTimeMs(c) || now));
    const settled = bypassSettle
        || grouped.length >= 3
        || (grouped.length >= 2 && hasLifecycleState)
        || (newestMs > 0 && (now - newestMs) >= SETTLE_WINDOW_MS);

    return {
        ready: settled,
        reason: settled ? 'ready' : 'settling_window',
        claim_ids: grouped.map(c => c.id),
        temporal_states: [...new Set(grouped.map(c => c.temporal_state))],
        entity_ids: [...new Set(grouped.flatMap(c => claimEntities(db, c.id)))],
    };
}

function appendOrMerge(db, candidateId, draft, meta = {}) {
    const input = episodeProjection.snapshot(db, candidateId);
    if (!temporalCompatible(input.claims.map(c => c.temporal_state))) {
        protocol.fail('episode_temporal_conflict');
    }
    const appendTo = draft.append_to != null ? Number(draft.append_to) : null;
    const mergeIds = [...new Set((draft.merge_episode_ids || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];

    if (!appendTo && !mergeIds.length) {
        return episodeWriter.publish(db, candidateId, draft, meta);
    }

    const canonicalId = appendTo || Math.min(...mergeIds);
    const existing = db.prepare("SELECT * FROM memories WHERE id=? AND layer='episode'").get(canonicalId);
    if (!existing) protocol.fail('episode_canonical_target_missing');

    return db.transaction(() => {
        const now = Date.now();
        const combinedSources = new Set();
        try {
            for (const sid of JSON.parse(existing.source_msg_ids || '[]')) combinedSources.add(Number(sid));
        } catch {}
        for (const c of input.claims) for (const s of c.sources || []) combinedSources.add(Number(s.message_id));

        const contentEnc = protocol.encrypt(String(draft.content || '').trim());
        const contentHash = protocol.hash(String(draft.content || '').trim());
        const tagsJson = JSON.stringify(Array.isArray(draft.tags) ? draft.tags : []);
        const entityId = existing.entity_id || input.entity_ids[0] || null;

        db.prepare(`UPDATE memories SET title=?,content=?,tags=?,content_hash=?,source_msg_ids=?,
            entity_id=?,status=?,updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(
            String(draft.title || existing.title || 'Episode').trim(),
            contentEnc, tagsJson, contentHash, JSON.stringify([...combinedSources].sort((a, b) => a - b)),
            entityId, input.transient ? 'ongoing' : 'permanent', canonicalId,
        );

        const prevPub = db.prepare('SELECT MAX(revision) rev FROM memory_episode_publications WHERE memory_id=?').get(canonicalId);
        const revision = Number(prevPub?.rev || 0) + 1;
        db.prepare(`INSERT INTO memory_episode_publications(
            candidate_id,memory_id,input_hash,revision,producer,reviewer,payload_json,published_at)
            VALUES(?,?,?,?,?,?,?,?)
            ON CONFLICT(candidate_id) DO UPDATE SET
                memory_id=excluded.memory_id,input_hash=excluded.input_hash,
                revision=excluded.revision,producer=excluded.producer,
                reviewer=excluded.reviewer,payload_json=excluded.payload_json,
                published_at=excluded.published_at`).run(
            candidateId, canonicalId, input.input_hash, revision,
            meta.producer || 'structured_reviewer', meta.reviewer || null,
            JSON.stringify({ ...draft, canonical_memory_id: canonicalId }), now,
        );
        db.prepare("UPDATE memory_episode_candidates SET status='published',updated_at=? WHERE id=? AND input_hash=?")
            .run(now, candidateId, input.input_hash);

        for (const redundantId of mergeIds) {
            if (redundantId === canonicalId) continue;
            db.prepare("UPDATE memories SET status='archived',updated_at=CURRENT_TIMESTAMP WHERE id=? AND layer='episode'")
                .run(redundantId);
        }

        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_event_threads'").get()) {
            db.prepare(`INSERT INTO memory_event_threads(scope,canonical_memory_id,entity_ids_json,last_published_at,updated_at)
                VALUES(?,?,?,?,?)
                ON CONFLICT(canonical_memory_id) DO UPDATE SET
                    entity_ids_json=excluded.entity_ids_json,last_published_at=excluded.last_published_at,updated_at=excluded.updated_at`).run(
                protocol.SCOPE, canonicalId, JSON.stringify(input.entity_ids || []), now, now,
            );
        }

        return {
            candidate_id: candidateId,
            memory_id: canonicalId,
            revision,
            input_hash: input.input_hash,
            appended: !!appendTo,
            merged_ids: mergeIds.filter(id => id !== canonicalId),
        };
    })();
}

function createExpandedCandidate(db, seedClaimId, options = {}) {
    const plan = expandSeedFragments(db, seedClaimId, options);
    if (!plan.ready) return { ready: false, reason: plan.reason, claim_ids: plan.claim_ids };
    const candidate = episodeCandidates.create(db, plan.claim_ids);
    return { ready: true, candidate, ...plan };
}

module.exports = {
    SCHEMA,
    SETTLE_WINDOW_MS,
    EXPAND_TIME_GAP_MS,
    MAX_EPISODE_CLAIMS,
    temporalCompatible,
    expandSeedFragments,
    createExpandedCandidate,
    appendOrMerge,
};
