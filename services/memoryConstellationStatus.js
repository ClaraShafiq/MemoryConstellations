'use strict';

// Zero-LLM deterministic Status recompute for Constellations.
// Summarizes recent state within a 14-day window (max 3 concise lines) from published Episodes
// or active fragment evidence, falling back to latest Episode/Saga when idle.
const protocol = require('./memoryProtocol');
const profileProjection = require('./memoryProfileProjection');
const profileFields = require('./memoryProfileFields');
const { formatUtcInAppTimeZone } = require('../utils/time');

const STATUS_WINDOW_DAYS = 14;
const MAX_STATUS_LINES = 3;

function formatDateTag(rawTime) {
    if (!rawTime) return '';
    try {
        const formatted = formatUtcInAppTimeZone(rawTime, 'en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
        return formatted ? formatted.slice(0, 10) : '';
    } catch {
        const str = String(rawTime || '');
        return /^\d{4}-\d{2}-\d{2}/.test(str) ? str.slice(0, 10) : '';
    }
}

function decryptContent(raw) {
    const text = String(raw || '');
    return text.startsWith('enc:') ? protocol.decrypt(text) : text;
}

function parseTimestampMs(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (!raw) return NaN;
    const str = String(raw).trim();
    const parsed = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str) ? str.replace(' ', 'T') + 'Z' : str);
    return parsed;
}

function episodeActive(ep, now = Date.now(), windowDays = STATUS_WINDOW_DAYS) {
    const cutoff = now - windowDays * 86400 * 1000;
    const ts = parseTimestampMs(ep.material_at || ep.published_at || ep.created_at);
    return Number.isFinite(ts) && ts >= cutoff;
}

function collectRecentEpisodesForEntity(db, entityId, { now = Date.now(), windowDays = STATUS_WINDOW_DAYS } = {}) {
    const rows = db.prepare(`SELECT m.id,m.title,m.content,m.entity_id,m.valid_from,m.created_at,
        p.published_at,c.claim_ids_json,c.entity_ids_json,c.temporal_state
        FROM memory_episode_publications p
        JOIN memories m ON m.id=p.memory_id
        JOIN memory_episode_candidates c ON c.id=p.candidate_id
        WHERE m.layer='episode' AND m.status IN('permanent','ongoing','completed','mature')
        ORDER BY p.published_at DESC LIMIT 80`).all();

    const matched = [];
    for (const row of rows) {
        let eIds = [];
        try { eIds = JSON.parse(row.entity_ids_json || '[]').map(Number); } catch {}
        if (Number(row.entity_id) !== Number(entityId) && !eIds.includes(Number(entityId))) continue;
        let claimIds = [];
        try { claimIds = JSON.parse(row.claim_ids_json || '[]').map(Number).filter(n => n > 0); } catch {}
        const materialAt = row.valid_from || row.created_at || row.published_at || null;
        const ep = {
            memory_id: Number(row.id),
            title: row.title || '',
            content: decryptContent(row.content).trim(),
            published_at: Number(row.published_at || 0),
            created_at: row.created_at,
            material_at: materialAt,
            temporal_state: row.temporal_state || 'unknown',
            claim_ids: claimIds,
        };
        ep.active = episodeActive(ep, now, windowDays);
        matched.push(ep);
    }
    return matched;
}

// Isolate cross-entity Saga paragraphs strictly by current entity claims first,
// then by memberEpisodeIds; never blindly fall back to paragraphs.at(-1).
function sagaParagraph(saga, entityClaims = null, memberEpisodeIds = null) {
    const paragraphs = Array.isArray(saga?.paragraphs) ? saga.paragraphs : [];
    if (!paragraphs.length) return entityClaims?.length ? '' : (saga?.description || '');
    const entityClaimIds = Array.isArray(entityClaims) && entityClaims.length
        ? new Set(entityClaims.map(c => Number(c.id))) : null;
    if (entityClaimIds) {
        const claimHits = paragraphs.filter(para => (para.claim_ids || []).some(id => entityClaimIds.has(Number(id))));
        if (claimHits.length) return claimHits[claimHits.length - 1]?.text || '';
    }
    if (memberEpisodeIds && memberEpisodeIds.size) {
        const epHits = paragraphs.filter(para => (para.episode_ids || []).some(id => memberEpisodeIds.has(Number(id))));
        if (epHits.length) return epHits[epHits.length - 1]?.text || '';
    }
    return '';
}

function collectSagasForEntity(db, entityId, memberEpisodes, input, { now = Date.now(), windowDays = STATUS_WINDOW_DAYS } = {}) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_saga_publications'").get()) {
        return [];
    }
    const rows = db.prepare(`SELECT p.saga_key,p.saga_id,p.episode_ids_json,p.payload_json,p.published_at,
        s.title,s.description,s.status
        FROM memory_saga_publications p
        JOIN memory_sagas s ON s.id=p.saga_id
        WHERE s.status='active'
        ORDER BY p.published_at DESC LIMIT 40`).all();
    const episodeById = new Map(memberEpisodes.map(ep => [Number(ep.memory_id), ep]));
    const claimById = new Map((input?.claims || []).map(c => [Number(c.id), c]));
    const out = [];
    for (const row of rows) {
        let epIds = [];
        try { epIds = JSON.parse(row.episode_ids_json || '[]').map(Number).filter(n => n > 0); } catch {}
        const members = epIds.map(id => episodeById.get(id)).filter(Boolean);
        if (!members.length) continue;
        let payload = {};
        try { payload = JSON.parse(row.payload_json || '{}') || {}; } catch {}
        const saga = {
            id: Number(row.saga_id),
            title: payload.title || row.title || '',
            description: payload.description || row.description || '',
            paragraphs: Array.isArray(payload.paragraphs) ? payload.paragraphs : [],
            material_at: row.published_at || null,
        };
        members.sort((a, b) =>
            (parseTimestampMs(a.material_at || a.published_at) || 0) - (parseTimestampMs(b.material_at || b.published_at) || 0)
            || Number(a.memory_id) - Number(b.memory_id),
        );
        const latest = members[members.length - 1];
        const memberEpIds = new Set(members.map(m => Number(m.memory_id)));
        const memberClaims = members.flatMap(m => m.claim_ids).map(id => claimById.get(Number(id))).filter(Boolean);
        // Only fall back to flat description when all saga episodes belong to this entity.
        const text = saga.paragraphs.length
            ? sagaParagraph(saga, memberClaims, memberEpIds)
            : (epIds.every(id => memberEpIds.has(id)) ? (saga.description || '') : '');
        if (!text) continue;
        const active = members.some(ep => episodeActive(ep, now, windowDays));
        out.push({
            kind: 'saga',
            id: saga.id,
            title: saga.title,
            material_at: latest.material_at || saga.material_at,
            active,
            temporal_state: latest.temporal_state || 'unknown',
            claim_ids: [...new Set(members.flatMap(m => m.claim_ids))],
            episode_ids: members.map(m => m.memory_id),
            saga_ids: [saga.id],
            text,
        });
    }
    return out;
}

function statusEligibleClaim(claim, now = Date.now()) {
    if (!claim) return false;
    const duty = claim.duty?.duty ?? claim.duty;
    if (!['current_state', 'event'].includes(duty)) return false;
    if (['historical', 'cancelled'].includes(claim.temporal_state)) return false;
    if (claim.temporal_state === 'completed') {
        const latest = (claim.sources || []).map(s => Date.parse(s.source_time)).filter(Number.isFinite).sort((a, b) => b - a)[0];
        if (!latest || now - latest > 120 * 24 * 60 * 60 * 1000) return false;
    }
    return true;
}

function collectFallbackStatusClaims(db, input, now = Date.now()) {
    const claims = (Array.isArray(input?.claims) ? input.claims : []).filter(c => statusEligibleClaim(c, now));
    return [...claims].sort((a, b) => Number(b.id) - Number(a.id)).slice(0, MAX_STATUS_LINES);
}

function derive(db, input, { now = Date.now(), windowDays = STATUS_WINDOW_DAYS } = {}) {
    const entityId = Number(input?.entity?.id || 0);
    const episodes = collectRecentEpisodesForEntity(db, entityId, { now, windowDays });
    const sagas = collectSagasForEntity(db, entityId, episodes, input, { now, windowDays });

    const episodeLines = episodes.map(ep => ({
        kind: 'episode',
        id: ep.memory_id,
        title: ep.title,
        material_at: ep.material_at || ep.published_at || ep.created_at,
        active: ep.active,
        temporal_state: ep.temporal_state,
        claim_ids: ep.claim_ids,
        episode_ids: [ep.memory_id],
        saga_ids: [],
        text: ep.title ? `${ep.title}：${ep.content}` : ep.content,
    }));

    const coveredEpisodeIds = new Set(sagas.flatMap(s => s.episode_ids));
    const activeLines = [
        ...sagas.filter(s => s.active),
        ...episodeLines.filter(ep => ep.active && !coveredEpisodeIds.has(ep.id)),
    ];
    let selected = activeLines;
    if (!selected.length) {
        if (sagas.length) selected = [sagas[0]];
        else if (episodeLines.length) selected = [episodeLines[0]];
    }
    selected = selected.slice(0, MAX_STATUS_LINES);

    return { lines: selected };
}

function buildStatusLines(db, entityId, input, { now = Date.now() } = {}) {
    const derived = derive(db, { ...(input || {}), entity: { ...(input?.entity || {}), id: entityId } }, { now });
    const claimIds = new Set();
    const lines = [];

    for (const item of derived.lines.slice(0, MAX_STATUS_LINES)) {
        const tag = formatDateTag(item.material_at);
        const clean = String(item.text || '').replace(/\s+/g, ' ').trim().slice(0, 130);
        if (clean) lines.push(tag ? `[${tag}] ${clean}` : clean);
        for (const cid of item.claim_ids || []) claimIds.add(Number(cid));
    }

    if (lines.length < MAX_STATUS_LINES) {
        const fallbackClaims = collectFallbackStatusClaims(db, input, now);
        for (const claim of fallbackClaims) {
            if (lines.length >= MAX_STATUS_LINES) break;
            const text = String(claim.body || '').replace(/\s+/g, ' ').trim().slice(0, 120);
            if (!text || lines.some(existing => existing.includes(text.slice(0, 24)))) continue;
            const latestDate = (claim.sources || []).map(s => s.source_time).filter(Boolean).sort().at(-1);
            const tag = formatDateTag(latestDate);
            lines.push(tag ? `[${tag}] ${text}` : text);
            claimIds.add(claim.id);
        }
    }

    const eligibleMap = new Map(
        (input?.claims || []).filter(c => statusEligibleClaim(c, now)).map(c => [Number(c.id), c]),
    );
    const groundedClaimIds = [...claimIds].filter(id => eligibleMap.has(id));
    if (!groundedClaimIds.length && eligibleMap.size) {
        groundedClaimIds.push([...eligibleMap.keys()][0]);
    }

    return {
        lines: lines.slice(0, MAX_STATUS_LINES),
        claim_ids: groundedClaimIds,
    };
}

function recompute(db, entityId, { now = Date.now(), force = false } = {}) {
    const id = Number(entityId);
    if (!Number.isSafeInteger(id) || id < 1) return { outcome: 'skipped', reason: 'invalid_entity' };
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_profile_field_publications'").get()) {
        return { outcome: 'skipped', reason: 'profile_fields_not_ready' };
    }
    if (!profileProjection.targetEligible(db, id)) {
        return { outcome: 'skipped', reason: 'profile_constellation_not_admitted' };
    }

    let input;
    try {
        input = profileProjection.snapshot(db, id, 'status');
    } catch (error) {
        return { outcome: 'skipped', reason: error.code || 'snapshot_unavailable' };
    }
    if (!input?.entity) return { outcome: 'skipped', reason: 'entity_missing' };

    const currentField = profileFields.readField(db, id, 'status');
    const built = buildStatusLines(db, id, input, { now });
    if (!built.lines.length || !built.claim_ids.length) {
        return { outcome: 'no_change', reason: 'no_status_material', entity_id: id };
    }

    const value = built.lines.join('\n');
    const currentValue = String(currentField?.value || '').trim();
    if (!force && currentValue === value && currentField?.input_hash === input.input_hash) {
        return { outcome: 'no_change', reason: 'unchanged', entity_id: id, value };
    }

    const published = profileFields.publish(db, id, 'status', {
        input_hash: input.input_hash,
        expected_revision: Number(currentField?.revision || 0),
        claim_ids: built.claim_ids,
        value,
    }, {
        producer: 'deterministic_rule',
        modelRole: 'deterministic_status_v1',
    });

    return {
        outcome: 'published',
        entity_id: id,
        revision: published.revision,
        lines: built.lines.length,
        value,
    };
}

module.exports = { STATUS_WINDOW_DAYS, MAX_STATUS_LINES, sagaParagraph, derive, buildStatusLines, recompute };
