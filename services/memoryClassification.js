'use strict';

const protocol = require('./memoryProtocol');
const { NODE_ROLES } = require('./memorySemanticContracts');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_claim_classification (
    claim_id INTEGER PRIMARY KEY REFERENCES memory_claims(id) ON DELETE CASCADE,
    claim_revision INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN('linked','topic_only','no_independent_node','needs_resolution')),
    links_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(links_json)),
    topics_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(topics_json)),
    reviewer TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS memory_node_reviews (
    claim_id INTEGER NOT NULL REFERENCES memory_claims(id) ON DELETE CASCADE,
    entity_id INTEGER NOT NULL REFERENCES entity_profiles(id),
    role TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN('supported','rejected','pending')),
    claim_revision INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    quote_enc TEXT,
    reviewer TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(claim_id,entity_id,role)
);
`;

const ROLES = new Set(NODE_ROLES);

function availability(db, claimId) {
    const claim = protocol.readClaim(db, claimId);
    if (!protocol.sourcesCurrent(db, claim)) return { available: false, reason: 'classification_source_changed' };
    if (claim.source_state !== 'supported' || claim.support_state !== 'supported'
        || claim.attribution_state !== 'supported') {
        return { available: false, reason: 'classification_no_supported_claims' };
    }
    // duty=unresolved (e.g. memory_type=reflection) is never readable and can never pass
    // node_review, so it must not be classified or turned into node_review jobs.
    if (!protocol.eligible(db, claim.id)) return { available: false, reason: 'classification_claim_not_eligible' };
    return { available: true, claim };
}

function snapshot(db, claimId) {
    const checked = availability(db, claimId);
    if (!checked.available) protocol.fail(checked.reason);
    const claim = checked.claim;
    return { claim_id: claim.id, revision: claim.revision, input_hash: claim.input_hash,
        body: claim.body, domain: claim.domain, temporal_state: claim.temporal_state, sources: claim.sources };
}

function commit(db, decision) {
    const checked = availability(db, decision.claimId);
    if (!checked.available) protocol.fail(checked.reason);
    const claim = checked.claim;
    if (decision.expectedRevision !== claim.revision || decision.inputHash !== claim.input_hash) protocol.fail('classification_cas_failed');
    if (!protocol.sourcesCurrent(db, claim)) protocol.fail('classification_source_changed');
    const outcomes = ['linked','topic_only','no_independent_node','needs_resolution'];
    if (!outcomes.includes(decision.outcome)) protocol.fail('classification_outcome_invalid');
    const links = Array.isArray(decision.links) ? decision.links : [];
    if (links.some(link => !Number.isSafeInteger(link.entity_id) || !ROLES.has(link.role))) protocol.fail('classification_link_invalid');
    if (decision.outcome === 'linked' && links.length === 0) protocol.fail('classification_links_required');
    if (decision.outcome !== 'linked' && links.length) protocol.fail('classification_links_forbidden');
    db.transaction(() => {
        db.prepare(`INSERT INTO memory_claim_classification(claim_id,claim_revision,input_hash,outcome,links_json,topics_json,reviewer)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(claim_id) DO UPDATE SET claim_revision=excluded.claim_revision,
            input_hash=excluded.input_hash,outcome=excluded.outcome,links_json=excluded.links_json,
            topics_json=excluded.topics_json,reviewer=excluded.reviewer,updated_at=CURRENT_TIMESTAMP`).run(
            claim.id, claim.revision, claim.input_hash, decision.outcome, JSON.stringify(links),
            JSON.stringify(decision.topics || []), decision.reviewer,
        );
        const priority = protocol.resolveJobPriority(db, 'fragment_classification', claim.id,
            claim.revision, claim.input_hash, decision.priority);
        for (const link of links) protocol.enqueueJob(db, { stage: 'node_review',
            targetType: `fragment_node:${link.entity_id}:${link.role}`, targetId: claim.id,
            inputRevision: claim.revision, inputHash: claim.input_hash, priority });
        protocol.enqueueJob(db, { stage: 'evidence_resolution', targetType: 'fragment', targetId: claim.id,
            inputRevision: claim.revision, inputHash: claim.input_hash, priority });
    })();
    return { claim_id: claim.id, outcome: decision.outcome, links };
}

module.exports = { SCHEMA, ROLES, availability, snapshot, commit };
