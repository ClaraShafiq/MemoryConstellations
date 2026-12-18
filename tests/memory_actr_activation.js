'use strict';

require('./test_env');

const assert = require('node:assert/strict');
const { initDatabase } = require('../database');
const actr = require('../services/memoryActivation');
const verifiedSearch = require('../services/memorySearchProjection');
const packet = require('../services/memoryChatPacket');
const librarian = require('../services/librarian');
const memoryTools = require('../services/tools/memoryTools');
const recallRouter = require('../routes/recall');
const ingestRouter = require('../routes/ingest');

function findTool(name) {
    const tool = memoryTools.find(t => t && t.name === name);
    assert.ok(tool, `Expected tool ${name} to exist`);
    return tool;
}

function getRouteHandler(router, method, routePath) {
    const targetMethod = String(method).toLowerCase();
    for (const layer of router.stack) {
        if (!layer.route) continue;
        if (layer.route.path === routePath && layer.route.methods[targetMethod]) {
            const stack = layer.route.stack;
            return stack[stack.length - 1].handle;
        }
    }
    throw new Error(`Route not found: ${method} ${routePath}`);
}

async function invokeRoute(router, method, routePath, { body = {}, query = {}, headers = {} } = {}) {
    const handler = getRouteHandler(router, method, routePath);
    return await new Promise((resolve, reject) => {
        let statusCode = 200;
        const req = { method: method.toUpperCase(), path: routePath, body, query, headers };
        const res = {
            status(code) { statusCode = code; return this; },
            json(payload) { resolve({ statusCode, body: payload }); return this; },
            send(payload) { resolve({ statusCode, body: payload }); return this; },
        };
        Promise.resolve(handler(req, res, err => {
            if (err) reject(err);
            else resolve({ statusCode, body: null });
        })).catch(reject);
    });
}

async function main() {
    const db = initDatabase();
    const DAY_MS = 86400000;
    const baseNow = Date.UTC(2026, 6, 15, 12, 0, 0);

    // 1. Schema v129 + rollback toggle defaults
    assert.equal(db.prepare('SELECT MAX(version) version FROM schema_version').get().version, 129);
    const hasStatsTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_activation_stats'").get();
    assert.ok(hasStatsTable, 'memory_activation_stats table should exist at v129');
    assert.equal(actr.mode(db), 'on');
    assert.equal(actr.rankingEnabled(db), true);
    assert.equal(actr.accountingEnabled(db), true);

    assert.equal(actr.rankingEnabled(db, 'shadow'), false);
    assert.equal(actr.accountingEnabled(db, 'shadow'), true);
    assert.equal(actr.rankingEnabled(db, 'off'), false);
    assert.equal(actr.accountingEnabled(db, 'off'), false);

    // 2. Fan Effect on terms & entities
    const rareWeight = actr.termFanWeight(1, 500);
    const commonWeight = actr.termFanWeight(250, 500);
    assert.ok(rareWeight > commonWeight * 2, `Rare term weight (${rareWeight}) should strongly exceed generic term (${commonWeight})`);
    assert.ok(actr.entityFanWeight(2) > actr.entityFanWeight(300), 'Low-fan entity must carry higher associative fan weight than hub entity');

    // 3. Base-level power-law spacing decay + Petrov tail + bounded new-item modulation
    const recentTimestamps = Array.from({ length: 10 }, (_, idx) => baseNow - (idx + 1) * 2 * DAY_MS);
    const baseCount10 = actr.computeBaseLevelActivation({
        accessCount: 10,
        timestamps: recentTimestamps,
        createdAt: baseNow - 180 * DAY_MS,
        nowMs: baseNow,
    });
    const baseCount25 = actr.computeBaseLevelActivation({
        accessCount: 25,
        timestamps: recentTimestamps,
        createdAt: baseNow - 180 * DAY_MS,
        nowMs: baseNow,
    });
    assert.ok(baseCount25 > baseCount10, 'Petrov tail approximation must increase activation for higher historical accessCount');

    const freshWeakScore = actr.scoreActivationForItem(null, baseNow - 60 * 60 * 1000, { nowMs: baseNow });
    const oldRelevantScore = actr.scoreActivationForItem(null, baseNow - 365 * DAY_MS, { nowMs: baseNow });
    assert.ok(freshWeakScore.multiplier <= 1 + actr.ACTR_GAMMA + 1e-9);
    // Low-relevance newborn trivia (r=0.20) must not beat high-relevance older memory (r=0.95)
    assert.ok(0.95 * oldRelevantScore.multiplier > 0.20 * freshWeakScore.multiplier,
        'Bounded multiplicative modulation must prevent fresh trivia from eclipsing older high-relevance memories');

    // 4. Dual-track fuse() ranking + Island Blind Box + explicit date bypass + 'off' rollback
    const oldCreatedIso = new Date(baseNow - 240 * DAY_MS).toISOString();
    const hotActivationRows = [
        [201, 9, [baseNow - DAY_MS, baseNow - 3 * DAY_MS, baseNow - 10 * DAY_MS]],
        [202, 8, [baseNow - 2 * DAY_MS, baseNow - 6 * DAY_MS]],
        [203, 7, [baseNow - 2 * DAY_MS, baseNow - 14 * DAY_MS]],
        [204, 6, [baseNow - 3 * DAY_MS, baseNow - 20 * DAY_MS]],
        [205, 0, []],
    ];
    for (const [id, count, tsList] of hotActivationRows) {
        db.prepare(`
            INSERT OR REPLACE INTO memory_activation_stats
                (kind, object_id, access_count, recent_timestamps_json, last_activated_at, last_activation_source, updated_at)
            VALUES ('fragment', ?, ?, ?, ?, 'test_seed', ?)
        `).run(id, count, JSON.stringify(tsList), tsList[0] || null, baseNow);
    }

    const lexCandidates = [
        { projection_key: 'fragment:201', target_type: 'fragment', target_id: 201, kind: 'fragment', id: 201, text: 'River likes amber roasted oolong tea in cedar cups.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, importance: 0.5, score: 4.5, revision: 1, input_hash: 'h201' },
        { projection_key: 'fragment:202', target_type: 'fragment', target_id: 202, kind: 'fragment', id: 202, text: 'Aurora plays jazz piano every rainy Thursday.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, importance: 0.5, score: 4.2, revision: 1, input_hash: 'h202' },
        { projection_key: 'fragment:203', target_type: 'fragment', target_id: 203, kind: 'fragment', id: 203, text: 'River keeps fountain pens inside a walnut tray.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, importance: 0.5, score: 4.0, revision: 1, input_hash: 'h203' },
        { projection_key: 'fragment:204', target_type: 'fragment', target_id: 204, kind: 'fragment', id: 204, text: 'Aurora collects vintage compasses from harbor towns.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, importance: 0.5, score: 3.8, revision: 1, input_hash: 'h204' },
        { projection_key: 'fragment:205', target_type: 'fragment', target_id: 205, kind: 'fragment', id: 205, text: 'River once sketched a rare kingfisher near the stone bridge.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, importance: 0.5, score: 2.1, revision: 1, input_hash: 'h205' },
    ];
    const semCandidates = lexCandidates.map((item, idx) => ({ ...item, similarity: 0.85 - idx * 0.05 }));

    const dualFused = verifiedSearch.fuse(lexCandidates, semCandidates, 4, {
        query: 'studio habits and tea',
        db,
        now: baseNow,
        blindBox: true,
    });
    assert.equal(dualFused.length, 4);
    assert.equal(dualFused.filter(x => x._isBlindBox).length, 1, 'Conventional query should reserve exactly 1 blind-box slot');
    const islandHit = dualFused.find(x => x._isBlindBox);
    assert.equal(islandHit.target_id, 205, 'Cold island memory (#205, access_count=0) should fill the blind-box slot');

    const builtPacket = packet.build(dualFused, { maxChars: 1200 });
    assert.ok(builtPacket.units.some(u => u.blind_box === true && u.id === 205), 'memoryChatPacket.build must preserve blind_box flag');

    const dateFused = verifiedSearch.fuse(lexCandidates, semCandidates, 4, {
        query: '2025年4月12日发生了什么',
        db,
        now: baseNow,
        blindBox: true,
    });
    assert.equal(dateFused.filter(x => x._isBlindBox).length, 0, 'Explicit date query must suppress blind-box slot');
    assert.ok(!dateFused.some(x => x.target_id === 205), 'Explicit date query must yield blind-box slot to top relevance items');

    db.prepare("INSERT OR REPLACE INTO user_settings(setting_key, setting_value) VALUES('memory_actr_mode', 'off')").run();
    const offFused = verifiedSearch.fuse(lexCandidates, semCandidates, 4, {
        query: 'studio habits and tea',
        db,
        now: baseNow,
        blindBox: true,
    });
    assert.equal(offFused.filter(x => x._isBlindBox).length, 0, 'mode=off rollback must disable blind-box and ACT-R modulation');
    db.prepare("INSERT OR REPLACE INTO user_settings(setting_key, setting_value) VALUES('memory_actr_mode', 'on')").run();

    // 5. Passive recall zero-accounting + Point A (recall_memory / browse_memories + 30m cooldown)
    const entRes = db.prepare(`
        INSERT INTO entity_profiles(name, category, facts, fragment_count, status, first_mentioned_date, last_mentioned_date)
        VALUES('Cedar Workshop', 'place', 'A quiet studio with rare ceramic glaze samples.', 2, 'active', '2026-01-01', '2026-07-01')
    `).run();
    const entityId = Number(entRes.lastInsertRowid);
    const frag1Res = db.prepare(`
        INSERT INTO memory_fragments(content, type, entity, source_date, emotional_weight, priority, read_count, status)
        VALUES('River mixed celadon ash glaze for the kiln firing in Kyoto.', 'fact', 'Cedar Workshop', '2026-05-01', 0.4, 'normal', 0, 'active')
    `).run();
    const frag1Id = Number(frag1Res.lastInsertRowid);
    const frag2Res = db.prepare(`
        INSERT INTO memory_fragments(content, type, entity, source_date, emotional_weight, priority, read_count, status)
        VALUES('Aurora discovered an acoustic barometer inside the attic trunk.', 'fact', 'Cedar Workshop', '2026-04-01', 0.3, 'normal', 0, 'active')
    `).run();
    const frag2Id = Number(frag2Res.lastInsertRowid);
    db.prepare('INSERT INTO fragment_entities(fragment_id, entity_id, confidence) VALUES (?, ?, 1.0)').run(frag1Id, entityId);
    db.prepare('INSERT INTO fragment_entities(fragment_id, entity_id, confidence) VALUES (?, ?, 1.0)').run(frag2Id, entityId);

    // Confirm passive formatters & POST /api/recall DO NOT increment read_count or memory_activation_stats
    librarian.formatForContext([{
        id: frag1Id,
        type: 'fact',
        source_date: '2026-05-01',
        content: 'River mixed celadon ash glaze for the kiln firing in Kyoto.',
    }]);
    librarian.formatHybridContext([{
        id: frag1Id,
        source_table: 'fragment',
        type: 'fact',
        source_date: '2026-05-01',
        content: 'River mixed celadon ash glaze for the kiln firing in Kyoto.',
        _isFloated: false,
    }]);
    const recallHttpRes = await invokeRoute(recallRouter, 'POST', '/recall', {
        body: { query: 'celadon ash glaze Kyoto kiln', chatId: 42 },
    });
    assert.equal(recallHttpRes.statusCode, 200);
    assert.ok(JSON.stringify(recallHttpRes.body || {}).includes('celadon'), 'POST /api/recall should surface matching fragment');
    assert.equal(db.prepare('SELECT read_count FROM memory_fragments WHERE id = ?').get(frag1Id).read_count, 0,
        'Passive recall must not increment legacy read_count when ACT-R accounting is enabled');
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=?").get(frag1Id), undefined,
        'Passive auto-recall must NEVER record an ACT-R activation');

    // Point A: Active recall_memory & browse_memories record activation + obey 30m cooldown
    const recallTool = findTool('recall_memory');
    const toolRes1 = await recallTool.handler({ query: 'celadon ash glaze' }, { chatId: 42 });
    assert.equal(toolRes1.success, true);
    assert.ok(toolRes1.formatted.includes('celadon'));
    const afterToolA = db.prepare("SELECT access_count, last_activation_source FROM memory_activation_stats WHERE kind='fragment' AND object_id=?")
        .get(frag1Id);
    assert.equal(afterToolA.access_count, 1);
    assert.equal(afterToolA.last_activation_source, 'tool_recall');

    // Immediate second active query within 30m cooldown must not double-count
    await recallTool.handler({ query: 'celadon ash glaze' }, { chatId: 42 });
    const afterCooldown = db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=?").get(frag1Id);
    assert.equal(afterCooldown.access_count, 1, '30-minute cooldown should prevent repeated active recall inflation');

    // Point A via browse_memories search
    const browseTool = findTool('browse_memories');
    const browseRes = await browseTool.handler({ path: 'Cedar Workshop', query: 'barometer' }, { chatId: 42 });
    assert.equal(browseRes.success, true);
    assert.ok(browseRes.formatted.includes('barometer'));
    const afterBrowse = db.prepare("SELECT access_count, last_activation_source FROM memory_activation_stats WHERE kind='fragment' AND object_id=?")
        .get(frag2Id);
    assert.equal(afterBrowse.access_count, 1);
    assert.equal(afterBrowse.last_activation_source, 'tool_recall');

    // Check ring cap (MAX_RECENT_TIMESTAMPS = 10) with explicit cooldown bypass timestamps
    for (let i = 1; i <= 12; i++) {
        actr.recordActivation(db, [{ kind: 'fragment', id: 7001 }], {
            source: 'tool_recall',
            now: baseNow + i * (actr.ACTIVATION_COOLDOWN_MS + 1000),
        });
    }
    const ringRow = db.prepare("SELECT access_count, recent_timestamps_json FROM memory_activation_stats WHERE kind='fragment' AND object_id=7001").get();
    assert.equal(ringRow.access_count, 12);
    assert.equal(JSON.parse(ringRow.recent_timestamps_json).length, 10, 'recent_timestamps_json must remain capped at 10 entries');

    // 6. Point B: Session consume on /api/messages (AI reply) & /api/recall/confirm + paragraph vector split
    // Seed a fresh recall session on chatId=77 with 3 candidates
    const candA = { kind: 'fragment', id: 8001, text: 'At Osaka Kaiyukan we rode the Tempozan Ferris wheel and drank ramune soda.' };
    const candB = { kind: 'fragment', id: 8002, text: 'The conservatory orchid bloomed before the equinox.' };
    const candC = { kind: 'fragment', id: 8003, text: 'Buying laundry detergent and kitchen sponges on Sunday morning.' };

    // Stage B-1 + Stage B-2 test via evaluateTurnReply with mock embedBatchFn simulating paragraph dilution avoidance
    const replyWithMixedTopics = [
        '嗯',
        'We had such a fun trip near Tempozan Ferris wheel with cold ramune soda after visiting the aquarium!',
        'Watching delicate botanical petals open inside the warm glasshouse felt quite magical.',
        'I will finish replying to the remaining emails tonight before midnight.',
    ].join('\n\n');

    const evalRes = await actr.evaluateTurnReply(db, {
        candidates: [candA, candB, candC],
        replyText: replyWithMixedTopics,
        now: baseNow,
        embedBatchFn: async (texts) => {
            // Index 0..1 are remaining candidates (candB, candC); rest are meaningful reply segments.
            return texts.map(t => {
                if (t.includes('orchid') || t.includes('petals')) return [1, 0, 0];
                if (t.includes('detergent')) return [0, 1, 0];
                return [0, 0, 1];
            });
        },
    });
    assert.equal(evalRes.fingerprintHits, 1, 'candA should match synchronously via rare-term fingerprint (Tempozan/ramune)');
    assert.equal(evalRes.asyncScheduled, true, 'Remaining candidates should run async paragraph vector verification');
    const asyncOutcome = await evalRes.asyncPromise;
    assert.equal(asyncOutcome.matched.length, 1, 'Paragraph-split max cosine must verify candB without triggering candC');
    assert.equal(asyncOutcome.matched[0].id, 8002);

    const statA = db.prepare("SELECT access_count, last_activation_source FROM memory_activation_stats WHERE kind='fragment' AND object_id=8001").get();
    const statB = db.prepare("SELECT access_count, last_activation_source FROM memory_activation_stats WHERE kind='fragment' AND object_id=8002").get();
    const statC = db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=8003").get();
    assert.equal(statA.access_count, 1);
    assert.equal(statA.last_activation_source, 'reply_fingerprint');
    assert.equal(statB.access_count, 1);
    assert.equal(statB.last_activation_source, 'reply_vector');
    assert.equal(statC, undefined, 'Uncited filler candidate must receive zero activation');

    // End-to-end route wiring: POST /api/recall -> POST /api/recall/confirm & POST /api/messages
    const confirmSeedFrag = db.prepare(`
        INSERT INTO memory_fragments(content, type, entity, source_date, emotional_weight, priority, read_count, status)
        VALUES('River built a brass astrolabe inside the wooden observatory.', 'fact', 'Cedar Workshop', '2026-06-15', 0.4, 'normal', 0, 'active')
    `).run();
    const confirmFragId = Number(confirmSeedFrag.lastInsertRowid);

    const recallForConfirm = await invokeRoute(recallRouter, 'POST', '/recall', {
        body: { query: 'brass astrolabe observatory', chat_id: 99 },
    });
    assert.equal(recallForConfirm.statusCode, 200);
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=?").get(confirmFragId), undefined);

    const confirmRes = await invokeRoute(recallRouter, 'POST', '/recall/confirm', {
        body: {
            chat_id: 99,
            reply_text: 'That brass astrolabe in the observatory still catches the afternoon sunlight beautifully.',
        },
    });
    assert.equal(confirmRes.statusCode, 200);
    assert.equal(confirmRes.body.fingerprint_hits, 1);
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=?").get(confirmFragId).access_count, 1);

    // Same pattern through POST /api/messages with sender='ai'
    db.prepare("INSERT OR IGNORE INTO chats(id, name) VALUES (101, 'actr-test-chat')").run();
    const msgFragRes = db.prepare(`
        INSERT INTO memory_fragments(content, type, entity, source_date, emotional_weight, priority, read_count, status)
        VALUES('Aurora brewed smoked lapsang souchong before midnight.', 'fact', 'Cedar Workshop', '2026-06-16', 0.4, 'normal', 0, 'active')
    `).run();
    const msgFragId = Number(msgFragRes.lastInsertRowid);
    await invokeRoute(recallRouter, 'POST', '/recall', {
        body: { query: 'smoked lapsang souchong', chat_id: 101 },
    });
    const ingestRes = await invokeRoute(ingestRouter, 'POST', '/messages', {
        body: {
            chat_id: 101,
            sender: 'ai',
            content: 'Want another mug of smoked lapsang souchong while the rain settles in?',
        },
    });
    assert.equal(ingestRes.statusCode, 200);
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=?").get(msgFragId).access_count, 1);

    // 7. Phase 2 enhancements: in-memory 4-turn IOR ring, Fan-weighted MMR, Salience prior, tiered cooldown (30m vs 6h)
    assert.deepEqual([...actr.IOR_DECAYS], [0.60, 0.75, 0.85, 0.92]);
    assert.equal(actr.iorMultiplier(1), 0.60);
    assert.equal(actr.iorMultiplier(2), 0.75);
    assert.equal(actr.iorMultiplier(3), 0.85);
    assert.equal(actr.iorMultiplier(4), 0.92);
    assert.equal(actr.iorMultiplier(1, { exempt: true }), 1.0);

    // Push 4 exposure turns into in-memory ring for chatId=303 (oldest gap=4 -> newest gap=1)
    [304, 303, 302, 301].forEach((fid, idx) => {
        actr.recordExposureTurn(db, {
            chatId: 303,
            candidates: [{ kind: 'fragment', id: fid, text: `item ${fid}` }],
            now: baseNow + idx * 1000,
        });
    });
    const expMap = actr.getRecentExposureMap(db, { chatId: 303, now: baseNow + 5000 });
    assert.equal(expMap.get('fragment:301'), 1);
    assert.equal(expMap.get('fragment:302'), 2);
    assert.equal(expMap.get('fragment:303'), 3);
    assert.equal(expMap.get('fragment:304'), 4);

    // Unexposed equal candidate #305 must outrank gap=1 exposed candidate #301 under regular query
    const iorLex = [
        { projection_key: 'fragment:301', target_type: 'fragment', target_id: 301, text: 'Evening terrace mulled wine with roasted chestnuts.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, revision: 1, input_hash: 'i301' },
        { projection_key: 'fragment:305', target_type: 'fragment', target_id: 305, text: 'Fresh terrace mulled wine recipe with roasted chestnuts.', created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, revision: 1, input_hash: 'i305' },
    ];
    const iorSem = [
        { projection_key: 'fragment:301', target_type: 'fragment', target_id: 301, text: iorLex[0].text, created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, revision: 1, input_hash: 'i301', similarity: 0.80 },
        { projection_key: 'fragment:305', target_type: 'fragment', target_id: 305, text: iorLex[1].text, created_at: oldCreatedIso, updated_at: baseNow - 240 * DAY_MS, revision: 1, input_hash: 'i305', similarity: 0.80 },
    ];
    const iorRanked = verifiedSearch.fuse(iorLex, iorSem, 2, { query: 'roasted chestnuts mulled wine', db, now: baseNow + 5000, chatId: 303, blindBox: false });
    assert.equal(iorRanked[0].target_id, 305, 'gap=1 exposed fragment #301 should yield #1 slot to fresh #305');

    // Exact date/fact query must exempt IOR
    const iorDateExempt = verifiedSearch.fuse(iorLex, iorSem, 2, { query: '2025年12月 roasted chestnuts花了多少钱', db, now: baseNow + 5000, chatId: 303, blindBox: false });
    assert.equal(iorDateExempt[0].target_id, 301, 'Precise/date query must exempt IOR discount');

    // Fan-weighted MMR deduplicates near-identical camera hits in favor of diverse darkroom angle
    const mmrLex = [
        { projection_key: 'fragment:401', target_type: 'fragment', target_id: 401, text: 'Fujifilm X100V camera lens hood adapter ring Kyoto trip.', created_at: oldCreatedIso, updated_at: baseNow - 10 * DAY_MS, revision: 1, input_hash: 'm401' },
        { projection_key: 'fragment:402', target_type: 'fragment', target_id: 402, text: 'Comparing Fujifilm X100V camera lens hood weight and adapter ring.', created_at: oldCreatedIso, updated_at: baseNow - 11 * DAY_MS, revision: 1, input_hash: 'm402' },
        { projection_key: 'fragment:403', target_type: 'fragment', target_id: 403, text: 'Reading Fujifilm X100V camera lens hood adapter ring review.', created_at: oldCreatedIso, updated_at: baseNow - 12 * DAY_MS, revision: 1, input_hash: 'm403' },
        { projection_key: 'fragment:404', target_type: 'fragment', target_id: 404, text: 'Developing analog film inside cozy Kyoto darkroom studio.', created_at: oldCreatedIso, updated_at: baseNow - 15 * DAY_MS, revision: 1, input_hash: 'm404' },
    ];
    const mmrSem = mmrLex.map((r, i) => ({ ...r, similarity: [0.90, 0.86, 0.84, 0.82][i] }));
    const mmrOut = verifiedSearch.fuse(mmrLex, mmrSem, 2, { query: 'Kyoto camera or analog darkroom', db, now: baseNow, blindBox: false });
    assert.deepEqual(mmrOut.map(r => r.target_id), [401, 404], 'MMR must promote diverse angle #404 over near-duplicate camera hits #402/#403');

    const mmrEnumOut = verifiedSearch.fuse(mmrLex, mmrSem, 2, { query: '哪几样 Kyoto camera items', db, now: baseNow, blindBox: false });
    assert.deepEqual(mmrEnumOut.map(r => r.target_id), [401, 402], 'Enumeration query must exempt MMR');

    // Salience birth prior + correction recognition
    const lowSal = actr.computeSalience({ emotionalWeight: 0.1 });
    const neutralSal = actr.computeSalience({ emotionalWeight: 0.5 });
    const corrSal = actr.computeSalience({ emotionalWeight: 0.7, source: 'chat_correction', type: 'correction' });
    assert.equal(neutralSal.birthFactor, 1.0);
    assert.ok(corrSal.correction && corrSal.highPriority && corrSal.birthFactor > lowSal.birthFactor);

    const corrFrag = db.prepare(`
        INSERT INTO memory_fragments(content, type, entity, source_date, emotional_weight, priority, source, read_count, status)
        VALUES('River takes Americano without syrup.', 'correction', 'Cedar Workshop', '2026-06-18', 0.7, 'high', 'chat_correction', 0, 'active')
    `).run();
    const corrFid = Number(corrFrag.lastInsertRowid);
    const loadedSal = actr.loadFragmentSalienceMap(db, [{ kind: 'fragment', id: corrFid }]);
    assert.equal(loadedSal.get(corrFid).source, 'chat_correction');
    assert.equal(loadedSal.get(corrFid).priority, 'high');

    // Tiered cooldown: Point B (6h) vs Point A (30m)
    const coolCand = [{ kind: 'fragment', id: 9101, text: 'Pour-over kettle goose-neck recipe card.' }];
    const e1 = await actr.evaluateTurnReply(db, {
        candidates: coolCand,
        replyText: 'That goose-neck kettle recipe worked smoothly.',
        now: baseNow,
        scheduleAsync: fn => fn(),
    });
    assert.equal(e1.fingerprintHits, 1);
    await actr.evaluateTurnReply(db, {
        candidates: coolCand,
        replyText: 'Mentioning the goose-neck kettle recipe again an hour later.',
        now: baseNow + 60 * 60 * 1000,
        scheduleAsync: fn => fn(),
    });
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=9101").get().access_count, 1,
        'Point B 6-hour cooldown must hold after 1 hour');

    const pointA = actr.recordActivation(db, [{ kind: 'fragment', id: 9101 }], {
        source: 'tool_recall',
        now: baseNow + 40 * 60 * 1000,
        cooldownMs: actr.ACTIVATION_COOLDOWN_MS,
    });
    assert.equal(pointA.recorded, 1, 'Point A (30m) must not be blocked by Point B 6h window');
    assert.equal(db.prepare("SELECT access_count FROM memory_activation_stats WHERE kind='fragment' AND object_id=9101").get().access_count, 2);

    console.log(JSON.stringify({
        ok: true,
        schema: 129,
        actr_mode: actr.mode(db),
        fan_effect: true,
        base_level_spacing: true,
        passive_zero_accounting: true,
        point_a_cooldown: true,
        point_b_fingerprint_and_vector_split: true,
        blind_box_dual_track: true,
        ior_memory_ring: true,
        mmr_diversity: true,
        salience_prior: true,
        tiered_cooldown_30m_6h: true,
    }));
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
