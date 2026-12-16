'use strict';

// Optional default HTTP/LLM maintenance backend adapter.
// Wraps services/llm.js (callLLM) into the memoryCodexExecutor { propose(packet) } contract
// whenever a deployment has configured api_configs (is_default=1) and did not provide
// a custom MEMORY_MAINTENANCE_BACKEND or Codex CLI override.

const { NODE_ROLES } = require('./memorySemanticContracts');
const { CATEGORIES } = require('./memoryConstellationIdentity');
const { BASES } = require('./memoryConstellation');
const { getWorldContext } = require('./worldContext');

const DISCOVERY_KINDS = Object.freeze(['lasting_identity', 'ongoing_theme', 'meaningful_place', 'bounded_event', 'cherished']);
const REVIEWER_ID = 'default_llm_reviewer';
const ROLE_SET = new Set(NODE_ROLES);
const CATEGORY_SET = new Set(CATEGORIES);
const DISCOVERY_KIND_SET = new Set(DISCOVERY_KINDS);
const SLOT_KEY_RE = /^[a-z0-9][a-z0-9:_-]{1,95}$/;

function hasDefaultLlmConfig(db) {
    if (!db || !db.prepare) return false;
    try {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='api_configs'").get()) {
            return false;
        }
        return !!db.prepare(`SELECT 1 FROM api_configs
            WHERE is_default=1 AND COALESCE(api_key,'')!='' AND COALESCE(model_name,'')!='' LIMIT 1`).get();
    } catch (_) {
        return false;
    }
}

function parseJsonReply(raw) {
    const text = typeof raw === 'string' ? raw : raw?.reply;
    if (typeof text !== 'string' || !text.trim()) {
        throw Object.assign(new Error('default_llm_empty_reply'), { code: 'default_llm_empty_reply' });
    }
    const stripped = text.replace(/```json|```/gi, '').trim();
    const match = stripped.match(/\{[\s\S]*\}/);
    if (!match) {
        throw Object.assign(new Error('default_llm_invalid_json'), { code: 'default_llm_invalid_json' });
    }
    try {
        return JSON.parse(match[0]);
    } catch (error) {
        throw Object.assign(new Error(`default_llm_invalid_json: ${error.message}`), { code: 'default_llm_invalid_json' });
    }
}

function normalizeSlotKey(raw, fallbackId = 0) {
    const clean = String(raw || '').trim().toLowerCase()
        .replace(/[^a-z0-9:_-]+/g, '_')
        .replace(/^[^a-z0-9]+/, '')
        .slice(0, 96);
    if (SLOT_KEY_RE.test(clean)) return clean;
    return `item_${Math.max(1, Number(fallbackId) || 1)}`;
}

const STAGE_SPECS = Object.freeze({
    fragment_classification: {
        buildPrompt(packet) {
            const { job, input } = packet;
            return {
                system: `${getWorldContext('classification')}\nReturn strict JSON only. No markdown or prose outside JSON.`,
                user: JSON.stringify({
                    task: 'classify_claim',
                    claim: { id: input.claim_id || job.target_id, body: input.body, domain: input.domain, temporal_state: input.temporal_state, sources: input.sources },
                    offered_entities: input.offered_entities || [],
                    allowed_roles: NODE_ROLES,
                    schema: { outcome: 'linked|topic_only|no_independent_node|needs_resolution', links: [{ entity_id: 1, role: 'subject' }], topics: ['topic'] },
                }),
            };
        },
        normalize(packet, draft) {
            const { job, input } = packet;
            const allowedEntityIds = new Set((input.offered_entities || []).map(e => Number(e.id)));
            const links = (Array.isArray(draft?.links) ? draft.links : [])
                .map(l => ({ entity_id: Number(l?.entity_id), role: ROLE_SET.has(l?.role) ? l.role : 'subject' }))
                .filter(l => allowedEntityIds.has(l.entity_id));
            let outcome = ['linked', 'topic_only', 'no_independent_node', 'needs_resolution'].includes(draft?.outcome)
                ? draft.outcome : 'topic_only';
            if (outcome === 'linked' && !links.length) outcome = 'topic_only';
            return {
                type: 'classify_claim',
                claimId: Number(input.claim_id || job.target_id),
                expectedRevision: Number(input.revision ?? job.input_revision),
                inputHash: input.input_hash || job.input_hash,
                outcome,
                links: outcome === 'linked' ? links : [],
                topics: Array.isArray(draft?.topics) ? draft.topics.map(String).filter(Boolean).slice(0, 8) : [],
                reviewer: REVIEWER_ID,
            };
        },
    },

    node_review: {
        buildPrompt(packet) {
            const { job, input } = packet;
            const [, rawEntityId, rawRole] = String(job.target_type || '').split(':');
            return {
                system: `${getWorldContext('node_review')}\nVerify whether the entity link is directly supported by an exact substring quote from sources. Return strict JSON only.`,
                user: JSON.stringify({
                    task: 'review_node',
                    target: { entity_id: Number(rawEntityId) || input.offered_links?.[0]?.entity_id, role: rawRole || input.offered_links?.[0]?.role || 'subject' },
                    claim: { id: input.claim.id, body: input.claim.body, sources: input.claim.sources },
                    offered_links: input.offered_links,
                    schema: { verdict: 'supported|rejected|pending', quote: 'exact substring from sources[].quote' },
                }),
            };
        },
        normalize(packet, draft) {
            const { job, input } = packet;
            const [, rawEntityId, rawRole] = String(job.target_type || '').split(':');
            const entityId = Number(rawEntityId) || Number(input.offered_links?.[0]?.entity_id);
            const role = ROLE_SET.has(rawRole) ? rawRole : (input.offered_links?.[0]?.role || 'subject');
            const verdict = ['supported', 'rejected', 'pending'].includes(draft?.verdict) ? draft.verdict : 'pending';
            const sources = input.claim?.sources || [];
            let quote = String(draft?.quote || '').trim();
            if (verdict === 'supported' && (!quote || !sources.some(s => s.quote.includes(quote) || quote.includes(s.quote)))) {
                quote = sources[0]?.quote || '';
            }
            return {
                type: 'review_node',
                claimId: Number(input.claim.id),
                entityId,
                role,
                expectedRevision: Number(input.claim.revision),
                inputHash: input.claim.input_hash,
                verdict: (verdict === 'supported' && !quote) ? 'rejected' : verdict,
                quote,
                reviewer: REVIEWER_ID,
            };
        },
    },

    constellation_discovery: {
        buildPrompt(packet) {
            const { input } = packet;
            return {
                system: `${getWorldContext('discovery')}\nReturn strict JSON only.`,
                user: JSON.stringify({
                    task: 'discover_constellation',
                    claim: { id: input.claim_id, body: input.body, sources: input.sources },
                    related_evidence: input.related_evidence,
                    existing_entities: input.existing_entities,
                    existing_candidates: input.existing_candidates,
                    allowed_categories: CATEGORIES,
                    allowed_bases: DISCOVERY_KINDS,
                    schema: { outcome: 'candidate|contained|rejected|needs_resolution', name: 'verbatim entity name', category: 'person', basis: 'ongoing_theme', claimIds: [input.claim_id] },
                }),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const outcome = ['candidate', 'contained', 'rejected', 'needs_resolution'].includes(draft?.outcome)
                ? draft.outcome : 'needs_resolution';
            const category = CATEGORY_SET.has(draft?.category) ? draft.category : 'term';
            const basis = DISCOVERY_KIND_SET.has(draft?.basis) ? draft.basis : 'ongoing_theme';
            const allowedIds = new Set(input.allowed_evidence_ids || [input.claim_id]);
            const claimIds = [...new Set([input.claim_id, ...(Array.isArray(draft?.claimIds) ? draft.claimIds.map(Number) : [])])]
                .filter(id => allowedIds.has(id));
            const fallbackName = String(input.lexical_hints?.[0]?.term || input.body || 'unresolved').slice(0, 40).trim();
            return {
                type: 'discover_constellation',
                claimId: Number(input.claim_id),
                expectedRevision: Number(input.revision),
                inputHash: input.evidence_fingerprint,
                clusterHash: input.cluster_hash,
                claimIds,
                outcome,
                name: String(draft?.name || '').trim() || fallbackName,
                category,
                basis,
                reviewer: REVIEWER_ID,
            };
        },
    },

    constellation_identity: {
        buildPrompt(packet) {
            const { input } = packet;
            return {
                system: `${getWorldContext('identity')}\nResolve candidate identity using only names verbatim supported in claims. Return strict JSON only.`,
                user: JSON.stringify({
                    task: 'resolve_identity',
                    candidate: { id: input.id, proposed_name: input.proposed_name, proposed_category: input.proposed_category },
                    claims: input.claims,
                    allowed_categories: CATEGORIES,
                    schema: { outcome: 'identity|defer|reject', name: 'exact supported name', category: 'person', aliases: [] },
                }),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const outcome = ['identity', 'defer', 'reject'].includes(draft?.outcome) ? draft.outcome : 'defer';
            const category = CATEGORY_SET.has(draft?.category) ? draft.category : (CATEGORY_SET.has(input.proposed_category) ? input.proposed_category : 'term');
            return {
                type: 'resolve_identity',
                candidateId: Number(input.id),
                outcome,
                name: String(draft?.name || input.proposed_name || '').trim(),
                category,
                aliases: Array.isArray(draft?.aliases) ? draft.aliases.map(String).filter(Boolean).slice(0, 8) : [],
                reviewer: REVIEWER_ID,
            };
        },
    },

    constellation_admission: {
        buildPrompt(packet) {
            const { input } = packet;
            return {
                system: `${getWorldContext('admission')}\nDecide formal admission for the resolved entity. Never pair outcome=admitted with basis=ordinary_detail. Return strict JSON only.`,
                user: JSON.stringify({
                    task: 'admit_constellation',
                    candidate: { id: input.id, entity_id: input.entity_id, proposed_name: input.proposed_name, proposed_category: input.proposed_category },
                    claims: input.claims,
                    allowed_bases: [...BASES],
                    schema: { outcome: 'admitted|contained|rejected', basis: 'ongoing_theme', parentEntityId: null },
                }),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const outcome = ['admitted', 'contained', 'rejected'].includes(draft?.outcome) ? draft.outcome : 'rejected';
            let basis = BASES.has(draft?.basis) ? draft.basis : 'ongoing_theme';
            if (outcome === 'admitted' && basis === 'ordinary_detail') basis = 'ongoing_theme';
            return {
                type: 'admit_constellation',
                candidateId: Number(input.id),
                outcome,
                basis,
                parentEntityId: draft?.parentEntityId ? Number(draft.parentEntityId) : undefined,
                reviewer: REVIEWER_ID,
            };
        },
    },

    episode_publish: {
        buildPrompt(packet) {
            const { input } = packet;
            return {
                system: `${getWorldContext('episode_publish')}\nSynthesize grounded claims into one concise factual Episode without invention. Return strict JSON only.`,
                user: JSON.stringify({
                    task: 'publish_episode',
                    candidate_id: input.candidate_id,
                    transient: input.transient,
                    claims: input.claims,
                    schema: { title: 'concise title', content: 'third-person grounded summary', tags: ['tag'] },
                }),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const d = draft?.draft && typeof draft.draft === 'object' ? draft.draft : draft;
            return {
                type: 'publish_episode',
                candidateId: Number(input.candidate_id),
                draft: {
                    input_hash: input.input_hash,
                    title: String(d?.title || input.claims?.[0]?.body || 'Episode').trim().slice(0, 60),
                    content: String(d?.content || input.claims?.map(c => c.body).join(' ') || '').trim(),
                    claim_ids: (input.claims || []).map(c => c.id),
                    tags: Array.isArray(d?.tags) ? d.tags.map(String).filter(Boolean).slice(0, 12) : [],
                },
                producer: 'structured_reviewer',
                reviewer: REVIEWER_ID,
            };
        },
    },

    profile_facts: {
        buildPrompt(packet) {
            const { job, input } = packet;
            const profileProj = require('./memoryProfileProjection');
            const claims = input.projection?.claims || [];
            const item = {
                entity_id: Number(job.target_id),
                entity_name: input.projection?.entity?.name || '',
                existing_facts: input.current?.value || '',
                delta_fragments: claims.map(c => ({ claim_id: c.id, body: c.body, temporal_state: c.temporal_state })),
                correction_fragments: claims.filter(c => c.domain === 'correction').map(c => ({ claim_id: c.id, body: c.body })),
            };
            return {
                system: `${getWorldContext('profile_facts')}\nReturn strict JSON only matching the requested schema.`,
                user: profileProj.factsMergePrompt([item]),
            };
        },
        normalize(packet, draft) {
            const { job, input } = packet;
            const profileProj = require('./memoryProfileProjection');
            const caseDraft = Array.isArray(draft?.cases) ? (draft.cases[0] || draft) : draft;
            const claims = input.projection?.claims || [];
            const item = {
                baseline: { text: input.current?.value || '' },
                input: input.projection,
                correctionFragments: claims.filter(c => c.domain === 'correction'),
            };
            const validated = profileProj.validateMergedFacts(caseDraft, item, { allowShrink: false });
            const allowedIds = new Set(claims.map(c => Number(c.id)));
            const existingClaimIds = Array.isArray(input.current?.items)
                ? [...new Set(input.current.items.flatMap(it => it.claim_ids || []))].map(Number).filter(id => allowedIds.has(id))
                : [];
            return {
                type: 'publish_profile_field',
                entityId: Number(job.target_id),
                field: 'facts',
                draft: {
                    input_hash: input.projection.input_hash,
                    expected_revision: Number(input.current?.revision || 0),
                    value: validated.action === 'no_change' ? (input.current?.value || '') : validated.value,
                    claim_ids: validated.action === 'no_change'
                        ? (existingClaimIds.length ? existingClaimIds : (claims[0] ? [claims[0].id] : []))
                        : validated.claim_ids,
                },
                producer: 'structured_reviewer',
                modelRole: 'objective_reviewer',
            };
        },
    },

    correction_review: {
        buildPrompt(packet) {
            const { input } = packet;
            const corrections = require('./memoryCorrection');
            return {
                system: `${getWorldContext('correction')}\nReturn strict JSON only.`,
                user: corrections.reviewPrompt(input),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const outcome = ['accepted', 'rejected', 'needs_review'].includes(draft?.outcome) ? draft.outcome : 'needs_review';
            return {
                type: 'review_correction',
                receiptId: Number(input.id),
                inputHash: input.input_hash,
                outcome,
                reason: String(draft?.reason || '').trim(),
                reviewer: REVIEWER_ID,
            };
        },
    },

    possession_sync: {
        buildPrompt(packet) {
            const { input } = packet;
            const evidence = input.source || input.evidence;
            return {
                system: `${getWorldContext('possession_sync')}\nDecide durable user possession update from current evidence. Return strict JSON only.`,
                user: JSON.stringify({
                    task: 'sync_possession',
                    evidence,
                    active_possessions: input.active_possessions || [],
                    rules: input.contract || input.rules,
                    schema: { outcome: 'ignore|create|update|replace|retire', targetId: 0, slotKey: 'lowercase_slot_key', label: 'short name', summary: 'concise description' },
                }),
            };
        },
        normalize(packet, draft) {
            const { input } = packet;
            const ev = input.source || input.evidence;
            const outcome = ['ignore', 'create', 'update', 'replace', 'retire'].includes(draft?.outcome)
                ? draft.outcome : 'ignore';
            const targetId = ['ignore', 'create'].includes(outcome) ? 0 : Number(draft?.targetId || 0);
            const target = (input.active_possessions || []).find(p => Number(p.id) === targetId);
            return {
                type: 'sync_possession',
                evidenceId: Number(ev.id),
                expectedRevision: Number(ev.revision),
                inputHash: ev.input_hash,
                outcome,
                targetId,
                expectedTargetRevision: target ? Number(target.revision) : undefined,
                targetInputHash: target ? target.input_hash : undefined,
                slotKey: target ? target.slot_key : normalizeSlotKey(draft?.slotKey, ev.fragment_id),
                label: String(draft?.label || target?.label || ev.body || 'possession').trim().slice(0, 100),
                summary: String(draft?.summary || target?.summary || ev.body || 'possession').trim().slice(0, 400),
                reviewer: REVIEWER_ID,
            };
        },
    },
});

function buildStagePrompt(packet) {
    const spec = STAGE_SPECS[packet?.job?.stage];
    if (!spec) {
        throw Object.assign(new Error(`default_llm_unsupported_stage:${packet?.job?.stage}`), {
            code: 'default_llm_unsupported_stage',
        });
    }
    return spec.buildPrompt(packet);
}

function normalizeActionForStage(packet, draft) {
    const spec = STAGE_SPECS[packet?.job?.stage];
    if (!spec) {
        throw Object.assign(new Error(`default_llm_unsupported_stage:${packet?.job?.stage}`), {
            code: 'default_llm_unsupported_stage',
        });
    }
    return spec.normalize(packet, draft);
}

function createDefaultLlmBackend({ callLlm = null, configId = null, temperature = 0.2, maxOutputTokens = 1600 } = {}) {
    const invoke = typeof callLlm === 'function' ? callLlm : require('./llm').callLLM;
    return {
        name: 'default_llm_http',
        async propose(packet) {
            if (!packet?.job || !packet?.input) {
                throw Object.assign(new Error('memory_default_llm_snapshot_required'), {
                    code: 'memory_default_llm_snapshot_required',
                });
            }
            const prompt = buildStagePrompt(packet);
            const raw = await invoke(
                [{ role: 'user', parts: [{ text: prompt.user }] }],
                prompt.system,
                null,
                { temperature, maxOutputTokens },
                configId,
            );
            const parsed = parseJsonReply(raw);
            return normalizeActionForStage(packet, parsed);
        },
    };
}

module.exports = {
    REVIEWER_ID,
    STAGE_SPECS,
    hasDefaultLlmConfig,
    parseJsonReply,
    buildStagePrompt,
    normalizeActionForStage,
    createDefaultLlmBackend,
};
