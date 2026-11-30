'use strict';

require('./test_env');

const assert = require('node:assert/strict');
const { initDatabase } = require('../database');

async function main() {
    const db = initDatabase();
    const protocol = require('../services/memoryProtocol');
    const classification = require('../services/memoryClassification');
    const nodeReview = require('../services/memoryNodeReview');
    const evidence = require('../services/memoryEvidenceResolution');
    const episodeCandidates = require('../services/memoryEpisodeCandidates');
    const episodeProjection = require('../services/memoryEpisodeProjection');
    const episodeWriter = require('../services/episodeWriter');
    const identity = require('../services/memoryConstellationIdentity');
    const constellation = require('../services/memoryConstellation');
    const sagas = require('../services/memorySagaProjection');
    const profileProjection = require('../services/memoryProfileProjection');
    const profileFields = require('../services/memoryProfileFields');
    const search = require('../services/memorySearchProjection');
    const packet = require('../services/memoryChatPacket');
    const codex = require('../services/memoryCodexExecutor');
    const scribe = require('../services/memoryScribe');

    db.prepare("INSERT OR IGNORE INTO chats(id,name) VALUES(1,'Neutral Test Chat')").run();
    const msg = db.prepare(`INSERT INTO messages(chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,'user',?,'2026-01-02 10:00:00',0,'text','sent','2026-01-02 10:00:00')`).run('River said they prefer mint tea.');
    const messageId = Number(msg.lastInsertRowid);
    const scribeResult = await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(messageId),
        { at: '2000-01-01 00:00:00', id: 0 }, { extractEntries: async () => [{
            body: 'River prefers mint tea.', memory_type: 'preference', subject: 'user', domain: 'user_statement', temporal_state: 'unknown',
            evidence: [{ message_id: messageId, quote: 'prefer mint tea' }],
        }] });
    assert.equal(scribeResult.observations_written, 1);
    const fragment = db.prepare("SELECT * FROM memory_fragments WHERE observation_state='quoted'").get();
    assert.equal(fragment.status, 'active');
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_claims'").get(), undefined);
    const claim = protocol.readClaim(db, require('../services/memoryFragmentEvidence').syntheticId(fragment.id));
    assert.equal(claim.sources[0].quote, 'prefer mint tea');
    assert.equal(claim.subject_kind, 'user');

    const entityId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('River','person','active','[]','default')`).run().lastInsertRowid);
    classification.commit(db, { claimId: claim.id, expectedRevision: claim.revision, inputHash: claim.input_hash,
        outcome: 'linked', links: [{ entity_id: entityId, role: 'subject' }], topics: ['beverage'], reviewer: 'test-reviewer' });
    nodeReview.commit(db, { claimId: claim.id, entityId, role: 'subject', expectedRevision: claim.revision,
        inputHash: claim.input_hash, verdict: 'supported', quote: 'prefer mint tea', reviewer: 'test-reviewer' });
    assert.equal(evidence.reconcile(db, claim.id).state, 'grounded');

    const identityCandidate = identity.createCandidate(db, { claimIds: [claim.id], name: 'Mint Tea', category: 'term' });
    const identityResult = identity.resolveIdentity(db, { candidateId: identityCandidate.id, outcome: 'identity',
        name: 'Mint Tea', category: 'term', aliases: [{ value: 'mint tea', claim_id: claim.id, message_id: messageId }],
        reviewer: 'test-reviewer' });
    assert.ok(identityResult.entity_id);
    assert.equal(constellation.admit(db, { candidateId: identityCandidate.id, outcome: 'admitted',
        basis: 'ongoing_theme', reviewer: 'test-reviewer' }).outcome, 'admitted');

    const candidate = episodeCandidates.create(db, [claim.id]);
    const episodeInput = episodeProjection.snapshot(db, candidate.id);
    const publication = episodeWriter.publish(db, candidate.id, { input_hash: episodeInput.input_hash,
        title: 'A beverage preference', content: 'River directly stated a preference for mint tea.',
        claim_ids: [claim.id], tags: ['preference'] }, { producer: 'structured_reviewer', reviewer: 'test-reviewer' });
    assert.equal(publication.revision, 1);
    const sagaHash = sagas.inputHash(db, [publication.memory_id]);
    assert.equal(sagas.publish(db, { sagaKey: 'neutral-preference', episodeIds: [publication.memory_id],
        inputHash: sagaHash, title: 'Preference notes', description: 'A bounded series of verified preferences.',
        producer: 'structured_reviewer' }).revision, 1);
    const archivedCandidateId = Number(db.prepare(`INSERT INTO memory_episode_candidates(
        claim_ids_json,entity_ids_json,temporal_state,input_hash,status,created_at,updated_at)
        VALUES(?,?,?,?,'published',?,?)`).run(JSON.stringify([claim.id]), JSON.stringify([entityId]),
        'completed', protocol.hash('archived-candidate'), Date.now(), Date.now()).lastInsertRowid);
    const archivedMemoryId = Number(db.prepare(`INSERT INTO memories(
        title,content,tags,content_hash,source_msg_ids,layer,entity_id,status)
        VALUES(?,?,?,?,?,'episode',?,'archived')`).run('Archived preference', protocol.encrypt('Archived episode.'),
        '[]', protocol.hash('Archived episode.'), JSON.stringify([messageId]), entityId).lastInsertRowid);
    db.prepare(`INSERT INTO memory_episode_publications(
        candidate_id,memory_id,input_hash,revision,producer,reviewer,payload_json,published_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(archivedCandidateId, archivedMemoryId, protocol.hash('archived-publication'),
        1, 'structured_reviewer', 'test-reviewer', '{}', Date.now());
    assert.equal(sagas.inputHash(db, [publication.memory_id, archivedMemoryId]), sagaHash);
    sagas.publish(db, { sagaKey: 'mixed-preference', episodeIds: [publication.memory_id, archivedMemoryId],
        inputHash: sagaHash, title: 'Current preference notes', description: 'Only active verified episodes.',
        producer: 'structured_reviewer' });
    assert.deepEqual(JSON.parse(db.prepare("SELECT episode_ids_json FROM memory_saga_publications WHERE saga_key='mixed-preference'")
        .get().episode_ids_json), [publication.memory_id]);
    db.prepare("UPDATE memories SET status='archived' WHERE id=?").run(publication.memory_id);
    assert.throws(() => sagas.inputHash(db, [publication.memory_id]), /saga_no_active_episodes/);
    const sagaPublication = db.prepare("SELECT * FROM memory_saga_publications WHERE saga_key='neutral-preference'").get();
    assert.equal(require('../services/memoryReadPolicy').readableSaga(db, sagaPublication), false);
    db.prepare("UPDATE memories SET status='permanent' WHERE id=?").run(publication.memory_id);

    const factsInput = profileProjection.snapshot(db, entityId, 'facts');
    const statusInput = profileProjection.snapshot(db, entityId, 'status');
    const emptyJudgmentInput = profileProjection.snapshot(db, entityId, 'judgment');
    profileFields.publish(db, entityId, 'facts', { input_hash: factsInput.input_hash, expected_revision: 0,
        claim_ids: [claim.id], value: 'Prefers mint tea.' },
    { producer: 'structured_reviewer', modelRole: 'objective_reviewer' });
    profileFields.publish(db, entityId, 'status', { input_hash: statusInput.input_hash, expected_revision: 0,
        claim_ids: [], value: '' },
    { producer: 'structured_reviewer', modelRole: 'objective_reviewer' });
    assert.throws(() => profileFields.publish(db, entityId, 'judgment', {
        input_hash: emptyJudgmentInput.input_hash, expected_revision: 0, claim_ids: [claim.id], value: 'I cherish this.' },
    { producer: 'structured_reviewer', modelRole: 'objective_reviewer' }), /judgment_persona_writer_required/);
    assert.equal(db.prepare("SELECT COUNT(*) count FROM memory_profile_field_publications WHERE field='judgment'").get().count, 0);
    profileFields.publish(db, entityId, 'judgment', { input_hash: emptyJudgmentInput.input_hash,
        expected_revision: 0, claim_ids: [], value: '' }, { producer: 'judgment_gate', modelRole: 'evidence_gate' });
    assert.equal(db.prepare("SELECT judgment FROM entity_profiles WHERE id=?").get(entityId).judgment, null);
    assert.throws(() => profileFields.publish(db, entityId, 'judgment', { input_hash: emptyJudgmentInput.input_hash,
        expected_revision: 1, claim_ids: [claim.id], value: 'I remember this preference as a small, clear detail.' },
    { producer: 'persona_writer', modelRole: 'companion_persona', personaHash: 'b'.repeat(64) }),
    /profile_evidence_invalid|judgment_attitude_evidence_required/);

    const attitudeMessage = db.prepare(`INSERT INTO messages(chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,'ai',?,'2026-01-02 10:01:00',0,'text','sent','2026-01-02 10:01:00')`)
        .run('I find River\'s careful preferences endearing.');
    const attitudeMessageId = Number(attitudeMessage.lastInsertRowid);
    await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(attitudeMessageId), scribeResult.cursor,
        { extractEntries: async () => [{ body: 'The assistant finds River\'s careful preferences endearing.',
            subject: 'assistant', domain: 'companion_opinion', temporal_state: 'unknown',
            evidence: [{ message_id: attitudeMessageId, quote: 'preferences endearing' }] }] });
    const attitudeFragment = db.prepare("SELECT id FROM memory_fragments WHERE observation_state='quoted' ORDER BY id DESC LIMIT 1").get();
    const attitudeClaim = protocol.readClaim(db, require('../services/memoryFragmentEvidence').syntheticId(attitudeFragment.id));
    classification.commit(db, { claimId: attitudeClaim.id, expectedRevision: attitudeClaim.revision,
        inputHash: attitudeClaim.input_hash, outcome: 'linked', links: [{ entity_id: entityId, role: 'subject' }],
        topics: [], reviewer: 'test-reviewer' });
    nodeReview.commit(db, { claimId: attitudeClaim.id, entityId, role: 'subject', expectedRevision: attitudeClaim.revision,
        inputHash: attitudeClaim.input_hash, verdict: 'supported', quote: 'preferences endearing', reviewer: 'test-reviewer' });
    assert.equal(evidence.reconcile(db, attitudeClaim.id).state, 'grounded');
    const judgmentInput = profileProjection.snapshot(db, entityId, 'judgment');
    profileFields.publish(db, entityId, 'judgment', { input_hash: judgmentInput.input_hash,
        expected_revision: 1, claim_ids: [attitudeClaim.id], value: 'I find this careful preference endearing.' },
    { producer: 'persona_writer', modelRole: 'companion_persona', personaHash: 'b'.repeat(64) });
    const preserved = db.prepare('SELECT judgment FROM entity_profiles WHERE id=?').get(entityId).judgment;
    assert.throws(() => profileFields.publish(db, entityId, 'judgment', { input_hash: judgmentInput.input_hash,
        expected_revision: 2, claim_ids: [attitudeClaim.id], value: 'This invalid writer must not replace the old value.' },
    { producer: 'structured_reviewer', modelRole: 'objective_reviewer' }), /judgment_persona_writer_required/);
    assert.equal(db.prepare('SELECT judgment FROM entity_profiles WHERE id=?').get(entityId).judgment, preserved);
    assert.throws(() => codex.apply(db, { type: 'publish_profile_field', entityId, field: 'judgment',
        draft: { input_hash: judgmentInput.input_hash, expected_revision: 2, claim_ids: [attitudeClaim.id], value: 'I remember.' },
        producer: 'persona_writer', modelRole: 'companion_persona', personaHash: 'a'.repeat(64) }), /codex_judgment_forbidden/);

    assert.equal(search.refreshClaim(db, claim.id), true);
    assert.equal(search.refreshEpisode(db, publication.memory_id), true);
  assert.equal(search.refreshProfile(db, entityId), 2);
    const found = search.search(db, 'mint tea', 8);
    assert.ok(found.length >= 2);
    assert.ok(packet.build(found).units.length >= 2);

    const leased = protocol.leaseJobs(db, 'fragment_classification', { limit: 1, now: Date.now() });
    if (leased.length) {
        assert.throws(() => protocol.finishJob(db, { ...leased[0], lease_token: 'wrong' }, 'done'), /memory_job_lease_lost/);
    }
    assert.throws(() => classification.commit(db, { claimId: claim.id, expectedRevision: 99,
        inputHash: claim.input_hash, outcome: 'no_independent_node', reviewer: 'test-reviewer' }), /classification_cas_failed/);

    console.log(JSON.stringify({ ok: true, schema: 125, evidence_id: claim.id, entity_id: entityId,
        episode_id: publication.memory_id, search_results: found.length }));
}

main().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
