'use strict';

require('./test_env');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initDatabase } = require('../database');

async function main() {
    const db = initDatabase();
    const protocol = require('../services/memoryProtocol');
    const scribe = require('../services/memoryScribe');
    const classification = require('../services/memoryClassification');
    const evidenceResolution = require('../services/memoryEvidenceResolution');
    const search = require('../services/memorySearchProjection');
    const mutation = require('../services/memoryFragmentMutation');
    const fragmentEvidence = require('../services/memoryFragmentEvidence');
    const { parseRelatedEntityIds } = require('../services/entityResolver');
    const { loadUnclassifiedFragments, selectConsolidationFragments, upsertLegacyEpisode, episodeContentHash } = require('../services/archivist');
    const { requireAuth } = require('../routes/auth');

    assert.deepEqual(parseRelatedEntityIds('[{"id":7,"name":"Seven"},8,{"id":"7"},null]'), [7, 8]);
    assert.deepEqual(parseRelatedEntityIds('[4,"5",{"name":"missing"}]'), [4, 5]);
    assert.deepEqual(parseRelatedEntityIds('broken json'), []);

    db.prepare("INSERT INTO chats(id,name) VALUES(1,'Issue regression')").run();
    const messageId = Number(db.prepare(`INSERT INTO messages(
        chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,'user',?,'2026-12-01 09:00:00',0,'text','sent','2026-12-01 09:00:00')`)
        .run('River keeps a blue notebook.').lastInsertRowid);
    await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(messageId),
        { at: '2000-01-01 00:00:00', id: 0 }, { extractEntries: async () => [{
            body: 'River keeps a blue notebook.', memory_type: 'fact', subject: 'user',
            domain: 'user_statement', temporal_state: 'unknown',
            evidence: [{ message_id: messageId, quote: 'keeps a blue notebook' }],
        }] });
    const fragment = db.prepare("SELECT * FROM memory_fragments WHERE observation_state='quoted'").get();
    const evidenceId = fragmentEvidence.syntheticId(fragment.id);
    let current = protocol.readClaim(db, evidenceId);
    const originalInputHash = current.input_hash;
    classification.commit(db, { claimId: evidenceId, expectedRevision: current.revision,
        inputHash: current.input_hash, outcome: 'no_independent_node', links: [], topics: [],
        reviewer: 'test-reviewer' });
    assert.equal(evidenceResolution.reconcile(db, evidenceId).state, 'unassigned');
    assert.equal(search.refreshClaim(db, evidenceId), true);

    const entityId = Number(db.prepare(`INSERT INTO entity_profiles(
        name,category,status,aliases,related_entities,memory_scope)
        VALUES('Notebook','object','active','[]','[]','default')`).run().lastInsertRowid);
    db.prepare(`INSERT INTO fragment_entities(
        fragment_id,entity_id,relation,confidence,classified_by)
        VALUES(?,?,NULL,0.7,'fixture')`).run(fragment.id, entityId);
    db.prepare(`INSERT INTO entity_timeline(entity_id,fragment_id,action,detail)
        VALUES(?,?,?,?)`).run(entityId, fragment.id, 'linked', 'regression fixture');
    db.prepare('UPDATE entity_profiles SET fragment_count=1 WHERE id=?').run(entityId);

    const edited = mutation.update(db, fragment.id, { content: 'River keeps one blue notebook.' });
    assert.equal(edited.content, 'River keeps one blue notebook.');
    assert.notEqual(edited.content_hash, fragment.content_hash);
    assert.equal(db.prepare('SELECT COUNT(*) count FROM fragment_entities WHERE fragment_id=?').get(fragment.id).count, 0);
    assert.equal(db.prepare('SELECT fragment_count FROM entity_profiles WHERE id=?').get(entityId).fragment_count, 0);
    assert.equal(db.prepare('SELECT * FROM memory_claim_classification WHERE claim_id=?').get(evidenceId), undefined);
    assert.equal(db.prepare('SELECT * FROM memory_evidence_pool WHERE claim_id=?').get(evidenceId), undefined);
    assert.equal(db.prepare('SELECT * FROM memory_search_projection WHERE projection_key=?')
        .get(`fragment:${evidenceId}`), undefined);
    current = protocol.readClaim(db, evidenceId);
    assert.notEqual(current.input_hash, originalInputHash);
    assert.ok(db.prepare(`SELECT 1 FROM memory_jobs WHERE stage='fragment_classification'
        AND target_id=? AND input_hash=? AND status='queued'`).get(evidenceId, current.input_hash));

    classification.commit(db, { claimId: evidenceId, expectedRevision: current.revision,
        inputHash: current.input_hash, outcome: 'no_independent_node', links: [], topics: [],
        reviewer: 'test-reviewer' });
    evidenceResolution.reconcile(db, evidenceId);
    search.refreshClaim(db, evidenceId);
    const retired = mutation.softDelete(db, fragment.id);
    assert.deepEqual(retired.evidence_ids, [evidenceId]);
    assert.equal(db.prepare('SELECT status FROM memory_fragments WHERE id=?').get(fragment.id).status, 'deleted');
    assert.equal(db.prepare('SELECT COUNT(*) count FROM entity_timeline WHERE fragment_id=?').get(fragment.id).count, 1);
    assert.equal(db.prepare('SELECT * FROM memory_search_projection WHERE projection_key=?')
        .get(`fragment:${evidenceId}`), undefined);
    assert.equal(db.prepare('SELECT operation FROM memory_vector_projection WHERE projection_key=?')
        .get(`fragment:${evidenceId}`).operation, 'delete');

    const unclassified = loadUnclassifiedFragments(db);
    assert.ok(Array.isArray(unclassified));

    let redirected = null;
    let nextCalled = false;
    requireAuth({ session: {} }, { redirect: value => { redirected = value; } }, () => { nextCalled = true; });
    assert.equal(redirected, '/login');
    assert.equal(nextCalled, false);
    requireAuth({ session: { authenticated: true } }, { redirect: () => {} }, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    const correctionRoute = fs.readFileSync(path.join(__dirname, '..', 'routes', 'memory-corrections.js'), 'utf8');
    assert.match(correctionRoute, /router\.post\('\/memory\/corrections', requireAuth,/);

    // Issue #27: balanced consolidation window (oldest 15 + newest 15) + episode content_hash dedup
    const issue27EntityId = Number(db.prepare(`INSERT INTO entity_profiles(
        name,category,status,aliases,related_entities,memory_scope)
        VALUES('Ceramic Studio','place','active','[]','[]','default')`).run().lastInsertRowid);
    const sharedEntityId = Number(db.prepare(`INSERT INTO entity_profiles(
        name,category,status,aliases,related_entities,memory_scope)
        VALUES('Glaze Journal','hobby','active','[]','[]','default')`).run().lastInsertRowid);
    const createdFragIds = [];
    for (let i = 1; i <= 40; i++) {
        const ts = `2026-10-01 00:${String(i).padStart(2, '0')}:00`;
        const fid = Number(db.prepare(`INSERT INTO memory_fragments(content,type,entity,status,source_date,created_at)
            VALUES(?, 'fact', 'Ceramic Studio', 'active', '2026-10-01', ?)`).run(`Ceramic note #${i}`, ts).lastInsertRowid);
        db.prepare(`INSERT INTO fragment_entities(fragment_id,entity_id,relation,confidence,classified_by)
            VALUES(?, ?, NULL, 0.8, 'test')`).run(fid, issue27EntityId);
        createdFragIds.push(fid);
    }
    const balanced = selectConsolidationFragments(db, issue27EntityId, 30);
    assert.equal(balanced.length, 30);
    assert.equal(balanced[0].id, createdFragIds[0]);
    assert.equal(balanced[14].id, createdFragIds[14]);
    assert.equal(balanced[15].id, createdFragIds[25]);
    assert.equal(balanced[29].id, createdFragIds[39]);

    const epText = 'River completed forty kiln tests at Ceramic Studio across the month.';
    const firstWrite = upsertLegacyEpisode(db, issue27EntityId, {
        title: epText.slice(0, 50),
        content: epText,
        weight: 7,
        validFrom: '2026-10-02',
        sourceMsgIdsJson: '[1,2,3]',
    });
    assert.equal(firstWrite.reused, false);
    assert.equal(firstWrite.contentHash, episodeContentHash(epText));
    assert.equal(db.prepare('SELECT content_hash FROM memories WHERE id=?').get(firstWrite.memoryId).content_hash, firstWrite.contentHash);

    const secondWrite = upsertLegacyEpisode(db, issue27EntityId, {
        title: epText.slice(0, 50),
        content: epText,
        weight: 7,
        validFrom: '2026-10-02',
        sourceMsgIdsJson: '[4,5,6]',
    });
    assert.equal(secondWrite.reused, true);
    assert.equal(secondWrite.memoryId, firstWrite.memoryId);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM memories WHERE entity_id=? AND layer='episode'").get(issue27EntityId).n, 1);

    const sharedWrite = upsertLegacyEpisode(db, sharedEntityId, {
        title: epText.slice(0, 50),
        content: epText,
        weight: 7,
        validFrom: '2026-10-02',
        sourceMsgIdsJson: '[1,2,3]',
    });
    assert.equal(sharedWrite.reused, false);
    assert.notEqual(sharedWrite.memoryId, firstWrite.memoryId);

    console.log('memory issue regressions: ok');
}

main().then(() => process.exit(0)).catch(error => {
    console.error(error);
    process.exit(1);
});
