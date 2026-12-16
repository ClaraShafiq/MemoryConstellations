#!/bin/bash
# ═══════════════════════════════════════════════════════
# Memory Constellations — 首次部署脚本
# 用法: bash scripts/setup.sh
# ═══════════════════════════════════════════════════════
set -e

echo "Memory Constellations — Setup"
echo ""

# 1. Check Node.js
if ! command -v node &> /dev/null; then
    echo "Node.js v18+ required — https://nodejs.org"
    exit 1
fi
NODE_V=$(node -v | cut -d'v' -f2 | cut -d'.' -f1)
if [ "$NODE_V" -lt 18 ]; then
    echo "Node.js v18+ required, current: $(node -v)"
    exit 1
fi
echo "OK Node.js $(node -v)"

# 2. Copy config templates if missing
for tmpl in .env memory_config.json core-prompt.txt; do
    example="${tmpl}.example"
    if [ "$tmpl" = "memory_config.json" ]; then example="memory_config.example.json"; fi
    if [ "$tmpl" = "core-prompt.txt" ]; then example="core-prompt.example.txt"; fi
    if [ ! -f "$tmpl" ] && [ -f "$example" ]; then
        echo "Copying $example -> $tmpl ..."
        cp "$example" "$tmpl"
    fi
done

# 3. Auto-generate local encryption & session secrets if still empty, and ask login password interactively
node -e "
const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');

function upsertEnv(lines, key, value) {
    const re = new RegExp('^' + key + '=');
    const idx = lines.findIndex(l => re.test(l));
    if (idx >= 0) lines[idx] = key + '=' + value;
    else lines.push(key + '=' + value);
}

function readEnvVal(lines, key) {
    const line = lines.find(l => l.startsWith(key + '='));
    return line ? line.slice(key.length + 1).trim() : '';
}

(async () => {
    let raw = fs.existsSync('.env') ? fs.readFileSync('.env', 'utf8') : '';
    const lines = raw ? raw.split(/\r?\n/) : [];
    let changed = false;

    for (const secretKey of ['SANCTUARY_ENCRYPTION_KEY', 'SESSION_SECRET']) {
        if (!readEnvVal(lines, secretKey)) {
            upsertEnv(lines, secretKey, crypto.randomBytes(32).toString('hex'));
            console.log('Generated ' + secretKey + ' in .env');
            changed = true;
        }
    }

    for (const [budgetKey, defaultVal] of [
        ['MEMORY_SCRIBE_DAILY_CALL_LIMIT', '200'],
        ['MEMORY_MAINTENANCE_DAILY_CALL_LIMIT', '500'],
    ]) {
        if (!readEnvVal(lines, budgetKey)) {
            upsertEnv(lines, budgetKey, defaultVal);
            changed = true;
        }
    }

    if (!readEnvVal(lines, 'LOGIN_PASSWORD') && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const pw = await new Promise(resolve => rl.question('Set LOGIN_PASSWORD for web UI (leave blank to configure later): ', v => resolve(v.trim())));
        rl.close();
        if (pw) {
            upsertEnv(lines, 'LOGIN_PASSWORD', pw);
            changed = true;
        }
    }

    if (changed) {
        fs.writeFileSync('.env', lines.join('\n').replace(/\n*$/, '\n'));
    }
})();
"

# 4. Install Node dependencies
if [ ! -d node_modules ]; then
    echo ""
    echo "Installing dependencies..."
    npm install
fi

# 5. Check optional Python runtime (vector retrieval)
echo ""
if command -v python3 &> /dev/null; then
    echo "OK Python3 $(python3 --version) (optional vector features available)"
else
    echo "Info: Python3 not found; SQL/lexical & Continuity recall still work without vector service."
fi

# 6. Initialize database
echo ""
echo "Initializing database..."
node -e "
require('dotenv').config();
const { initDatabase } = require('./database');
initDatabase();
console.log('Database initialized.');
process.exit(0);
"

# 7. Save LLM connection if env is set or running interactively
HAS_ENV_LLM=$(node -e "require('dotenv').config(); console.log(Boolean(process.env.MEMORY_LLM_PROVIDER && process.env.MEMORY_LLM_ENDPOINT && process.env.MEMORY_LLM_MODEL && process.env.MEMORY_LLM_API_KEY) ? '1' : '0');")
if [ "$HAS_ENV_LLM" = "1" ] || [ -t 0 ]; then
    echo ""
    echo "Configuring memory pipeline LLM connection..."
    node scripts/setup_llm.js
else
    echo ""
    echo "Skipped interactive setup_llm (non-interactive shell without MEMORY_LLM_*). Run 'npm run setup:llm' later."
fi

# 8. Enable semantic maintenance automatically when a default LLM exists (upgrade fresh backfill default)
node -e "
require('dotenv').config();
const { initDatabase } = require('./database');
const defaultLlm = require('./services/memoryDefaultLlmBackend');
const db = initDatabase();
const row = db.prepare(\"SELECT setting_value FROM user_settings WHERE setting_key='memory_semantic_maintenance_mode'\").get();
if (defaultLlm.hasDefaultLlmConfig(db) && (!row || row.setting_value === 'backfill')) {
    db.prepare(\"INSERT INTO user_settings(setting_key,setting_value) VALUES('memory_semantic_maintenance_mode','running') ON CONFLICT(setting_key) DO UPDATE SET setting_value='running'\").run();
    console.log('Enabled semantic maintenance mode (running) with default HTTP LLM backend.');
}
"

echo ""
node scripts/doctor.js
echo ""
echo "Setup finished! Start the server with:"
echo "  npm start"
echo "Then open http://localhost:3000/memory.html"
