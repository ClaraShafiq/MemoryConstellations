'use strict';

// Pre-write active horizon & cross-day recall helper (zero LLM calls).
// Supplies compact deduplication and ongoing context to Scribe and Episode organization.
const { USER, AI } = require('./memoryConfig');
const protocol = require('./memoryProtocol');

function tableExists(db, name) {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function buildHorizon(db, { days = 14, fragmentLimit = 30, episodeLimit = 12, now = Date.now() } = {}) {
    const cutoffIso = new Date(now - days * 86400 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const workingItems = tableExists(db, 'memory_working_items')
        ? db.prepare(`SELECT id,owner,item_kind,summary_enc,status,due_at,updated_at
            FROM memory_working_items WHERE scope=? AND status IN('open','in_progress')
            ORDER BY updated_at DESC LIMIT 12`).all(protocol.SCOPE).map(row => ({
            id: row.id,
            owner: row.owner,
            item_kind: row.item_kind,
            summary: protocol.decrypt(row.summary_enc),
            status: row.status,
            due_at: row.due_at || null,
        }))
        : [];

    const collections = tableExists(db, 'memory_collections')
        ? db.prepare(`SELECT c.id,c.name,c.aliases_json,c.collection_kind,c.coverage_state,c.reported_scale,c.entity_id,
            (SELECT COUNT(*) FROM memory_collection_memberships m
             WHERE m.collection_id=c.id AND m.state!='removed') AS active_count
            FROM memory_collections c WHERE c.scope=? AND c.status='active'
            ORDER BY c.updated_at DESC LIMIT 16`).all(protocol.SCOPE).map(row => ({
            id: row.id,
            name: row.name,
            aliases: (() => { try { return JSON.parse(row.aliases_json || '[]'); } catch { return []; } })(),
            collection_kind: row.collection_kind,
            coverage_state: row.coverage_state,
            reported_scale: row.reported_scale || '',
            entity_id: row.entity_id || null,
            active_count: Number(row.active_count || 0),
        }))
        : [];

    const recentFragments = db.prepare(`SELECT id,type,entity,content,source_date,value_tags,created_at
        FROM memory_fragments WHERE status='active' AND (created_at>=? OR value_tags LIKE '%future_hook%')
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(cutoffIso, Math.max(1, fragmentLimit)).map(row => ({
        id: row.id,
        type: row.type,
        entity: row.entity || '',
        content: row.content || '',
        source_date: row.source_date || null,
        value_tags: (() => { try { return JSON.parse(row.value_tags || '[]'); } catch { return []; } })(),
    }));

    const recentEpisodes = db.prepare(`SELECT m.id,m.title,m.content,m.entity_id,m.created_at
        FROM memories m
        JOIN memory_episode_publications p ON p.memory_id=m.id
        WHERE m.layer='episode' AND m.status IN('permanent','ongoing','completed','mature')
        ORDER BY p.published_at DESC LIMIT ?`).all(Math.max(1, episodeLimit)).map(row => ({
        id: row.id,
        title: row.title || '',
        content: String(row.content || '').startsWith('enc:') ? protocol.decrypt(row.content) : String(row.content || ''),
        entity_id: row.entity_id || null,
        created_at: row.created_at,
    }));

    return {
        user_name: USER.name,
        ai_name: AI.name,
        working_items: workingItems,
        collections,
        recent_fragments: recentFragments,
        recent_episodes: recentEpisodes,
    };
}

function formatForPrompt(horizon) {
    if (!horizon) return '';
    const sections = [];
    if (horizon.working_items?.length) {
        sections.push('[Active Plans & Commitments]\n' + horizon.working_items
            .map(item => `#W${item.id} [${item.item_kind}/${item.status}] (${item.owner}) ${item.summary}${item.due_at ? ` due:${item.due_at}` : ''}`)
            .join('\n'));
    }
    if (horizon.collections?.length) {
        sections.push('[Active Collections]\n' + horizon.collections
            .map(c => `#C${c.id} ${c.name} [${c.collection_kind}, ${c.coverage_state}${c.reported_scale ? `, scale:${c.reported_scale}` : ''}] (${c.active_count} items)${c.entity_id ? ` entity:${c.entity_id}` : ''}`)
            .join('\n'));
    }
    if (horizon.recent_fragments?.length) {
        sections.push('[Recent Active Fragments]\n' + horizon.recent_fragments
            .slice(0, 18)
            .map(f => `#F${f.id} [${f.type}] ${f.entity ? `${f.entity}: ` : ''}${String(f.content).slice(0, 140)}${f.source_date ? ` (${f.source_date})` : ''}`)
            .join('\n'));
    }
    if (horizon.recent_episodes?.length) {
        sections.push('[Recent Episodes]\n' + horizon.recent_episodes
            .slice(0, 8)
            .map(e => `#E${e.id} ${e.title}: ${String(e.content).slice(0, 140)}`)
            .join('\n'));
    }
    return sections.join('\n\n');
}

function lookupCrossDayEpisodes(db, entityIds = [], { excludeMemoryId = null, windowDays = 21, limit = 8, now = Date.now() } = {}) {
    const cleanIds = [...new Set((entityIds || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const cutoff = now - windowDays * 86400 * 1000;
    const rows = db.prepare(`SELECT m.id,m.title,m.content,m.entity_id,m.created_at,p.published_at,p.candidate_id
        FROM memory_episode_publications p
        JOIN memories m ON m.id=p.memory_id
        WHERE m.layer='episode' AND m.status IN('permanent','ongoing','completed','mature')
          AND p.published_at>=?
          ${excludeMemoryId ? 'AND m.id!=?' : ''}
        ORDER BY p.published_at DESC LIMIT 60`)
        .all(...(excludeMemoryId ? [cutoff, excludeMemoryId] : [cutoff]));

    const filtered = cleanIds.length
        ? rows.filter(row => {
            if (cleanIds.includes(Number(row.entity_id))) return true;
            const cand = db.prepare('SELECT entity_ids_json FROM memory_episode_candidates WHERE id=?').get(row.candidate_id);
            try {
                const cIds = JSON.parse(cand?.entity_ids_json || '[]').map(Number);
                return cIds.some(id => cleanIds.includes(id));
            } catch {
                return false;
            }
        })
        : rows;

    return filtered.slice(0, Math.max(1, limit)).map(row => ({
        memory_id: row.id,
        title: row.title || '',
        content: String(row.content || '').startsWith('enc:') ? protocol.decrypt(row.content) : String(row.content || ''),
        entity_id: row.entity_id || null,
        published_at: row.published_at,
        created_at: row.created_at,
    }));
}

module.exports = { buildHorizon, formatForPrompt, lookupCrossDayEpisodes };
