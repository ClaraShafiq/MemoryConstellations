'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-possessions-'));
process.env.DB_PATH = path.join(testDir, 'possessions.db');
process.env.SANCTUARY_ENCRYPTION_KEY ||= '7'.repeat(64);

async function main() {
    const db = require('../database').initDatabase();
    try {
        const scribe = require('../services/memoryScribe');
        const fragmentEvidence = require('../services/memoryFragmentEvidence');
        const possessions = require('../services/memoryPossessions');
        const search = require('../services/memorySearchProjection');
        const pipeline = require('../services/memoryPipeline');
        const codex = require('../services/memoryCodexExecutor');
        const policy = require('../services/memoryCodexReviewPolicy');
        const runner = require('../services/memoryMaintenanceRunner');

        assert.equal(db.prepare('SELECT MAX(version) version FROM schema_version').get().version, 129);
        db.prepare("INSERT INTO chats(id,name) VALUES(1,'Fictional Equipment Lab')").run();
        let minute = 0;
        async function observe(content, body, quote) {
            const timestamp = `2026-08-10 11:${String(minute++).padStart(2, '0')}:00`;
            const messageId = Number(db.prepare(`INSERT INTO messages(
                chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
                VALUES(1,'user',?,?,0,'text','sent',?)`).run(content, timestamp, timestamp).lastInsertRowid);
            const before = db.prepare('SELECT COALESCE(MAX(id),0) id FROM memory_fragments').get().id;
            await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(messageId), scribe.lastCursor(db), {
                extractEntries: async () => [{ body, memory_type: 'fact', subject: 'user',
                    domain: 'user_statement', temporal_state: 'unknown',
                    evidence: [{ message_id: messageId, quote }] }],
            });
            const fragmentId = db.prepare('SELECT id FROM memory_fragments WHERE id>? ORDER BY id DESC LIMIT 1').get(before).id;
            return { messageId, evidence: fragmentEvidence.direct(db, fragmentId) };
        }

        const first = await observe('River now uses a Northstar field recorder.',
            'River currently uses a Northstar field recorder.', 'uses a Northstar field recorder');
        const firstJob = db.prepare("SELECT * FROM memory_jobs WHERE stage='possession_sync' AND target_id=?")
            .get(first.evidence.id);
        assert.ok(firstJob);
        const snapshot = codex.snapshotForJob(db, firstJob);
        assert.equal(snapshot.input.source.id, first.evidence.id);
        assert.deepEqual(snapshot.input.active_possessions, []);
        assert.match(snapshot.input.world_context, /user/i);

        const create = {
            type: 'sync_possession', evidenceId: first.evidence.id,
            expectedRevision: first.evidence.revision, inputHash: first.evidence.input_hash,
            outcome: 'create', targetId: 0, slotKey: 'equipment:primary_recorder',
            label: 'Northstar field recorder', summary: 'River’s active field recorder.',
            reviewer: 'test-possession',
        };
        assert.equal(policy.validate(create), create);
        assert.equal(runner.REVIEW_STAGES.includes('possession_sync'), true);
        codex.assertMatchesJob(firstJob, create);
        const created = codex.apply(db, create, { priority: 100 });
        const active = possessions.read(db, created.possession_id);
        assert.equal(active.status, 'active');
        assert.equal(possessions.readable(db, active), true);
        assert.throws(() => possessions.commit(db, create), /possession_active_slot_conflict/);

        pipeline.processStage(db, 'search_projection', job => search.refreshPossession(db, job.target_id));
        assert.ok(db.prepare("SELECT 1 FROM memory_search_projection WHERE projection_key=?")
            .get(`possession:${active.id}`));
        assert.equal(db.prepare('SELECT operation FROM memory_vector_projection WHERE projection_key=?')
            .get(`possession:${active.id}`).operation, 'upsert');

        const second = await observe('River replaced it with a Southwind field recorder.',
            'River replaced the primary field recorder with a Southwind field recorder.',
            'replaced it with a Southwind field recorder');
        const replace = {
            type: 'sync_possession', evidenceId: second.evidence.id,
            expectedRevision: second.evidence.revision, inputHash: second.evidence.input_hash,
            outcome: 'replace', targetId: active.id, expectedTargetRevision: active.revision,
            targetInputHash: active.input_hash, slotKey: active.slot_key,
            label: 'Southwind field recorder', summary: 'River’s current primary field recorder.',
            reviewer: 'test-possession',
        };
        const replaced = possessions.commit(db, replace, { priority: 100 });
        assert.equal(possessions.read(db, active.id).status, 'retired');
        assert.equal(possessions.read(db, active.id).superseded_by, replaced.possession_id);
        assert.equal(db.prepare("SELECT COUNT(*) count FROM memory_possessions WHERE status='active' AND slot_key=?")
            .get(active.slot_key).count, 1);
        assert.throws(() => possessions.commit(db, replace), /possession_target_not_active/);

        pipeline.processStage(db, 'search_projection', job => search.refreshPossession(db, job.target_id));
        assert.equal(db.prepare('SELECT 1 FROM memory_search_projection WHERE projection_key=?')
            .get(`possession:${active.id}`), undefined);
        assert.equal(db.prepare('SELECT operation FROM memory_vector_projection WHERE projection_key=?')
            .get(`possession:${active.id}`).operation, 'delete');
        const current = possessions.read(db, replaced.possession_id);
        assert.equal(possessions.readable(db, current), true);
        const listed = possessions.listForUi(db);
        assert.equal(listed.active[0]?.label, 'Southwind field recorder');
        assert.equal(listed.retired[0]?.label, 'Northstar field recorder');

        db.prepare("UPDATE messages SET content='The source sentence was corrected.' WHERE id=?").run(second.messageId);
        assert.equal(possessions.readable(db, current), false);
        assert.equal(search.refreshPossession(db, current.id), false);
        assert.equal(db.prepare('SELECT 1 FROM memory_search_projection WHERE projection_key=?')
            .get(`possession:${current.id}`), undefined);

        const base = Date.parse('2026-08-10T12:00:00Z');
        const lexical = [{ projection_key: 'fragment:1', updated_at: base - 1000,
            metadata: {}, target_type: 'fragment', target_id: 1, text: 'weak lexical' }];
        const semantic = [{ projection_key: 'possession:9', updated_at: base,
            metadata: { material_at: '2026-08-10T11:00:00Z' }, target_type: 'possession', target_id: 9,
            text: 'semantic match' }];
        const fused = search.fuse(lexical, semantic, 2, { query: 'current equipment', now: base });
        assert.deepEqual(fused.map(row => row.projection_key), ['possession:9', 'fragment:1']);
        const merged = search.fuse(lexical, [...semantic, lexical[0]], 2, { query: 'current equipment', now: base });
        assert.equal(merged[0].projection_key, 'fragment:1');
        assert.deepEqual(merged[0].retrieval_channels.sort(), ['lexical', 'semantic']);

        const recall = require('../routes/recall');
        assert.equal(recall.vectorTimeoutMs(undefined), 600);
        assert.equal(recall.vectorTimeoutMs('10'), 100);
        assert.equal(recall.vectorTimeoutMs('9000'), 5000);

        console.log(JSON.stringify({ ok: true, schema: 129, exclusive_slot: true,
            stale_source_rejected: true, semantic_fusion: true }));
    } finally {
        db.close();
        fs.rmSync(testDir, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
