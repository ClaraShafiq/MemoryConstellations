'use strict';

require('./test_env');

const assert = require('node:assert/strict');
const { initDatabase } = require('../database');

async function main() {
    const db = initDatabase();
    const protocol = require('../services/memoryProtocol');
    const scribe = require('../services/memoryScribe');
    const classification = require('../services/memoryClassification');
    const nodeReview = require('../services/memoryNodeReview');
    const evidence = require('../services/memoryEvidenceResolution');
    const eventOrg = require('../services/memoryEventOrganization');
    const storyOrg = require('../services/memoryStoryOrganization');
    const constellation = require('../services/memoryConstellation');
    const discovery = require('../services/memoryConstellationDiscovery');
    const profileProj = require('../services/memoryProfileProjection');
    const profileFields = require('../services/memoryProfileFields');
    const statusSvc = require('../services/memoryConstellationStatus');
    const correction = require('../services/memoryCorrection');
    const possessions = require('../services/memoryPossessions');
    const continuity = require('../services/memoryContinuity');
    const search = require('../services/memorySearchProjection');
    const runner = require('../services/memoryMaintenanceRunner');
    const stateTool = require('../services/tools/manageUserState');
    const collectionTools = require('../services/tools/collectionTools');
    const { USER } = require('../services/memoryConfig');

    assert.equal(db.prepare('SELECT MAX(version) version FROM schema_version').get().version, 129);

    // 1. Default executor blank / pluggable
    assert.equal(runner.configuredBackend({}), null);
    const customBackend = { propose: async () => ({ outcome: 'noop' }) };
    assert.equal(runner.configuredBackend({ maintenanceBackend: customBackend }), customBackend);

    // 2. Protocol 5-attempt circuit breaker & lease renewal
    protocol.enqueueJob(db, {
        stage: 'node_review', targetType: 'claim', targetId: 9001,
        inputRevision: 1, inputHash: 'circuit-test', priority: 100,
    });
    for (let i = 1; i <= 5; i++) {
        db.prepare("UPDATE memory_jobs SET next_attempt_at=0 WHERE stage='node_review' AND target_id=9001").run();
        const leased = protocol.leaseJobs(db, 'node_review', { targetType: 'claim', targetId: 9001 });
        assert.equal(leased.length, 1);
        const renewed = protocol.renewJobLease(db, leased[0], { leaseMs: 60000 });
        assert.ok(renewed.lease_until > Date.now());
        const fin = protocol.finishJob(db, renewed, 'retry', 'transient_err');
        if (i < 5) assert.equal(fin.status, 'retry');
        else assert.equal(fin.status, 'needs_review');
    }

    // 3. Scribe quality guards & projections (both modern memoryScribe and legacy scribe)
    const legacyScribe = require('../services/scribe');
    assert.equal(typeof legacyScribe.checkAndRunScribe, 'function');
    assert.match(legacyScribe.SCRIBE_SYSTEM_PROMPT, /局部吐槽与单次评价边界[\s\S]*`reflection` 或 `event`/);
    assert.equal(scribe.truncatedContentReason('River 去了陶瓷工坊，而且'), 'scribe_truncated_tail');
    assert.equal(scribe.truncatedContentReason('River read 《Unclosed'), 'scribe_unclosed_delimiter');
    assert.equal(scribe.stripFabricatedTitles('River liked 《Ghost Book》.', 'River liked tea.').brokenSyntax, false);
    assert.equal(scribe.stripFabricatedTitles('River 看了《Ghost Book》。', 'River drank tea.').brokenSyntax, true);

    db.prepare("INSERT OR IGNORE INTO chats(id,name) VALUES(1,'Sync Verification Chat')").run();
    const addMsg = (sender, content, ts) => Number(db.prepare(`INSERT INTO messages(
        chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,?,?,?,0,'text','sent',?)`).run(sender, content, ts, ts).lastInsertRowid);

    const recentTs = daysAgo => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 19).replace('T', ' ');
    const m1 = addMsg('user', 'River bought ceramic mug No.3 for the shelf.', recentTs(5));
    const m2 = addMsg('user', 'River finished the kiln glazing workshop.', recentTs(4));
    const m3 = addMsg('user', 'River sketched another teacup pattern today.', recentTs(3));
    const m4 = addMsg('assistant', 'I admire how steady River stays in the studio.', recentTs(2));
    const m5 = addMsg('user', 'River prefers matte stoneware glazes at Pottery Studio.', recentTs(1));

    const batchRes = await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id IN (?,?,?,?,?) ORDER BY id').all(m1, m2, m3, m4, m5),
        { at: '2020-01-01 00:00:00', id: 0 }, {
            extractEntries: async () => ({
                entries: [
                    { body: 'River bought ceramic mug No.3.', memory_type: 'event', subject: 'user',
                        domain: 'user_statement', temporal_state: 'completed',
                        evidence: [{ message_id: m1, quote: 'bought ceramic mug No.3' }] },
                    { body: 'River finished the kiln glazing workshop.', memory_type: 'event', subject: 'user',
                        domain: 'user_statement', temporal_state: 'completed',
                        evidence: [{ message_id: m2, quote: 'finished the kiln glazing workshop' }] },
                    { body: 'River sketched another teacup pattern.', memory_type: 'event', subject: 'user',
                        domain: 'user_statement', temporal_state: 'completed',
                        evidence: [{ message_id: m3, quote: 'sketched another teacup pattern' }] },
                    { body: 'The assistant admires River’s steadiness in the studio.', memory_type: 'reflection', subject: 'assistant',
                        domain: 'companion_opinion', temporal_state: 'unknown',
                        evidence: [{ message_id: m4, quote: 'how steady River stays in the studio' }] },
                    { body: 'River prefers matte stoneware glazes at Pottery Studio.', memory_type: 'fact', subject: 'user',
                        domain: 'user_statement', temporal_state: 'unknown',
                        evidence: [{ message_id: m5, quote: 'prefers matte stoneware glazes' }] },
                ],
                projections: [
                    { kind: 'collection_profile', name: 'Studio Ceramics', collection_kind: 'physical_item',
                        coverage_state: 'partial', reported_scale: 'dozens of pieces' },
                    { kind: 'collection_membership', collection_name: 'Studio Ceramics',
                        work_title: 'Ceramic Mug No.3', creator: 'Local Kiln', state: 'ordered' },
                    { kind: 'collection_membership', collection_name: 'Studio Ceramics',
                        work_title: 'Ceramic Mug No.3', state: 'owned', notes: 'Placed on top shelf' },
                    { kind: 'working_item', owner: 'shared', item_kind: 'plan',
                        summary: 'Document next firing batch photos', status: 'open', due_at: '2026-09-01' },
                ],
            }),
        });
    assert.equal(batchRes.observations_written, 5);
    assert.equal(batchRes.projections_applied, 4);

    // 4. Collection Vault, State Events, Tools & Recall Context
    const cols = continuity.listCollectionsForApi(db);
    assert.equal(cols.length, 1);
    const colDetail = continuity.getCollectionDetail(db, cols[0].id);
    assert.equal(colDetail.members.length, 1);
    assert.equal(colDetail.members[0].state, 'owned');
    assert.equal(colDetail.members[0].events.length, 2); // ordered -> owned
    const recall = continuity.recallContext(db, 'Studio Ceramics', { tokenBudget: 520 });
    assert.match(recall.text, /Studio Ceramics/);
    assert.match(recall.text, /Document next firing batch photos/);
    const browseRes = await collectionTools[1].handler({ collection_id: cols[0].id });
    assert.equal(browseRes.success, true);
    assert.equal(browseRes.collection.name, 'Studio Ceramics');

    // 5. Constellation Seed Graduation & Discovery Stem
    const seedId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Pottery Studio','place','seed','[]','default')`).run().lastInsertRowid);
    db.prepare('UPDATE memory_collections SET entity_id=? WHERE id=?').run(seedId, cols[0].id);

    const claims = db.prepare('SELECT id FROM memory_fragments ORDER BY id').all()
        .map(r => protocol.readClaim(db, require('../services/memoryFragmentEvidence').syntheticId(r.id)));
    for (const c of claims) {
        classification.commit(db, { claimId: c.id, expectedRevision: c.revision, inputHash: c.input_hash,
            outcome: 'linked', links: [{ entity_id: seedId, role: 'subject' }], topics: ['ceramics'], reviewer: 'test' });
        nodeReview.commit(db, { claimId: c.id, entityId: seedId, role: 'subject', expectedRevision: c.revision,
            inputHash: c.input_hash, verdict: 'supported', quote: c.sources[0].quote, reviewer: 'test' });
        assert.equal(evidence.reconcile(db, c.id).state, 'grounded');
    }
    const graduating = constellation.collectGraduatingSeedIds(db);
    assert.ok(graduating.includes(seedId));
    const graduated = constellation.graduateSeeds(db);
    assert.ok(graduated.includes(seedId));
    assert.equal(db.prepare('SELECT status FROM entity_profiles WHERE id=?').get(seedId).status, 'active');
    assert.equal(discovery.coreStemName('《Studio Ceramics》系列'), 'studioceramics');

    // 6. Episode Event Organization (temporal check, 1-hop expand, canonical append_to & merge)
    assert.equal(eventOrg.temporalCompatible(['in_progress', 'completed']), true);
    assert.equal(eventOrg.temporalCompatible(['historical', 'in_progress']), false);
    assert.equal(eventOrg.temporalCompatible(['completed', 'cancelled']), false);

    const cand1 = require('../services/memoryEpisodeCandidates').create(db, [claims[0].id, claims[1].id]);
    const snap1 = require('../services/memoryEpisodeProjection').snapshot(db, cand1.id);
    const ep1 = eventOrg.appendOrMerge(db, cand1.id, {
        input_hash: snap1.input_hash,
        title: 'Studio mug and glazing',
        content: 'River acquired mug No.3 and finished the glazing workshop.',
        claim_ids: [claims[0].id, claims[1].id],
        tags: ['ceramics'],
    }, { producer: 'structured_reviewer', reviewer: 'test' });

    const cand2 = require('../services/memoryEpisodeCandidates').create(db, [claims[2].id]);
    const snap2 = require('../services/memoryEpisodeProjection').snapshot(db, cand2.id);
    const ep2 = eventOrg.appendOrMerge(db, cand2.id, {
        input_hash: snap2.input_hash,
        title: 'Studio ceramic week',
        content: 'River added mug No.3, finished glazing, and sketched teacup patterns.',
        claim_ids: [claims[2].id],
        tags: ['ceramics'],
        append_to: ep1.memory_id,
    }, { producer: 'structured_reviewer', reviewer: 'test' });
    assert.equal(ep2.memory_id, ep1.memory_id);
    assert.equal(ep2.appended, true);

    // 7. Story Organization excluding Core Identities
    const coreId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES(?,'person','active','[]','default')`).run(USER.name).lastInsertRowid);
    assert.equal(storyOrg.isCoreIdentityEntity({ name: USER.name }), true);
    assert.equal(storyOrg.isCoreIdentityEntity({ name: 'Pottery Studio' }), false);

    // 8. Deterministic Status Recompute & Facts Merge + Judgment Queuing
    const stRes = statusSvc.recompute(db, seedId);
    assert.equal(stRes.outcome, 'published');
    assert.ok(stRes.lines >= 1 && stRes.lines <= 3);

    const pSnap = profileProj.snapshot(db, seedId, 'facts');
    const longBaseline = 'Durable studio note. '.repeat(45); // >= 800 chars
    profileFields.publish(db, seedId, 'facts', {
        input_hash: pSnap.input_hash, expected_revision: 0,
        claim_ids: [claims[4].id], value: longBaseline,
    }, { producer: 'structured_reviewer', modelRole: 'objective_reviewer' });
    const baseline = profileProj.extractCurrentFactsBaseline(db, pSnap);
    assert.throws(() => profileProj.validateMergedFacts(
        { value: 'Too short.', claim_ids: [claims[4].id] },
        { input: pSnap, baseline },
    ), /facts_merge_excessive_shrink/);
    const gate = profileProj.shouldRunFactsMerge(pSnap, {
        baseline,
        deltaFragments: [{ claim_id: claims[4].id }],
        forceRefine: true,
    });
    assert.equal(gate.action, 'run');
    const jq = profileFields.maybeQueueJudgmentForEntity(db, seedId, { newFragmentIds: [claims[3].fragment_id] });
    assert.equal(jq.outcome, 'queued');

    // 9. State Tool in modern mode (set w/ 48h fallback + match_text update/delete + queued overview)
    const s1 = await stateTool.handler({ action: 'set', content: 'Testing ceramics kiln schedule' });
    assert.equal(s1.success, true);
    const s2 = await stateTool.handler({ action: 'update', match_text: 'ceramics kiln', content: 'Kiln cooled down safely', schedule: 'daily' });
    assert.equal(s2.success, true);
    const s3 = await stateTool.handler({ action: 'update_overview', entity: 'Pottery Studio', overview: 'Visited this week' });
    assert.equal(s3.success, true);
    assert.equal(s3.queued, true);
    const s4 = await stateTool.handler({ action: 'delete', match_text: 'Kiln cooled' });
    assert.equal(s4.success, true);

    // 10. Fragment-first Correction & Possessions UI list & Search SQL kinds pushdown
    const wRes = correction.withdrawFragment(db, claims[2].fragment_id, { reason: 'superseded_by_test' });
    assert.equal(wRes.withdrawn, true);
    assert.equal(db.prepare('SELECT status FROM memory_fragments WHERE id=?').get(claims[2].fragment_id).status, 'superseded');
    assert.equal(possessions.listForUi(db).active.length, 0);
    search.refreshCollection(db, cols[0].id);
    const colHits = search.search(db, 'Studio Ceramics', 5, { kinds: ['collection'] });
    assert.equal(colHits.length, 1);
    assert.equal(colHits[0].target_type, 'collection');

    // 11. Sanctuary 593c2ce7 Sync: Saga Isolation in Status, FactsMerge & Admission Eligibility
    // 11a. stripSourceVoice preserves "认为" while stripping quote attribution wrappers
    assert.equal(profileProj.stripSourceVoice(`${USER.name}认为这段设计很好`, USER.name), `${USER.name}认为这段设计很好`);
    assert.equal(profileProj.stripSourceVoice(`${USER.name}说她很喜欢这件器皿`, USER.name), `${USER.name}很喜欢这件器皿`);
    assert.equal(profileProj.stripSourceVoice(`${USER.name}说：很喜欢这件器皿`, USER.name), '很喜欢这件器皿');
    assert.equal(profileProj.stripSourceVoice(`据${USER.name}转述，课程改期到周五`, USER.name), '课程改期到周五');

    // 11b. factsMergePrompt injects today; validateMergedFacts handles empty no_change & distillExisting shrink floor
    const fixedNow = Date.parse('2026-12-15T04:00:00Z');
    const mergePrompt = profileProj.factsMergePrompt([{ entity_id: seedId, delta_fragments: [] }], fixedNow);
    assert.match(mergePrompt, /"today":"2026-12-15"/);
    assert.match(mergePrompt, /never fabricate hollow Facts/);
    const emptyNoChange = profileProj.validateMergedFacts(
        { action: 'no_change', value: '' },
        { baseline: { text: '' }, input: { anchors: [], claims: [] } },
    );
    assert.equal(emptyNoChange.action, 'no_change');
    assert.throws(() => profileProj.validateMergedFacts(
        { action: 'no_change', value: '' },
        { baseline: { text: '' }, input: { anchors: ['anchored'] }, claims: [] },
    ), /facts_merge_update_required/);

    const shortBaseline = 'River attends weekly ceramic classes at Pottery Studio and keeps notes about matte stone glazes.';
    assert.throws(() => profileProj.validateMergedFacts(
        { action: 'update', value: 'River attends ceramic classes at Pottery Studio.', claim_ids: [claims[4].id] },
        { input: pSnap, baseline: { text: shortBaseline } },
    ), /facts_merge_excessive_shrink/);
    const refinedShort = profileProj.validateMergedFacts(
        { action: 'update', value: 'River attends weekly ceramic classes at Pottery Studio.', claim_ids: [claims[4].id] },
        { input: pSnap, baseline: { text: shortBaseline }, distillExisting: true },
    );
    assert.equal(refinedShort.action, 'update');

    // 11c. Target eligibility blocks reviewed non-admitted entities while keeping unreviewed legacy active/dormant entities
    const unreviewedDormantId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Legacy Workshop','place','dormant','[]','default')`).run().lastInsertRowid);
    assert.equal(profileProj.targetEligible(db, unreviewedDormantId), true);
    assert.equal(constellation.visible(db, unreviewedDormantId), true);

    const rejectedEntityId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Transient Remark','topic','active','[]','default')`).run().lastInsertRowid);
    const rejCandId = Number(db.prepare(`INSERT INTO memory_constellation_candidates(
        input_hash,claim_ids_json,proposed_name,proposed_category,status,entity_id,created_at,updated_at)
        VALUES('h1','[]','Transient Remark','topic','identity_resolved',?,1,1)`)
        .run(rejectedEntityId).lastInsertRowid);
    db.prepare(`INSERT INTO memory_constellation_admissions(
        entity_id,candidate_id,input_hash,outcome,basis,parent_entity_id,reviewer,revision,updated_at)
        VALUES(?,?,'h1','rejected','ordinary_detail',NULL,'test',1,1)`).run(rejectedEntityId, rejCandId);
    assert.equal(profileProj.targetEligible(db, rejectedEntityId), false);
    assert.equal(constellation.visible(db, rejectedEntityId), false);
    assert.equal(statusSvc.recompute(db, rejectedEntityId).reason, 'profile_constellation_not_admitted');

    // 11d. Status cross-entity Saga paragraph isolation & member-scoped activity/material_at
    const aliceId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Alice','person','active','[]','default')`).run().lastInsertRowid);
    const bobId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Bob','person','active','[]','default')`).run().lastInsertRowid);
    const carterId = Number(db.prepare(`INSERT INTO entity_profiles(name,category,status,aliases,memory_scope)
        VALUES('Carter','person','active','[]','default')`).run().lastInsertRowid);

    const addEntityEp = async (eid, entName, text, dayTs, temporal = 'completed') => {
        const msgId = addMsg('user', text, dayTs);
        await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(msgId),
            scribe.lastCursor(db), { extractEntries: async () => [{
                body: text, memory_type: 'event', subject: 'user',
                domain: 'user_statement', temporal_state: temporal,
                evidence: [{ message_id: msgId, quote: text }],
            }] });
        const fid = db.prepare('SELECT MAX(id) id FROM memory_fragments').get().id;
        const c = protocol.readClaim(db, require('../services/memoryFragmentEvidence').syntheticId(fid));
        classification.commit(db, { claimId: c.id, expectedRevision: c.revision, inputHash: c.input_hash,
            outcome: 'linked', links: [{ entity_id: eid, role: 'subject' }], topics: ['iso'], reviewer: 'test' });
        nodeReview.commit(db, { claimId: c.id, entityId: eid, role: 'subject', expectedRevision: c.revision,
            inputHash: c.input_hash, verdict: 'supported', quote: text, reviewer: 'test' });
        evidence.reconcile(db, c.id);
        const cand = require('../services/memoryEpisodeCandidates').create(db, [c.id]);
        const snap = require('../services/memoryEpisodeProjection').snapshot(db, cand.id);
        const ep = eventOrg.appendOrMerge(db, cand.id, {
            input_hash: snap.input_hash, title: `${entName} milestone`, content: text, claim_ids: [c.id], tags: ['iso'],
        }, { producer: 'structured_reviewer', reviewer: 'test' });
        db.prepare('UPDATE memories SET valid_from=? WHERE id=?').run(dayTs, ep.memory_id);
        return { claim: c, memoryId: ep.memory_id };
    };

    const epAlice = await addEntityEp(aliceId, 'Alice', 'Alice scheduled the studio exhibition for December.', '2026-12-09 10:00:00', 'planned');
    const epBob = await addEntityEp(bobId, 'Bob', 'Bob hosted an evening tea tasting session.', '2026-12-13 18:00:00', 'completed');
    const epCarter = await addEntityEp(carterId, 'Carter', 'Carter dropped off framing samples in October.', '2026-10-01 09:00:00', 'completed');

    const sagaMod = require('../services/memorySagaProjection');
    const mixIds = [epAlice.memoryId, epBob.memoryId];
    sagaMod.publish(db, {
        sagaKey: 'shared-mix-1',
        episodeIds: mixIds,
        inputHash: sagaMod.inputHash(db, mixIds),
        title: 'Shared Exhibition Arc',
        description: 'Combined summary fallback',
        paragraphs: [
            { text: 'Dec 9: Alice prepared exhibition details.', episode_ids: [epAlice.memoryId], claim_ids: [epAlice.claim.id] },
            { text: 'Dec 13: Bob hosted tea tasting night.', episode_ids: [epBob.memoryId], claim_ids: [epBob.claim.id] },
        ],
        producer: 'structured_story_org',
    });

    assert.equal(statusSvc.sagaParagraph({
        paragraphs: [
            { text: 'Alice para', episode_ids: [epAlice.memoryId], claim_ids: [epAlice.claim.id] },
            { text: 'Bob para', episode_ids: [epBob.memoryId], claim_ids: [epBob.claim.id] },
        ],
    }, [epAlice.claim], new Set([epAlice.memoryId])), 'Alice para');
    assert.equal(statusSvc.sagaParagraph({
        paragraphs: [{ text: 'Bob para', episode_ids: [epBob.memoryId], claim_ids: [epBob.claim.id] }],
    }, [epAlice.claim], new Set([epAlice.memoryId])), '');

    const evalNow = Date.parse('2026-12-14T12:00:00Z');
    const aliceDerived = statusSvc.derive(db, profileProj.snapshot(db, aliceId, 'status'), { now: evalNow });
    assert.equal(aliceDerived.lines.length, 1);
    assert.equal(aliceDerived.lines[0].text, 'Dec 9: Alice prepared exhibition details.');
    assert.equal(aliceDerived.lines[0].material_at, '2026-12-09 10:00:00');
    assert.doesNotMatch(aliceDerived.lines[0].text, /Bob|tea tasting/);

    const mixedAgeIds = [epCarter.memoryId, epBob.memoryId];
    sagaMod.publish(db, {
        sagaKey: 'shared-mix-age',
        episodeIds: mixedAgeIds,
        inputHash: sagaMod.inputHash(db, mixedAgeIds),
        title: 'Mixed Age Arc',
        description: 'Combined mixed age fallback',
        paragraphs: [
            { text: 'Oct 1: Carter delivered framing samples.', episode_ids: [epCarter.memoryId], claim_ids: [epCarter.claim.id] },
            { text: 'Dec 13: Bob hosted tea tasting night.', episode_ids: [epBob.memoryId], claim_ids: [epBob.claim.id] },
        ],
        producer: 'structured_story_org',
    });
    const carterDerived = statusSvc.derive(db, profileProj.snapshot(db, carterId, 'status'), { now: evalNow });
    assert.equal(carterDerived.lines.length, 1);
    assert.equal(carterDerived.lines[0].text, 'Oct 1: Carter delivered framing samples.');
    assert.equal(carterDerived.lines[0].active, false);
    assert.equal(carterDerived.lines[0].material_at, '2026-10-01 09:00:00');
    assert.doesNotMatch(carterDerived.lines[0].text, /Bob|tea tasting/);

    // Issue #29 regressions:
    // a) defaultLlmBackend possession_sync + runSyncBatch read input.source / input.contract (not input.evidence)
    const defaultLlm = require('../services/memoryDefaultLlmBackend');
    const codex = require('../services/memoryCodexExecutor');
    const fragEvidence = require('../services/memoryFragmentEvidence');
    const msgPosId = Number(db.prepare(`INSERT INTO messages(chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,'user','River bought a new brass pen.','2026-12-15 10:00:00',0,'text','sent','2026-12-15 10:00:00')`).run().lastInsertRowid);
    await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(msgPosId), scribe.lastCursor(db), {
        extractEntries: async () => [{
            body: 'River uses a new brass pen.', memory_type: 'fact', subject: 'user',
            domain: 'user_statement', temporal_state: 'unknown',
            evidence: [{ message_id: msgPosId, quote: 'bought a new brass pen' }],
        }],
    });
    const posFid = db.prepare('SELECT MAX(id) id FROM memory_fragments').get().id;
    const posEv = fragEvidence.direct(db, posFid);
    const posJob = db.prepare("SELECT * FROM memory_jobs WHERE stage='possession_sync' AND target_id=?").get(posEv.id);
    assert.ok(posJob);
    const posSnap = codex.snapshotForJob(db, posJob);
    assert.ok(posSnap.input.source && !posSnap.input.evidence);
    const promptObj = defaultLlm.buildStagePrompt({ job: posJob, input: posSnap.input });
    const parsedPrompt = JSON.parse(promptObj.user);
    assert.equal(parsedPrompt.evidence.id, posEv.id);
    assert.ok(parsedPrompt.rules);
    const normAction = defaultLlm.normalizeActionForStage({ job: posJob, input: posSnap.input }, {
        outcome: 'create', targetId: 0, slotKey: 'stationery:daily_pen',
        label: 'Brass pen', summary: 'River uses a brass pen.',
    });
    assert.equal(normAction.evidenceId, posEv.id);
    assert.equal(normAction.expectedRevision, posEv.revision);
    const syncRes = await possessions.runSyncBatch(db, { propose: async () => normAction }, { limit: 5 });
    assert.equal(syncRes.synced, 1);

    // b) third_party fragment should not enqueue possession_sync
    const msgThirdId = Number(db.prepare(`INSERT INTO messages(chat_id,sender,content,timestamp,is_encrypted,message_type,status,picked_up_at)
        VALUES(1,'user','Bob uses a silver watch.','2026-12-15 10:05:00',0,'text','sent','2026-12-15 10:05:00')`).run().lastInsertRowid);
    await scribe.runBatch(db.prepare('SELECT * FROM messages WHERE id=?').all(msgThirdId), scribe.lastCursor(db), {
        extractEntries: async () => [{
            body: 'Bob uses a silver watch.', memory_type: 'fact', subject: 'third_party',
            domain: 'third_party', temporal_state: 'unknown',
            evidence: [{ message_id: msgThirdId, quote: 'Bob uses a silver watch' }],
        }],
    });
    const thirdFid = db.prepare('SELECT MAX(id) id FROM memory_fragments').get().id;
    const thirdEv = fragEvidence.direct(db, thirdFid);
    assert.equal(db.prepare("SELECT 1 FROM memory_jobs WHERE stage='possession_sync' AND target_id=?").get(thirdEv.id), undefined);

    // c) memoryPipeline.tick profile_projection calls profileProjection.targetEligible without TypeError
    const pipeline = require('../services/memoryPipeline');
    db.prepare("INSERT OR REPLACE INTO user_settings(setting_key,setting_value) VALUES('memory_semantic_maintenance_mode','running')").run();
    protocol.enqueueJob(db, { stage: 'profile_projection', targetType: 'entity', targetId: aliceId,
        inputRevision: 1, inputHash: 'proj-alice', priority: protocol.LIVE_JOB_PRIORITY });
    await pipeline.tick(db, { targetType: 'entity', targetId: aliceId });
    const projJob = db.prepare("SELECT status, error_code FROM memory_jobs WHERE stage='profile_projection' AND target_id=?").get(aliceId);
    assert.equal(projJob.status, 'done');
    assert.equal(projJob.error_code, null);

    console.log(JSON.stringify({ ok: true, schema: 128, v128_sync_verified: true }));
}

main().catch(err => {
    console.error(err.stack || err);
    process.exitCode = 1;
});
