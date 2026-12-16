'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-constellations-runtime-'));
process.env.DB_PATH = path.join(testDir, 'runtime.db');
process.env.SANCTUARY_ENCRYPTION_KEY ||= '2'.repeat(64);

async function main() {
    const db = require('../database').initDatabase();
    try {
        const gate = require('../services/memoryForegroundGate');
        const supervisor = require('../services/memoryBackgroundSupervisor');
        const protocol = require('../services/memoryProtocol');
        const runner = require('../services/memoryMaintenanceRunner');

        const base = Date.now();
        const lease = gate.acquire(db, { owner: 'fictional-chat-host', ttlMs: 5000, now: base });
        assert.equal(gate.status(db, base + 1).reason, 'foreground_active');
        assert.deepEqual(await supervisor.tick(db), { outcome: 'skipped', reason: 'foreground_active' });
        assert.equal(gate.release(db, lease.token, { now: base + 2, cooldownMs: 60000 }).released, true);
        assert.equal(gate.status(db, base + 3).reason, 'foreground_cooldown');
        assert.equal(gate.status(db, base + 60003).blocked, false);
        db.prepare('UPDATE memory_runtime_state SET cooldown_until=0 WHERE id=1').run();

        protocol.enqueueJob(db, { stage: 'target_probe', targetType: 'fragment', targetId: 101,
            inputRevision: 1, inputHash: 'a', priority: protocol.LIVE_JOB_PRIORITY });
        protocol.enqueueJob(db, { stage: 'target_probe', targetType: 'fragment', targetId: 202,
            inputRevision: 1, inputHash: 'b', priority: protocol.LIVE_JOB_PRIORITY });
        const targeted = protocol.leaseJobs(db, 'target_probe', { targetType: 'fragment', targetId: 202, limit: 10 });
        assert.deepEqual(targeted.map(job => job.target_id), [202]);
        protocol.finishJob(db, targeted[0], 'done');
        assert.equal(db.prepare("SELECT status FROM memory_jobs WHERE stage='target_probe' AND target_id=101").get().status,
            'queued');

        assert.ok(runner.REVIEW_STAGES.includes('fragment_classification'));
        assert.equal(runner.REVIEW_STAGES.includes('claim_review_a'), false);
        assert.equal(runner.REVIEW_STAGES.includes('claim_review_b'), false);
        assert.equal(supervisor.FAILURE_LIMIT, 3);
        db.prepare(`INSERT INTO user_settings(setting_key,setting_value) VALUES('memory_semantic_maintenance_mode','running')
            ON CONFLICT(setting_key) DO UPDATE SET setting_value='running'`).run();
        await assert.rejects(runner.execute(db, { targetId: 202 }), /memory_target_type_required/);
        const targetedRun = await runner.execute(db, { targetType: 'fragment', targetId: 202 });
        assert.deepEqual(targetedRun.target, { targetType: 'fragment', targetId: 202 });
        assert.equal(targetedRun.scribe, undefined);
        assert.equal(targetedRun.vectors, undefined);
        db.prepare(`INSERT INTO user_settings(setting_key,setting_value) VALUES('memory_semantic_maintenance_mode','backfill')
            ON CONFLICT(setting_key) DO UPDATE SET setting_value='backfill'`).run();
        const child = spawnSync(process.execPath, [path.join(__dirname, '../services/memoryBackgroundProcess.js')], {
            env: { ...process.env }, encoding: 'utf8', timeout: 30000,
        });
        assert.equal(child.status, 0, child.stderr || child.stdout);

        // Unconfigured database keeps configuredBackend() null by default
        assert.equal(runner.configuredBackend({}, db), null);

        // Configuring default api_configs activates default_llm_http unless explicitly disabled
        const { encryption } = require('../encryption');
        const defaultLlm = require('../services/memoryDefaultLlmBackend');
        const policy = require('../services/memoryCodexReviewPolicy');
        const executor = require('../services/memoryCodexExecutor');
        const scribe = require('../services/memoryScribe');
        const fragmentEvidence = require('../services/memoryFragmentEvidence');

        db.prepare(`INSERT INTO api_configs(name,provider,endpoint,api_key,model_name,is_default,supports_tools)
            VALUES('default-test','openai_compatible','https://api.example.com/v1',?,'gpt-test',1,1)`)
            .run(encryption.encrypt('test-api-key'));
        assert.equal(runner.configuredBackend({}, db)?.name, 'default_llm_http');
        process.env.MEMORY_MAINTENANCE_ALLOW_DEFAULT_LLM = '0';
        assert.equal(runner.configuredBackend({}, db), null);
        delete process.env.MEMORY_MAINTENANCE_ALLOW_DEFAULT_LLM;

        // Exercise default_llm_http end-to-end via memoryCodexExecutor.runLeased on fragment_classification
        db.prepare("INSERT OR IGNORE INTO chats(id,name) VALUES(1,'Runtime Chat')").run();
        const mid = Number(db.prepare(`INSERT INTO messages(
            chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
            VALUES(1,'user','River prefers herbal tea in the morning.','2026-12-10 08:00:00',0,'text','sent','2026-12-10 08:00:00')`).run().lastInsertRowid);
        await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(mid),
            { at: '2000-01-01 00:00:00', id: 0 }, {
                extractEntries: async () => ({
                    entries: [{
                        body: 'River prefers herbal tea in the morning.', memory_type: 'preference', subject: 'user',
                        domain: 'user_statement', temporal_state: 'unknown',
                        evidence: [{ message_id: mid, quote: 'prefers herbal tea' }],
                    }],
                    projections: [],
                }),
            });
        const fragId = db.prepare('SELECT MAX(id) id FROM memory_fragments').get().id;
        const claimId = fragmentEvidence.syntheticId(fragId);
        const fakeBackend = defaultLlm.createDefaultLlmBackend({
            callLlm: async () => ({ reply: JSON.stringify({ outcome: 'topic_only', links: [], topics: ['tea'] }) }),
        });
        process.env.MEMORY_MAINTENANCE_DAILY_CALL_LIMIT = '50';
        const leased = await executor.runLeased(db, 'fragment_classification', fakeBackend, {
            limit: 5, priorityBand: 'current', targetType: 'fragment', targetId: claimId,
        });
        assert.equal(leased.length, 1, JSON.stringify(leased));
        assert.equal(leased[0].status, 'done', JSON.stringify(leased[0]));
        assert.equal(policy.validate(await fakeBackend.propose({
            job: { id: 99, stage: 'correction_review', target_type: 'correction', target_id: 1, input_revision: 1, input_hash: 'h' },
            input: { id: 1, feedback: 'fix note', input_hash: 'h', target_type: 'fragment', target_id: fragId },
        })).type, 'review_correction');

        // Doctor inspection reports readiness without exposing secrets
        process.env.SESSION_SECRET = 'test-session-secret';
        process.env.LOGIN_PASSWORD = 'test-login-password';
        const doc = require('../scripts/doctor').inspect({ dbPath: process.env.DB_PATH });
        assert.equal(doc.schema_version, 128);
        assert.equal(doc.default_llm.model, 'gpt-test');
        assert.equal(doc.maintenance_backend, 'default_llm_http');
        assert.equal(JSON.stringify(doc).includes('test-api-key'), false);

        console.log(JSON.stringify({ ok: true, schema: 128, foreground_cooldown_ms: gate.COOLDOWN_MS,
            exact_target: targeted[0].target_id, child_exit: child.status, default_llm_verified: true }));
    } finally {
        db.close();
        fs.rmSync(testDir, { recursive: true, force: true });
    }
}

main().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
