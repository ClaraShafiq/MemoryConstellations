'use strict';

// Collection vector projection index (provider-neutral, pluggable embedding function).
const protocol = require('./memoryProtocol');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_collection_vectors (
    collection_id INTEGER PRIMARY KEY REFERENCES memory_collections(id),
    text_hash TEXT NOT NULL,
    text_enc TEXT NOT NULL,
    vector_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
);
`;

function migrate(db) {
    db.exec(SCHEMA);
}

function lexicalGramsVector(text, dims = 64) {
    const vec = new Array(dims).fill(0);
    const clean = String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    if (!clean) return vec;
    for (let i = 0; i < clean.length; i++) {
        const bi = clean.slice(i, i + 2);
        let h = 2166136261;
        for (let k = 0; k < bi.length; k++) {
            h ^= bi.charCodeAt(k);
            h = Math.imul(h, 16777619);
        }
        vec[Math.abs(h) % dims] += 1;
    }
    const norm = Math.hypot(...vec) || 1;
    return vec.map(v => Number((v / norm).toFixed(5)));
}

function cosine(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
    let dot = 0;
    for (let i = 0; i < a.length; i++) dot += Number(a[i]) * Number(b[i]);
    return dot;
}

function collectionDocument(db, collectionId) {
    const col = db.prepare('SELECT * FROM memory_collections WHERE id=?').get(collectionId);
    if (!col || col.status !== 'active') return null;
    const aliases = (() => { try { return JSON.parse(col.aliases_json || '[]'); } catch { return []; } })();
    const members = db.prepare(`SELECT i.work_title,i.creator,i.format_edition,m.state
        FROM memory_collection_memberships m
        JOIN memory_collection_items i ON i.id=m.item_id
        WHERE m.collection_id=? AND m.state!='removed' ORDER BY m.updated_at DESC LIMIT 32`).all(collectionId);
    const text = [
        `${col.name} ${aliases.join(' ')}`,
        members.map(m => `${m.work_title} ${m.creator} ${m.format_edition} ${m.state}`).join('\n'),
    ].filter(Boolean).join('\n').trim();
    return { collection: col, text };
}

function indexCollection(db, collectionId, { vector = null } = {}) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_collection_vectors'").get()) {
        migrate(db);
    }
    const doc = collectionDocument(db, collectionId);
    if (!doc) {
        db.prepare('DELETE FROM memory_collection_vectors WHERE collection_id=?').run(collectionId);
        return null;
    }
    const textHash = protocol.hash(doc.text);
    const vec = Array.isArray(vector) && vector.length ? vector : lexicalGramsVector(doc.text);
    const now = Date.now();
    db.prepare(`INSERT INTO memory_collection_vectors(collection_id,text_hash,text_enc,vector_json,updated_at)
        VALUES(?,?,?,?,?)
        ON CONFLICT(collection_id) DO UPDATE SET
            text_hash=excluded.text_hash,text_enc=excluded.text_enc,
            vector_json=excluded.vector_json,updated_at=excluded.updated_at`)
        .run(collectionId, textHash, protocol.encrypt(doc.text), JSON.stringify(vec), now);
    return { collection_id: collectionId, text_hash: textHash };
}

function searchCollections(db, query, { limit = 5, queryVector = null } = {}) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_collection_vectors'").get()) {
        return [];
    }
    const qVec = Array.isArray(queryVector) && queryVector.length ? queryVector : lexicalGramsVector(query);
    const rows = db.prepare(`SELECT v.*,c.name,c.collection_kind,c.coverage_state,c.entity_id
        FROM memory_collection_vectors v
        JOIN memory_collections c ON c.id=v.collection_id
        WHERE c.status='active' AND c.scope=?`).all(protocol.SCOPE);
    return rows.map(row => {
        const vec = (() => { try { return JSON.parse(row.vector_json || '[]'); } catch { return []; } })();
        return {
            collection_id: row.collection_id,
            name: row.name,
            collection_kind: row.collection_kind,
            coverage_state: row.coverage_state,
            entity_id: row.entity_id || null,
            score: cosine(qVec, vec),
        };
    }).filter(r => r.score > 0.05).sort((a, b) => b.score - a.score).slice(0, limit);
}

module.exports = { SCHEMA, migrate, lexicalGramsVector, indexCollection, searchCollections };
