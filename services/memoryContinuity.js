'use strict';

// Continuity layer: Structured Collections (星环藏品) and Working Items (commitments/plans/follow-ups).
// Uses public provider-neutral scope ('default') and owner roles ('user' | 'assistant' | 'shared').
const protocol = require('./memoryProtocol');
const search = require('./memorySearchProjection');

const COLLECTION_KINDS = Object.freeze(['media', 'work_series', 'physical_item', 'place', 'topic', 'other']);
const COVERAGE_STATES = Object.freeze(['complete', 'partial', 'unknown']);
const MEMBER_STATES = Object.freeze(['considering', 'ordered', 'in_transit', 'owned', 'removed']);
const WORKING_OWNERS = Object.freeze(['user', 'assistant', 'shared']);
const WORKING_KINDS = Object.freeze(['plan', 'promise', 'follow_up']);
const WORKING_STATUSES = Object.freeze(['open', 'in_progress', 'completed', 'cancelled', 'superseded', 'expired']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default',
    collection_key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    collection_kind TEXT NOT NULL DEFAULT 'other'
        CHECK(collection_kind IN('media','work_series','physical_item','place','topic','other')),
    coverage_state TEXT NOT NULL DEFAULT 'unknown'
        CHECK(coverage_state IN('complete','partial','unknown')),
    reported_scale TEXT NOT NULL DEFAULT '',
    entity_id INTEGER REFERENCES entity_profiles(id),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN('active','archived')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_collections_scope_status
    ON memory_collections(scope, status, entity_id);

CREATE TABLE IF NOT EXISTS memory_collection_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default',
    item_key TEXT NOT NULL UNIQUE,
    work_title TEXT NOT NULL,
    creator TEXT NOT NULL DEFAULT '',
    format_edition TEXT NOT NULL DEFAULT '',
    aliases_json TEXT NOT NULL DEFAULT '[]',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_collection_memberships (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection_id INTEGER NOT NULL REFERENCES memory_collections(id),
    item_id INTEGER NOT NULL REFERENCES memory_collection_items(id),
    state TEXT NOT NULL DEFAULT 'owned'
        CHECK(state IN('considering','ordered','in_transit','owned','removed')),
    quantity INTEGER NOT NULL DEFAULT 1,
    notes TEXT NOT NULL DEFAULT '',
    observed_at TEXT,
    source_fragment_ids_json TEXT NOT NULL DEFAULT '[]',
    source_msg_ids_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL,
    UNIQUE(collection_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_memory_collection_memberships_col
    ON memory_collection_memberships(collection_id, state);

CREATE TABLE IF NOT EXISTS memory_collection_state_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    membership_id INTEGER NOT NULL REFERENCES memory_collection_memberships(id),
    collection_id INTEGER NOT NULL REFERENCES memory_collections(id),
    item_id INTEGER NOT NULL REFERENCES memory_collection_items(id),
    from_state TEXT,
    to_state TEXT NOT NULL CHECK(to_state IN('considering','ordered','in_transit','owned','removed')),
    quantity INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    source_fragment_id INTEGER,
    source_msg_ids_json TEXT NOT NULL DEFAULT '[]',
    observed_at TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_collection_events_mem
    ON memory_collection_state_events(membership_id, created_at);

CREATE TABLE IF NOT EXISTS memory_working_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL DEFAULT 'default',
    owner TEXT NOT NULL DEFAULT 'user' CHECK(owner IN('user','assistant','shared')),
    item_kind TEXT NOT NULL DEFAULT 'plan' CHECK(item_kind IN('plan','promise','follow_up')),
    summary_enc TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK(status IN('open','in_progress','completed','cancelled','superseded','expired')),
    not_before TEXT,
    due_at TEXT,
    expires_at TEXT,
    source_fragment_id INTEGER,
    source_msg_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_working_items_status
    ON memory_working_items(scope, status, updated_at);
`;

function migrate(db) {
    db.exec(SCHEMA);
    const spSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_search_projection'").get()?.sql || '';
    if (spSql && !spSql.includes("'collection'")) {
        db.exec(`
            ALTER TABLE memory_search_projection RENAME TO memory_search_projection_v127;
            CREATE TABLE memory_search_projection (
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
            INSERT INTO memory_search_projection SELECT * FROM memory_search_projection_v127;
            DROP TABLE memory_search_projection_v127;
            CREATE INDEX IF NOT EXISTS idx_memory_search_projection_target
                ON memory_search_projection(target_type,target_id);
        `);
    }
}

function ready(db) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_collections'").get();
}

function normalizeKey(value) {
    return String(value || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function normalizeOwner(owner) {
    const raw = normalizeKey(owner);
    if (['user', 'assistant', 'shared'].includes(raw)) return raw;
    return 'shared';
}

function safeJsonArray(raw) {
    if (Array.isArray(raw)) return raw;
    try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function upsertCollectionProfile(db, input = {}) {
    migrate(db);
    const now = Date.now();
    const name = String(input.name || input.collection_name || '').trim();
    if (!name && !input.collection_id) protocol.fail('collection_name_required');
    const kind = COLLECTION_KINDS.includes(input.collection_kind) ? input.collection_kind : 'other';
    const coverage = COVERAGE_STATES.includes(input.coverage_state) ? input.coverage_state : 'unknown';
    const reportedScale = String(input.reported_scale || '').trim().slice(0, 120);
    const aliases = [...new Set((input.aliases || []).map(s => String(s || '').trim()).filter(Boolean))].slice(0, 12);
    const entityId = Number.isSafeInteger(Number(input.entity_id)) && Number(input.entity_id) > 0
        ? Number(input.entity_id) : null;

    let existing = input.collection_id
        ? db.prepare('SELECT * FROM memory_collections WHERE id=? AND scope=?').get(Number(input.collection_id), protocol.SCOPE)
        : null;
    if (!existing && entityId) {
        existing = db.prepare("SELECT * FROM memory_collections WHERE entity_id=? AND scope=? AND status='active'").get(entityId, protocol.SCOPE);
    }
    if (!existing && name) {
        existing = db.prepare("SELECT * FROM memory_collections WHERE scope=? AND LOWER(name)=LOWER(?) AND status='active'").get(protocol.SCOPE, name);
    }

    if (existing) {
        const mergedAliases = [...new Set([...safeJsonArray(existing.aliases_json), ...aliases])];
        db.prepare(`UPDATE memory_collections SET
            name=?,aliases_json=?,collection_kind=?,coverage_state=?,reported_scale=?,
            entity_id=COALESCE(?,entity_id),status='active',updated_at=? WHERE id=?`).run(
            name || existing.name,
            JSON.stringify(mergedAliases),
            input.collection_kind ? kind : existing.collection_kind,
            input.coverage_state ? coverage : existing.coverage_state,
            reportedScale || existing.reported_scale,
            entityId,
            now,
            existing.id,
        );
        try { search.refreshCollection(db, existing.id); } catch {}
        try { require('./memoryCollectionIndex').indexCollection(db, existing.id); } catch {}
        return db.prepare('SELECT * FROM memory_collections WHERE id=?').get(existing.id);
    }

    const key = protocol.hash({ scope: protocol.SCOPE, name: normalizeKey(name), kind });
    const ins = db.prepare(`INSERT INTO memory_collections(
        scope,collection_key,name,aliases_json,collection_kind,coverage_state,reported_scale,entity_id,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'active',?,?)`).run(
        protocol.SCOPE, key, name, JSON.stringify(aliases), kind, coverage, reportedScale, entityId, now, now,
    );
    const createdId = Number(ins.lastInsertRowid);
    try { search.refreshCollection(db, createdId); } catch {}
    try { require('./memoryCollectionIndex').indexCollection(db, createdId); } catch {}
    return db.prepare('SELECT * FROM memory_collections WHERE id=?').get(createdId);
}

function upsertCollectionMembership(db, input = {}) {
    migrate(db);
    const now = Date.now();
    const workTitle = String(input.work_title || input.title || '').trim();
    if (!workTitle) protocol.fail('collection_work_title_required');
    const state = MEMBER_STATES.includes(input.state) ? input.state : 'owned';
    const creator = String(input.creator || '').trim().slice(0, 120);
    const formatEdition = String(input.format_edition || input.edition || '').trim().slice(0, 120);
    const itemAliases = [...new Set((input.item_aliases || []).map(s => String(s || '').trim()).filter(Boolean))].slice(0, 8);
    const quantity = Number.isSafeInteger(Number(input.quantity)) && Number(input.quantity) > 0 ? Number(input.quantity) : 1;
    const notes = String(input.notes || input.note || '').trim().slice(0, 300);
    const observedAt = input.observed_at ? String(input.observed_at).trim() : new Date(now).toISOString().slice(0, 10);
    const fragmentIds = safeJsonArray(input.source_fragment_ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
    const msgIds = safeJsonArray(input.source_msg_ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);

    return db.transaction(() => {
        const col = upsertCollectionProfile(db, {
            collection_id: input.collection_id,
            name: input.collection_name || input.name,
            collection_kind: input.collection_kind,
            entity_id: input.entity_id,
        });

        const itemKey = protocol.hash({
            scope: protocol.SCOPE,
            work_title: normalizeKey(workTitle),
            creator: normalizeKey(creator),
            format_edition: normalizeKey(formatEdition),
        });
        let item = db.prepare('SELECT * FROM memory_collection_items WHERE item_key=?').get(itemKey);
        if (!item) {
            item = db.prepare(`SELECT i.* FROM memory_collection_items i
                JOIN memory_collection_memberships m ON m.item_id=i.id
                WHERE m.collection_id=? AND LOWER(i.work_title)=LOWER(?)
                  AND (?='' OR LOWER(i.creator)=LOWER(?))
                LIMIT 1`).get(col.id, workTitle, creator, creator);
        }
        if (item) {
            const merged = [...new Set([...safeJsonArray(item.aliases_json), ...itemAliases])];
            db.prepare(`UPDATE memory_collection_items SET
                creator=CASE WHEN creator='' THEN ? ELSE creator END,
                format_edition=CASE WHEN format_edition='' THEN ? ELSE format_edition END,
                aliases_json=?,updated_at=? WHERE id=?`)
                .run(creator, formatEdition, JSON.stringify(merged), now, item.id);
        } else {
            const insItem = db.prepare(`INSERT INTO memory_collection_items(
                scope,item_key,work_title,creator,format_edition,aliases_json,metadata_json,created_at,updated_at)
                VALUES(?,?,?,?,?,?,'{}',?,?)`).run(
                protocol.SCOPE, itemKey, workTitle, creator, formatEdition, JSON.stringify(itemAliases), now, now,
            );
            item = db.prepare('SELECT * FROM memory_collection_items WHERE id=?').get(Number(insItem.lastInsertRowid));
        }

        const prev = db.prepare('SELECT * FROM memory_collection_memberships WHERE collection_id=? AND item_id=?')
            .get(col.id, item.id);
        let membershipId;
        const fromState = prev?.state || null;
        if (prev) {
            const mergedFrags = [...new Set([...safeJsonArray(prev.source_fragment_ids_json), ...fragmentIds])].sort((a, b) => a - b);
            const mergedMsgs = [...new Set([...safeJsonArray(prev.source_msg_ids_json), ...msgIds])].sort((a, b) => a - b);
            db.prepare(`UPDATE memory_collection_memberships SET
                state=?,quantity=?,notes=?,observed_at=?,source_fragment_ids_json=?,source_msg_ids_json=?,updated_at=?
                WHERE id=?`).run(
                state, quantity, notes || prev.notes, observedAt || prev.observed_at,
                JSON.stringify(mergedFrags), JSON.stringify(mergedMsgs), now, prev.id,
            );
            membershipId = prev.id;
        } else {
            const insMem = db.prepare(`INSERT INTO memory_collection_memberships(
                collection_id,item_id,state,quantity,notes,observed_at,source_fragment_ids_json,source_msg_ids_json,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?)`).run(
                col.id, item.id, state, quantity, notes, observedAt,
                JSON.stringify(fragmentIds), JSON.stringify(msgIds), now,
            );
            membershipId = Number(insMem.lastInsertRowid);
        }

        if (!prev || prev.state !== state || Number(prev.quantity) !== quantity || (notes && notes !== prev.notes)) {
            db.prepare(`INSERT INTO memory_collection_state_events(
                membership_id,collection_id,item_id,from_state,to_state,quantity,note,source_fragment_id,source_msg_ids_json,observed_at,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(
                membershipId, col.id, item.id, fromState, state, quantity, notes,
                fragmentIds[0] || null, JSON.stringify(msgIds), observedAt, now,
            );
        }

        db.prepare('UPDATE memory_collections SET updated_at=? WHERE id=?').run(now, col.id);
        try { search.refreshCollection(db, col.id); } catch {}
        try { require('./memoryCollectionIndex').indexCollection(db, col.id); } catch {}

        return {
            collection_id: col.id,
            item_id: item.id,
            membership_id: membershipId,
            from_state: fromState,
            state,
            quantity,
        };
    })();
}

function archiveCollection(db, input = {}) {
    if (!ready(db)) return { archived: false };
    const col = input.collection_id
        ? db.prepare('SELECT * FROM memory_collections WHERE id=? AND scope=?').get(Number(input.collection_id), protocol.SCOPE)
        : db.prepare('SELECT * FROM memory_collections WHERE scope=? AND LOWER(name)=LOWER(?)').get(protocol.SCOPE, String(input.collection_name || input.name || ''));
    if (!col) return { archived: false };
    db.prepare("UPDATE memory_collections SET status='archived',updated_at=? WHERE id=?").run(Date.now(), col.id);
    try { search.refreshCollection(db, col.id); } catch {}
    return { archived: true, collection_id: col.id };
}

function upsertWorkingItem(db, input = {}) {
    migrate(db);
    const now = Date.now();
    const status = WORKING_STATUSES.includes(input.status) ? input.status : 'open';
    const owner = normalizeOwner(input.owner);
    const kind = WORKING_KINDS.includes(input.item_kind) ? input.item_kind : 'plan';
    const summary = String(input.summary || '').trim().slice(0, 300);
    const msgIds = safeJsonArray(input.source_msg_ids).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);

    if (input.target_id) {
        const existing = db.prepare('SELECT * FROM memory_working_items WHERE id=? AND scope=?').get(Number(input.target_id), protocol.SCOPE);
        if (!existing) protocol.fail('working_item_missing');
        const mergedMsgs = [...new Set([...safeJsonArray(existing.source_msg_ids_json), ...msgIds])].sort((a, b) => a - b);
        db.prepare(`UPDATE memory_working_items SET
            owner=?,item_kind=?,summary_enc=?,status=?,not_before=COALESCE(?,not_before),
            due_at=COALESCE(?,due_at),expires_at=COALESCE(?,expires_at),source_msg_ids_json=?,updated_at=?
            WHERE id=?`).run(
            input.owner ? owner : existing.owner,
            input.item_kind ? kind : existing.item_kind,
            summary ? protocol.encrypt(summary) : existing.summary_enc,
            status,
            input.not_before || null,
            input.due_at || null,
            input.expires_at || null,
            JSON.stringify(mergedMsgs),
            now,
            existing.id,
        );
        return { id: existing.id, status, updated: true };
    }

    if (!summary) protocol.fail('working_item_summary_required');
    const ins = db.prepare(`INSERT INTO memory_working_items(
        scope,owner,item_kind,summary_enc,status,not_before,due_at,expires_at,source_fragment_id,source_msg_ids_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        protocol.SCOPE, owner, kind, protocol.encrypt(summary), status,
        input.not_before || null, input.due_at || null, input.expires_at || null,
        input.source_fragment_id || null, JSON.stringify(msgIds), now, now,
    );
    return { id: Number(ins.lastInsertRowid), status, created: true };
}

function applyScribeProjections(db, projections = [], { sourceMsgIds = [] } = {}) {
    if (!Array.isArray(projections) || !projections.length) return { applied: 0 };
    migrate(db);
    let applied = 0;
    for (const p of projections) {
        if (!p || typeof p !== 'object') continue;
        if (p.kind === 'collection_profile') {
            upsertCollectionProfile(db, p);
            applied += 1;
        } else if (p.kind === 'collection_membership') {
            upsertCollectionMembership(db, { ...p, source_msg_ids: p.source_msg_ids || sourceMsgIds });
            applied += 1;
        } else if (p.kind === 'collection_archive') {
            if (archiveCollection(db, p).archived) applied += 1;
        } else if (p.kind === 'working_item') {
            upsertWorkingItem(db, { ...p, source_msg_ids: p.source_msg_ids || sourceMsgIds });
            applied += 1;
        }
    }
    return { applied };
}

function listCollectionsForApi(db) {
    if (!ready(db)) return [];
    const cols = db.prepare(`SELECT * FROM memory_collections WHERE scope=? AND status='active' ORDER BY updated_at DESC`)
        .all(protocol.SCOPE);
    return cols.map(col => {
        const counts = { considering: 0, ordered: 0, in_transit: 0, owned: 0, removed: 0 };
        const members = db.prepare(`SELECT m.state,m.quantity,i.work_title
            FROM memory_collection_memberships m
            JOIN memory_collection_items i ON i.id=m.item_id
            WHERE m.collection_id=? ORDER BY m.updated_at DESC`).all(col.id);
        for (const m of members) counts[m.state] = (counts[m.state] || 0) + 1;
        const activeTotal = counts.owned + counts.in_transit + counts.ordered + counts.considering;
        return {
            id: col.id,
            name: col.name,
            aliases: safeJsonArray(col.aliases_json),
            collection_kind: col.collection_kind,
            coverage_state: col.coverage_state,
            reported_scale: col.reported_scale || '',
            entity_id: col.entity_id || null,
            active_count: activeTotal,
            counts,
            preview_titles: members.filter(m => m.state !== 'removed').slice(0, 4).map(m => m.work_title),
            updated_at: col.updated_at,
        };
    });
}

function getCollectionDetail(db, idOrEntityId) {
    if (!ready(db)) return null;
    const num = Number(idOrEntityId);
    if (!Number.isSafeInteger(num) || num < 1) return null;
    const col = db.prepare(`SELECT * FROM memory_collections WHERE scope=? AND (id=? OR entity_id=?) ORDER BY id LIMIT 1`)
        .get(protocol.SCOPE, num, num);
    if (!col) return null;
    const members = db.prepare(`SELECT m.*,i.work_title,i.creator,i.format_edition,i.aliases_json AS item_aliases_json
        FROM memory_collection_memberships m
        JOIN memory_collection_items i ON i.id=m.item_id
        WHERE m.collection_id=?
        ORDER BY CASE m.state WHEN 'owned' THEN 0 WHEN 'in_transit' THEN 1 WHEN 'ordered' THEN 2 WHEN 'considering' THEN 3 ELSE 4 END, m.updated_at DESC`)
        .all(col.id)
        .map(m => {
            const events = db.prepare(`SELECT id,from_state,to_state,quantity,note,observed_at,created_at
                FROM memory_collection_state_events WHERE membership_id=? ORDER BY created_at DESC LIMIT 12`).all(m.id);
            return {
                membership_id: m.id,
                item_id: m.item_id,
                work_title: m.work_title,
                creator: m.creator || '',
                format_edition: m.format_edition || '',
                aliases: safeJsonArray(m.item_aliases_json),
                state: m.state,
                quantity: m.quantity,
                notes: m.notes || '',
                observed_at: m.observed_at || null,
                source_fragment_ids: safeJsonArray(m.source_fragment_ids_json),
                events,
                updated_at: m.updated_at,
            };
        });
    const counts = { considering: 0, ordered: 0, in_transit: 0, owned: 0, removed: 0 };
    for (const m of members) counts[m.state] = (counts[m.state] || 0) + 1;
    return {
        id: col.id,
        name: col.name,
        aliases: safeJsonArray(col.aliases_json),
        collection_kind: col.collection_kind,
        coverage_state: col.coverage_state,
        reported_scale: col.reported_scale || '',
        entity_id: col.entity_id || null,
        status: col.status,
        counts,
        active_count: counts.owned + counts.in_transit + counts.ordered + counts.considering,
        members,
        updated_at: col.updated_at,
    };
}

function recallContext(db, query = '', { tokenBudget = 520, now = Date.now() } = {}) {
    if (!ready(db)) return { text: '', collections: [], working_items: [] };
    const nowIso = new Date(now).toISOString();
    const workingRows = db.prepare(`SELECT * FROM memory_working_items
        WHERE scope=? AND status IN('open','in_progress') ORDER BY updated_at DESC LIMIT 12`).all(protocol.SCOPE);
    const activeWorking = workingRows.filter(row => {
        if (row.not_before && row.not_before > nowIso) return false;
        if (row.expires_at && row.expires_at < nowIso) return false;
        return true;
    }).map(row => ({
        id: row.id,
        owner: row.owner,
        item_kind: row.item_kind,
        summary: protocol.decrypt(row.summary_enc),
        status: row.status,
        due_at: row.due_at || null,
    }));

    const cols = listCollectionsForApi(db);
    const qLower = normalizeKey(query);
    const scoredCols = cols.map(c => {
        let score = 0;
        if (qLower && (normalizeKey(c.name).includes(qLower) || qLower.includes(normalizeKey(c.name)))) score += 3;
        if (qLower && c.aliases.some(a => qLower.includes(normalizeKey(a)))) score += 2;
        if (qLower && c.preview_titles.some(t => qLower.includes(normalizeKey(t)))) score += 2;
        return { ...c, score };
    }).sort((a, b) => b.score - a.score || b.updated_at - a.updated_at).slice(0, 6);

    const lines = [];
    if (activeWorking.length) {
        lines.push('[Working Items]');
        for (const item of activeWorking.slice(0, 5)) {
            lines.push(`- (${item.owner}/${item.item_kind}) ${item.summary}${item.due_at ? ` [due ${item.due_at}]` : ''}`);
        }
    }
    if (scoredCols.length) {
        lines.push('[Collections]');
        for (const col of scoredCols.slice(0, 4)) {
            const sample = col.preview_titles.length ? `: ${col.preview_titles.slice(0, 3).join(', ')}` : '';
            lines.push(`- ${col.name} (${col.collection_kind}, ${col.coverage_state}, ${col.active_count} active)${sample}`);
        }
    }
    let text = lines.join('\n');
    if (text.length > tokenBudget * 2) {
        text = text.slice(0, tokenBudget * 2 - 1).trimEnd() + '…';
    }
    return { text, collections: scoredCols, working_items: activeWorking };
}

module.exports = {
    SCHEMA,
    COLLECTION_KINDS,
    COVERAGE_STATES,
    MEMBER_STATES,
    WORKING_OWNERS,
    WORKING_KINDS,
    WORKING_STATUSES,
    migrate,
    ready,
    upsertCollectionProfile,
    upsertCollectionMembership,
    archiveCollection,
    upsertWorkingItem,
    applyScribeProjections,
    listCollectionsForApi,
    getCollectionDetail,
    recallContext,
};
