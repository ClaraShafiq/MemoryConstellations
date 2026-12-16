'use strict';

require('./test_env');

const assert = require('node:assert/strict');
const { initDatabase } = require('../database');

async function main() {
    const db = initDatabase();
    const protocol = require('../services/memoryProtocol');
    const fragments = require('../services/memoryFragmentEvidence');
    const scribe = require('../services/memoryScribe');
    const classification = require('../services/memoryClassification');
    const evidence = require('../services/memoryEvidenceResolution');
    const search = require('../services/memorySearchProjection');
    const discovery = require('../services/memoryConstellationDiscovery');
    const identity = require('../services/memoryConstellationIdentity');
    const codex = require('../services/memoryCodexExecutor');
    const { USER, AI } = require('../services/memoryConfig');

    db.prepare("INSERT INTO chats(id,name) VALUES(1,'Fictional Discovery Test')").run();

    async function addFragment(timestamp, body) {
        const result = db.prepare(`INSERT INTO messages(
            chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
            VALUES(1,'user',?,?,0,'text','sent',?)`).run(body, timestamp, timestamp);
        const messageId = Number(result.lastInsertRowid);
        const before = db.prepare('SELECT COALESCE(MAX(id),0) id FROM memory_fragments').get().id;
        await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(messageId), scribe.lastCursor(db), {
            extractEntries: async () => [{ body, memory_type: 'preference', subject: 'user',
                domain: 'user_statement', temporal_state: 'unknown', evidence: [{ message_id: messageId, quote: body }] }],
        });
        const fragment = db.prepare("SELECT id FROM memory_fragments WHERE id>? AND status='active' ORDER BY id DESC LIMIT 1")
            .get(before);
        const claim = protocol.readClaim(db, fragments.syntheticId(fragment.id));
        classification.commit(db, { claimId: claim.id, expectedRevision: claim.revision,
            inputHash: claim.input_hash, outcome: 'no_independent_node', links: [], topics: [],
            reviewer: 'fictional-fixture' });
        assert.equal(evidence.reconcile(db, claim.id).state, 'unassigned');
        assert.equal(search.refreshClaim(db, claim.id), true);
        return { claim: protocol.readClaim(db, claim.id), messageId };
    }

    const translated = await addFragment('2026-08-01 10:00:00',
        'River keeps returning to recordings by 艾琳·诺瓦.');
    const bridge = await addFragment('2026-08-02 10:00:00',
        'The fictional artist 艾琳·诺瓦 also performs as Eirene Nova.');
    const original = await addFragment('2026-08-03 10:00:00',
        'River follows new sessions by Eirene Nova.');
    const anchor = await addFragment('2026-08-04 10:00:00',
        'River again chose music by 艾琳·诺瓦.');

    const candidates = discovery.lexicalHintCandidates([
        { body: `${USER.name} and ${AI.name} placed the XR Deck beside 艾琳·诺瓦 records.`, sources: [] },
    ]);
    assert.ok(candidates.some(item => item.term === '艾琳·诺瓦'));
    assert.ok(candidates.some(item => item.term === 'XR Deck'));
    assert.equal(candidates.some(item => [USER.name, AI.name].includes(item.term)), false);

    const input = discovery.snapshot(db, anchor.claim.id);
    const relatedIds = new Set(input.related_evidence.map(item => item.id));
    assert.ok(relatedIds.has(translated.claim.id));
    assert.ok(relatedIds.has(bridge.claim.id));
    assert.ok(relatedIds.has(original.claim.id), '双语桥接应召回只含英文原名的碎片');
    const translatedHint = input.lexical_hints.find(item => item.hint === '艾琳·诺瓦');
    assert.ok(translatedHint);
    assert.ok(translatedHint.count >= 3);
    assert.ok(translatedHint.days >= 3);
    assert.match(input.contract.naming, /stable ontology noun/);
    assert.match(input.contract.multilingual, /translated and original-language names/);
    assert.match(input.contract.deduplication, /advisory semantic containment context/);

    const semanticEntity = db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Aurora Archive','hobby','active','[]','default')`).run();
    const inFlight = identity.createCandidate(db, { claimIds: [translated.claim.id],
        name: 'Starlight Catalogue', category: 'hobby' });
    const embedCalls = new Map();
    const embed = async text => {
        embedCalls.set(text, (embedCalls.get(text) || 0) + 1);
        if (text.includes('Starlight Catalogue')) return [0.99, 0.01];
        return [1, 0];
    };
    const enriched = await discovery.enrichSnapshot(db, input, {
        queryProfiles: async (_db, _text, _limit, queryOptions) => {
            assert.equal(queryOptions.targetType, 'profile');
            return [{ target_type: 'profile', target_id: Number(semanticEntity.lastInsertRowid),
                projection_key: `profile:${semanticEntity.lastInsertRowid}:facts`, vector_distance: 0.08 }];
        },
        embed,
    });
    assert.ok(enriched.existing_entities.some(item => item.name === 'Aurora Archive'
        && item.retrieval_channels.includes('semantic')));
    assert.ok(enriched.existing_candidates.some(item => item.id === inFlight.id));
    assert.equal(enriched.semantic_recall.status, 'available');
    assert.equal(enriched.allowed_evidence_ids.length, input.allowed_evidence_ids.length,
        '语义防重上下文不得扩张证据闭包');
    const packet = await codex.enrichedSnapshotForJob(db, {
        id: 77, stage: 'constellation_discovery', target_type: 'claim', target_id: anchor.claim.id,
        input_revision: input.revision, input_hash: input.evidence_fingerprint, priority: 100,
    }, { discoveryOptions: { queryProfiles: async () => [], embed } });
    assert.ok(packet.input.existing_candidates.some(item => item.id === inFlight.id));
    await discovery.enrichSnapshot(db, input, { queryProfiles: async () => [], embed });
    assert.ok([...embedCalls.values()].every(count => count === 1), '同一 embedding provider 应复用有界缓存');

    const degraded = await discovery.enrichSnapshot(db, input, {
        queryProfiles: async () => { throw new Error('fictional_vector_unavailable'); },
        embed: async () => { throw new Error('fictional_embedding_unavailable'); },
    });
    assert.equal(degraded.semantic_recall.status, 'unavailable');
    assert.deepEqual(degraded.allowed_evidence_ids, input.allowed_evidence_ids);
    assert.deepEqual(degraded.existing_entities, input.existing_entities);

    const claimIds = [anchor.claim.id, translated.claim.id, bridge.claim.id, original.claim.id];
    const baseDecision = { claimId: anchor.claim.id, expectedRevision: input.revision,
        inputHash: input.evidence_fingerprint, claimIds, name: '艾琳·诺瓦', category: 'person',
        basis: 'ongoing_theme', outcome: 'candidate', reviewer: 'fictional-fixture' };
    assert.throws(() => discovery.commit(db, baseDecision), /constellation_discovery_cluster_cas_failed/);
    assert.throws(() => discovery.commit(db, { ...baseDecision, clusterHash: input.cluster_hash,
        claimIds: [...claimIds, 987654321] }), /constellation_discovery_evidence_not_offered/);

    const discovered = discovery.commit(db, { ...baseDecision, clusterHash: input.cluster_hash });
    assert.deepEqual(discovered.evidence_ids, [...claimIds].sort((a, b) => a - b));
    const firstIdentity = identity.resolveIdentity(db, { candidateId: discovered.identity_candidate_id,
        outcome: 'identity', name: '艾琳·诺瓦', category: 'person', aliases: [{
            value: 'Eirene Nova', claim_id: bridge.claim.id, message_id: bridge.messageId,
        }], reviewer: 'fictional-fixture' });
    assert.deepEqual(firstIdentity.aliases_added, ['Eirene Nova']);

    const aliasCandidate = identity.createCandidate(db, { claimIds: [original.claim.id],
        name: 'Eirene Nova', category: 'person' });
    const secondIdentity = identity.resolveIdentity(db, { candidateId: aliasCandidate.id,
        outcome: 'identity', name: 'Eirene Nova', category: 'person', aliases: [],
        reviewer: 'fictional-fixture' });
    assert.equal(secondIdentity.entity_id, firstIdentity.entity_id,
        '已有实体的证据别名必须阻止双语名称重复建星座');
    assert.equal(db.prepare("SELECT COUNT(*) count FROM entity_profiles WHERE category='person'").get().count, 1);

    console.log('memory constellation discovery intuition: ok');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
