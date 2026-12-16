'use strict';

const protocol = require('./memoryProtocol');
const evidenceStore = require('./memoryFragmentEvidence');
const search = require('./memorySearchProjection');

function hasTable(db, name) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function evidenceIds(db, fragmentId) {
    if (hasTable(db, 'memory_fragment_evidence_refs')) {
        const rows = db.prepare(`SELECT evidence_id FROM memory_fragment_evidence_refs
            WHERE fragment_id=? AND active=1 ORDER BY evidence_id`).all(fragmentId);
        if (rows.length) return rows.map(row => Number(row.evidence_id));
        const any = db.prepare('SELECT 1 FROM memory_fragment_evidence_refs WHERE fragment_id=? LIMIT 1').get(fragmentId);
        if (any) return [];
    }
    const id = evidenceStore.syntheticId(fragmentId);
    return id ? [id] : [];
}

function hasLedgerEvidence(db, fragmentId) {
    return hasTable(db, 'memory_fragment_evidence_refs')
        && !!db.prepare('SELECT 1 FROM memory_fragment_evidence_refs WHERE fragment_id=? LIMIT 1').get(fragmentId);
}

function removeEntityLinks(db, fragmentId) {
    if (!hasTable(db, 'fragment_entities')) return;
    const entityIds = db.prepare('SELECT DISTINCT entity_id FROM fragment_entities WHERE fragment_id=?')
        .all(fragmentId).map(row => Number(row.entity_id));
    db.prepare('DELETE FROM fragment_entities WHERE fragment_id=?').run(fragmentId);
    const refresh = db.prepare(`UPDATE entity_profiles SET fragment_count=(
        SELECT COUNT(*) FROM fragment_entities WHERE entity_id=?) WHERE id=?`);
    for (const entityId of entityIds) refresh.run(entityId, entityId);
}

function invalidateDerivedEvidence(db, ids, reason) {
    if (!ids.length) return;
    const placeholders = ids.map(() => '?').join(',');
    for (const table of ['memory_claim_classification', 'memory_node_reviews', 'memory_evidence_pool']) {
        if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE claim_id IN (${placeholders})`).run(...ids);
    }
    if (hasTable(db, 'memory_jobs')) {
        db.prepare(`UPDATE memory_jobs SET status='obsolete',error_code=?,lease_token=NULL,lease_until=NULL,
            updated_at=? WHERE target_id IN (${placeholders})
              AND (target_type IN ('claim','fragment') OR target_type LIKE 'fragment_node:%')
              AND status IN ('queued','retry','running','needs_review')`)
            .run(reason, Date.now(), ...ids);
    }
}

function refreshEvidence(db, ids) {
    for (const id of ids) search.refreshClaim(db, id);
}

function update(db, fragmentId, changes) {
    const id = Number(fragmentId);
    if (!Number.isSafeInteger(id) || id <= 0) protocol.fail('fragment_id_invalid');
    const before = db.prepare('SELECT * FROM memory_fragments WHERE id=?').get(id);
    if (!before) protocol.fail('fragment_missing');
    const ids = evidenceIds(db, id);
    const contentChanged = Object.hasOwn(changes, 'content') && String(changes.content) !== String(before.content);
    const statusChanged = Object.hasOwn(changes, 'status') && changes.status !== before.status;
    if (contentChanged && hasLedgerEvidence(db, id))
        protocol.fail('fragment_ledger_edit_requires_correction');

    db.transaction(() => {
        const assignments = [];
        const params = [];
        for (const field of ['emotional_weight', 'status', 'content', 'entity']) {
            if (!Object.hasOwn(changes, field)) continue;
            assignments.push(`${field}=?`);
            params.push(changes[field]);
        }
        if (contentChanged) {
            assignments.push('content_hash=?');
            params.push(protocol.hash({ contract: 'fragment-manual-edit-v1', fragment_id: id,
                content: String(changes.content) }));
            removeEntityLinks(db, id);
            if (hasTable(db, 'fragment_categories'))
                db.prepare('DELETE FROM fragment_categories WHERE fragment_id=?').run(id);
            invalidateDerivedEvidence(db, ids, 'fragment_content_changed');
        } else if (statusChanged && changes.status !== 'active') {
            invalidateDerivedEvidence(db, ids, 'fragment_status_changed');
        }
        db.prepare(`UPDATE memory_fragments SET ${assignments.join(',')} WHERE id=?`).run(...params, id);
        if ((contentChanged || statusChanged) && changes.status !== 'deleted')
            evidenceStore.enqueueDirect(db, id, protocol.LIVE_JOB_PRIORITY);
    })();

    if (contentChanged || statusChanged) refreshEvidence(db, ids);
    return db.prepare('SELECT * FROM memory_fragments WHERE id=?').get(id);
}

function softDelete(db, fragmentId) {
    const id = Number(fragmentId);
    if (!Number.isSafeInteger(id) || id <= 0) protocol.fail('fragment_id_invalid');
    const before = db.prepare('SELECT * FROM memory_fragments WHERE id=?').get(id);
    if (!before) protocol.fail('fragment_missing');
    const ids = evidenceIds(db, id);

    db.transaction(() => {
        db.prepare("UPDATE memory_fragments SET status='deleted',lifecycle_updated_at=datetime('now') WHERE id=?")
            .run(id);
        if (hasTable(db, 'memory_fragment_evidence_refs'))
            db.prepare('UPDATE memory_fragment_evidence_refs SET active=0 WHERE fragment_id=?').run(id);
        removeEntityLinks(db, id);
        if (hasTable(db, 'fragment_categories'))
            db.prepare('DELETE FROM fragment_categories WHERE fragment_id=?').run(id);
        invalidateDerivedEvidence(db, ids, 'fragment_deleted');
    })();

    refreshEvidence(db, ids);
    return { fragment: before, evidence_ids: ids };
}

module.exports = { update, softDelete, evidenceIds };
