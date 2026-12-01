'use strict';

const protocol = require('./memoryProtocol');
const identity = require('./memoryConstellationIdentity');
const { USER, AI, isCoreIdentity, isCoreIdentityComposite } = require('./memoryConfig');

const KINDS = Object.freeze(['lasting_identity', 'ongoing_theme', 'meaningful_place', 'bounded_event', 'cherished']);
const MAX_HINTS = 32;
const MAX_QUERY_HINTS = 20;
const MAX_RELATED_EVIDENCE = 12;
const DISCOVERY_DOMAINS = new Set(['user_statement', 'observed_activity', 'interaction', 'correction']);
const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_constellation_discovery_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    anchor_claim_id INTEGER NOT NULL REFERENCES memory_claims(id),
    input_hash TEXT NOT NULL UNIQUE,
    proposed_name TEXT NOT NULL,
    proposed_category TEXT NOT NULL,
    basis TEXT NOT NULL,
    identity_candidate_id INTEGER REFERENCES memory_constellation_candidates(id),
    status TEXT NOT NULL CHECK(status IN('pending_identity','contained','rejected','needs_resolution')),
    reviewer TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
`;

function normalize(value) {
    return String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
}

function evidenceText(claim) {
    return [claim?.body, ...(claim?.sources || []).map(source => source.quote)]
        .filter(Boolean).join('\n').normalize('NFKC');
}

function lexicalHintCandidates(items, limit = MAX_HINTS) {
    const ranked = new Map();
    const coreNames = [USER.name, AI.name].map(normalize).filter(Boolean);
    const add = (value, kind, weight) => {
        const term = String(value || '').normalize('NFKC').trim();
        const key = normalize(term);
        if ([...term].length < 2 || [...term].length > 48 || !key
            || coreNames.includes(key) || isCoreIdentityComposite(term)) return;
        const previous = ranked.get(key);
        if (!previous || previous.weight < weight) ranked.set(key, { term, kind, weight });
    };
    for (const item of items || []) {
        let text = evidenceText(item);
        for (const name of [USER.name, AI.name]) {
            if (name) text = text.split(String(name).normalize('NFKC')).join(' ');
        }
        for (const match of text.matchAll(/《([^》]{2,48})》/gu)) add(match[1], 'quoted', 14);
        for (const match of text.matchAll(/([\p{Script=Han}]{1,8})[·•]([\p{Script=Han}]{1,8})/gu)) {
            add(match[0].replace('•', '·'), 'middle_dot', 16);
            if ([...match[1]].length >= 2) add(match[1], 'middle_dot_part', 10);
            if ([...match[2]].length >= 2) add(match[2], 'middle_dot_part', 10);
        }
        for (const match of text.matchAll(/\b(?:[A-Z][A-Za-z0-9'-]{1,23}|[A-Z0-9]{2,16})(?:\s+(?:[A-Z][A-Za-z0-9'-]{1,23}|[A-Z0-9]{2,16})){0,2}\b/gu))
            add(match[0], 'ascii_name', 12);
        for (const match of text.matchAll(/[\p{Script=Han}]{2,48}/gu)) {
            const chars = [...match[0]];
            for (const size of [8, 6, 4, 3, 2]) {
                if (chars.length < size) continue;
                for (let start = 0; start <= chars.length - size; start++)
                    add(chars.slice(start, start + size).join(''), 'han_window', 3 + size / 10);
            }
        }
    }
    return [...ranked.values()].sort((a, b) => b.weight - a.weight
        || [...b.term].length - [...a.term].length || a.term.localeCompare(b.term))
        .slice(0, Math.max(1, Math.min(Number(limit) || MAX_HINTS, 64)));
}

function readyEvidence(db, evidenceId) {
    let claim;
    try { claim = protocol.readClaim(db, evidenceId); } catch (_) { return null; }
    const pool = db.prepare('SELECT state,evidence_fingerprint FROM memory_evidence_pool WHERE claim_id=?').get(evidenceId);
    if (!protocol.eligible(db, evidenceId) || !pool
        || !['grounded', 'unassigned', 'topic_only'].includes(pool.state)) return null;
    return { ...claim, evidence_fingerprint: pool.evidence_fingerprint };
}

function evidenceDays(claim) {
    return [...new Set((claim.sources || []).map(source => String(source.source_time || '').slice(0, 10))
        .filter(value => /^\d{4}-\d{2}-\d{2}$/.test(value)))].sort();
}

function relatedEvidence(db, anchor) {
    const search = require('./memorySearchProjection');
    const matches = new Map();
    const hintEvidence = new Map();
    const queried = new Set();
    let seeds = [anchor];
    for (let round = 0; round < 2 && queried.size < MAX_QUERY_HINTS; round++) {
        const hints = lexicalHintCandidates(seeds, 24);
        let used = 0;
        for (const hint of hints) {
            const key = normalize(hint.term);
            if (queried.has(key) || used >= 12 || queried.size >= MAX_QUERY_HINTS) continue;
            queried.add(key);
            used++;
            const ids = new Set(seeds.filter(claim => normalize(evidenceText(claim)).includes(key))
                .map(claim => claim.id));
            for (const row of search.search(db, hint.term, 20)) {
                if (!['claim', 'fragment'].includes(row.target_type)) continue;
                const claim = readyEvidence(db, Number(row.target_id));
                if (!claim || claim.subject_kind !== 'user' || !DISCOVERY_DOMAINS.has(claim.domain)
                    || !normalize(evidenceText(claim)).includes(key)) continue;
                ids.add(claim.id);
                if (Number(claim.id) === Number(anchor.id)) continue;
                const current = matches.get(claim.id) || { claim, score: 0, terms: new Set() };
                if (!current.terms.has(key)) current.score += hint.weight;
                current.terms.add(key);
                matches.set(claim.id, current);
            }
            if (ids.size > 1) hintEvidence.set(key, { hint, ids });
        }
        seeds = [anchor, ...[...matches.values()].sort((a, b) => b.score - a.score)
            .slice(0, MAX_RELATED_EVIDENCE).map(value => value.claim)];
    }
    const related = [...matches.values()].sort((a, b) => b.score - a.score
        || b.terms.size - a.terms.size || Number(b.claim.id) - Number(a.claim.id))
        .slice(0, MAX_RELATED_EVIDENCE).map(value => value.claim);
    const all = [anchor, ...related];
    const lexical_hints = [...hintEvidence.values()].map(({ hint, ids }) => {
        const evidenceIds = [...ids].sort((a, b) => Number(a) - Number(b));
        const days = [...new Set(all.filter(claim => evidenceIds.includes(claim.id)).flatMap(evidenceDays))].sort();
        return { hint: hint.term, kind: hint.kind, evidence_ids: evidenceIds,
            count: evidenceIds.length, days: days.length };
    }).sort((a, b) => b.count - a.count || b.days - a.days
        || [...b.hint].length - [...a.hint].length).slice(0, 12);
    return { related, lexical_hints };
}

function existingEntities(db, hints) {
    const terms = new Set((hints || []).map(item => normalize(item.hint)).filter(Boolean));
    if (!terms.size) return [];
    return db.prepare(`SELECT id,name,category,status,aliases FROM entity_profiles
        WHERE COALESCE(memory_scope,'default')='default' ORDER BY id`).all().filter(row => {
        let aliases = [];
        try { aliases = JSON.parse(row.aliases || '[]'); } catch (_) { /* invalid legacy aliases do not match */ }
        return [row.name, ...aliases].some(value => terms.has(normalize(value)));
    }).slice(0, 20).map(row => ({ ...row, aliases: (() => {
        try { return JSON.parse(row.aliases || '[]'); } catch (_) { return []; }
    })() }));
}

function snapshot(db, claimId) {
    const claim = readyEvidence(db, claimId);
    if (!claim) protocol.fail('constellation_discovery_claim_not_ready');
    const { related, lexical_hints } = relatedEvidence(db, claim);
    const evidence = [claim, ...related];
    const clusterHash = protocol.hash(evidence.map(item => ({ id: item.id, revision: item.revision,
        input_hash: item.input_hash, evidence_fingerprint: item.evidence_fingerprint })));
    return { claim_id: claim.id, revision: claim.revision, input_hash: claim.input_hash,
        body: claim.body, domain: claim.domain, subject_kind: claim.subject_kind,
        temporal_state: claim.temporal_state, sources: claim.sources,
        evidence_fingerprint: claim.evidence_fingerprint,
        contract: {
            purpose: 'Discover a durable identity, theme, place, bounded event, or cherished subject from current Fragment evidence.',
            naming: 'Use a concise stable ontology noun found verbatim in offered evidence, never a one-time action phrase.',
            multilingual: 'Equivalent translated and original-language names are one identity; keep one supported primary name and submit other exact forms as identity aliases.',
            evidence: 'claimIds may reference only allowed_evidence_ids and must include claim_id. Multi-evidence proposals must echo clusterHash.',
        },
        cluster_hash: clusterHash, allowed_evidence_ids: evidence.map(item => item.id),
        related_evidence: related.map(item => ({ id: item.id, revision: item.revision,
            input_hash: item.input_hash, body: item.body, domain: item.domain,
            subject_kind: item.subject_kind, temporal_state: item.temporal_state,
            sources: item.sources, days: evidenceDays(item) })),
        lexical_hints, existing_entities: existingEntities(db, lexical_hints) };
}

function commit(db, decision) {
    const input = snapshot(db, decision.claimId);
    if (Number(decision.expectedRevision) !== Number(input.revision)
        || decision.inputHash !== input.evidence_fingerprint) protocol.fail('constellation_discovery_cas_failed');
    const name = String(decision.name || '').normalize('NFKC').trim();
    if (!name || isCoreIdentity(name) || isCoreIdentityComposite(name))
        protocol.fail('constellation_discovery_name_invalid');
    if (!identity.CATEGORIES.includes(decision.category) || !KINDS.includes(decision.basis))
        protocol.fail('constellation_discovery_type_invalid');
    if (!['candidate', 'contained', 'rejected', 'needs_resolution'].includes(decision.outcome))
        protocol.fail('constellation_discovery_outcome_invalid');
    const claimIds = [...new Set((decision.claimIds || [input.claim_id]).map(Number))].sort((a, b) => a - b);
    const allowed = new Set(input.allowed_evidence_ids.map(Number));
    if (!claimIds.includes(Number(input.claim_id)) || claimIds.some(id => !allowed.has(id)))
        protocol.fail('constellation_discovery_evidence_not_offered');
    if (claimIds.length > 1 && decision.clusterHash !== input.cluster_hash)
        protocol.fail('constellation_discovery_cluster_cas_failed');
    const offered = new Map([[input.claim_id, input], ...input.related_evidence.map(item => [item.id, item])]);
    const selected = claimIds.map(id => offered.get(id));
    if (decision.outcome === 'candidate' && !selected.some(item => normalize(evidenceText(item)).includes(normalize(name))))
        protocol.fail('constellation_discovery_name_not_in_evidence');
    const candidateHash = protocol.hash({ claim_id: input.claim_id, revision: input.revision,
        claim_hash: input.input_hash, evidence_fingerprint: input.evidence_fingerprint,
        cluster_hash: input.cluster_hash, claim_ids: claimIds,
        name, category: decision.category, basis: decision.basis });
    return db.transaction(() => {
        let candidateId = null;
        let status = decision.outcome;
        if (decision.outcome === 'candidate') {
            const candidate = identity.createCandidate(db, { claimIds, name, category: decision.category });
            candidateId = candidate.id;
            status = 'pending_identity';
            protocol.enqueueJob(db, { stage: 'constellation_identity', targetType: 'candidate', targetId: candidate.id,
                inputRevision: input.revision, inputHash: candidate.input_hash, priority: decision.priority });
        }
        const now = Date.now();
        db.prepare(`INSERT INTO memory_constellation_discovery_candidates(
            anchor_claim_id,input_hash,proposed_name,proposed_category,basis,identity_candidate_id,status,reviewer,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(input_hash) DO UPDATE SET reviewer=excluded.reviewer,
            updated_at=excluded.updated_at`).run(input.claim_id, candidateHash, name, decision.category,
            decision.basis, candidateId, status, decision.reviewer, now, now);
        return { outcome: decision.outcome, identity_candidate_id: candidateId,
            evidence_ids: claimIds, input_hash: candidateHash };
    })();
}

module.exports = { SCHEMA, KINDS, MAX_HINTS, MAX_QUERY_HINTS, MAX_RELATED_EVIDENCE,
    lexicalHintCandidates, relatedEvidence, snapshot, commit };
