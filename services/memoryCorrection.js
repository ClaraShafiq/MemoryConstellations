'use strict';

const protocol = require('./memoryProtocol');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_correction_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id INTEGER NOT NULL REFERENCES chats(id),
    message_id INTEGER NOT NULL REFERENCES messages(id),
    message_fingerprint TEXT NOT NULL,
    quote_enc TEXT NOT NULL,
    correction_enc TEXT NOT NULL,
    target_claim_id INTEGER REFERENCES memory_claims(id),
    input_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK(status IN('queued','applied','unlocated','needs_review','stale')),
    reviewer TEXT,
    replacement_claim_id INTEGER REFERENCES memory_claims(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_correction_inbox_state
    ON memory_correction_inbox(status,updated_at);
`;

function submit(db, input) {
    const source = protocol.captureSource(db, Number(input.messageId), input.quote);
    const message = db.prepare('SELECT chat_id FROM messages WHERE id=?').get(source.message_id);
    if (Number(input.chatId) !== Number(message.chat_id)) protocol.fail('correction_chat_mismatch');
    const correction = String(input.correction || '').trim();
    if (!correction) protocol.fail('correction_body_required');
    let targetClaimId = input.targetClaimId == null ? null : Number(input.targetClaimId);
    if (input.targetFragmentId != null) {
        const fragmentId = Number(input.targetFragmentId);
        if (!Number.isSafeInteger(fragmentId) || fragmentId <= 0) protocol.fail('correction_target_invalid');
        const evidence = require('./memoryFragmentEvidence').forFragment(db, fragmentId);
        if (evidence.length > 1) protocol.fail('correction_target_ambiguous');
        targetClaimId = evidence[0]?.id ?? null;
        if (targetClaimId === null) protocol.fail('correction_target_invalid');
    }
    if (targetClaimId !== null && (!Number.isSafeInteger(targetClaimId) || targetClaimId <= 0))
        protocol.fail('correction_target_invalid');
    const inputHash = protocol.hash({ chat_id: Number(input.chatId), source, correction, target_claim_id: targetClaimId });
    const now = Date.now();
    db.prepare(`INSERT OR IGNORE INTO memory_correction_inbox(
        chat_id,message_id,message_fingerprint,quote_enc,correction_enc,target_claim_id,input_hash,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'queued',?,?)`).run(Number(input.chatId), source.message_id,
        source.message_fingerprint, protocol.encrypt(source.quote), protocol.encrypt(correction),
        targetClaimId, inputHash, now, now);
    const receipt = db.prepare('SELECT id,input_hash,status FROM memory_correction_inbox WHERE input_hash=?').get(inputHash);
    protocol.enqueueJob(db, { stage: 'correction_review', targetType: 'correction', targetId: receipt.id,
        inputRevision: 1, inputHash: receipt.input_hash, priority: protocol.LIVE_JOB_PRIORITY });
    return receipt;
}

function snapshot(db, receiptId) {
    const row = db.prepare('SELECT * FROM memory_correction_inbox WHERE id=?').get(receiptId);
    if (!row) protocol.fail('correction_receipt_missing');
    const source = protocol.captureSource(db, row.message_id, protocol.decrypt(row.quote_enc));
    if (source.message_fingerprint !== row.message_fingerprint) {
        db.prepare("UPDATE memory_correction_inbox SET status='stale',updated_at=? WHERE id=?").run(Date.now(), row.id);
        protocol.fail('correction_source_changed');
    }
    const target = row.target_claim_id ? protocol.readClaim(db, row.target_claim_id) : null;
    return { id: row.id, input_hash: row.input_hash, status: row.status, chat_id: row.chat_id,
        correction: protocol.decrypt(row.correction_enc), source, target };
}

function review(db, decision) {
    const input = snapshot(db, decision.receiptId);
    if (input.status !== 'queued' && input.status !== 'needs_review') protocol.fail('correction_not_reviewable');
    if (decision.inputHash !== input.input_hash || !decision.reviewer) protocol.fail('correction_cas_failed');
    if (decision.outcome === 'unlocated' || decision.outcome === 'needs_review') {
        db.prepare('UPDATE memory_correction_inbox SET status=?,reviewer=?,updated_at=? WHERE id=? AND input_hash=?')
            .run(decision.outcome, decision.reviewer, Date.now(), input.id, input.input_hash);
        return { outcome: decision.outcome, replacement_claim_id: null };
    }
    if (decision.outcome !== 'applied' || !input.target) protocol.fail('correction_target_required');
    if (Number(decision.expectedRevision) !== Number(input.target.revision)
        || decision.targetInputHash !== input.target.input_hash) protocol.fail('correction_target_cas_failed');
    return db.transaction(() => {
        const source = input.source;
        const temporal = { state: decision.temporalState || input.target.temporal_state,
            event_from: input.target.event_from, event_until: input.target.event_until,
            precision: input.target.time_precision };
        const memoryType = {
            preference: 'preference', event: 'event', current_state: 'state',
            opinion: 'reflection', fiction: 'reflection', unresolved: 'reflection',
        }[input.target.duty] || 'fact';
        const contentHash = protocol.hash({ contract: 'fragment-correction-v1', receipt_id: input.id,
            body: input.correction, source });
        const inserted = db.prepare(`INSERT INTO memory_fragments(
            type,entity,content,emotional_weight,source,source_date,status,source_msg_ids,
            observation_json,observation_state,content_hash)
            VALUES('observation','unassigned',?,0.5,'chat',?,'active',?,?,'quoted',?)`).run(
            input.correction, String(source.source_time || '').slice(0, 10) || null,
            JSON.stringify([source.message_id]), JSON.stringify({ contract: 'fragment-correction-v1',
                memory_type: memoryType, subject: input.target.subject_kind || 'unknown',
                domain: 'correction', sensitivity: 'none',
                temporal, evidence: [source] }), contentHash);
        const replacement = require('./memoryFragmentEvidence').enqueueDirect(
            db, Number(inserted.lastInsertRowid), protocol.LIVE_JOB_PRIORITY);
        if (!replacement) protocol.fail('correction_fragment_persist_failed');
        protocol.supersedeClaim(db, input.target.id, { expectedRevision: input.target.revision,
            inputHash: input.target.input_hash, actor: decision.reviewer });
        db.prepare(`UPDATE memory_correction_inbox SET status='applied',reviewer=?,replacement_claim_id=?,updated_at=?
            WHERE id=? AND input_hash=?`).run(decision.reviewer, replacement.id, Date.now(), input.id, input.input_hash);
        return { outcome: 'applied', replacement_claim_id: replacement.id,
            replacement_fragment_id: replacement.fragment_id };
    })();
}

function withdrawFragment(db, fragmentId, { reason = 'corrected_by_user', actor = 'correction' } = {}) {
    const fid = Number(fragmentId);
    if (!Number.isSafeInteger(fid) || fid < 1) protocol.fail('correction_fragment_invalid');
    const row = db.prepare('SELECT id,status,content FROM memory_fragments WHERE id=?').get(fid);
    if (!row) return { withdrawn: false, reason: 'fragment_missing' };
    return db.transaction(() => {
        if (!['superseded', 'deleted', 'tombstone'].includes(row.status)) {
            db.prepare("UPDATE memory_fragments SET status='superseded' WHERE id=?").run(fid);
        }
        const evidence = require('./memoryFragmentEvidence');
        const claimId = evidence.syntheticId(fid);
        try {
            const claim = protocol.readClaim(db, claimId);
            if (claim.claim_status !== 'superseded') {
                protocol.supersedeClaim(db, claimId, {
                    expectedRevision: claim.revision,
                    inputHash: claim.input_hash,
                    actor,
                });
            }
        } catch {}
        try {
            require('./memorySearchProjection').refreshClaim(db, claimId);
        } catch {}
        protocol.recordAction(db, 'fragment', fid, 1, 'withdraw',
            { status: row.status, reason }, { status: 'superseded', reason }, actor);
        return { withdrawn: true, fragment_id: fid, status: 'superseded' };
    })();
}

function reviewPrompt(receipt) {
    return `Review memory correction receipt #${receipt.id}.\n` +
        `Feedback: ${receipt.feedback}\n` +
        `Linked target: ${receipt.target_type || 'none'}:${receipt.target_id || 'none'}\n` +
        `Return JSON: {"outcome":"accepted|rejected|needs_review","reason":"...","withdraw_fragment_ids":[]}`;
}

async function runReviewBatch(db, backend, { limit = 10, reviewer = 'correction_reviewer' } = {}) {
    if (!backend || typeof backend.propose !== 'function') {
        return { reviewed: 0, skipped: true, reason: 'backend_unconfigured' };
    }
    const jobs = protocol.leaseJobs(db, 'correction_review', { limit });
    let reviewed = 0;
    for (const job of jobs) {
        try {
            const rec = snapshot(db, job.target_id);
            const decision = await backend.propose({
                stage: 'correction_review',
                job,
                input: rec,
                prompt: reviewPrompt(rec),
            });
            const outcome = ['accepted', 'rejected', 'needs_review'].includes(decision?.outcome)
                ? decision.outcome : 'needs_review';
            review(db, {
                receiptId: rec.id,
                inputHash: rec.input_hash,
                outcome,
                reviewer: decision?.reviewer || reviewer,
                reason: decision?.reason || '',
            });
            if (outcome === 'accepted' && Array.isArray(decision?.withdraw_fragment_ids)) {
                for (const fid of decision.withdraw_fragment_ids) withdrawFragment(db, fid);
            }
            protocol.finishJob(db, job, outcome === 'needs_review' ? 'needs_review' : 'done');
            reviewed += 1;
        } catch (err) {
            protocol.finishJob(db, job, 'retry', err.code || 'correction_review_failed');
        }
    }
    return { reviewed };
}

module.exports = { SCHEMA, submit, snapshot, review, withdrawFragment, reviewPrompt, runReviewBatch };
