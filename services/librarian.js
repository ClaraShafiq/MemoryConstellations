const { getDb } = require('../database');
const { encryption } = require('../encryption');
const { AI } = require('./nameResolver');
const {
    isMissingEmotionalWeight,
    normalizeEmotionalWeight,
    segmentedDecay,
} = require('../utils/emotionalWeight');

// ── 检索排除源（从 memory_config.json 读取）──
const EXCLUDED_SOURCES = (() => {
    try {
        const cfg = require('../memory_config.json');
        if (cfg.librarian?.exclude_sources && Array.isArray(cfg.librarian.exclude_sources)) {
            return cfg.librarian.exclude_sources.filter(s => typeof s === 'string');
        }
    } catch (_) {}
    return [];
})();
const EXCLUDE_SOURCE_SQL = EXCLUDED_SOURCES.length > 0
    ? `AND mf.source NOT IN (${EXCLUDED_SOURCES.map(() => '?').join(',')})`
    : '';
const EXCLUDE_SOURCE_PARAMS = EXCLUDED_SOURCES;

// 召回分数底线：低于此值的碎片不返回（被衰减+低权重自然淘汰）
// YantrikDB 思路：召回端多道关卡，信号弱时宁可空返回也不塞噪音
const MIN_COMBINED_SCORE = 0.005;   // 综合分底线（0.002→0.005，过滤弱关联）
const VEC_SIMILARITY_FLOOR = 0.22;  // 向量结果相似度地板，低于此值不进RRF
const EPISODE_BOOST = 1.5;          // EbbingFlow思路：整合过的episode权重高于原始碎片
const FTS5_ONLY_PENALTY = 0.7;      // FTS5单字匹配无向量交叉验证 → 降权（CJK单字索引太松）

// 新颖度惩罚：被访问越多次的碎片越往后让，防止通用碎片污染所有查询
// read_count=0→1.0, 35→0.46, 100→0.33, 500→0.27, 1000→0.25
// 真正的通用碎片(500+)受影响较大，一般热门(100-)不误伤
function noveltyPenalty(readCount) {
  if (!readCount || readCount <= 1) return 1.0;
  return 1 / (1 + Math.log10(readCount + 1));
}

function daysAgo(dateLabel) {
  if (!dateLabel) return 365;
  try {
    const d = new Date(dateLabel);
    if (isNaN(d.getTime())) return 365;
    return Math.max(0, (Date.now() - d.getTime()) / (1000 * 60 * 60 * 24));
  } catch { return 365; }
}

// ── 实体聚合辅助：从用户消息中识别已知实体 → 按 entity_id 全量捞碎片 ──
// 活动词 → 聚合实体（活动桶）映射。
// 聚合实体（观影/音乐/共读）不是真人/地点/作品，而是按「活动类型」归堆的桶。
// 它们的日常说法（看电影/听歌/看书）是闭集，放代码里做版本控制——
// 不放 DB 别名，否则别名漏配或被迁移冲掉就会静默失效。
const ACTIVITY_ENTITY_KEYWORDS = [
    { entityName: '观影', keywords: ['看电影', '电影', '影片', '看片', '观影'] },
    { entityName: '音乐', keywords: ['听歌', '歌曲', '歌单', '听音乐', '音乐'] },
    { entityName: '共读', keywords: ['看书', '读书', '阅读', '一起读', '共读'] },
];

async function lookupEntityIds(userMessage) {
    const db = getDb();
    const entities = db.prepare(`
        SELECT id, name, aliases FROM entity_profiles
        WHERE name IS NOT NULL AND status IN ('active','seed')
    `).all();

    const ids = [];
    const msgLower = userMessage.toLowerCase();

    // 1. 活动词 → 聚合实体（代码级词表，先于名称/别名匹配）
    for (const act of ACTIVITY_ENTITY_KEYWORDS) {
        if (act.keywords.some(k => k.length >= 2 && msgLower.includes(k.toLowerCase()))) {
            const entity = entities.find(e => e.name === act.entityName);
            if (entity) ids.push(entity.id);
        }
    }

    // 2. 标准名匹配 + 别名匹配（真实人/地点/作品）
    for (const e of entities) {
        if (msgLower.includes(e.name.toLowerCase())) {
            ids.push(e.id);
            continue;
        }
        let aliasList = [];
        try { aliasList = JSON.parse(e.aliases || '[]'); } catch (_) {}
        if (aliasList.some(a => a && a.length >= 2 && msgLower.includes(a.toLowerCase()))) {
            ids.push(e.id);
        }
    }

    // 3. 语义降级：关键词零命中时，用向量匹配实体名称（处理变体/别称）
    if (ids.length === 0 && userMessage.trim().length >= 2) {
        try {
            const { queryEntityByText } = require('./entityEmbedding');
            const semMatches = await queryEntityByText(userMessage, 3);
            for (const m of semMatches) {
                ids.push(m.entity_id);
                console.log(`Librarian: 语义实体匹配 "${m.entity_name}" sim=${m.similarity} ← "${userMessage.slice(0, 40)}"`);
            }
        } catch (e) {
            // entityEmbedding 尚未随本仓库提供时（MODULE_NOT_FOUND）静默降级，其他错误才打印
            if (e.code !== 'MODULE_NOT_FOUND') {
                console.error('Librarian: 语义实体匹配失败:', e.message);
            }
        }
    }

    // 去重（活动词可能同时命中名称匹配）
    return [...new Set(ids)];
}

function getEntityFragments(entityIds, limit = 10) {
    if (!entityIds || entityIds.length === 0) return [];
    const db = getDb();
    const placeholders = entityIds.map(() => '?').join(',');
    // v5.0 fix: use fragment_entities junction table (canonical source),
    // not memory_fragments.entity_id (which is mostly NULL)
    return db.prepare(`
        SELECT mf.id, mf.content, mf.emotional_weight, mf.source_date AS date_label,
               mf.created_at, mf.read_count, mf.layer, fe.entity_id,
               'fragment' AS source_table
        FROM memory_fragments mf
        JOIN fragment_entities fe ON fe.fragment_id = mf.id
        WHERE fe.entity_id IN (${placeholders})
          AND mf.status = 'active'
        ORDER BY mf.created_at DESC
        LIMIT ?
    `).all(...entityIds, limit);
}

// =================================================================
// 意图路由：规则分类查询意图（ebbingflow 同款方案）
// 优先级：fact > long_term > summary → 默认 semantic
// =================================================================

function classifyIntent(userMessage) {
  const q = (userMessage || '').trim();
  if (!q) return 'semantic';

  // Long-term: 跨会话、长期记忆回溯（优先于fact——"以前看过什么书"是记忆回溯而非事实查询）
  const longTermMarkers = ['之前', '以前', '上次', '那次', '曾经', '长期', '一直', '还记得', '主线', '脉络'];
  if (longTermMarkers.some(m => q.includes(m))) {
    return 'long_term';
  }

  // Summary: 近期总结、状态回顾
  const summaryMarkers = ['最近', '这段时间', '这阵子', '近来', '进展', '总结', '回顾', '我们聊了什么'];
  if (summaryMarkers.some(m => q.includes(m))) {
    return 'summary';
  }

  // Fact: 精确事实查询（数字、时间、地点、价格等）——排在long_term/summary之后，避免误吞记忆回溯类查询
  const factMarkers = [
    '多少', '哪里', '什么时候', '谁', '有没有', '电话', '地址', '日期',
    '几点', '哪个', '多少钱', '为什么', '怎么', '什么'
  ];
  const numericFactRe = /\d+\s*(元|块|万|亿|%|岁|年|月|日|号|点|分钟|小时|天|个)/;
  if (factMarkers.some(m => q.includes(m)) || numericFactRe.test(q)) {
    return 'fact';
  }

  return 'semantic';
}

// 按空格/标点分词，过滤虚词和单字
function tokenize(userMessage) {
  if (!userMessage) return [];
  const stopWords = new Set(['的', '了', '在', '是', '我', '你', '他', '她', '它', '们', '和', '与', '或', '但', '而', '也', '都', '就', '把', '被', '让', '给', '从', '到', '对', '为', '以', '及', '等', '这', '那', '有', '没', '不', '很', '太', '更', '最', '会', '能', '要', '想', '说', '去', '来', '看', '做', '用', '中', '上', '下', '里', '外']);
  return userMessage.trim()
    .split(/[\s,，。.！!？?、；;：:\n\r]+/)
    .filter(t => t.length >= 2 && !stopWords.has(t));
}

// CJK单字分割（给memory_fragments_fts用，它的索引是单字粒度）
// 过滤高频停用字，避免「上/了/的」等字匹配几乎所有碎片
const CJK_STOP_CHARS = new Set(['的','了','在','是','我','你','他','她','它','们','和','与','或','但','而','也','都','就','把','被','让','给','从','到','对','为','以','及','等','这','那','有','没','不','很','太','更','最','会','能','要','想','说','去','来','看','做','用','中','上','下','里','外','吗','呢','吧','啊','哦','嗯','啦','嘛','哈','呀','哇','呵','嗨','哟','嘿','噢']);
function tokenizeCJK(userMessage) {
  const wordTokens = tokenize(userMessage);
  const cjkRe = /[一-鿿㐀-䶿]/g;
  const tokens = [];
  for (const t of wordTokens) {
    const chars = t.match(cjkRe);
    if (chars) {
      for (const ch of chars) {
        if (!CJK_STOP_CHARS.has(ch)) tokens.push(ch);
      }
    } else {
      tokens.push(t);
    }
  }
  return tokens;
}

function searchFragments(userMessage, limit = 8) {
  if (!userMessage || userMessage.trim().length === 0) return [];

  try {
    const db = getDb();
    const results = [];

    // 查 memory_fragments — CJK单字粒度索引
    const cjkTokens = tokenizeCJK(userMessage);
    if (cjkTokens.length > 0) {
      try {
        const matchStr = cjkTokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
        const rows = db.prepare(`
          SELECT mf.id, mf.content, mf.emotional_weight AS weight,
                 mf.source_date AS date_label, mf.created_at,
                 mf.read_count, mf.layer,
                 'fragment' AS source_table,
                 rank
          FROM memory_fragments_fts fts
          JOIN memory_fragments mf ON mf.id = fts.rowid
          WHERE memory_fragments_fts MATCH ?
            AND mf.status = 'active'
            ${EXCLUDE_SOURCE_SQL}
          ORDER BY rank
          LIMIT ?
        `).all(matchStr, ...EXCLUDE_SOURCE_PARAMS, limit);
        results.push(...rows);
      } catch(e) {
        console.error('Librarian memory_fragments查询失败:', e.message);
      }
    }

    // v5.3: 重新启用 episode（memories 表）FTS5 检索
    // v5.0 退役旧冥想盆是因为 episode 来源（旧知识树）已废弃
    // v5.3 consolidateCategory 改为从 entity_profiles 星座产出，episode 质量可靠
    const wordTokens = tokenize(userMessage);
    if (wordTokens.length > 0) {
      try {
        const matchStr = wordTokens.map(t => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
        const rows = db.prepare(`
          SELECT m.id, m.title AS content, (m.weight / 10.0) AS weight,
                 m.valid_from AS date_label, m.created_at,
                 m.layer,
                 'memory' AS source_table,
                 rank
          FROM memories_fts fts
          JOIN memories m ON m.id = fts.rowid
          WHERE memories_fts MATCH ?
            AND m.layer = 'episode'
            AND m.status = 'permanent'
          ORDER BY rank
          LIMIT ?
        `).all(matchStr, limit);
        results.push(...rows);
      } catch(e) {
        console.error('Librarian memories查询失败:', e.message);
      }
    }

    // 合并去重，按 FTS5 rank（相关性）为主、weight 为次，取前limit条
    const seen = new Set();
    return results
      .filter(r => {
        const key = `${r.source_table}-${r.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => (a.rank || 0) - (b.rank || 0))   // FTS5 rank: 越小越相关
      .slice(0, limit);

  } catch(e) {
    console.error('Librarian查询失败:', e.message);
    return [];
  }
}

function formatForContext(fragments) {
  if (!fragments || fragments.length === 0) return null;

  const db = getDb();
  const actrAccounting = require('./memoryActivation').accountingEnabled(db);
  const incRead = !actrAccounting ? db.prepare("UPDATE memory_fragments SET read_count = COALESCE(read_count, 0) + 1, last_accessed_at = datetime('now') WHERE id = ?") : null;
  const touchMemory = !actrAccounting ? db.prepare("UPDATE memories SET last_accessed_at = datetime('now') WHERE id = ?") : null;

  const lines = fragments.map(f => {
    const date = f.date_label ? `(${f.date_label})` : '';
    const preview = f.content ? f.content.slice(0, 30) : '';
    console.log(`Librarian命中: [#${f.id}/${f.source_table}] ${preview}...`);

    if (f.source_table === 'fragment') {
      if (incRead) { try { incRead.run(f.id); } catch (e) { console.error(`Librarian: read_count更新失败 #${f.id}:`, e.message); } }
    } else if (f.source_table === 'memory') {
      if (touchMemory) { try { touchMemory.run(f.id); } catch (e) { console.error(`Librarian: last_accessed更新失败 #${f.id}:`, e.message); } }
      try { f.content = encryption.decrypt(f.content); } catch (_) {}
    }

    return `- ${f.content} ${date}`.trim();
  });

  return `※ ${AI.name}的记忆碎片\n${lines.join('\n')}`;
}

// =================================================================
// 混合检索：FTS5（关键词）+ 向量（语义），RRF 融合
// =================================================================

async function searchHybrid(userMessage, limit = 6, options = {}) {
  if (!userMessage || userMessage.trim().length === 0) return [];

  // 话题工作记忆 Boost
  let boostMap = new Map();
  try {
    const { getBoostMap } = require('./workingMemory');
    boostMap = await getBoostMap(userMessage);
  } catch (e) {
    console.error('Hybrid: workingMemory boost failed:', e.message);
  }

  // 意图路由：分类查询意图，调整后续检索权重
  const intent = classifyIntent(userMessage);
  if (intent !== 'semantic') {
    console.log(`Hybrid: 意图路由 → ${intent} (query: "${userMessage.slice(0, 50)}")`);
  }

  // 1. FTS5 关键词检索（同步）
  const ftsResults = searchFragments(userMessage, limit);

  // 1.5 实体聚合：识别消息中的已知实体 → 按 entity_id 全量捞碎片（实体时间线）
  const entityIds = await lookupEntityIds(userMessage);
  const entityResults = entityIds.length > 0 ? getEntityFragments(entityIds, limit) : [];
  if (entityResults.length > 0) {
    console.log(`Hybrid: 实体聚合命中 ${entityResults.length} 条 (entity_ids=${entityIds.join(',')}) → "${userMessage.slice(0, 40)}"`);
  }

  // 2. 向量语义检索（异步）—— 多取 3x 补偿 ChromaDB stale 碎片
  const VEC_OVERFETCH = 3;
  let vecResults = [];
  try {
    const { searchMemoriesByVector } = require('./memory');
    vecResults = await searchMemoriesByVector(userMessage, Math.max(limit * VEC_OVERFETCH, 16));
  } catch (e) {
    console.error('Hybrid: vector search failed:', e.message);
  }

  // 向量相似度地板：弱关联不进RRF（YantrikDB思路——信号弱则不参与融合）
  const filteredVec = vecResults.filter(v => (v._similarity || 0) >= VEC_SIMILARITY_FLOOR);
  if (filteredVec.length < vecResults.length) {
    console.log(`Hybrid: 向量地板过滤 ${vecResults.length - filteredVec.length}/${vecResults.length} 条弱结果 (sim<${VEC_SIMILARITY_FLOOR})`);
  }

  // 3. RRF 融合
  const kRRF = 60;
  const rrfScores = new Map();
  const itemMap = new Map();

  // 添加 FTS5 排名（意图权重调整）
  const ftsWeight = intent === 'fact' ? 1.5 : intent === 'summary' ? 0.6 : intent === 'long_term' ? 0.7 : 1.0;
  ftsResults.forEach((item, rank) => {
    const key = `${item.source_table}-${item.id}`;
    const rrf = 1 / (kRRF + rank + 1);
    rrfScores.set(key, (rrfScores.get(key) || 0) + rrf * ftsWeight);
    if (!itemMap.has(key)) {
      itemMap.set(key, {
        ...item,
        emotional_weight: item.weight,
        _ewUnset: isMissingEmotionalWeight(item.weight),
        _created_at: item.created_at || '',
        _read_count: item.read_count || 0,
      });
    }
  });

  // 添加实体聚合排名（固定中位 RRF，约等于 FTS5 rank 3-5；启用 ACT-R 时叠加实体扇形惩罚）
  // 实体时间线是"关于这个人的所有碎片"，不是语义匹配——给中等权重，不冲淡主检索
  const ENTITY_RRF_RANK = 4;  // 虚拟排名，rrf = 1/(60+4+1) ≈ 0.015
  const hybridDb = getDb();
  const actr = require('./memoryActivation');
  const useActr = actr.rankingEnabled(hybridDb);
  const entityFans = useActr && entityIds.length ? actr.loadEntityFanMap(hybridDb, entityIds) : null;
  entityResults.forEach((item, i) => {
    const key = `${item.source_table}-${item.id}`;
    const fanScale = useActr && entityFans && item.entity_id != null
      ? (0.5 + actr.entityFanWeight(entityFans.get(Number(item.entity_id)) || 0))
      : 1.0;
    const rrf = (1 / (kRRF + ENTITY_RRF_RANK + i)) * fanScale;
    rrfScores.set(key, (rrfScores.get(key) || 0) + rrf);
    if (!itemMap.has(key)) {
      itemMap.set(key, {
        id: item.id,
        content: item.content,
        weight: normalizeEmotionalWeight(item.emotional_weight),
        date_label: item.date_label || '',
        source_table: item.source_table,
        _similarity: 0,
        emotional_weight: item.emotional_weight,
        _ewUnset: isMissingEmotionalWeight(item.emotional_weight),
        _created_at: item.created_at || '',
        _read_count: item.read_count || 0,
        _entity_id: item.entity_id,
      });
    }
  });

  // 添加向量排名（意图权重调整 + episode加权）
  const episodeBoost = intent === 'summary' || intent === 'long_term' ? 2.0 : intent === 'fact' ? 1.0 : EPISODE_BOOST;
  const vecWeight = intent === 'summary' ? 1.4 : intent === 'long_term' ? 1.3 : intent === 'fact' ? 0.5 : 1.0;
  filteredVec.forEach((item, rank) => {
    const sourceTable = item._table === 'fragments' ? 'fragment' : 'memory';
    const key = `${sourceTable}-${item.id || item.memory_id}`;
    let rrf = 1 / (kRRF + rank + 1);
    if (sourceTable === 'memory') rrf *= episodeBoost;  // episode 加权
    rrfScores.set(key, (rrfScores.get(key) || 0) + rrf * vecWeight);
    if (!itemMap.has(key)) {
      itemMap.set(key, {
        id: item.id,
        content: item.content || item.title,
        weight: item._similarity || 0,
        date_label: item.source_date || item.valid_from || '',
        source_table: sourceTable,
        _similarity: item._similarity || 0,
        emotional_weight: item.emotional_weight,
        _ewUnset: isMissingEmotionalWeight(item.emotional_weight),
        _created_at: item.created_at || '',
        _read_count: item.read_count || 0,
      });
    } else {
      const existing = itemMap.get(key);
      existing._similarity = item._similarity || existing._similarity || 0;
      if (!existing._read_count && item.read_count) {
        existing._read_count = item.read_count;
      }
      if (existing._ewUnset) {
        existing.emotional_weight = item.emotional_weight;
        existing._ewUnset = isMissingEmotionalWeight(item.emotional_weight);
      }
      if (!existing._created_at) {
        existing._created_at = item.created_at || '';
      }
    }
  });

  // 如果没有任何结果通过质量关卡，返回空（YantrikDB思路——宁可空返回）
  if (rrfScores.size === 0) {
    console.log('Hybrid: 无结果通过质量关卡，返回空');
    return [];
  }

  // 按 RRF 分数降序排列
  const ranked = Array.from(rrfScores.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([key, rrf]) => {
      const item = itemMap.get(key);
      const ftsRank = ftsResults.findIndex(f => `${f.source_table}-${f.id}` === key);
      const vecRank = filteredVec.findIndex(v => {
        const vt = v._table === 'fragments' ? 'fragment' : 'memory';
        return `${vt}-${v.id}` === key;
      });

      const isEntity = item._entity_id != null;

      let confidence = 'low';
      if (ftsRank >= 0 && vecRank >= 0) confidence = 'high';
      else if (item._similarity > 0.35) confidence = 'high';
      else if (rrf > 0.015 || item._similarity > 0.2) confidence = 'medium';
      else if (isEntity) confidence = 'medium';  // 实体聚合——确定性高但不是语义匹配
      else confidence = 'low';

      let source = ftsRank >= 0 && vecRank >= 0 ? 'BOTH'
        : isEntity && ftsRank >= 0 ? 'ENTITY+FTS5'
        : isEntity && vecRank >= 0 ? 'ENTITY+VEC'
        : isEntity ? 'ENTITY'
        : ftsRank >= 0 ? 'FTS5' : 'VEC';
      // FTS5单字索引太松散，无向量交叉验证 → 降权（fact意图不需要交叉验证）
      if (source === 'FTS5' && intent !== 'fact') {
        rrf *= FTS5_ONLY_PENALTY;
        source = 'FTS5*';
      }
      return { ...item, _rrf: rrf, _confidence: confidence, _source: source };
    });

  // 时间衰减 / ACT-R 基础激活度 + 词项扇形加权 + 重要性
  const fanTerms = useActr ? actr.extractTerms(userMessage) : [];
  const fanStats = useActr && fanTerms.length
    ? actr.computeDocTermStats([...itemMap.values()].map(i => i.content || ''), fanTerms)
    : null;
  const fanWeights = fanStats
    ? Object.fromEntries(fanTerms.map(t => [t, actr.termFanWeight(fanStats.frequencies[t] || 0, fanStats.documents)]))
    : null;
  const actrMap = useActr
    ? actr.loadActivationMap(hybridDb, ranked.map(item => ({
        kind: item.source_table === 'memory' ? 'memory' : 'fragment',
        id: item.id,
      })))
    : null;
  const salienceMap = useActr
    ? actr.loadFragmentSalienceMap(getDb(), ranked.map(item => ({
        kind: item.source_table === 'memory' ? 'memory' : 'fragment',
        id: item.id,
      })))
    : null;
  const effExposureMap = useActr
    ? (options?.exposureMap || (options?.chatId != null ? actr.getRecentExposureMap(getDb(), { chatId: options.chatId }) : null))
    : null;
  const decayed = ranked.map(item => {
    const dateForDecay = item._created_at || item.date_label;
    const days = daysAgo(dateForDecay);
    const ew = normalizeEmotionalWeight(item.emotional_weight);
    const actualDays = intent === 'long_term' ? days * 0.4 : days;  // long_term 意图下时间走得慢
    const decay = segmentedDecay(actualDays, ew);
    const importance = 0.4 + ew * 0.6;
    const wmBoost = boostMap.get(`${item.source_table}-${item.id}`) || 1.0;
    let combinedScore;
    let novelty = 1.0;
    let recencyBoost = 1.0;
    let accessCount = 0;
    let baseRelevance = item._rrf;
    if (useActr) {
      let fanScale = 1.0;
      if (fanWeights && item.content) {
        const lower = String(item.content).toLocaleLowerCase();
        let fanSum = 0;
        for (const t of fanTerms) {
          if (lower.includes(t)) fanSum += fanWeights[t] || 0;
        }
        fanScale = 1 + Math.min(1.5, fanSum * 0.12);
      }
      baseRelevance = item._rrf * fanScale;
      const statKey = `${item.source_table === 'memory' ? 'memory' : 'fragment'}:${item.id}`;
      const stat = actrMap?.get(statKey) || null;
      const fragSal = item.source_table !== 'memory' ? salienceMap?.get(Number(item.id)) : null;
      const salience = actr.computeSalience({
        emotionalWeight: fragSal?.emotionalWeight ?? item.emotional_weight,
        priority: fragSal?.priority ?? item.priority,
        source: fragSal?.source ?? item.source,
        type: fragSal?.type ?? item.type,
      });
      const actrInfo = actr.scoreActivationForItem(stat, dateForDecay, { salience });
      accessCount = actrInfo.accessCount;
      const emotionFloor = 0.65 + ew * 0.35;
      const exposureGap = effExposureMap?.get?.(statKey)
        ?? (item.source_table === 'memory' ? effExposureMap?.get?.(`episode:${item.id}`) : null)
        ?? null;
      const iorMult = actr.iorMultiplier(exposureGap, { exempt: intent === 'fact' });
      combinedScore = baseRelevance * emotionFloor * actrInfo.multiplier * wmBoost * salience.scoreFactor * iorMult;
    } else {
      novelty = noveltyPenalty(item._read_count || 0);
      // 时效加权：语义相近时，新记忆优先。≤1天的×1.3，≤3天×1.15，≤7天×1.05，之后无加成
      recencyBoost = days <= 1 ? 1.3 : days <= 3 ? 1.15 : days <= 7 ? 1.05 : 1.0;
      combinedScore = item._rrf * decay * importance * novelty * wmBoost * recencyBoost;
    }
    return { ...item, _baseRrf: baseRelevance, _accessCount: accessCount, _rrf: combinedScore, _decay: decay, _importance: importance, _novelty: novelty, _daysAgo: Math.round(days), _wmBoost: wmBoost, _recencyBoost: recencyBoost };
  })
  .filter(item => item._rrf >= MIN_COMBINED_SCORE)
  .sort((a, b) => b._rrf - a._rrf);

  // 双轨混排：ACT-R 开启且非常规精确事实时，固定留 1 席给低激活（access_count<=1）且满足相关性门槛的孤岛记忆，主通道启用轻量 MMR
  let finalResults;
  const mmrExempt = !useActr || intent === 'fact' || actr.isMmrExemptQuery(userMessage);
  const pickLegacy = (pool, cap) => (useActr
    ? actr.selectWithMmr(pool, {
        limit: cap,
        scoreOf: r => Number(r._rrf || 0),
        textOf: r => String(r.content || r.title || ''),
        entitiesOf: r => (r.entity_id ? [r.entity_id] : []),
        termWeights: fanWeights,
        exempt: mmrExempt,
      })
    : pool.slice(0, cap));
  const allowBlindBox = useActr && options?.blindBox !== false && intent !== 'fact' && limit >= 3;
  if (allowBlindBox && decayed.length > limit) {
    const mainPool = pickLegacy(decayed, limit - 1);
    const mainKeys = new Set(mainPool.map(r => `${r.source_table}-${r.id}`));
    const rng = typeof options?.rng === 'function' ? options.rng : Math.random;
    const islands = decayed
      .filter(r => !mainKeys.has(`${r.source_table}-${r.id}`) && (r._accessCount || 0) <= actr.ISLAND_MAX_ACCESS_COUNT)
      .map(r => ({
        row: r,
        islandScore: (r._baseRrf || r._rrf) * (1 + (Number(rng()) || 0) * actr.ISLAND_NOISE_SIGMA),
      }))
      .sort((a, b) => b.islandScore - a.islandScore);
    finalResults = islands.length ? [...mainPool, { ...islands[0].row, _isBlindBox: true }] : pickLegacy(decayed, limit);
  } else {
    finalResults = pickLegacy(decayed, limit);
  }

  // 随机浮现（仅在 ACT-R 未开启时保留旧无语境随机抽卡；ACT-R 开启后必须满足语境相关度门槛）
  if (!useActr && options?.blindBox !== false && finalResults.length < 3 && Math.random() < 0.4) {
    try {
      const db = getDb();
      const floatCount = Math.min(3 - finalResults.length, 3);
      const floatFrags = db.prepare(`
        SELECT mf.id, mf.content, mf.emotional_weight, mf.source_date AS date_label,
               mf.created_at, mf.read_count, mf.layer, 'fragment' AS source_table
        FROM memory_fragments mf
        WHERE mf.status = 'active'
          AND (mf.read_count IS NULL OR mf.read_count = 0)
          AND mf.created_at < datetime('now', '-3 days')
        ORDER BY RANDOM()
        LIMIT ?
      `).all(floatCount);

      for (const f of floatFrags) {
        const daysOld = daysAgo(f.created_at);
        const ew = normalizeEmotionalWeight(f.emotional_weight);
        finalResults.push({
          ...f,
          weight: ew,
          _rrf: 0.002,  // 极低分，排在最后但不触发MIN_COMBINED_SCORE过滤
          _confidence: 'low',
          _source: 'FLOAT',
          _isFloated: true,
          _daysOld: Math.round(daysOld),
        });
      }

      if (floatFrags.length > 0) {
        const previews = floatFrags.map(f => f.content.slice(0, 30)).join(' | ');
        console.log(`Hybrid: 随机浮现 ${floatFrags.length} 条旧碎片 (${previews})`);
      }
    } catch (e) {
      console.error('Hybrid: 随机浮现查询失败:', e.message);
    }
  }

  // Filter excluded sources (e.g. music fragments — config in memory_config.json)
  if (EXCLUDED_SOURCES.length > 0) {
    const db2 = getDb();
    const fragIds = finalResults.filter(r => r.source_table === 'fragment').map(r => r.id);
    if (fragIds.length > 0) {
      const placeholders = fragIds.map(() => '?').join(',');
      const excludedFragIds = new Set(
        db2.prepare(`SELECT id FROM memory_fragments WHERE id IN (${placeholders}) AND source IN (${EXCLUDED_SOURCES.map(() => '?').join(',')})`)
          .all(...fragIds, ...EXCLUDED_SOURCES)
          .map(r => r.id)
      );
      const before = finalResults.length;
      const filtered = finalResults.filter(r => r.source_table !== 'fragment' || !excludedFragIds.has(r.id));
      if (filtered.length < before) {
        console.log(`Hybrid: 排除源过滤 ${before - filtered.length} 条 (${EXCLUDED_SOURCES.join(',')})`);
      }
      return filtered;
    }
  }

  return finalResults;
}

// 计算引用权限（确定性规则，不依赖 LLM）
function computePermission(f) {
  const days = f._daysAgo ?? f._daysOld ?? 999;
  const conf = f._confidence || 'low';
  const src = f._source || '?';

  if (f._isFloated) return '仅联想';
  if (days >= 90) return '仅联想';
  if (conf === 'low') return '仅联想';
  if (conf === 'high' && days < 30 && src === 'BOTH') return '可引用';
  // medium confidence, or 30-90 days, or single-source
  return '需谨慎';
}

function formatHybridContext(fragments) {
  if (!fragments || fragments.length === 0) return null;

  const db = getDb();
  const actrAccounting = require('./memoryActivation').accountingEnabled(db);
  const incRead = !actrAccounting ? db.prepare("UPDATE memory_fragments SET read_count = COALESCE(read_count, 0) + 1, last_accessed_at = datetime('now') WHERE id = ?") : null;
  const touchMemory = !actrAccounting ? db.prepare("UPDATE memories SET last_accessed_at = datetime('now') WHERE id = ?") : null;

  // v5.5: 先处理全部碎片（日志+解密），开启 ACT-R 时禁止被动塞入递增 read_count
  const processed = [];
  for (const f of fragments) {
    const permission = computePermission(f);
    const days = f._daysAgo ?? f._daysOld;
    const daysStr = days != null ? `${days}天前` : '?';
    const preview = f.content ? f.content.slice(0, 30) : '';
    const srcTag = f._isFloated ? '[FLOAT]'
        : f._source === 'BOTH' ? '[BOTH]'
        : f._source === 'ENTITY+FTS5' ? '[ENT+FTS]'
        : f._source === 'ENTITY+VEC' ? '[ENT+VEC]'
        : f._source === 'ENTITY' ? '[ENTITY]'
        : f._source === 'FTS5' ? '[FTS5]'
        : f._source === 'FTS5*' ? '[FTS5*]'
        : '[VEC]';
    const ew = f.emotional_weight != null ? f.emotional_weight.toFixed(1) : '?';

    console.log(`Hybrid命中: [#${f.id}/${f.source_table}] ${srcTag} ew=${ew} ${daysStr} [${permission}] ${preview}...`);

    if (f.source_table === 'fragment') {
      if (incRead) { try { incRead.run(f.id); } catch (e) { console.error(`Librarian: read_count更新失败 #${f.id}:`, e.message); } }
    } else if (f.source_table === 'memory') {
      if (touchMemory) { try { touchMemory.run(f.id); } catch (e) { console.error(`Librarian: last_accessed更新失败 #${f.id}:`, e.message); } }
      try { f.content = encryption.decrypt(f.content); } catch (_) {}
    }

    processed.push({
      line: `※ ${permission} · #${f.id} · ${daysStr}\n${f.content}`.trim(),
      id: f.id,
      sourceTable: f.source_table,
    });
  }

  // v5.5: 按实体分组碎片，防止不同人的记忆平铺在一起导致 LLM 交叉污染
  if (processed.length <= 1) return processed.map(p => p.line).join('\n');

  // 查每条碎片的 entity 归属
  const fragIds = processed.filter(p => p.sourceTable === 'fragment').map(p => p.id);
  const memIds = processed.filter(p => p.sourceTable === 'memory').map(p => p.id);

  const fragEntityMap = new Map(); // fragment_id → entity name
  if (fragIds.length > 0) {
    const rows = db.prepare(`
      SELECT fe.fragment_id, ep.name
      FROM fragment_entities fe
      JOIN entity_profiles ep ON ep.id = fe.entity_id
      WHERE fe.fragment_id IN (${fragIds.map(() => '?').join(',')})
    `).all(...fragIds);
    for (const r of rows) {
      const existing = fragEntityMap.get(r.fragment_id);
      fragEntityMap.set(r.fragment_id, existing ? existing + '、' + r.name : r.name);
    }
  }
  if (memIds.length > 0) {
    const rows = db.prepare(`
      SELECT m.id, ep.name
      FROM memories m
      JOIN entity_profiles ep ON ep.id = m.entity_id
      WHERE m.id IN (${memIds.map(() => '?').join(',')})
    `).all(...memIds);
    for (const r of rows) {
      const key = `mem_${r.id}`;
      fragEntityMap.set(key, r.name);
    }
  }

  // 按 entity 分组
  const groups = new Map(); // entity name → [lines]
  const ungrouped = [];
  for (const p of processed) {
    const key = p.sourceTable === 'memory' ? `mem_${p.id}` : p.id;
    const entityName = fragEntityMap.get(key);
    if (entityName) {
      if (!groups.has(entityName)) groups.set(entityName, []);
      groups.get(entityName).push(p.line);
    } else {
      ungrouped.push(p.line);
    }
  }

  // 组装输出：分组头 + 碎片，ungrouped 放最后
  const output = [];
  const personEntities = [];

  for (const [entityName, entityLines] of groups) {
    // 判定该 entity 的 category（用于跨人物告警）
    const cat = db.prepare('SELECT category FROM entity_profiles WHERE name = ?').get(entityName);
    if (cat && cat.category === 'person') personEntities.push(entityName);

    if (groups.size === 1 && ungrouped.length === 0) {
      // 单一实体，不加分组头（避免无意义的噪音）
      output.push(...entityLines);
    } else {
      output.push(`【关于 ${entityName}】`);
      output.push(...entityLines);
    }
  }
  if (ungrouped.length > 0) {
    if (groups.size > 0) output.push('【其他】');
    output.push(...ungrouped);
  }

  // v5.5: 跨人物告警——同一轮注入涉及 >=2 个 person 实体时提醒模型不要混为一谈
  if (personEntities.length >= 2) {
    output.push(`\n⚠️ 以上记忆涉及不同的人（${personEntities.join('、')}），不要混为一谈。`);
  }

  return output.join('\n');
}

module.exports = { searchFragments, formatForContext, searchHybrid, formatHybridContext, classifyIntent, lookupEntityIds, getEntityFragments };
