'use strict';

const protocol = require('./memoryProtocol');
const evidence = require('./memoryEvidenceResolution');
const { isCoreIdentity } = require('./memoryConfig');

function relevantClaim(claim, field) {
    if (!field) return true;
    const duty = claim.duty?.duty;
    if (field === 'facts') return !['current_state', 'event', 'opinion', 'fiction', 'unresolved'].includes(duty);
    if (field === 'status') return ['current_state', 'event'].includes(duty);
    if (field === 'judgment') return claim.domain === 'companion_opinion'
        && claim.sources.some(source => source.speaker === 'assistant');
    protocol.fail('profile_field_invalid');
}

function snapshot(db, entityId, field = null) {
    const entity = db.prepare('SELECT * FROM entity_profiles WHERE id=?').get(entityId);
    if (!entity) protocol.fail('profile_entity_missing');
    if (isCoreIdentity(entity)) protocol.fail('profile_core_identity_managed_separately');
    const claimRows = db.prepare(`SELECT DISTINCT n.claim_id AS id FROM memory_node_reviews n
        JOIN memory_evidence_pool p ON p.claim_id=n.claim_id
        WHERE n.entity_id=? AND p.state='grounded' AND n.verdict='supported' AND n.role='subject'
        ORDER BY n.claim_id`).all(entityId);
    const claims = claimRows.map(row => {
        let claim;
        try { claim = protocol.readClaim(db, row.id); } catch (error) {
            if (error.code === 'memory_fragment_evidence_missing') return null;
            throw error;
        }
        const duty = { claim_revision: claim.revision, duty: claim.duty,
            context_scope: claim.context_scope, state: claim.duty_state };
        const roles = db.prepare(`SELECT entity_id,role,claim_revision,input_hash FROM memory_node_reviews
            WHERE claim_id=? AND entity_id=? AND verdict='supported' ORDER BY role`).all(row.id, entityId);
        return { ...claim, duty, node_roles: roles };
    }).filter(Boolean).filter(claim => protocol.eligible(db, claim.id)).filter(claim => relevantClaim(claim, field));
    const seeds = field === 'judgment' ? db.prepare(`SELECT id,source_message_id,source_fingerprint,state
        FROM memory_judgment_seeds WHERE entity_id=? AND state='approved' ORDER BY id`).all(entityId) : [];
    const inputHash = protocol.hash({ field, entity: { id: entity.id, name: entity.name }, claims: claims.map(claim => ({
        id: claim.id, revision: claim.revision, input_hash: claim.input_hash,
        temporal_state: claim.temporal_state, subject_kind: claim.subject_kind,
        duty: claim.duty, node_roles: claim.node_roles,
    })), seeds });
    return { entity, field, claims, seeds, input_hash: inputHash };
}

function validateField(db, entityId, field, draft) {
    const input = snapshot(db, entityId, field);
    if (draft.input_hash !== input.input_hash) protocol.fail('profile_projection_cas_failed');
    if (!['facts', 'status', 'judgment'].includes(field)) protocol.fail('profile_field_invalid');
    const claimIds = [...new Set(draft.claim_ids || [])].sort((a, b) => a - b);
    const available = new Set(input.claims.map(claim => claim.id));
    if (claimIds.some(id => !available.has(id))) protocol.fail('profile_evidence_invalid');
    const value = draft.value == null ? '' : String(draft.value).trim();
    if (value && claimIds.length === 0) protocol.fail('profile_evidence_required');
    return { input, value, claimIds };
}

const FACTS_MERGE_CONTRACT = 'profile-facts-merge-v1';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function escapeRegExp(str) {
    return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strip third-person quote wrappers ("说/表示/转述/澄清/提到/透露") while preserving
// subjective attitude attributions such as "${USER.name}认为..." so localized opinions do not masquerade as absolute facts.
function stripSourceVoice(value, userName = require('./memoryConfig').USER.name) {
    let text = String(value || '').trim();
    const safeUser = escapeRegExp(String(userName || '').trim());
    if (!safeUser) return text;
    const thirdSheRe = new RegExp(`(^|[。！？!?]\\s*)${safeUser}(?:说|表示|转述|澄清|提到|透露)她[：:，,\\s]*`, 'gi');
    const plainRe = new RegExp(`(^|[。！？!?]\\s*)${safeUser}(?:说|表示|转述|澄清|提到|透露)[：:，,\\s]*`, 'gi');
    const quoteByRe = new RegExp(`(^|[。！？!?]\\s*)据${safeUser}(?:说|描述|转述)[：:，,\\s]*`, 'gi');
    for (let index = 0; index < 2; index++) {
        text = text.replace(thirdSheRe, `$1${userName}`).replace(plainRe, '$1').replace(quoteByRe, '$1');
    }
    return text.trim();
}

function targetEligible(db, entityId) {
    const entity = db.prepare('SELECT id,name,status FROM entity_profiles WHERE id=? AND memory_scope=?')
        .get(entityId, protocol.SCOPE);
    if (!entity || isCoreIdentity(entity)) return false;
    const constellation = require('./memoryConstellation');
    if (entity.status === 'seed') return constellation.visible(db, entityId);
    if (!['active', 'dormant'].includes(entity.status)) return false;
    const hasAdmissions = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_constellation_admissions'").get();
    const admission = hasAdmissions
        ? db.prepare('SELECT outcome FROM memory_constellation_admissions WHERE entity_id=?').get(entityId)
        : null;
    // Unreviewed legacy active/dormant entities remain eligible; explicitly reviewed non-admitted entities are blocked.
    return !admission || admission.outcome === 'admitted';
}

function extractCurrentFactsBaseline(db, input) {
    const row = db.prepare(`SELECT value_enc,revision,producer,published_at
        FROM memory_profile_field_publications WHERE entity_id=? AND field='facts'`).get(input.entity.id);
    if (!row) {
        return { text: '', items: [], published_at: 0, revision: 0, producer: null, covered_claim_ids: new Set() };
    }
    const text = protocol.decrypt(row.value_enc).trim();
    const lines = text ? text.split('\n').map(s => s.trim()).filter(Boolean) : [];
    const covered = new Set();
    const hist = db.prepare(`SELECT claim_ids_json FROM memory_profile_field_history
        WHERE entity_id=? AND field='facts' ORDER BY revision DESC LIMIT 1`).get(input.entity.id);
    try {
        for (const cid of JSON.parse(hist?.claim_ids_json || '[]')) covered.add(Number(cid));
    } catch {}
    return {
        text,
        items: lines,
        published_at: Number(row.published_at || 0),
        revision: Number(row.revision || 0),
        producer: row.producer || null,
        covered_claim_ids: covered,
    };
}

function collectIncrementalFactFragments(db, input, baseline = { covered_claim_ids: new Set() }) {
    const claims = Array.isArray(input?.claims) ? input.claims : [];
    const deltaFragments = [];
    const correctionFragments = [];
    for (const claim of claims) {
        if (baseline.covered_claim_ids.has(Number(claim.id))) continue;
        const item = {
            claim_id: claim.id,
            text: claim.body,
            duty: claim.duty?.duty || claim.duty,
            temporal_state: claim.temporal_state,
            source_date: (claim.sources || []).map(s => s.source_time).filter(Boolean).sort().at(-1) || null,
        };
        if (claim.domain === 'correction') correctionFragments.push(item);
        else deltaFragments.push(item);
    }
    return { deltaFragments, correctionFragments };
}

function shouldRunFactsMerge(input, {
    baseline,
    deltaFragments = [],
    correctionFragments = [],
    anchorsChanged = false,
    hasWithdrawn = false,
    bootstrap = false,
    forceRefine = false,
    now = Date.now(),
} = {}) {
    if (forceRefine) return { run: true, reason: 'distill_existing_facts', action: 'run' };
    if (bootstrap || !baseline?.text) {
        return deltaFragments.length > 0 || correctionFragments.length > 0
            ? { run: true, reason: 'bootstrap', action: 'run' }
            : { run: false, reason: 'no_bootstrap_evidence', action: 'no_change' };
    }
    if (hasWithdrawn || correctionFragments.length > 0 || anchorsChanged) {
        return { run: true, reason: 'correction_or_anchor_change', action: 'run' };
    }
    if (deltaFragments.length >= 3) {
        return { run: true, reason: 'delta_threshold_reached', action: 'run' };
    }
    if (deltaFragments.length > 0 && baseline.published_at > 0 && (now - baseline.published_at) >= SEVEN_DAYS_MS) {
        return { run: true, reason: 'debounce_window_elapsed', action: 'run' };
    }
    if (deltaFragments.length > 0) {
        return { run: false, reason: 'debounced_below_threshold', action: 'defer' };
    }
    return { run: false, reason: 'no_delta', action: 'no_change' };
}

function factsMergePrompt(items, now = Date.now()) {
    const { USER, AI } = require('./memoryConfig');
    const { formatUtcInAppTimeZone } = require('../utils/time');
    const today = (formatUtcInAppTimeZone(now, 'en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' })
        || new Date(now).toISOString()).slice(0, 10);
    return `Maintain durable objective Facts for each Constellation entity using contract ${FACTS_MERGE_CONTRACT}.\n` +
        `Participants: User=${USER.name}, Assistant=${AI.name}. Current date (today): ${today}.\n` +
        `Rules:\n` +
        `1. Three-month test: drop one-off errands, single-day plans/meals/deliveries already expired relative to ${today}, or isolated instant snarks/rants (e.g. reflection reactions to a plot branch or minor detail) unless corroborated as a lasting stance; when keeping a durable criticism, preserve its "${USER.name} believes / for trigger ..." context.\n` +
        `2. Single-track incremental merge: preserve verified details from existing_facts while folding in new delta_fragments and applying any correction_fragments; strip expired single-day logs when existing_facts already contains them or distillExisting is true. For project/ongoing_theme/object entities, when delta_fragments establish a newer converged choice or pause/supersede an earlier option on the same decision axis, state the current converged direction and note superseded/paused options instead of leaving vague initial criteria parallel.\n` +
        `3. If existing_facts and anchors are empty (or existing_facts is already clean) and delta_fragments contain only transient noise, expired single-day items, or isolated instant reactions with no durable facts, return {"entity_id":...,"action":"no_change","value":"","claim_ids":[]} — never fabricate hollow Facts.\n` +
        `4. When distillExisting is true or existing_facts exceeds 800 characters, compact repetitive phrasing without erasing durable distinct facts.\n` +
        `5. Cite all supporting claim_ids verbatim from the bundle; never invent unverified claims.\n` +
        `Return strict JSON: {"cases":[{"entity_id":1,"action":"update","value":"...","claim_ids":[1,2]}]}.\n` +
        JSON.stringify({ today, cases: items });
}

function validateMergedFacts(draft, item, { allowShrink = false } = {}) {
    const oldText = String(item?.baseline?.text || '').trim();
    const hasAnchors = Array.isArray(item?.input?.anchors) && item.input.anchors.length > 0;
    if (draft?.action === 'no_change') {
        if (item?.anchorsChanged || item?.correctionFragments?.length > 0 || (!oldText && hasAnchors)) {
            protocol.fail('facts_merge_update_required');
        }
        return { action: 'no_change', value: '', claim_ids: [] };
    }
    const value = String(draft?.value || '').trim();
    if (!value) protocol.fail('facts_merge_empty_value');
    if (oldText && !allowShrink && !item?.hasWithdrawn && !item?.correctionFragments?.length) {
        const oldLen = oldText.length;
        const distill = Boolean(item?.distillExisting || item?.forceRefine);
        const minLen = oldLen >= 800
            ? Math.max(450, Math.floor(oldLen * 0.45))
            : (distill ? Math.max(40, Math.floor(oldLen * 0.35)) : Math.floor(oldLen * 0.6));
        if (oldLen >= 60 && value.length < minLen) {
            protocol.fail('facts_merge_excessive_shrink');
        }
    }
    const allowed = new Set((item?.input?.claims || []).map(c => Number(c.id)));
    const claimIds = [...new Set((draft?.claim_ids || []).map(Number))].filter(id => allowed.has(id)).sort((a, b) => a - b);
    if (!claimIds.length && allowed.size) protocol.fail('facts_merge_evidence_required');
    return { action: 'update', value, claim_ids: claimIds };
}

module.exports = {
    FACTS_MERGE_CONTRACT,
    snapshot,
    validateField,
    targetEligible,
    stripSourceVoice,
    extractCurrentFactsBaseline,
    collectIncrementalFactFragments,
    shouldRunFactsMerge,
    factsMergePrompt,
    validateMergedFacts,
};
