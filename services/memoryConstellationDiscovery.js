'use strict';

const protocol = require('./memoryProtocol');
const identity = require('./memoryConstellationIdentity');
const { USER, AI, isCoreIdentity, isCoreIdentityComposite } = require('./memoryConfig');

const KINDS = Object.freeze(['lasting_identity', 'ongoing_theme', 'meaningful_place', 'bounded_event', 'cherished']);
const MAX_HINTS = 32;
const MAX_QUERY_HINTS = 20;
const MAX_RELATED_EVIDENCE = 12;
const MAX_SEMANTIC_ENTITIES = 12;
const MAX_IN_FLIGHT_CANDIDATES = 12;
const MAX_EMBEDDING_CACHE = 256;
const DISCOVERY_DOMAINS = new Set(['user_statement', 'observed_activity', 'interaction', 'correction']);
const embeddingCaches = new WeakMap();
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

function cosineSimilarity(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || !left.length || left.length !== right.length) return null;
    let dot = 0;
    let leftNorm = 0;
    let rightNorm = 0;
    for (let index = 0; index < left.length; index++) {
        const a = Number(left[index]);
        const b = Number(right[index]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
        dot += a * b;
        leftNorm += a * a;
        rightNorm += b * b;
    }
    if (!leftNorm || !rightNorm) return null;
    return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

async function cachedEmbedding(embed, text) {
    if (typeof embed !== 'function') throw new Error('constellation_discovery_embedding_unavailable');
    let cache = embeddingCaches.get(embed);
    if (!cache) {
        cache = new Map();
        embeddingCaches.set(embed, cache);
    }
    const key = String(text || '').normalize('NFKC').trim();
    if (cache.has(key)) {
        const value = cache.get(key);
        cache.delete(key);
        cache.set(key, value);
        return value;
    }
    const value = await embed(key);
    cache.set(key, value);
    while (cache.size > MAX_EMBEDDING_CACHE) cache.delete(cache.keys().next().value);
    return value;
}

function entityRow(db, entityId) {
    const row = db.prepare(`SELECT id,name,category,status,aliases FROM entity_profiles
        WHERE id=? AND COALESCE(memory_scope,'default')='default'
          AND status IN('active','dormant','seed','contained')`).get(entityId);
    if (!row) return null;
    let aliases = [];
    try { aliases = JSON.parse(row.aliases || '[]'); } catch (_) { /* invalid legacy aliases stay empty */ }
    return { ...row, aliases };
}

function mergeEntities(lexical, semantic) {
    const merged = new Map();
    for (const row of lexical || []) merged.set(Number(row.id), { ...row, retrieval_channels: ['lexical'] });
    for (const row of semantic || []) {
        const id = Number(row.id);
        const current = merged.get(id);
        if (current) {
            current.retrieval_channels = [...new Set([...(current.retrieval_channels || []), 'semantic'])];
            current.semantic_distance = row.semantic_distance;
        } else merged.set(id, { ...row, retrieval_channels: ['semantic'] });
    }
    return [...merged.values()].slice(0, 20);
}

async function semanticEntities(db, queryText, { queryProfiles = require('./memoryVectorProjection').query,
    vectorOptions, limit = MAX_SEMANTIC_ENTITIES } = {}) {
    const rows = await queryProfiles(db, queryText, Math.max(limit * 3, 20),
        { ...(vectorOptions || {}), targetType: 'profile' });
    const matches = new Map();
    for (const row of rows || []) {
        if (row.target_type !== 'profile') continue;
        const entity = entityRow(db, Number(row.target_id));
        if (!entity) continue;
        const distance = row.vector_distance === null || row.vector_distance === undefined
            ? null : Number(row.vector_distance);
        const previous = matches.get(entity.id);
        if (!previous || (Number.isFinite(distance)
            && (!Number.isFinite(previous.semantic_distance) || distance < previous.semantic_distance))) {
            matches.set(entity.id, { ...entity,
                semantic_distance: Number.isFinite(distance) ? distance : null,
                semantic_projection_key: row.projection_key });
        }
    }
    return [...matches.values()].sort((a, b) => (a.semantic_distance ?? Infinity) - (b.semantic_distance ?? Infinity)
        || Number(a.id) - Number(b.id)).slice(0, limit);
}

async function semanticInFlightCandidates(db, queryText, { embed = require('./memory').getLocalEmbedding,
    limit = MAX_IN_FLIGHT_CANDIDATES, minSimilarity = 0.15 } = {}) {
    const rows = db.prepare(`SELECT id,proposed_name,proposed_category,status,input_hash,updated_at
        FROM memory_constellation_candidates
        WHERE scope='default' AND status IN('pending','identity_resolved')
          AND proposed_name IS NOT NULL AND TRIM(proposed_name)!=''
        ORDER BY updated_at DESC,id DESC LIMIT 48`).all();
    if (!rows.length) return [];
    const queryEmbedding = await cachedEmbedding(embed, queryText);
    const scored = [];
    for (const row of rows) {
        const candidateText = `${row.proposed_name}\n${row.proposed_category || ''}`;
        const similarity = cosineSimilarity(queryEmbedding, await cachedEmbedding(embed, candidateText));
        scored.push(similarity === null ? null : { id: row.id, name: row.proposed_name,
            category: row.proposed_category, status: row.status, input_hash: row.input_hash,
            semantic_similarity: similarity });
    }
    return scored.filter(row => row && row.semantic_similarity >= minSimilarity)
        .sort((a, b) => b.semantic_similarity - a.semantic_similarity || Number(a.id) - Number(b.id))
        .slice(0, limit);
}

async function enrichSnapshot(db, input, options = {}) {
    const queryText = [input.body, ...(input.lexical_hints || []).slice(0, 8).map(item => item.hint)]
        .filter(Boolean).join('\n');
    const errors = [];
    let semantic = [];
    let inFlight = [];
    try { semantic = await semanticEntities(db, queryText, options); } catch (_) {
        errors.push('verified_profiles_unavailable');
    }
    try { inFlight = await semanticInFlightCandidates(db, queryText, options); } catch (_) {
        errors.push('in_flight_candidates_unavailable');
    }
    return { ...input,
        existing_entities: mergeEntities(input.existing_entities, semantic),
        existing_candidates: inFlight,
        semantic_recall: {
            status: errors.length ? (semantic.length || inFlight.length ? 'partial' : 'unavailable') : 'available',
            verified_profile_matches: semantic.length,
            in_flight_candidate_matches: inFlight.length,
            errors,
        } };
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
            deduplication: 'existing_entities and existing_candidates are advisory semantic containment context, not evidence. Prefer contained or rejected over creating a duplicate identity.',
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

function coreStemName(name) {
    return String(name || '').normalize('NFKC').toLowerCase()
        .replace(/[《》「」【】（）()\[\]'"`·•\-_:：,.，。!！?？\s]+/g, '')
        .replace(/(?:系列|项目|计划|活动|专题|周边|作品|事件|主题)$/u, '')
        .trim();
}

function collectUnlinkedClusterAnchors(db, {
    cooldownMs = 2 * 60 * 60 * 1000,
    minClusterSize = 2,
    minDistinctDays = 2,
    limit = 12,
    now = Date.now(),
} = {}) {
    const settingsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_settings'").get();
    const stateKey = 'discovery_unlinked_cluster_last_at';
    if (settingsTable) {
        const prev = db.prepare('SELECT setting_value FROM user_settings WHERE setting_key=?').get(stateKey);
        if (prev && (now - Number(prev.setting_value || 0)) < cooldownMs) {
            return { skipped: true, reason: 'cooldown', clusters: [], enqueued: 0 };
        }
    }
    const fragmentEvidence = require('./memoryFragmentEvidence');
    const rows = db.prepare(`SELECT f.id,r.evidence_id,f.entity,f.type,f.content,f.source_date,f.created_at
        FROM memory_fragments f
        LEFT JOIN memory_fragment_evidence_refs r ON r.fragment_id=f.id AND r.active=1
        WHERE f.status='active' AND f.observation_state='quoted'
          AND NOT EXISTS(SELECT 1 FROM memory_evidence_pool p WHERE p.claim_id=COALESCE(r.evidence_id, 1000000000 + f.id) AND p.state='grounded')
          AND NOT EXISTS(SELECT 1 FROM fragment_entities fe WHERE fe.fragment_id=f.id AND COALESCE(fe.relation,'')!='rejected')
        ORDER BY f.id DESC LIMIT 180`).all();

    const buckets = new Map();
    for (const row of rows) {
        const stem = coreStemName(row.entity || '');
        if (!stem || stem.length < 2) continue;
        if (!buckets.has(stem)) buckets.set(stem, { stem, label: String(row.entity || '').trim(), rows: [], days: new Set() });
        const b = buckets.get(stem);
        b.rows.push(row);
        const day = String(row.source_date || row.created_at || '').slice(0, 10);
        if (day) b.days.add(day);
    }

    const clusters = [];
    let enqueued = 0;
    for (const bucket of buckets.values()) {
        if (bucket.rows.length < minClusterSize || bucket.days.size < minDistinctDays) continue;
        if (clusters.length >= limit) break;
        const anchor = bucket.rows[bucket.rows.length - 1];
        const existingActive = db.prepare(`SELECT id,status FROM entity_profiles
            WHERE memory_scope=? AND status='dormant' AND LOWER(name)=LOWER(?)`).get(protocol.SCOPE, bucket.label);
        if (existingActive) continue; // skip dormant entities in discovery
        const evidenceId = anchor.evidence_id || fragmentEvidence.syntheticId(anchor.id);
        let ev = null;
        try { ev = fragmentEvidence.read(db, evidenceId); } catch {}
        if (ev) {
            protocol.enqueueJob(db, {
                stage: 'constellation_discovery',
                targetType: 'claim',
                targetId: evidenceId,
                inputRevision: ev.revision,
                inputHash: ev.input_hash,
                priority: protocol.BACKFILL_JOB_PRIORITY,
            });
            enqueued += 1;
        }
        clusters.push({
            stem: bucket.stem,
            label: bucket.label,
            anchor_claim_id: anchor.id,
            fragment_ids: bucket.rows.map(r => r.id),
            distinct_days: bucket.days.size,
        });
    }
    if (settingsTable) {
        db.prepare(`INSERT INTO user_settings(setting_key,setting_value) VALUES(?,?)
            ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value`)
            .run(stateKey, String(now));
    }
    return { skipped: false, clusters, enqueued };
}

module.exports = { SCHEMA, KINDS, MAX_HINTS, MAX_QUERY_HINTS, MAX_RELATED_EVIDENCE,
    MAX_SEMANTIC_ENTITIES, MAX_IN_FLIGHT_CANDIDATES, lexicalHintCandidates, relatedEvidence,
    existingEntities, cosineSimilarity, semanticEntities, semanticInFlightCandidates, enrichSnapshot,
    coreStemName, collectUnlinkedClusterAnchors,
    snapshot, commit };
