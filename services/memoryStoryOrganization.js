'use strict';

// Story thread (Saga weave) organization over published Episodes.
// Excludes core identities (User / AI) from narrative saga_weave grouping.
const protocol = require('./memoryProtocol');
const sagas = require('./memorySagaProjection');
const { USER, AI } = require('./memoryConfig');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_story_threads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default',
    saga_key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    entity_ids_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN('active','paused','archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_story_members (
    thread_id INTEGER NOT NULL REFERENCES memory_story_threads(id),
    memory_id INTEGER NOT NULL REFERENCES memories(id),
    added_at INTEGER NOT NULL,
    PRIMARY KEY(thread_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_story_members_mem ON memory_story_members(memory_id);
`;

function isCoreIdentityEntity(row) {
    if (!row) return false;
    const lower = String(row.name || '').trim().toLowerCase();
    return lower === String(USER.name || '').trim().toLowerCase()
        || lower === String(AI.name || '').trim().toLowerCase();
}

function eligibleSagaEntities(db, candidateId, primaryEntityId) {
    const ids = new Set();
    if (Number.isSafeInteger(Number(primaryEntityId)) && Number(primaryEntityId) > 0) {
        ids.add(Number(primaryEntityId));
    }
    const cand = db.prepare('SELECT entity_ids_json FROM memory_episode_candidates WHERE id=?').get(candidateId);
    try {
        for (const eid of JSON.parse(cand?.entity_ids_json || '[]')) {
            if (Number.isSafeInteger(Number(eid)) && Number(eid) > 0) ids.add(Number(eid));
        }
    } catch {}
    if (!ids.size) return [];
    const placeholders = [...ids].map(() => '?').join(',');
    const entities = db.prepare(`SELECT id,name,category,status FROM entity_profiles
        WHERE id IN (${placeholders}) AND memory_scope=? AND status IN('active','seed')`)
        .all(...ids, protocol.SCOPE);
    return entities.filter(e => !isCoreIdentityEntity(e));
}

function organizeThreads(db, { minEpisodes = 2 } = {}) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_story_threads'").get()) {
        return { threads_updated: 0, members_linked: 0 };
    }
    const episodes = db.prepare(`SELECT m.id,m.title,m.entity_id,p.candidate_id,p.published_at
        FROM memory_episode_publications p
        JOIN memories m ON m.id=p.memory_id
        WHERE m.layer='episode' AND m.status IN('permanent','ongoing','completed','mature')
        ORDER BY p.published_at ASC`).all();

    const byEntity = new Map();
    for (const ep of episodes) {
        const entities = eligibleSagaEntities(db, ep.candidate_id, ep.entity_id);
        for (const ent of entities) {
            if (!byEntity.has(ent.id)) byEntity.set(ent.id, { entity: ent, memoryIds: [] });
            byEntity.get(ent.id).memoryIds.push(ep.id);
        }
    }

    const now = Date.now();
    let threadsUpdated = 0;
    let membersLinked = 0;

    for (const [entityId, group] of byEntity) {
        const uniqueIds = [...new Set(group.memoryIds)].sort((a, b) => a - b);
        if (uniqueIds.length < minEpisodes) continue;
        const sagaKey = `entity-${entityId}`;
        const existingThread = db.prepare('SELECT * FROM memory_story_threads WHERE saga_key=?').get(sagaKey);
        let threadId;
        if (existingThread) {
            threadId = existingThread.id;
            db.prepare('UPDATE memory_story_threads SET updated_at=? WHERE id=?').run(now, threadId);
        } else {
            const ins = db.prepare(`INSERT INTO memory_story_threads(scope,saga_key,title,entity_ids_json,status,created_at,updated_at)
                VALUES(?,?,?,?,'active',?,?)`).run(
                protocol.SCOPE, sagaKey, group.entity.name, JSON.stringify([entityId]), now, now,
            );
            threadId = Number(ins.lastInsertRowid);
        }
        for (const memoryId of uniqueIds) {
            const added = db.prepare(`INSERT OR IGNORE INTO memory_story_members(thread_id,memory_id,added_at) VALUES(?,?,?)`)
                .run(threadId, memoryId, now);
            membersLinked += Number(added.changes || 0);
        }
        threadsUpdated += 1;
    }
    return { threads_updated: threadsUpdated, members_linked: membersLinked };
}

function publishReadyThreads(db, { producer = 'deterministic_story_org' } = {}) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_story_threads'").get()) {
        return [];
    }
    const threads = db.prepare("SELECT * FROM memory_story_threads WHERE status='active' ORDER BY updated_at DESC").all();
    const published = [];
    for (const thread of threads) {
        const episodeIds = db.prepare(`SELECT sm.memory_id FROM memory_story_members sm
            JOIN memories m ON m.id=sm.memory_id
            WHERE sm.thread_id=? AND m.status IN('permanent','ongoing','completed','mature')
            ORDER BY sm.memory_id`).all(thread.id).map(r => r.memory_id);
        if (episodeIds.length < 2) continue;
        const inputHash = sagas.inputHash(db, episodeIds);
        const current = db.prepare('SELECT input_hash FROM memory_saga_publications WHERE saga_key=?').get(thread.saga_key);
        if (current?.input_hash === inputHash) continue;
        const res = sagas.publish(db, {
            sagaKey: thread.saga_key,
            episodeIds,
            inputHash,
            title: `${thread.title}`,
            description: `Chronological series of verified episodes for ${thread.title}.`,
            producer,
        });
        published.push(res);
    }
    return published;
}

module.exports = {
    SCHEMA,
    isCoreIdentityEntity,
    eligibleSagaEntities,
    organizeThreads,
    publishReadyThreads,
};
