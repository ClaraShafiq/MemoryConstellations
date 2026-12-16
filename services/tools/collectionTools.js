'use strict';

// Collection tools for chat/assistant runtime: update_collection_member & browse_collection.
// De-privatized with neutral owner/scope terminology.
const { getDb } = require('../../database');
const continuity = require('../memoryContinuity');

const updateCollectionMemberTool = {
    name: 'update_collection_member',
    settingsKey: 'tool-memory-search-enabled',
    defaultEnabled: true,
    instructionText: `When the user explicitly updates the state of a collected item (ordered, in_transit, owned, considering, or removed) or asks you to record a collection member update, call \`update_collection_member\` cleanly.`,
    getFunctionDeclaration() {
        return {
            name: 'update_collection_member',
            description: 'Update the membership state (considering/ordered/in_transit/owned/removed) of an item in a collection.',
            parameters: {
                type: 'OBJECT',
                properties: {
                    collection_id: { type: 'INTEGER', description: 'Optional existing collection ID.' },
                    collection_name: { type: 'STRING', description: 'Collection title when creating or matching by name.' },
                    collection_kind: { type: 'STRING', enum: continuity.COLLECTION_KINDS },
                    work_title: { type: 'STRING', description: 'Exact title/name of the collection item.' },
                    creator: { type: 'STRING', description: 'Optional creator, author, artist, or maker.' },
                    format_edition: { type: 'STRING', description: 'Optional edition or format descriptor.' },
                    state: { type: 'STRING', enum: continuity.MEMBER_STATES },
                    quantity: { type: 'INTEGER', description: 'Item count (default 1).' },
                    notes: { type: 'STRING', description: 'Short factual note.' },
                },
                required: ['work_title', 'state'],
            },
        };
    },
    async handler(args) {
        const db = getDb();
        const result = continuity.upsertCollectionMembership(db, args || {});
        return { success: true, ...result };
    },
};

const browseCollectionTool = {
    name: 'browse_collection',
    settingsKey: 'tool-memory-search-enabled',
    defaultEnabled: true,
    instructionText: `Use \`browse_collection\` when recalling or checking the full item inventory of a specific collection instead of guessing contents.`,
    getFunctionDeclaration() {
        return {
            name: 'browse_collection',
            description: 'Inspect active collections or retrieve detailed inventory and state history for one collection.',
            parameters: {
                type: 'OBJECT',
                properties: {
                    collection_id: { type: 'INTEGER', description: 'Collection or constellation entity ID.' },
                    collection_name: { type: 'STRING', description: 'Optional collection name filter.' },
                },
            },
        };
    },
    async handler(args = {}) {
        const db = getDb();
        if (args.collection_id) {
            const detail = continuity.getCollectionDetail(db, args.collection_id);
            return detail ? { success: true, collection: detail } : { success: false, error: 'collection_not_found' };
        }
        const list = continuity.listCollectionsForApi(db);
        if (args.collection_name) {
            const q = String(args.collection_name).trim().toLowerCase();
            const matched = list.find(c => c.name.toLowerCase() === q || c.aliases.some(a => a.toLowerCase() === q));
            if (matched) return { success: true, collection: continuity.getCollectionDetail(db, matched.id) };
        }
        return { success: true, collections: list };
    },
};

module.exports = [updateCollectionMemberTool, browseCollectionTool];
