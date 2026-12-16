'use strict';

const protocol = require('./memoryProtocol');
const evidence = require('./memoryEvidenceResolution');
const candidates = require('./memoryEpisodeCandidates');
const eventOrg = require('./memoryEventOrganization');
const storyOrg = require('./memoryStoryOrganization');
const constellation = require('./memoryConstellation');
const discovery = require('./memoryConstellationDiscovery');
const profiles = require('./memoryProfileFields');
const profileProjection = require('./memoryProfileProjection');
const statusRecompute = require('./memoryConstellationStatus');
const search = require('./memorySearchProjection');
const readMode = require('./memoryReadMode');

function processStage(db, stage, handler, limit = 30, { priorityBand = 'current',
    targetType = null, targetId = null } = {}) {
    const jobs = protocol.leaseJobs(db, stage, { limit, priorityBand, targetType, targetId });
    const results = [];
    for (const job of jobs) {
        try {
            const result = handler(job);
            protocol.finishJob(db, job, 'done');
            results.push(result);
        } catch (error) {
            protocol.finishJob(db, job, error.code?.includes('stale') || error.code?.includes('changed') ? 'skipped' : 'needs_review',
                error.code || 'pipeline_stage_failed');
        }
    }
    return results;
}

async function tick(db, options = {}) {
    if (readMode.semanticMode(db) !== 'running') return { state: 'paused', reason: 'backfill' };
    return protocol.tracked(db, 'deterministic_pipeline', () => {
        if (options.targetId != null && !options.targetType) protocol.fail('memory_target_type_required');
        const filter = options.targetId == null ? {} : { targetType: options.targetType, targetId: options.targetId };
        const resolved = processStage(db, 'evidence_resolution', job => evidence.reconcile(db, job.target_id,
            { priority: job.priority }), 30, filter);
        const episodeCandidates = processStage(db, 'episode_candidate', job => {
            const expanded = eventOrg.createExpandedCandidate(db, job.target_id, { bypassSettle: options.bypassSettle === true });
            if (!expanded.ready) {
                return { deferred: true, reason: expanded.reason };
            }
            const candidate = expanded.candidate;
            protocol.enqueueJob(db, { stage: 'episode_publish', targetType: 'candidate', targetId: candidate.id,
                inputRevision: 1, inputHash: candidate.input_hash, priority: job.priority });
            return candidate;
        }, 30, filter);
        const graduated = constellation.graduateSeeds ? constellation.graduateSeeds(db) : [];
        const clusterDiscovery = discovery.collectUnlinkedClusterAnchors
            ? discovery.collectUnlinkedClusterAnchors(db, { cooldownMs: options.discoveryCooldownMs })
            : { skipped: true, clusters: [], enqueued: 0 };
        const profileQueue = processStage(db, 'profile_projection', job => {
            if (!profileProjection.targetEligible(db, job.target_id)) {
                return { skipped: true, reason: 'profile_constellation_not_admitted' };
            }
            const enqueued = profiles.enqueueFields(db, job.target_id, { priority: job.priority });
            try { statusRecompute.recompute(db, job.target_id); } catch {}
            return enqueued;
        }, 30, filter);
        const statusRecomputed = processStage(db, 'profile_status', job =>
            statusRecompute.recompute(db, job.target_id), 30, filter);
        const projected = processStage(db, 'search_projection', job => {
            if (job.target_type === 'claim' || job.target_type === 'fragment') return search.refreshClaim(db, job.target_id);
            if (job.target_type === 'memory') return search.refreshEpisode(db, job.target_id);
            if (job.target_type === 'saga') return search.refreshSaga(db, job.target_id);
            if (job.target_type === 'entity') return search.refreshProfile(db, job.target_id);
            if (job.target_type === 'possession') return search.refreshPossession(db, job.target_id);
            if (job.target_type === 'collection' && search.refreshCollection) return search.refreshCollection(db, job.target_id);
            protocol.fail('search_projection_target_invalid');
        }, 30, filter);
        try { storyOrg.organizeThreads(db); } catch {}
        return { resolved: resolved.length, episode_candidates: episodeCandidates.length,
            graduated_seeds: graduated.length, discovery_clusters: clusterDiscovery.clusters.length,
            profile_queue: profileQueue.length, search_projection: projected.length };
    });
}

module.exports = { processStage, tick };
