'use strict';

const protocol = require('./memoryProtocol');
const policy = require('./memoryReadPolicy');
const { isCoreIdentity } = require('./memoryConfig');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_search_projection (
    projection_key TEXT PRIMARY KEY,
    target_type TEXT NOT NULL CHECK(target_type IN('claim','fragment','episode','saga','profile','possession','collection')),
    target_id INTEGER NOT NULL,
    field TEXT,
    revision INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    text_enc TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json)),
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_search_projection_target
    ON memory_search_projection(target_type,target_id);
`;

function put(db, key, type, id, field, revision, inputHash, text, metadata) {
    db.prepare(`INSERT INTO memory_search_projection(
        projection_key,target_type,target_id,field,revision,input_hash,text_enc,metadata_json,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(projection_key) DO UPDATE SET target_type=excluded.target_type,
        target_id=excluded.target_id,field=excluded.field,revision=excluded.revision,input_hash=excluded.input_hash,
        text_enc=excluded.text_enc,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`).run(
        key, type, id, field || null, revision, inputHash, protocol.encrypt(text), JSON.stringify(metadata || {}), Date.now());
    try { require('./memoryVectorProjection').schedule(db, key); } catch (error) {
        if (error.code !== 'vector_projection_schema_missing') throw error;
    }
}

function remove(db, key) {
    db.prepare('DELETE FROM memory_search_projection WHERE projection_key=?').run(key);
    try { require('./memoryVectorProjection').schedule(db, key); } catch (error) {
        if (error.code !== 'vector_projection_schema_missing') throw error;
    }
}

function refreshClaim(db, claimId) {
    let claim;
    try { claim = protocol.readClaim(db, claimId); } catch (_) {
        remove(db, `claim:${claimId}`);
        remove(db, `fragment:${claimId}`);
        return false;
    }
    if (!policy.readableClaim(db, claimId)) {
        remove(db, `claim:${claimId}`);
        remove(db, `fragment:${claimId}`);
        return false;
    }
    const direct = claim.synthetic === true;
    put(db, `${direct ? 'fragment' : 'claim'}:${claimId}`, direct ? 'fragment' : 'claim',
        claimId, null, claim.revision, claim.input_hash, claim.body,
        { domain: claim.domain, temporal_state: claim.temporal_state,
            material_at: claim.event_from || claim.sources.map(source => source.source_time).filter(Boolean).sort().at(-1) || null });
    return true;
}

function refreshSaga(db, sagaId) {
    const row = db.prepare(`SELECT p.*,s.title,s.description,s.status FROM memory_saga_publications p
        JOIN memory_sagas s ON s.id=p.saga_id WHERE p.saga_id=?`).get(sagaId);
    if (!row || row.status !== 'active' || !policy.readableSaga(db, row)) {
        remove(db, `saga:${sagaId}`);
        return false;
    }
    put(db, `saga:${sagaId}`, 'saga', sagaId, null, row.revision, row.input_hash,
        `${row.title}\n${row.description}`, { status: row.status, material_at: row.updated_at || row.created_at || null });
    return true;
}

function refreshEpisode(db, memoryId) {
    const row = db.prepare(`SELECT p.*,m.title,m.content,m.status FROM memory_episode_publications p
        JOIN memories m ON m.id=p.memory_id WHERE p.memory_id=?`).get(memoryId);
    if (!row || !policy.readableEpisode(db, row)) {
        remove(db, `episode:${memoryId}`);
        return false;
    }
    put(db, `episode:${memoryId}`, 'episode', memoryId, null, row.revision, row.input_hash,
        `${row.title}\n${protocol.decrypt(row.content)}`, { status: row.status,
            material_at: row.valid_from || row.updated_at || row.created_at || null });
    return true;
}

function refreshProfile(db, entityId) {
    const entity = db.prepare('SELECT * FROM entity_profiles WHERE id=?').get(entityId);
    if (!entity || isCoreIdentity(entity)) {
        for (const field of ['facts', 'status', 'judgment']) remove(db, `profile:${entityId}:${field}`);
        return 0;
    }
    const rows = db.prepare('SELECT * FROM memory_profile_field_publications WHERE entity_id=? ORDER BY field').all(entityId);
    const readable = new Map(rows.filter(row => policy.readableProfileField(db, row)).map(row => [row.field, row]));
    let count = 0;
    for (const field of ['facts', 'status', 'judgment']) {
        if (!readable.has(field)) remove(db, `profile:${entityId}:${field}`);
    }
    for (const row of readable.values()) {
        const publication = require('./memoryProfileFields').readField(db, entityId, row.field);
        put(db, `profile:${entityId}:${row.field}`, 'profile', entityId, row.field, row.revision, row.input_hash,
            `${entity.name}: ${publication?.value || ''}`, { field: row.field, material_at: entity.updated_at || null });
        count++;
    }
    return count;
}

function refreshPossession(db, possessionId) {
    const possessions = require('./memoryPossessions');
    const row = possessions.read(db, possessionId);
    if (!row || !possessions.readable(db, row)) {
        remove(db, `possession:${possessionId}`);
        return false;
    }
    put(db, `possession:${possessionId}`, 'possession', possessionId, null,
        row.revision, row.input_hash, `${row.label}\n${row.summary}`,
        { slot_key: row.slot_key, status: row.status, material_at: row.observed_at });
    return true;
}

function search(db, query, limit = 8, { kinds = null } = {}) {
    const terms = String(query || '').normalize('NFKC').toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const kindList = Array.isArray(kinds) && kinds.length
        ? kinds.map(k => String(k || '').trim()).filter(Boolean)
        : null;
    const whereSql = kindList ? `WHERE target_type IN (${kindList.map(() => '?').join(',')})` : '';
    const params = kindList || [];
    return db.prepare(`SELECT * FROM memory_search_projection ${whereSql} ORDER BY updated_at DESC LIMIT 500`).all(...params)
        .filter(row => policy.projectionCurrent(db, row))
        .map(row => ({ ...row, text: protocol.decrypt(row.text_enc), metadata: JSON.parse(row.metadata_json) }))
        .map(row => ({ ...row, score: terms.reduce((n, term) => n + (row.text.toLocaleLowerCase().includes(term) ? 1 : 0), 0) }))
        .filter(row => row.score > 0).sort((a, b) => b.score - a.score || b.updated_at - a.updated_at)
        .slice(0, Math.max(1, Math.min(Number(limit) || 8, 60)));
}

function refreshCollection(db, collectionId) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_collections'").get()) return null;
    const col = db.prepare('SELECT * FROM memory_collections WHERE id=? AND scope=?').get(collectionId, protocol.SCOPE);
    const key = `collection:${collectionId}`;
    if (!col || col.status !== 'active') { remove(db, key); return null; }
    const members = db.prepare(`SELECT i.work_title,i.creator,i.format_edition,m.state
        FROM memory_collection_memberships m
        JOIN memory_collection_items i ON i.id=m.item_id
        WHERE m.collection_id=? AND m.state!='removed'
        ORDER BY m.updated_at DESC LIMIT 24`).all(collectionId);
    const aliases = (() => { try { return JSON.parse(col.aliases_json || '[]'); } catch { return []; } })();
    const text = [
        `${col.name}${aliases.length ? ` (${aliases.join(', ')})` : ''} [${col.collection_kind}]`,
        col.reported_scale ? `规模: ${col.reported_scale}` : '',
        members.map(m => `${m.work_title}${m.creator ? ` - ${m.creator}` : ''}${m.format_edition ? ` (${m.format_edition})` : ''} [${m.state}]`).join('；'),
    ].filter(Boolean).join('\n');
    const inputHash = protocol.hash({ collection_id: collectionId, name: col.name, members });
    put(db, key, 'collection', collectionId, 'collection', 1, inputHash, text, {
        collection_kind: col.collection_kind,
        coverage_state: col.coverage_state,
        entity_id: col.entity_id || null,
        material_at: col.updated_at,
    });
    return { key, input_hash: inputHash };
}

function materialTime(row) {
    const value = row?.metadata?.material_at;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const parsed = value ? Date.parse(value) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
}

function hasExplicitDate(query) {
    return /(?:^|\D)(?:19|20)\d{2}(?:\D|$)|\d{4}[-/]\d{1,2}(?:[-/]\d{1,2})?/.test(String(query || ''));
}

function fuse(sqlRows, vectorRows, limit = 8, { query = '', now = Date.now() } = {}) {
    const byKey = new Map();
    const add = (row, channel, rank, weight) => {
        if (!row?.projection_key) return;
        const item = byKey.get(row.projection_key) || { ...row, fusion_score: 0, retrieval_channels: [] };
        item.fusion_score += weight / (60 + rank);
        if (!item.retrieval_channels.includes(channel)) item.retrieval_channels.push(channel);
        byKey.set(row.projection_key, item);
    };
    (sqlRows || []).forEach((row, index) => add(row, 'lexical', index + 1, 1));
    (vectorRows || []).forEach((row, index) => add(row, 'semantic', index + 1, 1.2));
    if (!hasExplicitDate(query)) {
        const halfLife = 90 * 24 * 60 * 60 * 1000;
        for (const item of byKey.values()) {
            const at = materialTime(item);
            if (at !== null) item.fusion_score += 0.0002 * (2 ** (-Math.max(0, now - at) / halfLife));
        }
    }
    return [...byKey.values()].sort((a, b) => b.fusion_score - a.fusion_score
        || Number(b.updated_at) - Number(a.updated_at) || a.projection_key.localeCompare(b.projection_key))
        .slice(0, Math.max(1, Math.min(Number(limit) || 8, 20)));
}

module.exports = { SCHEMA, put, remove, refreshClaim, refreshEpisode, refreshSaga, refreshProfile,
    refreshPossession, refreshCollection, search, fuse, hasExplicitDate };
