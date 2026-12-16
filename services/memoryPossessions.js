'use strict';

const protocol = require('./memoryProtocol');
const evidenceStore = require('./memoryFragmentEvidence');

const MAX_ACTIVE_SNAPSHOT = 50;
const MAX_SYNC_ATTEMPTS = 5;
const OUTCOMES = Object.freeze(['ignore', 'create', 'update', 'replace', 'retire']);
const SLOT_KEY_RE = /^[a-z0-9][a-z0-9:_-]{1,95}$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_possessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default' CHECK(scope='default'),
    slot_key TEXT NOT NULL,
    label_enc TEXT NOT NULL,
    summary_enc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN('active','retired')),
    revision INTEGER NOT NULL DEFAULT 1,
    input_hash TEXT NOT NULL,
    source_evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_evidence_json)),
    observed_at TEXT,
    superseded_by INTEGER REFERENCES memory_possessions(id),
    reviewer TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_possessions_active_slot
    ON memory_possessions(scope,slot_key) WHERE status='active';
CREATE INDEX IF NOT EXISTS idx_memory_possessions_status
    ON memory_possessions(status,updated_at DESC);
`;

function parseSources(row) {
    try {
        const sources = JSON.parse(row?.source_evidence_json || '[]');
        return Array.isArray(sources) ? sources : [];
    } catch (_) {
        return [];
    }
}

function sourceRef(evidence) {
    return {
        evidence_id: Number(evidence.id), fragment_id: Number(evidence.fragment_id),
        revision: Number(evidence.revision), input_hash: evidence.input_hash,
    };
}

function sourceCurrent(db, source) {
    const evidence = evidenceStore.read(db, Number(source?.evidence_id));
    return !!evidence && Number(evidence.fragment_id) === Number(source.fragment_id)
        && Number(evidence.revision) === Number(source.revision)
        && evidence.input_hash === source.input_hash
        && evidenceStore.eligible(db, evidence.id);
}

function inputHash(input) {
    return protocol.hash({
        slot_key: input.slotKey, label: input.label, summary: input.summary,
        status: input.status, observed_at: input.observedAt || null,
        sources: input.sources,
    });
}

function read(db, id) {
    const row = db.prepare('SELECT * FROM memory_possessions WHERE id=?').get(Number(id));
    if (!row) return null;
    return { ...row, label: protocol.decrypt(row.label_enc), summary: protocol.decrypt(row.summary_enc),
        sources: parseSources(row) };
}

function readable(db, rowOrId) {
    const row = typeof rowOrId === 'object' && rowOrId ? rowOrId : read(db, rowOrId);
    if (!row || row.status !== 'active') return false;
    const sources = row.sources || parseSources(row);
    if (!sources.length || !sources.every(source => sourceCurrent(db, source))) return false;
    return row.input_hash === inputHash({ slotKey: row.slot_key,
        label: row.label ?? protocol.decrypt(row.label_enc),
        summary: row.summary ?? protocol.decrypt(row.summary_enc), status: row.status,
        observedAt: row.observed_at, sources });
}

function activeSnapshot(db) {
    return db.prepare(`SELECT * FROM memory_possessions WHERE status='active'
        ORDER BY updated_at DESC,id DESC LIMIT ?`).all(MAX_ACTIVE_SNAPSHOT).map(row => ({
        id: row.id, slot_key: row.slot_key, label: protocol.decrypt(row.label_enc),
        summary: protocol.decrypt(row.summary_enc), revision: row.revision,
        input_hash: row.input_hash, observed_at: row.observed_at,
    }));
}

function snapshot(db, evidenceId) {
    const evidence = evidenceStore.read(db, Number(evidenceId));
    if (!evidence || !evidenceStore.eligible(db, evidence.id)) protocol.fail('possession_source_not_current');
    return {
        contract: {
            purpose: 'Track only the user\'s currently active, exclusive and replaceable physical equipment or hardware.',
            exclude: ['consumables', 'collections', 'non-exclusive accessories', 'services', 'fiction', 'third-party possessions'],
            outcomes: OUTCOMES,
            slot_key: 'Stable lowercase ASCII identity such as equipment:primary_device; never use a product name as the slot.',
            action: 'Return sync_possession. Use targetId=0 for ignore/create. update/replace/retire may target only an offered active card and must echo expectedTargetRevision and targetInputHash.',
        },
        source: { id: evidence.id, fragment_id: evidence.fragment_id, body: evidence.body,
            domain: evidence.domain, subject_kind: evidence.subject_kind,
            temporal_state: evidence.temporal_state, revision: evidence.revision,
            input_hash: evidence.input_hash, sources: evidence.sources },
        active_possessions: activeSnapshot(db),
    };
}

function validateText(value, code, max) {
    const text = String(value || '').trim();
    if (!text || text.length > max) protocol.fail(code);
    return text;
}

function validateAction(db, action, evidence) {
    if (!OUTCOMES.includes(action.outcome)) protocol.fail('possession_outcome_invalid');
    if (Number(action.evidenceId) !== Number(evidence.id)) protocol.fail('possession_source_mismatch');
    if (Number(action.expectedRevision) !== Number(evidence.revision)
        || action.inputHash !== evidence.input_hash) protocol.fail('possession_source_cas_failed');
    if (!evidenceStore.eligible(db, evidence.id)) protocol.fail('possession_source_changed');
    if (evidence.subject_kind !== 'user' || !['user_statement', 'observed_activity'].includes(evidence.domain))
        protocol.fail('possession_source_scope_invalid');
    const targetId = Number(action.targetId);
    if (!Number.isSafeInteger(targetId) || targetId < 0) protocol.fail('possession_target_invalid');
    if (['ignore', 'create'].includes(action.outcome) && targetId !== 0) protocol.fail('possession_target_invalid');
    const target = targetId ? read(db, targetId) : null;
    if (!['ignore', 'create'].includes(action.outcome) && (!target || target.status !== 'active'))
        protocol.fail('possession_target_not_active');
    const allowed = new Set(activeSnapshot(db).map(row => Number(row.id)));
    if (targetId && !allowed.has(targetId)) protocol.fail('possession_target_not_offered');
    return { target, targetId };
}

function enqueueProjection(db, row, priority) {
    protocol.enqueueJob(db, { stage: 'search_projection', targetType: 'possession', targetId: row.id,
        inputRevision: row.revision, inputHash: row.input_hash, priority });
}

function commit(db, action, { priority = protocol.BACKFILL_JOB_PRIORITY } = {}) {
    const evidence = evidenceStore.read(db, Number(action.evidenceId));
    if (!evidence) protocol.fail('possession_source_missing');
    const { target } = validateAction(db, action, evidence);
    if (action.outcome === 'ignore') return { outcome: 'no_change' };
    const slotKey = validateText(action.slotKey, 'possession_slot_required', 96).toLocaleLowerCase();
    if (!SLOT_KEY_RE.test(slotKey)) protocol.fail('possession_slot_invalid');
    const label = validateText(action.label, 'possession_label_invalid', 100);
    const summary = validateText(action.summary, 'possession_summary_invalid', 400);
    const observedAt = action.observedAt || evidence.event_from
        || evidence.sources.map(source => source.source_time).filter(Boolean).sort().at(-1) || null;
    const source = sourceRef(evidence);
    const now = Date.now();

    return db.transaction(() => {
        if (action.outcome === 'create') {
            if (db.prepare("SELECT 1 FROM memory_possessions WHERE scope='default' AND slot_key=? AND status='active'").get(slotKey))
                protocol.fail('possession_active_slot_conflict');
            const sources = [source];
            const hash = inputHash({ slotKey, label, summary, status: 'active', observedAt, sources });
            const result = db.prepare(`INSERT INTO memory_possessions(
                slot_key,label_enc,summary_enc,status,revision,input_hash,source_evidence_json,
                observed_at,reviewer,created_at,updated_at) VALUES(?,?,?,'active',1,?,?,?,?,?,?)`).run(
                slotKey, protocol.encrypt(label), protocol.encrypt(summary), hash, JSON.stringify(sources),
                observedAt, action.reviewer, now, now);
            const row = read(db, Number(result.lastInsertRowid));
            enqueueProjection(db, row, priority);
            return { outcome: 'created', possession_id: row.id };
        }

        if (Number(action.expectedTargetRevision) !== Number(target.revision)
            || action.targetInputHash !== target.input_hash) protocol.fail('possession_target_cas_failed');
        if (slotKey !== target.slot_key) protocol.fail('possession_slot_changed');
        if (action.outcome === 'retire' && (label !== target.label || summary !== target.summary))
            protocol.fail('possession_retire_content_changed');
        const sources = [...target.sources.filter(item => Number(item.evidence_id) !== Number(source.evidence_id)), source];

        if (action.outcome === 'replace') {
            const retiredHash = inputHash({ slotKey: target.slot_key, label: target.label,
                summary: target.summary, status: 'retired', observedAt: target.observed_at, sources });
            const retired = db.prepare(`UPDATE memory_possessions SET status='retired',revision=revision+1,
                input_hash=?,source_evidence_json=?,reviewer=?,updated_at=?
                WHERE id=? AND status='active' AND revision=? AND input_hash=?`).run(
                retiredHash, JSON.stringify(sources), action.reviewer, now,
                target.id, target.revision, target.input_hash);
            if (retired.changes !== 1) protocol.fail('possession_target_cas_failed');
            const nextSources = [source];
            const nextHash = inputHash({ slotKey, label, summary, status: 'active', observedAt, sources: nextSources });
            const result = db.prepare(`INSERT INTO memory_possessions(
                slot_key,label_enc,summary_enc,status,revision,input_hash,source_evidence_json,
                observed_at,reviewer,created_at,updated_at) VALUES(?,?,?,'active',1,?,?,?,?,?,?)`).run(
                slotKey, protocol.encrypt(label), protocol.encrypt(summary), nextHash, JSON.stringify(nextSources),
                observedAt, action.reviewer, now, now);
            const replacement = Number(result.lastInsertRowid);
            db.prepare('UPDATE memory_possessions SET superseded_by=? WHERE id=?').run(replacement, target.id);
            enqueueProjection(db, read(db, target.id), priority);
            enqueueProjection(db, read(db, replacement), priority);
            return { outcome: 'replaced', possession_id: replacement, retired_id: target.id };
        }

        const status = action.outcome === 'retire' ? 'retired' : 'active';
        const hash = inputHash({ slotKey, label, summary, status, observedAt, sources });
        const changed = db.prepare(`UPDATE memory_possessions SET label_enc=?,summary_enc=?,status=?,
            revision=revision+1,input_hash=?,source_evidence_json=?,observed_at=?,reviewer=?,updated_at=?
            WHERE id=? AND status='active' AND revision=? AND input_hash=?`).run(
            protocol.encrypt(label), protocol.encrypt(summary), status, hash, JSON.stringify(sources),
            observedAt, action.reviewer, now, target.id, target.revision, target.input_hash);
        if (changed.changes !== 1) protocol.fail('possession_target_cas_failed');
        const row = read(db, target.id);
        enqueueProjection(db, row, priority);
        return { outcome: status === 'retired' ? 'retired' : 'updated', possession_id: row.id };
    })();
}

function migrate(db) {
    db.exec(SCHEMA);
    db.exec(`
        ALTER TABLE memory_search_projection RENAME TO memory_search_projection_v125;
        CREATE TABLE memory_search_projection (
            projection_key TEXT PRIMARY KEY,
            target_type TEXT NOT NULL CHECK(target_type IN('claim','fragment','episode','saga','profile','possession')),
            target_id INTEGER NOT NULL,field TEXT,revision INTEGER NOT NULL,input_hash TEXT NOT NULL,
            text_enc TEXT NOT NULL,metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json)),
            updated_at INTEGER NOT NULL
        );
        INSERT INTO memory_search_projection SELECT * FROM memory_search_projection_v125;
        DROP TABLE memory_search_projection_v125;
        CREATE INDEX idx_memory_search_projection_target ON memory_search_projection(target_type,target_id);
    `);
    const fragments = db.prepare("SELECT id FROM memory_fragments WHERE status='active' AND observation_state='quoted' ORDER BY id").all();
    for (const fragment of fragments) {
        for (const evidence of evidenceStore.forFragment(db, fragment.id)) {
            if (!evidenceStore.eligible(db, evidence.id)) continue;
            if (evidence.subject_kind !== 'user' || !['user_statement', 'observed_activity'].includes(evidence.domain)) continue;
            protocol.enqueueJob(db, { stage: 'possession_sync', targetType: 'fragment', targetId: evidence.id,
                inputRevision: evidence.revision, inputHash: evidence.input_hash,
                priority: protocol.BACKFILL_JOB_PRIORITY });
        }
    }
}

async function runSyncBatch(db, backend, { limit = 10 } = {}) {
    if (!backend || typeof backend.propose !== 'function') {
        return { synced: 0, skipped: true, reason: 'backend_unconfigured' };
    }
    const jobs = protocol.leaseJobs(db, 'possession_sync', { limit });
    let synced = 0;
    for (const job of jobs) {
        if (Number(job.attempts || 0) > MAX_SYNC_ATTEMPTS) {
            protocol.finishJob(db, job, 'needs_review', 'possession_sync_max_retries');
            continue;
        }
        try {
            const snap = snapshot(db, job.target_id);
            const ev = snap.source || snap.evidence;
            const decision = await backend.propose({ stage: 'possession_sync', job, input: snap });
            if (decision && OUTCOMES.includes(decision.outcome)) {
                commit(db, { ...decision, evidenceId: job.target_id,
                    expectedRevision: ev.revision, inputHash: ev.input_hash },
                    { priority: job.priority });
                protocol.finishJob(db, job, 'done');
                synced += 1;
            } else {
                protocol.finishJob(db, job, 'retry', 'possession_decision_invalid');
            }
        } catch (err) {
            protocol.finishJob(db, job, Number(job.attempts || 0) >= MAX_SYNC_ATTEMPTS ? 'needs_review' : 'retry',
                err.code || 'possession_sync_failed');
        }
    }
    return { synced };
}

function listForUi(db) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_possessions'").get()) {
        return { active: [], retired: [] };
    }
    const rows = db.prepare(`SELECT * FROM memory_possessions WHERE scope=? ORDER BY updated_at DESC`)
        .all(protocol.SCOPE)
        .map(row => ({
            id: row.id,
            slot_key: row.slot_key,
            label: row.label_enc ? protocol.decrypt(row.label_enc) : (row.label || ''),
            summary: protocol.decrypt(row.summary_enc),
            status: row.status,
            replaced_by_id: row.replaced_by_id || null,
            retired_reason: row.retired_reason || null,
            revision: row.revision,
            sources: parseSources(row),
            updated_at: row.updated_at,
        }));
    return {
        active: rows.filter(r => r.status === 'active'),
        retired: rows.filter(r => r.status !== 'active').slice(0, 30),
    };
}

module.exports = { SCHEMA, OUTCOMES, SLOT_KEY_RE, MAX_ACTIVE_SNAPSHOT, MAX_SYNC_ATTEMPTS, inputHash, read, readable,
    activeSnapshot, snapshot, commit, migrate, runSyncBatch, listForUi };
