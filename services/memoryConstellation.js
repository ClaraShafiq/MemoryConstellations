'use strict';

const protocol = require('./memoryProtocol');
const identity = require('./memoryConstellationIdentity');

const BASES = new Set(['lasting_identity','ongoing_theme','meaningful_place','bounded_event','cherished','ordinary_detail']);

function admit(db, decision) {
    const input = identity.snapshot(db, decision.candidateId);
    if (input.status !== 'identity_resolved' || !input.entity_id) protocol.fail('constellation_identity_required');
    if (!['admitted','contained','rejected'].includes(decision.outcome) || !BASES.has(decision.basis))
        protocol.fail('constellation_admission_invalid');
    if (decision.outcome === 'admitted' && decision.basis === 'ordinary_detail') protocol.fail('constellation_ordinary_detail_forbidden');
    if (decision.outcome === 'contained' && !Number.isSafeInteger(decision.parentEntityId)) protocol.fail('constellation_parent_required');
    return db.transaction(() => {
        const previous = db.prepare('SELECT * FROM memory_constellation_admissions WHERE entity_id=?').get(input.entity_id);
        const revision = Number(previous?.revision || 0) + 1;
        db.prepare(`INSERT INTO memory_constellation_admissions(
            entity_id,candidate_id,input_hash,outcome,basis,parent_entity_id,reviewer,revision,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(entity_id) DO UPDATE SET candidate_id=excluded.candidate_id,
            input_hash=excluded.input_hash,outcome=excluded.outcome,basis=excluded.basis,
            parent_entity_id=excluded.parent_entity_id,reviewer=excluded.reviewer,
            revision=excluded.revision,updated_at=excluded.updated_at`).run(input.entity_id, input.id, input.input_hash,
            decision.outcome, decision.basis, decision.parentEntityId || null, decision.reviewer, revision, Date.now());
        const nextStatus = decision.outcome === 'admitted' ? 'active' : decision.outcome === 'contained' ? 'contained' : 'dormant';
        const fallbackStart = decision.outcome === 'admitted' && decision.basis === 'ongoing_theme'
            ? ongoingThemeStartTime(db, input.entity_id) : null;
        db.prepare(`UPDATE entity_profiles SET status=?,valid_from=COALESCE(valid_from,?),updated_at=CURRENT_TIMESTAMP WHERE id=?`)
            .run(nextStatus, fallbackStart, input.entity_id);
        const changed = db.prepare(`UPDATE memory_constellation_candidates SET status=?,updated_at=?
            WHERE id=? AND status='identity_resolved' AND input_hash=?`).run(decision.outcome, Date.now(), input.id, input.input_hash);
        if (changed.changes !== 1) protocol.fail('constellation_admission_cas_failed');
        protocol.recordAction(db, 'constellation', input.entity_id, revision, 'admission', previous || null,
            { outcome: decision.outcome, basis: decision.basis, parent_entity_id: decision.parentEntityId || null }, decision.reviewer);
        if (decision.outcome === 'admitted') {
            wakeDownstreamForEntity(db, input.entity_id, { priority: decision.priority ?? protocol.LIVE_JOB_PRIORITY });
        }
        return { entity_id: input.entity_id, outcome: decision.outcome, revision };
    })();
}

function addRelation(db, decision) {
    protocol.fail('constellation_relationship_publication_not_implemented');
    /* Formal same_as / part_of / related publication remains a roadmap item.
       Keeping the legacy table does not make it an authoritative writer. */
    /* c8 ignore next 14 */
    if (!Number.isSafeInteger(decision.fromEntityId) || !Number.isSafeInteger(decision.toEntityId)
        || decision.fromEntityId === decision.toEntityId || !Array.isArray(decision.claimIds) || !decision.claimIds.length)
        protocol.fail('constellation_relation_invalid');
    for (const claimId of decision.claimIds) if (!protocol.eligible(db, claimId)) protocol.fail('constellation_relation_evidence_invalid');
    const inputHash = protocol.hash({ from: decision.fromEntityId, to: decision.toEntityId,
        relation: decision.relationType, claims: decision.claimIds.slice().sort((a, b) => a - b) });
    db.prepare(`INSERT INTO memory_constellation_relations(
        from_entity_id,to_entity_id,relation_type,claim_ids_json,input_hash,reviewer,created_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(from_entity_id,to_entity_id,relation_type) DO UPDATE SET
        claim_ids_json=excluded.claim_ids_json,input_hash=excluded.input_hash,reviewer=excluded.reviewer,
        created_at=excluded.created_at`).run(decision.fromEntityId, decision.toEntityId, decision.relationType,
        JSON.stringify(decision.claimIds), inputHash, decision.reviewer, Date.now());
    return { input_hash: inputHash };
}

function collectGraduatingSeedIds(db, { minApproved = 3, minDistinctDays = 2, minEventClaims = 2 } = {}) {
    const seeds = db.prepare(`SELECT id,name,category FROM entity_profiles WHERE memory_scope=? AND status='seed'`).all(protocol.SCOPE);
    const fragmentEvidence = require('./memoryFragmentEvidence');
    const ready = [];
    for (const seed of seeds) {
        const rows = db.prepare(`SELECT DISTINCT n.claim_id
            FROM memory_node_reviews n
            JOIN memory_evidence_pool p ON p.claim_id=n.claim_id
            WHERE n.entity_id=? AND n.verdict='supported' AND p.state='grounded'`).all(seed.id);
        const days = new Set();
        let activeCount = 0;
        let eventCount = 0;
        for (const r of rows) {
            const ev = fragmentEvidence.read(db, r.claim_id);
            if (!ev) continue;
            const frag = db.prepare('SELECT id,status,source_date,created_at FROM memory_fragments WHERE id=?').get(ev.fragment_id);
            if (!frag || frag.status !== 'active') continue;
            activeCount += 1;
            const day = String((ev.sources || [])[0]?.source_time || frag.source_date || frag.created_at || '').slice(0, 10);
            if (day) days.add(day);
            if (ev.duty === 'event' || ['planned', 'in_progress', 'completed'].includes(ev.temporal_state)) {
                eventCount += 1;
            }
        }
        if ((activeCount >= minApproved && days.size >= minDistinctDays) || (eventCount >= minEventClaims && days.size >= 1 && activeCount >= minEventClaims)) {
            ready.push(seed.id);
        }
    }
    return ready;
}

function visible(db, entityId) {
    const row = db.prepare('SELECT id,status FROM entity_profiles WHERE id=? AND memory_scope=?').get(entityId, protocol.SCOPE);
    if (!row) return false;
    const hasAdmissions = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_constellation_admissions'").get();
    const admission = hasAdmissions
        ? db.prepare('SELECT outcome FROM memory_constellation_admissions WHERE entity_id=?').get(entityId)
        : null;
    if (admission && admission.outcome !== 'admitted') return false;
    if (['active', 'dormant'].includes(row.status)) return true;
    if (row.status === 'seed') return collectGraduatingSeedIds(db).includes(Number(entityId));
    return false;
}

function wakeDownstreamForEntity(db, entityId, { priority = protocol.BACKFILL_JOB_PRIORITY } = {}) {
    const entity = db.prepare('SELECT id,name,status FROM entity_profiles WHERE id=? AND memory_scope=?').get(entityId, protocol.SCOPE);
    if (!entity || entity.status !== 'active') return { woken: false };
    protocol.enqueueJob(db, {
        stage: 'profile_projection',
        targetType: 'entity',
        targetId: entity.id,
        inputRevision: 1,
        inputHash: protocol.hash({ entity_id: entity.id, wake: 'admitted' }),
        priority,
    });
    try { require('./memoryConstellationStatus').recompute(db, entity.id); } catch {}
    try { require('./memoryStoryOrganization').organizeThreads(db); } catch {}
    return { woken: true, entity_id: entity.id };
}

function boundedAdmissionClaims(claimIds, limit = 16) {
    return [...new Set((claimIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, limit);
}

function ongoingThemeStartTime(db, entityId) {
    const fragmentEvidence = require('./memoryFragmentEvidence');
    const rows = db.prepare(`SELECT DISTINCT n.claim_id
        FROM memory_node_reviews n
        JOIN memory_evidence_pool p ON p.claim_id=n.claim_id
        WHERE n.entity_id=? AND n.verdict='supported' AND p.state='grounded'`).all(entityId);
    const times = [];
    for (const r of rows) {
        const ev = fragmentEvidence.read(db, r.claim_id);
        if (!ev) continue;
        for (const s of ev.sources || []) if (s.source_time) times.push(s.source_time);
    }
    times.sort();
    return times[0] || null;
}

function graduateSeeds(db) {
    const ids = collectGraduatingSeedIds(db);
    const updated = [];
    for (const id of ids) {
        const start = ongoingThemeStartTime(db, id);
        const changed = db.prepare(`UPDATE entity_profiles SET status='active',
            valid_from=COALESCE(valid_from,?),updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='seed'`).run(start, id);
        if (changed.changes === 1) {
            wakeDownstreamForEntity(db, id);
            updated.push(id);
        }
    }
    return updated;
}

module.exports = { BASES, admit, addRelation, visible, collectGraduatingSeedIds,
    graduateSeeds, wakeDownstreamForEntity, boundedAdmissionClaims, ongoingThemeStartTime };
