'use strict';

// Deployment & runtime readiness check for Memory Constellations.
// Safe to run repeatedly; never logs API keys, passwords, or secrets.

require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function envPresent(name) {
    return Boolean(process.env[name] && String(process.env[name]).trim());
}

function inspect({ dbPath = process.env.DB_PATH } = {}) {
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    const hasEnvFile = fs.existsSync(path.join(ROOT, '.env'));
    const hasMemoryConfig = fs.existsSync(path.join(ROOT, 'memory_config.json'));
    const encKeyValid = /^[0-9a-f]{64}$/i.test(String(process.env.SANCTUARY_ENCRYPTION_KEY || '').trim());

    const checks = {
        node_version: process.versions.node,
        node_ok: nodeMajor >= 18,
        env_file: hasEnvFile,
        encryption_key_ok: encKeyValid,
        session_secret_ok: envPresent('SESSION_SECRET'),
        login_password_ok: envPresent('LOGIN_PASSWORD'),
        memory_config: hasMemoryConfig ? 'memory_config.json' : 'memory_config.example.json',
        pipeline_mode: null,
        schema_version: 0,
        default_llm: null,
        maintenance_mode: null,
        maintenance_backend: 'unconfigured',
        scribe_daily_limit: Number(process.env.MEMORY_SCRIBE_DAILY_CALL_LIMIT ?? process.env.MEMORY_DAILY_MODEL_CALL_LIMIT ?? 0),
        maintenance_daily_limit: Number(process.env.MEMORY_MAINTENANCE_DAILY_CALL_LIMIT ?? process.env.MEMORY_DAILY_MODEL_CALL_LIMIT ?? 0),
        read_mode: null,
        errors: [],
    };

    try {
        const memCfg = require('../services/memoryConfig').getConfig();
        checks.pipeline_mode = memCfg?.pipeline?.mode || 'legacy';
    } catch (e) {
        checks.errors.push(`memoryConfig: ${e.message}`);
    }

    const dbTarget = dbPath || path.join(ROOT, 'sanctuary.db');
    if (encKeyValid && fs.existsSync(dbTarget)) {
        try {
            const { initDatabase } = require('../database');
            const db = initDatabase();
            const ver = db.prepare('SELECT MAX(version) AS v FROM schema_version').get();
            checks.schema_version = Number(ver?.v || 0);
            const llmRow = db.prepare(`SELECT id,name,provider,model_name FROM api_configs
                WHERE is_default=1 AND COALESCE(api_key,'')!='' LIMIT 1`).get();
            checks.default_llm = llmRow
                ? { id: llmRow.id, name: llmRow.name, provider: llmRow.provider, model: llmRow.model_name }
                : null;
            const readMode = require('../services/memoryReadMode');
            checks.maintenance_mode = readMode.semanticMode(db);
            checks.read_mode = readMode.state(db);
            const runner = require('../services/memoryMaintenanceRunner');
            const backend = runner.configuredBackend({}, db);
            checks.maintenance_backend = backend
                ? (backend.name || (process.env.MEMORY_MAINTENANCE_BACKEND ? 'custom_module' : 'codex_cli'))
                : 'unconfigured';
        } catch (e) {
            checks.errors.push(`database: ${e.message}`);
        }
    } else if (!fs.existsSync(dbTarget)) {
        checks.errors.push(`database_not_initialized (${path.basename(dbTarget)})`);
    }

    checks.ready = checks.node_ok
        && checks.encryption_key_ok
        && checks.session_secret_ok
        && checks.login_password_ok
        && checks.schema_version >= 128
        && checks.errors.length === 0;

    return checks;
}

function formatReport(c) {
    const mark = ok => (ok ? '[OK]' : '[!!]');
    const lines = [
        'Memory Constellations — Deployment Doctor',
        `  ${mark(c.node_ok)} Node.js ${c.node_version} (>=18 required)`,
        `  ${mark(c.env_file)} .env file`,
        `  ${mark(c.encryption_key_ok)} SANCTUARY_ENCRYPTION_KEY (64-char hex)`,
        `  ${mark(c.session_secret_ok)} SESSION_SECRET`,
        `  ${mark(c.login_password_ok)} LOGIN_PASSWORD`,
        `  ${mark(c.schema_version >= 128)} Database schema v${c.schema_version || 0} (config: ${c.memory_config}, pipeline.mode=${c.pipeline_mode || '?'})`,
        `  ${mark(Boolean(c.default_llm))} Default LLM connection: ${c.default_llm ? `${c.default_llm.provider} / ${c.default_llm.model}` : 'not saved (run npm run setup:llm)'}`,
        `  ${mark(c.maintenance_mode === 'running')} Semantic maintenance mode: ${c.maintenance_mode || 'unknown'}${c.maintenance_mode !== 'running' ? ' (run: node scripts/memory_maintenance.js start)' : ''}`,
        `  ${mark(c.maintenance_backend !== 'unconfigured')} Maintenance reviewer backend: ${c.maintenance_backend}`,
        `  ${mark(c.scribe_daily_limit > 0 && c.maintenance_daily_limit > 0)} Daily model budgets: scribe=${c.scribe_daily_limit}, maintenance=${c.maintenance_daily_limit}${(!c.scribe_daily_limit || !c.maintenance_daily_limit) ? ' (set MEMORY_SCRIBE_DAILY_CALL_LIMIT / MEMORY_MAINTENANCE_DAILY_CALL_LIMIT > 0)' : ''}`,
    ];
    if (c.read_mode) {
        lines.push(`  [info] Recall read mode: ${c.read_mode.effective} (requested=${c.read_mode.requested})`);
    }
    if (c.errors.length) {
        lines.push(`  Notes: ${c.errors.join('; ')}`);
    }
    lines.push(c.ready ? 'Status: READY' : 'Status: INCOMPLETE (fix items marked [!!] above)');
    return lines.join('\n');
}

if (require.main === module) {
    const strict = process.argv.includes('--strict');
    const asJson = process.argv.includes('--json');
    const report = inspect();
    if (asJson) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(formatReport(report));
    }
    if (strict && !report.ready) process.exitCode = 1;
}

module.exports = { inspect, formatReport };
